import { FinanceWriteRefusedError } from '@household/ports'
import type {
  FinanceCommandService,
  FinanceDashboard,
  HouseholdAuditNotificationService
} from '@household/application'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  TelegramPaymentCardRepository
} from '@household/ports'
import type { Bot, Context } from 'grammy'

import { resolveReminderTopicActorContext } from './reminder-topic-context'
import { botLocaleFromContext, getBotTranslations } from './i18n'
import {
  buildScheduledPaymentReminderContent,
  formatBillingMonth,
  PAYMENT_REMINDER_DETAILS_CALLBACK_PREFIX,
  PAYMENT_REMINDER_PAID_CALLBACK_PREFIX,
  type PaymentReminderMessageContent,
  type PaymentReminderKind,
  type PaymentReminderViewMode
} from './payment-reminder-content'
import { billViewRow } from './bill-view-row'
import { buildPaymentInstructionContent } from './payment-instruction-content'
import { paymentCardCopy } from './i18n/payment-cards'
import type { BotLocale } from './i18n'
import type { LivePaymentCardService } from './live-payment-cards'
import type { OverdueDigestService } from './overdue-digest'

// An optional member id names the payer: receipt replies record the sender's payment.
const PAYMENT_REMINDER_PAID_PATTERN = new RegExp(
  `^${PAYMENT_REMINDER_PAID_CALLBACK_PREFIX}(rent|utilities):(\\d{4}-\\d{2})(?::([0-9a-f-]{36}|[0-9a-f]{32}))?(?::([A-Za-z0-9_-]{8}))?$`
)
const PAYMENT_REMINDER_DETAILS_PATTERN = new RegExp(
  `^${PAYMENT_REMINDER_DETAILS_CALLBACK_PREFIX}(rent|utilities):(\\d{4}-\\d{2}):(compact|details)$`
)
type CallbackMatch = RegExpMatchArray & {
  1: PaymentReminderKind
  2: string
  3?: PaymentReminderViewMode
}

async function safeAnswerCallback(
  ctx: Context,
  options?: Parameters<Context['answerCallbackQuery']>[0],
  logger?: Logger
): Promise<void> {
  try {
    await ctx.answerCallbackQuery(options)
  } catch (error) {
    logger?.warn(
      { event: 'payment_reminder.callback_answer_failed', error },
      'Failed to answer callback'
    )
  }
}

async function safeEditCallbackMessage(
  ctx: Context,
  content: PaymentReminderMessageContent,
  logger?: Logger
): Promise<void> {
  // A photo card (/bill or the utilities reminder) is redrawn, picture and all, by the
  // live card refresh; editing it as text would fail.
  const message = ctx.callbackQuery?.message
  if (message && 'photo' in message && message.photo) {
    return
  }
  try {
    await ctx.editMessageText(content.text, {
      parse_mode: content.parseMode,
      ...(content.replyMarkup ? { reply_markup: content.replyMarkup } : {})
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/message is not modified/i.test(message)) {
      return
    }
    logger?.warn(
      { event: 'payment_reminder.callback_edit_failed', error },
      'Failed to edit reminder message'
    )
  }
}

/**
 * A receipt reply is not a card: it is not redrawn, it just loses the button that
 * was settled, and says so once nothing is left to press.
 */
async function settleReceiptButton(ctx: Context, locale: BotLocale, logger?: Logger) {
  const message = ctx.callbackQuery?.message
  const pressed = ctx.callbackQuery?.data
  // An inaccessible (too old) message has no keyboard to settle.
  if (!message || !pressed || !('reply_markup' in message) || !message.reply_markup) return
  const rows = message.reply_markup.inline_keyboard
    .map((row) =>
      row.filter((button) => !('callback_data' in button) || button.callback_data !== pressed)
    )
    .filter((row) => row.length > 0)
  const recorded = paymentCardCopy[locale].receiptAllRecorded
  try {
    if (rows.length > 0) {
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: rows } })
    } else if ('photo' in message && message.photo) {
      // The daily digest is a photo: its words are a caption, not text. Appending at the
      // end keeps every earlier entity offset valid, so the formatting survives.
      const caption = `${message.caption ?? ''}\n${recorded}`.trim()
      if (caption.length <= 1024) {
        await ctx.editMessageCaption({
          caption,
          ...(message.caption_entities ? { caption_entities: message.caption_entities } : {}),
          reply_markup: { inline_keyboard: [] }
        })
      } else {
        await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } })
      }
    } else {
      const text = 'text' in message && message.text ? message.text : ''
      await ctx.editMessageText(`${text}\n${recorded}`.trim(), {
        ...('entities' in message && message.entities ? { entities: message.entities } : {}),
        reply_markup: { inline_keyboard: [] }
      })
    }
  } catch (error) {
    logger?.warn(
      { event: 'payment_reminder.receipt_edit_failed', error },
      'Failed to update a receipt reply'
    )
  }
}

export function registerPaymentReminderActions(options: {
  bot: Bot
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    | 'findHouseholdTopicByTelegramContext'
    | 'getTelegramHouseholdChat'
    | 'getHouseholdMember'
    | 'getHouseholdChatByHouseholdId'
    | 'getHouseholdTopicBinding'
    | 'listHouseholdMembersByTelegramUserId'
  >
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  /** Says what kind of card was pressed, so it is redrawn as the same kind. */
  paymentCards?: Pick<TelegramPaymentCardRepository, 'findPaymentCard'>
  overdueDigests?: Pick<OverdueDigestService, 'find' | 'redraw'>
  botUsername?: string
  miniAppUrl?: string
  logger?: Logger
}): void {
  // Resolving the actor is a handful of indexed lookups; building the dashboard is
  // the expensive part. Keep them separate so the mutating handlers, which get a
  // fresh dashboard back from the mutation anyway, never pay for it twice.
  async function resolveAction(ctx: Context, match: CallbackMatch) {
    const actorContext = await resolveReminderTopicActorContext({
      ctx,
      householdConfigurationRepository: options.householdConfigurationRepository,
      financeServiceForHousehold: options.financeServiceForHousehold
    })
    if (!actorContext) {
      await safeAnswerCallback(
        ctx,
        {
          text: getBotTranslations(botLocaleFromContext(ctx)).reminders.reminderUnavailable,
          show_alert: true
        },
        options.logger
      )
      return null
    }

    const period = match[2]
    const service = options.financeServiceForHousehold(actorContext.householdId)

    return {
      actorContext,
      dashboard: null as FinanceDashboard | null,
      kind: match[1],
      period,
      service,
      t: getBotTranslations(actorContext.locale).reminders,
      topicRole: actorContext.topicRole,
      async loadDashboard(): Promise<FinanceDashboard | null> {
        const dashboard = await service.generateDashboard(period)
        const paymentPeriod = dashboard?.paymentPeriods?.find(
          (summary) => summary.period === period
        )
        return dashboard && paymentPeriod ? dashboard : null
      }
    }
  }

  async function resolveActionWithDashboard(ctx: Context, match: CallbackMatch) {
    const action = await resolveAction(ctx, match)
    if (!action) {
      return null
    }

    const dashboard = await action.loadDashboard()
    if (!dashboard) {
      await safeAnswerCallback(
        ctx,
        { text: action.t.reminderUnavailable, show_alert: true },
        options.logger
      )
      return null
    }

    action.dashboard = dashboard
    return action
  }

  async function refresh(
    ctx: Context,
    action: NonNullable<Awaited<ReturnType<typeof resolveActionWithDashboard>>>,
    viewMode: PaymentReminderViewMode
  ) {
    if (!action.dashboard) {
      return
    }

    // The card's own kind decides, not the topic: reminders and payment cards share the
    // payments topic. A card the bot does not keep falls back to the topic.
    const message = ctx.callbackQuery?.message
    const card =
      message && options.paymentCards
        ? await options.paymentCards
            .findPaymentCard({
              telegramChatId: message.chat.id.toString(),
              telegramMessageId: message.message_id.toString()
            })
            .catch((error: unknown) => {
              options.logger?.warn(
                { event: 'payment_reminder.card_lookup_failed', error },
                'Could not look up the pressed card; redrawing it by its topic'
              )
              return null
            })
        : null
    const isInstruction = card ? card.surface === 'instruction' : action.topicRole === 'payments'
    const buildContent = isInstruction
      ? buildPaymentInstructionContent
      : buildScheduledPaymentReminderContent
    const content = buildContent({
      locale: action.actorContext.locale,
      kind: action.kind,
      dispatchKind: action.kind === 'utilities' ? 'utilities' : 'rent_due',
      period: action.period,
      dashboard: action.dashboard,
      viewMode,
      ...(options.botUsername ? { botUsername: options.botUsername } : {}),
      ...(options.miniAppUrl ? { miniAppUrl: options.miniAppUrl } : {})
    })
    // A /bill card keeps its row of view buttons under the content.
    await safeEditCallbackMessage(
      ctx,
      card?.surface === 'bill'
        ? {
            ...content,
            replyMarkup: {
              inline_keyboard: [
                ...(content.replyMarkup?.inline_keyboard ?? []),
                billViewRow(card.locale, 'household')
              ]
            }
          }
        : content,
      options.logger
    )
  }

  options.bot.callbackQuery(PAYMENT_REMINDER_DETAILS_PATTERN, async (ctx) => {
    // Purely a view switch, so clear the button's spinner before doing any work.
    await safeAnswerCallback(ctx, undefined, options.logger)
    const action = await resolveActionWithDashboard(ctx, ctx.match as CallbackMatch)
    if (!action) {
      return
    }

    await refresh(ctx, action, (ctx.match as CallbackMatch)[3] ?? 'compact')
  })

  options.bot.callbackQuery(PAYMENT_REMINDER_PAID_PATTERN, async (ctx) => {
    const action = await resolveAction(ctx, ctx.match as CallbackMatch)
    if (!action) {
      return
    }

    const actor = action.actorContext.member
    const [, , , rawPayer, revision] = ctx.match as RegExpMatchArray
    const payerMemberId =
      rawPayer?.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') ?? null
    let payer: Pick<typeof actor, 'id' | 'displayName'> = actor
    if (payerMemberId && payerMemberId !== actor.id) {
      const named = (await action.service.listMembers()).find(
        (member) => member.id === payerMemberId
      )
      if (!named) {
        await safeAnswerCallback(
          ctx,
          { text: action.t.reminderUnavailable, show_alert: true },
          options.logger
        )
        return
      }
      // An admin records the sender's receipt for them; nobody else can.
      if (!actor.isAdmin) {
        await safeAnswerCallback(
          ctx,
          {
            text: paymentCardCopy[action.actorContext.locale].receiptOnlySenderOrAdmin(
              named.displayName
            ),
            show_alert: true
          },
          options.logger
        )
        return
      }
      payer = named
    }

    const context = {
      householdId: action.actorContext.householdId,
      memberId: payer.id,
      actorMemberId: actor.id,
      kind: action.kind,
      period: action.period
    }
    let result: Awaited<ReturnType<FinanceCommandService['closePaymentPeriod']>>
    try {
      result = await action.service.closePaymentPeriod({
        expectedRevision: revision ?? '',
        kind: action.kind,
        memberIds: [payer.id],
        actorMemberId: actor.id,
        periodArg: action.period
      })
    } catch (error) {
      if (error instanceof FinanceWriteRefusedError && error.reason === 'state_changed') {
        await safeAnswerCallback(
          ctx,
          { text: paymentCardCopy[action.actorContext.locale].billChanged, show_alert: true },
          options.logger
        )
        return
      }
      // Without an answer the button just spins and the member assumes it worked.
      options.logger?.error(
        { event: 'payment_reminder.mark_paid_failed', ...context, error },
        'Marking a payment from a reminder failed'
      )
      await safeAnswerCallback(
        ctx,
        { text: action.t.paymentNotRecorded, show_alert: true },
        options.logger
      )
      return
    }

    if (!result) {
      // Nothing was recorded (e.g. a month with no utilities plan to settle against);
      // saying "already paid" and dropping the button would hide the debt.
      options.logger?.warn(
        { event: 'payment_reminder.mark_paid_unsupported', ...context },
        'This month cannot be marked paid from a button'
      )
      await safeAnswerCallback(
        ctx,
        { text: action.t.paymentNotMarkable, show_alert: true },
        options.logger
      )
      return
    }

    const closed = result.closedMembers.length
    await safeAnswerCallback(
      ctx,
      { text: closed > 0 ? action.t.paymentRecordedToast : action.t.alreadyPaid },
      options.logger
    )

    // The payment is recorded and the member told so; what follows only reports it.
    try {
      // Looked up before anything redraws: the last payment removes the digest.
      const householdId = action.actorContext.householdId
      const pressed = ctx.callbackQuery?.message
      // A failed lookup costs only the digest handling, never the audit or the cards.
      const digest =
        pressed && options.overdueDigests
          ? await options.overdueDigests.find(householdId).catch((error: unknown) => {
              options.logger?.warn(
                { event: 'payment_reminder.digest_lookup_failed', ...context, error },
                'Could not tell whether the tapped message is the overdue digest'
              )
              return null
            })
          : null
      const onDigest =
        digest !== null &&
        digest.telegramChatId === String(pressed?.chat.id) &&
        digest.telegramMessageId === String(pressed?.message_id)

      // closePaymentPeriod already computed a post-mutation dashboard; only fall back to
      // building one when it bailed out without producing anything.
      action.dashboard = result?.dashboard ?? (await action.loadDashboard())

      if (closed > 0 && options.auditNotificationService) {
        await options.auditNotificationService.recordEvent({
          householdId: action.actorContext.householdId,
          actorMemberId: action.actorContext.member.id,
          actorDisplayName: actor.displayName,
          eventType: 'payment.recorded',
          category: 'payment_events',
          summaryText:
            payer.id === actor.id
              ? `${actor.displayName} marked ${action.kind} paid for ${formatBillingMonth(action.actorContext.locale, action.period)}`
              : `${actor.displayName} marked ${payer.displayName}'s ${action.kind} paid for ${formatBillingMonth(action.actorContext.locale, action.period)}`,
          metadata: {
            memberId: payer.id,
            kind: action.kind,
            period: action.period,
            closedMembers: (result?.closedMembers ?? []).map((member) => ({
              memberId: member.memberId,
              displayName: member.displayName,
              amountMinor: member.amount.amountMinor.toString(),
              currency: member.amount.currency
            }))
          }
        })
      }

      if (closed > 0 && options.livePaymentCardService) {
        await options.livePaymentCardService.refresh({
          householdId: action.actorContext.householdId,
          kind: action.kind,
          period: action.period,
          ...(action.dashboard ? { dashboard: action.dashboard } : {})
        })
        if (result?.redrawnOpenPeriod) {
          await options.livePaymentCardService.refresh({
            householdId: action.actorContext.householdId,
            kind: 'utilities',
            period: result.redrawnOpenPeriod
          })
        }
      }

      if (onDigest) {
        // The digest is redrawn whole, picture and all. The live card refresh above
        // started that when it ran; otherwise do it here.
        if (!(closed > 0 && options.livePaymentCardService)) {
          await options.overdueDigests!.redraw(householdId)
        }
      } else if (payerMemberId) {
        await settleReceiptButton(ctx, action.actorContext.locale, options.logger)
      } else {
        await refresh(ctx, action, 'compact')
      }
    } catch (error) {
      options.logger?.error(
        { event: 'payment_reminder.after_payment_failed', ...context, error },
        'A payment was recorded from a reminder, but reporting it failed'
      )
    }
  })
}

import type { Bot, Context } from 'grammy'

import type { FinanceCommandService } from '@household/application'
import {
  formatMoneyDisplay,
  formatMonthDisplay,
  Money,
  purchaseBillingPeriod,
  splitEvenlyByMember,
  type CurrencyCode,
  type SupportedLocale
} from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  FinanceParsedPurchaseRecord,
  FinanceRepository,
  HouseholdConfigurationRepository,
  HouseholdMemberRecord
} from '@household/ports'

import { escapeHtml } from './html'
import { getBotTranslations, type BotLocale } from './i18n'

// `purchase_saved:me:<in|out>:<purchaseId>`: the presser joins or leaves the split.
const PURCHASE_NOTICE_SELF_CALLBACK_PREFIX = 'purchase_saved:me:'
// Cards posted before December 2026 toggled any member by participant id.
const LEGACY_PARTICIPANT_CALLBACK_PREFIX = 'purchase_saved:part:'

type InlineKeyboardMarkup = {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>
}

export interface RenderedPurchaseTopicNotice {
  text: string
  parseMode: 'HTML'
  replyMarkup?: InlineKeyboardMarkup
}

export interface PurchaseTopicNoticeService {
  publishPurchase(input: { householdId: string; purchaseId: string }): Promise<void>
  syncPurchase(input: { householdId: string; purchaseId: string }): Promise<void>
  markPurchaseDeleted(input: { householdId: string; purchaseId: string }): Promise<void>
  replaceExistingPurchaseMessage(input: {
    householdId: string
    purchaseId: string
    telegramChatId: string
    telegramThreadId: string
    telegramMessageId: string
  }): Promise<boolean>
}

function asBotLocale(locale: SupportedLocale): BotLocale {
  return locale === 'ru' ? 'ru' : 'en'
}

function moneyText(locale: BotLocale, amountMinor: bigint, currency: CurrencyCode): string {
  return formatMoneyDisplay(amountMinor, currency, locale)
}

function memberName(
  members: readonly HouseholdMemberRecord[],
  memberId: string | null | undefined
): string | null {
  if (!memberId) {
    return null
  }
  return members.find((member) => member.id === memberId)?.displayName ?? null
}

function memberStatus(
  members: readonly HouseholdMemberRecord[],
  memberId: string | null | undefined
): HouseholdMemberRecord['status'] | null {
  if (!memberId) {
    return null
  }
  return members.find((member) => member.id === memberId)?.status ?? null
}

function splitLine(locale: BotLocale, purchase: FinanceParsedPurchaseRecord): string {
  const t = getBotTranslations(locale).purchase
  if (purchase.splitMode === 'custom_amounts') {
    return t.splitCustomLine
  }
  const includedCount = (purchase.participants ?? []).filter(
    (participant) => participant.included !== false
  ).length
  return t.splitEqualLine(Math.max(includedCount, 1), perHeadShareText(locale, purchase))
}

function perHeadShareText(locale: BotLocale, purchase: FinanceParsedPurchaseRecord): string | null {
  const includedCount = (purchase.participants ?? []).filter(
    (participant) => participant.included !== false
  ).length
  if (includedCount < 2) {
    return null
  }

  const shares = Money.fromMinor(purchase.amountMinor, purchase.currency).splitEvenly(includedCount)
  const first = shares[0]
  if (!first) {
    return null
  }

  // Uneven splits have no single per-head figure; the participant lines carry the exact cents.
  return shares.every((share) => share.equals(first))
    ? moneyText(locale, first.amountMinor, purchase.currency)
    : null
}

/**
 * Mirrors how settlement splits a purchase: explicit shares when any are set,
 * otherwise an even split using the same stable member order as settlement.
 */
function participantShareMinors(
  purchase: FinanceParsedPurchaseRecord
): ReadonlyMap<string, bigint> {
  const included = (purchase.participants ?? []).filter(
    (participant) => participant.included !== false
  )
  const explicit = included.filter((participant) => participant.shareAmountMinor !== null)
  if (explicit.length > 0) {
    return new Map(
      explicit.map((participant) => [participant.memberId, participant.shareAmountMinor!])
    )
  }

  const shares = splitEvenlyByMember(
    Money.fromMinor(purchase.amountMinor, purchase.currency),
    included.map((participant) => participant.memberId)
  )
  return new Map([...shares].map(([memberId, share]) => [memberId, share.amountMinor]))
}

/** Positive means the member is owed more, matching the "in credit" wording elsewhere. */
function balanceChangeText(locale: BotLocale, changeMinor: bigint, currency: CurrencyCode): string {
  const sign = changeMinor > 0n ? '+' : changeMinor < 0n ? '−' : ''
  return `${sign}${moneyText(locale, changeMinor < 0n ? -changeMinor : changeMinor, currency)}`
}

function renderParticipantLines(input: {
  locale: BotLocale
  purchase: FinanceParsedPurchaseRecord
  members: readonly HouseholdMemberRecord[]
}): string | null {
  const participants = input.purchase.participants ?? []
  if (participants.length === 0) {
    return null
  }

  const t = getBotTranslations(input.locale).purchase
  const { payerMemberId, amountMinor, currency } = input.purchase
  const shares = participantShareMinors(input.purchase)
  const displayNameOf = (memberId: string) =>
    escapeHtml(memberName(input.members, memberId) ?? memberId)
  const changeOf = (memberId: string) =>
    balanceChangeText(
      input.locale,
      (memberId === payerMemberId ? amountMinor : 0n) - (shares.get(memberId) ?? 0n),
      currency
    )

  // The payer first, then everyone whose balance moves by the same amount on one line.
  const lines: string[] = []
  const payerParticipant = participants.find(
    (participant) => participant.memberId === payerMemberId
  )
  if (!payerParticipant || payerParticipant.included === false) {
    lines.push(
      t.participantPayerWithoutShare(displayNameOf(payerMemberId), changeOf(payerMemberId))
    )
  } else {
    lines.push(t.participantBalanceChange(displayNameOf(payerMemberId), changeOf(payerMemberId)))
  }

  const groups = new Map<string, string[]>()
  for (const participant of participants) {
    if (participant.memberId === payerMemberId || participant.included === false) continue
    const change = changeOf(participant.memberId)
    groups.set(change, [...(groups.get(change) ?? []), displayNameOf(participant.memberId)])
  }
  for (const [change, names] of groups) {
    lines.push(
      names.length === 1
        ? t.participantBalanceChange(names[0]!, change)
        : t.participantGroupChange(names.join(', '), change)
    )
  }

  const excluded = participants
    .filter(
      (participant) => participant.included === false && participant.memberId !== payerMemberId
    )
    .map((participant) => displayNameOf(participant.memberId))
  if (excluded.length > 0) {
    lines.push(t.participantsExcluded(excluded.join(', ')))
  }
  return lines.join('\n')
}

function purchaseSummary(locale: BotLocale, purchase: FinanceParsedPurchaseRecord): string {
  const t = getBotTranslations(locale).purchase
  const description = purchase.description?.trim() || t.sharedPurchaseFallback
  return t.summary(
    escapeHtml(description),
    moneyText(locale, purchase.amountMinor, purchase.currency)
  )
}

export function renderPurchaseTopicNotice(input: {
  locale: BotLocale
  purchase: FinanceParsedPurchaseRecord
  members: readonly HouseholdMemberRecord[]
  /** The bill (YYYY-MM) the purchase goes into, so nobody wonders when it is paid back. */
  billingPeriod?: string | null
}): RenderedPurchaseTopicNotice {
  const t = getBotTranslations(input.locale).purchase
  const payer =
    memberName(input.members, input.purchase.payerMemberId) ?? input.purchase.payerMemberId
  const participants = renderParticipantLines(input)
  const lines = [
    t.savedCardHeadline(purchaseSummary(input.locale, input.purchase)),
    payer
      ? t.payerSplitLine(escapeHtml(payer), splitLine(input.locale, input.purchase))
      : splitLine(input.locale, input.purchase),
    input.billingPeriod ? t.billLine(formatMonthDisplay(input.billingPeriod, input.locale)) : null,
    participants ? '' : null,
    participants
  ]

  // Telegram shows the same buttons to everyone, so they act on whoever presses them.
  // Changing someone else's share is an admin job, done in the mini app.
  const someoneOut = (input.purchase.participants ?? []).some(
    (participant) =>
      participant.included === false &&
      participant.memberId !== input.purchase.payerMemberId &&
      memberStatus(input.members, participant.memberId) === 'active'
  )
  const selfButtons =
    input.purchase.splitMode !== 'custom_amounts' && (input.purchase.participants ?? []).length > 0
      ? [
          {
            text: t.leaveSplitButton,
            callback_data: `${PURCHASE_NOTICE_SELF_CALLBACK_PREFIX}out:${input.purchase.id}`
          },
          ...(someoneOut
            ? [
                {
                  text: t.joinSplitButton,
                  callback_data: `${PURCHASE_NOTICE_SELF_CALLBACK_PREFIX}in:${input.purchase.id}`
                }
              ]
            : [])
        ]
      : []

  return {
    text: lines.filter((line): line is string => line !== null).join('\n'),
    parseMode: 'HTML',
    ...(selfButtons.length > 0 ? { replyMarkup: { inline_keyboard: [selfButtons] } } : {})
  }
}

export function renderDeletedPurchaseTopicNotice(locale: BotLocale): string {
  return getBotTranslations(locale).purchase.removed
}

function emptyInlineKeyboard(): InlineKeyboardMarkup {
  return { inline_keyboard: [] }
}

function telegramThreadId(value: string | null | undefined): number | undefined {
  if (!value) {
    return undefined
  }
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : undefined
}

function messageContext(ctx: Context): {
  chatId: string
  threadId: string
  messageId: string
} | null {
  const message = ctx.callbackQuery?.message
  if (!message) {
    return null
  }

  return {
    chatId: String(message.chat.id),
    threadId: message.message_thread_id !== undefined ? String(message.message_thread_id) : '',
    messageId: String(message.message_id)
  }
}

export function createPurchaseTopicNoticeService(input: {
  bot: Bot
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    | 'findHouseholdTopicByTelegramContext'
    | 'getHouseholdChatByHouseholdId'
    | 'getHouseholdTopicBinding'
    | 'getHouseholdMember'
    | 'listHouseholdMembers'
    | 'getHouseholdBillingSettings'
  >
  financeRepositoryForHousehold: (householdId: string) => FinanceRepository
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  logger?: Logger
}): PurchaseTopicNoticeService {
  async function localeForHousehold(householdId: string): Promise<BotLocale> {
    const household = await input.householdConfigurationRepository
      .getHouseholdChatByHouseholdId(householdId)
      .catch(() => null)
    return asBotLocale(household?.defaultLocale ?? 'en')
  }

  /** The bill the card names: an admin's choice, else the one fixed at confirmation. */
  async function billingPeriodForCard(
    householdId: string,
    purchase: FinanceParsedPurchaseRecord
  ): Promise<string | null> {
    const stored = purchase.billingPeriodOverride ?? purchase.billingPeriod
    if (stored) return stored
    const settings = await input.householdConfigurationRepository
      .getHouseholdBillingSettings(householdId)
      .catch(() => null)
    return settings
      ? purchaseBillingPeriod({
          recordedAt: purchase.recordedAt,
          timezone: settings.timezone,
          closeDay: settings.utilitiesReminderDay
        }).toString()
      : null
  }

  async function renderForPurchase(
    householdId: string,
    purchaseId: string
  ): Promise<RenderedPurchaseTopicNotice | null> {
    const repository = input.financeRepositoryForHousehold(householdId)
    const purchase = repository.ensureEqualPurchaseParticipants
      ? await repository.ensureEqualPurchaseParticipants(purchaseId)
      : await repository.getParsedPurchase?.(purchaseId)
    if (!purchase) {
      return null
    }

    const [locale, members, billingPeriod] = await Promise.all([
      localeForHousehold(householdId),
      input.householdConfigurationRepository.listHouseholdMembers(householdId),
      billingPeriodForCard(householdId, purchase)
    ])
    return renderPurchaseTopicNotice({ locale, purchase, members, billingPeriod })
  }

  async function recordFailedMapping(inputValue: {
    householdId: string
    purchaseId: string
    mapping?: {
      telegramChatId: string
      telegramThreadId: string
      telegramMessageId: string
    } | null
    error: unknown
  }) {
    if (!inputValue.mapping) {
      return
    }
    const repository = input.financeRepositoryForHousehold(inputValue.householdId)
    if (!repository.upsertPurchaseTopicMessage) {
      return
    }
    await repository
      .upsertPurchaseTopicMessage({
        purchaseMessageId: inputValue.purchaseId,
        telegramChatId: inputValue.mapping.telegramChatId,
        telegramThreadId: inputValue.mapping.telegramThreadId,
        telegramMessageId: inputValue.mapping.telegramMessageId,
        status: 'failed',
        lastError:
          inputValue.error instanceof Error ? inputValue.error.message : String(inputValue.error)
      })
      .catch(() => undefined)
  }

  async function syncExisting(inputValue: {
    householdId: string
    purchaseId: string
    mapping: {
      telegramChatId: string
      telegramThreadId: string
      telegramMessageId: string
    }
  }): Promise<boolean> {
    const rendered = await renderForPurchase(inputValue.householdId, inputValue.purchaseId)
    if (!rendered) {
      return false
    }

    try {
      await input.bot.api.editMessageText(
        inputValue.mapping.telegramChatId,
        Number(inputValue.mapping.telegramMessageId),
        rendered.text,
        {
          parse_mode: rendered.parseMode,
          ...(rendered.replyMarkup ? { reply_markup: rendered.replyMarkup } : {})
        }
      )
      const repository = input.financeRepositoryForHousehold(inputValue.householdId)
      await repository.upsertPurchaseTopicMessage?.({
        purchaseMessageId: inputValue.purchaseId,
        telegramChatId: inputValue.mapping.telegramChatId,
        telegramThreadId: inputValue.mapping.telegramThreadId,
        telegramMessageId: inputValue.mapping.telegramMessageId,
        status: 'sent',
        lastError: null
      })
      return true
    } catch (error) {
      input.logger?.warn(
        {
          event: 'purchase_topic_notice.edit_failed',
          householdId: inputValue.householdId,
          purchaseId: inputValue.purchaseId,
          error: error instanceof Error ? error.message : String(error)
        },
        'Failed to edit purchase topic notice'
      )
      await recordFailedMapping({ ...inputValue, error })
      return false
    }
  }

  const service: PurchaseTopicNoticeService = {
    async publishPurchase({ householdId, purchaseId }) {
      const rendered = await renderForPurchase(householdId, purchaseId).catch((error) => {
        input.logger?.warn(
          {
            event: 'purchase_topic_notice.render_failed',
            householdId,
            purchaseId,
            error: error instanceof Error ? error.message : String(error)
          },
          'Failed to render purchase topic notice'
        )
        return null
      })
      if (!rendered) {
        return
      }

      const [chat, topic] = await Promise.all([
        input.householdConfigurationRepository.getHouseholdChatByHouseholdId(householdId),
        input.householdConfigurationRepository.getHouseholdTopicBinding(householdId, 'purchase')
      ]).catch(() => [null, null] as const)
      if (!chat || !topic) {
        return
      }

      try {
        const threadId = telegramThreadId(topic.telegramThreadId)
        const message = await input.bot.api.sendMessage(chat.telegramChatId, rendered.text, {
          parse_mode: rendered.parseMode,
          ...(threadId !== undefined
            ? {
                message_thread_id: threadId
              }
            : {}),
          ...(rendered.replyMarkup ? { reply_markup: rendered.replyMarkup } : {})
        })
        await input.financeRepositoryForHousehold(householdId).upsertPurchaseTopicMessage?.({
          purchaseMessageId: purchaseId,
          telegramChatId: chat.telegramChatId,
          telegramThreadId: topic.telegramThreadId,
          telegramMessageId: String(message.message_id),
          status: 'sent',
          lastError: null
        })
      } catch (error) {
        input.logger?.warn(
          {
            event: 'purchase_topic_notice.send_failed',
            householdId,
            purchaseId,
            error: error instanceof Error ? error.message : String(error)
          },
          'Failed to send purchase topic notice'
        )
      }
    },

    async syncPurchase({ householdId, purchaseId }) {
      const repository = input.financeRepositoryForHousehold(householdId)
      const mapping = repository.getPurchaseTopicMessage
        ? await repository.getPurchaseTopicMessage(purchaseId).catch(() => null)
        : null
      if (!mapping) {
        return
      }

      await syncExisting({
        householdId,
        purchaseId,
        mapping
      })
    },

    async markPurchaseDeleted({ householdId, purchaseId }) {
      const repository = input.financeRepositoryForHousehold(householdId)
      const mapping = repository.getPurchaseTopicMessage
        ? await repository.getPurchaseTopicMessage(purchaseId).catch(() => null)
        : null
      if (!mapping) {
        return
      }

      const locale = await localeForHousehold(householdId)
      try {
        await input.bot.api.editMessageText(
          mapping.telegramChatId,
          Number(mapping.telegramMessageId),
          renderDeletedPurchaseTopicNotice(locale),
          { parse_mode: 'HTML', reply_markup: emptyInlineKeyboard() }
        )
        await repository.upsertPurchaseTopicMessage?.({
          purchaseMessageId: purchaseId,
          telegramChatId: mapping.telegramChatId,
          telegramThreadId: mapping.telegramThreadId,
          telegramMessageId: mapping.telegramMessageId,
          status: 'deleted',
          lastError: null
        })
      } catch (error) {
        input.logger?.warn(
          {
            event: 'purchase_topic_notice.delete_edit_failed',
            householdId,
            purchaseId,
            error: error instanceof Error ? error.message : String(error)
          },
          'Failed to mark purchase topic notice deleted'
        )
        await recordFailedMapping({ householdId, purchaseId, mapping, error })
      }
    },

    async replaceExistingPurchaseMessage(inputValue) {
      return syncExisting({
        householdId: inputValue.householdId,
        purchaseId: inputValue.purchaseId,
        mapping: {
          telegramChatId: inputValue.telegramChatId,
          telegramThreadId: inputValue.telegramThreadId,
          telegramMessageId: inputValue.telegramMessageId
        }
      })
    }
  }

  input.bot.callbackQuery(
    new RegExp(`^${PURCHASE_NOTICE_SELF_CALLBACK_PREFIX}(in|out):([0-9a-f-]{36})$`),
    async (ctx) => {
      const included = ctx.match[1] === 'in'
      const purchaseId = ctx.match[2]!
      const actorTelegramUserId = ctx.from?.id?.toString()
      const context = messageContext(ctx)
      if (!actorTelegramUserId || !context) {
        await ctx.answerCallbackQuery()
        return
      }

      const binding =
        await input.householdConfigurationRepository.findHouseholdTopicByTelegramContext({
          telegramChatId: context.chatId,
          telegramThreadId: context.threadId
        })
      if (!binding || binding.role !== 'purchase') {
        await ctx.answerCallbackQuery()
        return
      }

      const locale = await localeForHousehold(binding.householdId)
      const t = getBotTranslations(locale).purchase
      const financeService = input.financeServiceForHousehold(binding.householdId)
      const result = financeService.setPurchaseParticipation
        ? await financeService.setPurchaseParticipation({
            purchaseId,
            actorTelegramUserId,
            included
          })
        : null

      if (!result || (result.status !== 'updated' && result.status !== 'unchanged')) {
        const status = result?.status ?? 'forbidden'
        await ctx.answerCallbackQuery({
          text:
            status === 'forbidden'
              ? t.participantChangeForbidden
              : status === 'at_least_one_required'
                ? t.atLeastOneParticipant
                : status === 'not_participant'
                  ? t.notInThisPurchase
                  : t.proposalUnavailable,
          show_alert: true
        })
        return
      }
      if (result.status === 'unchanged') {
        await ctx.answerCallbackQuery({ text: included ? t.alreadyInSplit : t.alreadyOutOfSplit })
        return
      }

      await ctx.answerCallbackQuery({ text: included ? t.joinedSplitToast : t.leftSplitToast })

      const repository = input.financeRepositoryForHousehold(binding.householdId)
      const mapping = repository.getPurchaseTopicMessage
        ? await repository.getPurchaseTopicMessage(result.purchase.id)
        : null
      if (
        !mapping ||
        mapping.telegramChatId !== context.chatId ||
        mapping.telegramThreadId !== context.threadId ||
        mapping.telegramMessageId !== context.messageId
      ) {
        input.logger?.warn(
          {
            event: 'purchase_topic_notice.callback_mismatch',
            householdId: binding.householdId,
            purchaseId: result.purchase.id,
            callbackContext: context,
            mapping
          },
          'Purchase participation changed from a message that is not its card'
        )
        return
      }

      const [members, billingPeriod] = await Promise.all([
        input.householdConfigurationRepository.listHouseholdMembers(binding.householdId),
        billingPeriodForCard(binding.householdId, result.purchase)
      ])
      const rendered = renderPurchaseTopicNotice({
        locale,
        purchase: result.purchase,
        members,
        billingPeriod
      })
      await ctx
        .editMessageText(rendered.text, {
          parse_mode: rendered.parseMode,
          reply_markup: rendered.replyMarkup ?? emptyInlineKeyboard()
        })
        .catch((error: unknown) => {
          input.logger?.warn(
            { event: 'purchase_topic_notice.refresh_failed', purchaseId, error },
            'Could not redraw the purchase card'
          )
        })
    }
  )

  input.bot.callbackQuery(new RegExp(`^${LEGACY_PARTICIPANT_CALLBACK_PREFIX}`), async (ctx) => {
    const context = messageContext(ctx)
    const binding = context
      ? await input.householdConfigurationRepository.findHouseholdTopicByTelegramContext({
          telegramChatId: context.chatId,
          telegramThreadId: context.threadId
        })
      : null
    const locale = binding ? await localeForHousehold(binding.householdId) : 'en'
    await ctx.answerCallbackQuery({
      text: getBotTranslations(locale).purchase.outdatedParticipantButton,
      show_alert: true
    })
  })

  return service
}

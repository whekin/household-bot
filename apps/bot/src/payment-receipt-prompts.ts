import type { FinanceCommandService, FinanceDashboard } from '@household/application'
import { formatMoneyDisplay } from '@household/domain'
import type { Logger } from '@household/observability'
import type { FinancePaymentKind, HouseholdConfigurationRepository } from '@household/ports'
import type { Bot, Context } from 'grammy'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { resolveReplyLocale } from './bot-locale'
import { escapeHtml } from './html'
import type { BotLocale } from './i18n'
import { paymentCardCopy } from './i18n/payment-cards'
import { paidCallback } from './payment-reminder-content'
import { explicitReplyTarget } from './topic-ingestion/topic-message-primitives'

// A caption that is only an amount ("116.21", "116 лари") says nothing a receipt does not.
const AMOUNT_ONLY_CAPTION = /^[\d\s.,]*(?:₾|gel|lari|лари|лар|usd|\$)?\.?$/iu
const MAX_PARTS = 4
const MEDIA_GROUP_TTL_MS = 60_000

export interface OpenPaymentPart {
  kind: FinancePaymentKind
  period: string
  revision?: string
  remainingMinor: bigint
}

/**
 * What the member still has to pay, oldest first: every overdue month, plus this
 * month's utilities once the plan is out and this month's rent once rent is due.
 */
export function openPaymentParts(dashboard: FinanceDashboard, memberId: string): OpenPaymentPart[] {
  const parts: OpenPaymentPart[] = []
  for (const summary of dashboard.paymentPeriods ?? []) {
    for (const kind of summary.kinds) {
      if (
        dashboard.purchaseReview?.billingPeriod === summary.period &&
        dashboard.purchaseReview.kind === kind.kind
      )
        continue
      if (summary.isCurrentPeriod) {
        if (kind.kind === 'utilities' && !dashboard.utilityBillingPlan) continue
        if (kind.kind === 'rent' && dashboard.billingStage !== 'rent') continue
      }
      const member = kind.unresolvedMembers.find((item) => item.memberId === memberId)
      if (member && member.remaining.amountMinor > 0n) {
        parts.push({
          kind: kind.kind,
          period: summary.period,
          ...(kind.revision ? { revision: kind.revision } : {}),
          remainingMinor: member.suggestedAmount.amountMinor
        })
      }
    }
  }
  return parts.sort((left, right) => left.period.localeCompare(right.period)).slice(0, MAX_PARTS)
}

export function buildPaymentReceiptPrompt(input: {
  locale: BotLocale
  memberId: string
  displayName: string
  currency: FinanceDashboard['currency']
  parts: readonly OpenPaymentPart[]
}): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const copy = paymentCardCopy[input.locale]
  return {
    text: escapeHtml(copy.receiptPrompt(input.displayName)),
    replyMarkup: {
      inline_keyboard: input.parts.map((part) => [
        {
          text: copy.receiptPartButton(
            part.kind,
            part.period,
            formatMoneyDisplay(part.remainingMinor, input.currency, input.locale)
          ),
          // The sender is in the button: a receipt is paid by whoever sent it, so
          // pressing records it for them, never for the person who pressed.
          callback_data: paidCallback(part.kind, part.period, part.revision, input.memberId)
        }
      ])
    }
  }
}

function receiptAttachment(ctx: Context): boolean {
  const message = ctx.message
  if (!message) return false
  if (message.photo) return true
  const mime = message.document?.mime_type ?? ''
  return mime.startsWith('image/') || mime === 'application/pdf'
}

/**
 * A receipt photo in the payments topic is how members say they paid, but the bot
 * cannot read it and stayed silent, so payments went unrecorded. Now a receipt from
 * someone who still owes something gets the paid buttons for what they owe; from
 * anyone else it is left alone.
 */
export function registerPaymentReceiptPrompts(options: {
  bot: Bot
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    | 'findHouseholdTopicByTelegramContext'
    | 'getTelegramHouseholdChat'
    | 'getHouseholdMember'
    | 'listHouseholdMembersByTelegramUserId'
  >
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  logger?: Logger
}): void {
  const answeredMediaGroups = new Map<string, number>()

  options.bot.on(['message:photo', 'message:document'], async (ctx, next) => {
    const message = ctx.message
    const threadId = message.message_thread_id
    const replyTo = explicitReplyTarget(message)
    const caption = message.caption?.trim() ?? ''
    if (
      (ctx.chat.type !== 'group' && ctx.chat.type !== 'supergroup') ||
      threadId === undefined ||
      !ctx.from ||
      ctx.from.is_bot ||
      !receiptAttachment(ctx) ||
      !AMOUNT_ONLY_CAPTION.test(caption) ||
      // Replies to the bot already have their own flows (cards, proposals, questions).
      replyTo?.from?.id === ctx.me.id
    ) {
      await next()
      return
    }

    const topic =
      await options.householdConfigurationRepository.findHouseholdTopicByTelegramContext({
        telegramChatId: ctx.chat.id.toString(),
        telegramThreadId: threadId.toString()
      })
    if (topic?.role !== 'payments') {
      await next()
      return
    }

    // An album is one receipt story: answer its first photo only.
    const now = Date.now()
    for (const [id, at] of answeredMediaGroups) {
      if (now - at > MEDIA_GROUP_TTL_MS) answeredMediaGroups.delete(id)
    }
    if (message.media_group_id) {
      if (answeredMediaGroups.has(message.media_group_id)) return
      answeredMediaGroups.set(message.media_group_id, now)
    }

    try {
      const service = options.financeServiceForHousehold(topic.householdId)
      const member = await service.getMemberByTelegramUserId(ctx.from.id.toString())
      if (!member) {
        await next()
        return
      }
      const dashboard = await service.generateDashboard()
      const parts = dashboard ? openPaymentParts(dashboard, member.id) : []
      options.logger?.info(
        {
          event: 'payment_receipt.received',
          householdId: topic.householdId,
          memberId: member.id,
          messageId: message.message_id,
          openParts: parts.map((part) => `${part.kind}:${part.period}`)
        },
        'Receipt photo in the payments topic'
      )
      // Nothing to pay: the photo is none of this flow's business.
      if (!dashboard || parts.length === 0) {
        await next()
        return
      }

      const locale = await resolveReplyLocale({
        ctx,
        repository: options.householdConfigurationRepository,
        householdId: topic.householdId
      })
      const prompt = buildPaymentReceiptPrompt({
        locale,
        memberId: member.id,
        displayName: member.displayName,
        currency: dashboard.currency,
        parts
      })
      await ctx.reply(prompt.text, {
        parse_mode: 'HTML',
        message_thread_id: threadId,
        reply_parameters: { message_id: message.message_id },
        reply_markup: prompt.replyMarkup
      })
    } catch (error) {
      options.logger?.error(
        {
          event: 'payment_receipt.prompt_failed',
          householdId: topic.householdId,
          messageId: message.message_id,
          error
        },
        'Could not answer a receipt photo in the payments topic'
      )
    }
  })
}

import type { PurchaseReviewSummary } from '@household/application'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { escapeHtml } from './html'
import type { BotLocale } from './i18n'
import { purchaseReviewCopy } from './i18n/purchase-review'
import { buildMiniAppDirectLink } from './telegram-deep-links'

export interface PurchaseReviewMessage {
  text: string
  replyMarkup?: InlineKeyboardMarkup
}

/** Straight to the review of this bill, from the group or a private chat. */
function reviewButton(
  botUsername: string | undefined,
  period: string,
  label: string
): { replyMarkup?: InlineKeyboardMarkup } {
  const url = buildMiniAppDirectLink(botUsername, `review_${period}`)
  return url ? { replyMarkup: { inline_keyboard: [[{ text: label, url }]] } } : {}
}

/** Whether a member has nothing left to do or to settle on this bill. */
export const reviewDone = (member: PurchaseReviewSummary['members'][number]) =>
  member.toReview === 0 && !member.signOffOwed && member.objections === 0

/** The one live card of a bill's review: who is done, and nothing about anyone's money. */
export function buildReviewCard(input: {
  locale: BotLocale
  summary: Pick<PurchaseReviewSummary, 'billingPeriod' | 'members' | 'broken'>
  nameOf: (memberId: string) => string
  botUsername?: string | undefined
}): PurchaseReviewMessage {
  const copy = purchaseReviewCopy[input.locale]
  const { billingPeriod, members, broken } = input.summary
  if (broken)
    return {
      text: [copy.cardTitle(billingPeriod), copy.cardBroken].join('\n'),
      ...reviewButton(input.botUsername, billingPeriod, copy.openButton)
    }
  return {
    text: [
      copy.cardTitle(billingPeriod),
      copy.cardIntro,
      '',
      ...members.map(
        (member) =>
          `${reviewDone(member) ? '✅' : '⏳'} ${escapeHtml(input.nameOf(member.memberId))}`
      ),
      '',
      copy.cardProgress(members.filter(reviewDone).length, members.length),
      ...(members.some((member) => member.objections > 0) ? [copy.cardObjection] : [])
    ].join('\n'),
    ...reviewButton(input.botUsername, billingPeriod, copy.button)
  }
}

/** The card once the bill stopped waiting; `billComing` while it still has to be posted. */
export function buildFinishedReviewCard(input: {
  locale: BotLocale
  period: string
  billComing: boolean
}): PurchaseReviewMessage {
  const copy = purchaseReviewCopy[input.locale]
  return {
    text: [copy.cardDone(input.period), ...(input.billComing ? [copy.cardBillSoon] : [])].join('\n')
  }
}

/** What a member is asked for in private; null when the bill does not wait for them. */
export function buildReviewNudge(input: {
  locale: BotLocale
  summary: PurchaseReviewSummary
  botUsername?: string | undefined
}): PurchaseReviewMessage | null {
  const copy = purchaseReviewCopy[input.locale]
  const { billingPeriod, toReview, canSignOff, objectionsToMine, broken } = input.summary
  const text = broken
    ? broken.canFix
      ? copy.nudgeBroken(billingPeriod, escapeHtml(broken.title ?? copy.untitled))
      : null
    : toReview > 0
      ? copy.nudgeReview(billingPeriod, toReview)
      : objectionsToMine > 0
        ? copy.nudgeObjection(billingPeriod)
        : canSignOff
          ? copy.nudgeApprove(billingPeriod)
          : null
  return text ? { text, ...reviewButton(input.botUsername, billingPeriod, copy.openButton) } : null
}

export function buildObjectionNotice(input: {
  locale: BotLocale
  period: string
  name: string
  title: string | null
  note: string | null
  botUsername?: string | undefined
}): PurchaseReviewMessage {
  const copy = purchaseReviewCopy[input.locale]
  return {
    text: copy.objection(
      escapeHtml(input.name),
      escapeHtml(input.title ?? copy.untitled),
      input.note ? escapeHtml(input.note) : null
    ),
    ...reviewButton(input.botUsername, input.period, copy.openButton)
  }
}

/** For a member the bot cannot write to: said once, where they will see it. */
export function buildUnreachableNotice(input: {
  locale: BotLocale
  period: string
  member: { displayName: string; telegramUserId: string }
  botUsername?: string | undefined
}): PurchaseReviewMessage {
  const copy = purchaseReviewCopy[input.locale]
  const mention = `<a href="tg://user?id=${encodeURIComponent(input.member.telegramUserId)}">${escapeHtml(input.member.displayName)}</a>`
  return {
    text: copy.unreachable(mention, input.period),
    ...reviewButton(input.botUsername, input.period, copy.button)
  }
}

export function buildStuckNotice(input: {
  locale: BotLocale
  period: string
  names: readonly string[]
  botUsername?: string | undefined
}): PurchaseReviewMessage {
  const copy = purchaseReviewCopy[input.locale]
  return {
    text: copy.stuck(input.period, input.names.map(escapeHtml).join(', ')),
    ...reviewButton(input.botUsername, input.period, copy.openButton)
  }
}

/** Shown wherever the held bill would have been: why there is no sum, and the way on. */
export function buildHeldBillNotice(input: {
  locale: BotLocale
  period: string
  kind: 'utilities' | 'rent'
  botUsername?: string | undefined
}): PurchaseReviewMessage {
  const copy = purchaseReviewCopy[input.locale]
  return {
    text: copy.held(input.period, input.kind),
    ...reviewButton(input.botUsername, input.period, copy.button)
  }
}

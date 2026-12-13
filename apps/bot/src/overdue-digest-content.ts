import { billingPeriodLockDate, type FinanceDashboard } from '@household/application'
import {
  BillingPeriod,
  formatDayDisplay,
  formatMoneyDisplay,
  formatMonthDisplay,
  Money,
  Temporal
} from '@household/domain'
import type { FinancePaymentKind } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { formatAmountBreakdown } from './amount-breakdown'
import { buildBillImageView } from './bill-image-content'
import { escapeHtml } from './html'
import { billImageCopy } from './i18n/bill-image'
import type { BotLocale } from './i18n'
import { overdueDigestCopy } from './i18n/overdue-digest'
import { paidCallback } from './payment-reminder-content'

// Telegram's caption limit is 1024; the rest is room for the "✅ Recorded." line the
// paid button appends once every part is settled.
export const CAPTION_BUDGET = 1000
export const MAX_BUTTONS = 8
const MAX_IMAGE_MEMBERS = 8
const MAX_IMAGE_CHIPS = 6
const BUTTON_NAME_MAX = 14
// Longer, and a chip wraps out of its pill in the picture.
const CHIP_BILLS_MAX = 28

export interface OverduePart {
  memberId: string
  displayName: string
  kind: FinancePaymentKind
  period: string
  revision?: string
  /** What the paid button records: `suggestedAmount`, net of partial payments. */
  amount: Money
  /**
   * The utility bills this member still pays this month ("Газ", "Свет"), from the
   * month's plan. Empty for rent, and for months the plan no longer shows.
   */
  bills: readonly string[]
}

export interface OverdueDigestMember {
  memberId: string
  displayName: string
  parts: readonly OverduePart[]
  /** One per currency: past months keep the currency they were billed in. */
  totals: readonly Money[]
}

/** How a member's amount for the open utilities bill came about, as /bill shows it. */
export interface UtilityBreakdown {
  period: string
  currency: Money['currency']
  shareMinor: bigint
  purchasesMinor: bigint
  ownContributionMinor: bigint
  carryMinor: bigint
  roundingMinor: bigint
  amountMinor: bigint
}

export interface OverdueDigest {
  localDate: string
  parts: readonly OverduePart[]
  members: readonly OverdueDigestMember[]
  totals: readonly Money[]
  /** By member id; only where the columns add up to the amount. */
  utilityBreakdowns: ReadonlyMap<string, UtilityBreakdown>
}

export interface OverdueDigestImageView {
  title: string
  dateLabel: string
  totalLabel: string
  total: string
  members: readonly {
    name: string
    total: string
    chips: readonly { kind: FinancePaymentKind; label: string; amount: string }[]
    moreChips: number
    /** "Коммуналка: доля … · покупки … · перенос …", so a changed amount explains itself. */
    detail: string | null
  }[]
  moreMembers: number
  /** Said under the rows when an amount above was rounded to whole lari. */
  note?: string | null
}

export interface OverdueDigestMessage {
  /** Everything in words, for when the picture could not be drawn. */
  caption: string
  /** Under the picture, which already lists who owes what. */
  photoCaption: string
  replyMarkup: InlineKeyboardMarkup
  imageView: OverdueDigestImageView
}

const KIND_ORDER: Record<FinancePaymentKind, number> = { rent: 0, utilities: 1 }

/**
 * Every part some member still owes after its due date has passed, oldest first.
 * The due day itself is not overdue, matching how the dashboard flags months.
 */
export function selectOverdueParts(
  dashboard: FinanceDashboard,
  today: Temporal.PlainDate
): OverduePart[] {
  const parts: OverduePart[] = []
  const bills = planBillsByMember(dashboard)
  for (const summary of dashboard.paymentPeriods ?? []) {
    for (const kindSummary of summary.kinds) {
      if (
        dashboard.purchaseReview?.billingPeriod === summary.period &&
        dashboard.purchaseReview.kind === kindSummary.kind
      )
        continue
      if (
        summary.isCurrentPeriod &&
        kindSummary.kind === 'utilities' &&
        !dashboard.utilityBillingPlan
      ) {
        continue
      }
      const dueDate = billingPeriodLockDate(
        BillingPeriod.fromString(summary.period),
        kindSummary.kind === 'rent' ? dashboard.rentDueDay : dashboard.utilitiesDueDay
      )
      if (Temporal.PlainDate.compare(today, dueDate) <= 0) {
        continue
      }
      for (const member of kindSummary.unresolvedMembers) {
        if (member.effectivelySettled || member.suggestedAmount.amountMinor <= 0n) {
          continue
        }
        parts.push({
          memberId: member.memberId,
          displayName: member.displayName,
          kind: kindSummary.kind,
          period: summary.period,
          ...(kindSummary.revision ? { revision: kindSummary.revision } : {}),
          amount: member.suggestedAmount,
          bills:
            kindSummary.kind === 'utilities' && summary.isCurrentPeriod
              ? (bills.get(member.memberId) ?? [])
              : []
        })
      }
    }
  }
  return parts.sort(
    (left, right) =>
      left.period.localeCompare(right.period) ||
      KIND_ORDER[left.kind] - KIND_ORDER[right.kind] ||
      left.displayName.localeCompare(right.displayName) ||
      left.memberId.localeCompare(right.memberId)
  )
}

/** The month's plan routes whole bills to members: which ones each still has to pay. */
function planBillsByMember(dashboard: FinanceDashboard): Map<string, string[]> {
  const bills = new Map<string, string[]>()
  for (const category of dashboard.utilityBillingPlan?.categories ?? []) {
    if (category.remainingAmount.amountMinor <= 0n) continue
    const names = bills.get(category.assignedMemberId) ?? []
    const name = category.billName.trim()
    if (name && !names.includes(name)) names.push(name)
    bills.set(category.assignedMemberId, names)
  }
  return bills
}

function sumByCurrency(amounts: readonly Money[]): Money[] {
  const totals = new Map<string, Money>()
  for (const amount of amounts) {
    const current = totals.get(amount.currency)
    totals.set(amount.currency, current ? current.add(amount) : amount)
  }
  return [...totals.values()]
}

function utilityBreakdowns(dashboard: FinanceDashboard): Map<string, UtilityBreakdown> {
  const breakdowns = new Map<string, UtilityBreakdown>()
  // The numbers do not depend on the locale.
  const view = buildBillImageView({ dashboard, locale: 'en' })
  if (!view) return breakdowns
  for (const member of view.members) {
    if (member.purchasesMinor === null || member.carryMinor === null || member.note !== null) {
      continue
    }
    breakdowns.set(member.memberId, {
      period: dashboard.period,
      currency: dashboard.currency,
      shareMinor: member.shareMinor,
      purchasesMinor: member.purchasesMinor,
      // What is owed holds the member's own contribution, so the equation does too.
      ownContributionMinor: member.ownContributionMinor,
      carryMinor: member.carryMinor,
      roundingMinor: member.roundingMinor,
      amountMinor: member.amountMinor
    })
  }
  return breakdowns
}

export function buildOverdueDigest(
  dashboard: FinanceDashboard,
  today: Temporal.PlainDate
): OverdueDigest {
  const parts = selectOverdueParts(dashboard, today)
  // Parts are sorted oldest first, so first appearance orders members by their oldest debt.
  const byMember = new Map<string, OverduePart[]>()
  for (const part of parts) {
    byMember.set(part.memberId, [...(byMember.get(part.memberId) ?? []), part])
  }
  return {
    localDate: today.toString(),
    utilityBreakdowns: utilityBreakdowns(dashboard),
    parts,
    members: [...byMember.values()].map((memberParts) => ({
      memberId: memberParts[0]!.memberId,
      displayName: memberParts[0]!.displayName,
      parts: memberParts,
      totals: sumByCurrency(memberParts.map((part) => part.amount))
    })),
    totals: sumByCurrency(parts.map((part) => part.amount))
  }
}

function money(amount: Money, locale: BotLocale): string {
  return formatMoneyDisplay(amount.amountMinor, amount.currency, locale)
}

function totalsText(totals: readonly Money[], locale: BotLocale): string {
  return totals.map((total) => money(total, locale)).join(' + ')
}

/** "ноябрь", or "ноябрь 2025" when the month is not in this year. */
function monthLabel(period: string, localDate: string, locale: BotLocale): string {
  const month = formatMonthDisplay(period, locale)
  return period.slice(0, 4) === localDate.slice(0, 4) ? month : `${month} ${period.slice(0, 4)}`
}

/** "Электричество, Вода +2": as many bill names as fit a chip, then how many more. */
function chipBills(bills: readonly string[]): string {
  let shown = bills[0] ?? ''
  let count = 1
  while (count < bills.length && `${shown}, ${bills[count]}`.length <= CHIP_BILLS_MAX) {
    shown = `${shown}, ${bills[count]}`
    count += 1
  }
  return count < bills.length ? `${shown} +${bills.length - count}` : shown
}

function shortName(name: string): string {
  return name.length > BUTTON_NAME_MAX ? `${name.slice(0, BUTTON_NAME_MAX - 1)}…` : name
}

// No emoji font ships with the image, so pictographs would render as boxes there.
function imageSafeName(name: string): string {
  const cleaned = name.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '').trim()
  return cleaned || name
}

function breakdownDetail(
  member: OverdueDigestMember,
  breakdown: UtilityBreakdown | undefined,
  locale: BotLocale
): string | null {
  if (!breakdown) return null
  const part = member.parts.find(
    (entry) => entry.kind === 'utilities' && entry.period === breakdown.period
  )
  if (!part || part.amount.currency !== breakdown.currency) return null
  return formatAmountBreakdown({
    locale,
    currency: breakdown.currency,
    shareMinor: breakdown.shareMinor,
    purchasesMinor: breakdown.purchasesMinor,
    ownContributionMinor: breakdown.ownContributionMinor,
    carryMinor: breakdown.carryMinor,
    roundingMinor: breakdown.roundingMinor,
    paidMinor: breakdown.amountMinor - part.amount.amountMinor,
    named: member.parts.length > 1
  })
}

export function buildOverdueDigestMessage(
  digest: OverdueDigest,
  locale: BotLocale
): OverdueDigestMessage {
  const t = overdueDigestCopy[locale]
  const label = (part: OverduePart) =>
    t.partLabel(part.kind, monthLabel(part.period, digest.localDate, locale), part.bills)
  const date = formatDayDisplay(digest.localDate, locale)

  const fullBlock = (member: OverdueDigestMember): string => {
    if (member.parts.length === 1) {
      const part = member.parts[0]!
      return escapeHtml(
        t.memberSinglePart(member.displayName, label(part), money(part.amount, locale))
      )
    }
    return [
      escapeHtml(t.memberWithParts(member.displayName, totalsText(member.totals, locale))),
      ...member.parts.map((part) => escapeHtml(t.partLine(label(part), money(part.amount, locale))))
    ].join('\n')
  }
  const collapsedLine = (member: OverdueDigestMember): string =>
    escapeHtml(
      t.memberCollapsed(member.displayName, totalsText(member.totals, locale), member.parts.length)
    )

  const omittedButtons = Math.max(0, digest.parts.length - MAX_BUTTONS)
  const head = `<b>${escapeHtml(t.captionTitle(date))}</b>`
  const tail = [
    escapeHtml(t.total(totalsText(digest.totals, locale))),
    escapeHtml(t.hint),
    ...(omittedButtons > 0 ? [escapeHtml(t.moreButtons(omittedButtons))] : [])
  ].join('\n')
  const compose = (body: string) => `${head}\n\n${body}\n\n${tail}`
  const photoCaption = `${head}\n\n${tail}`

  // Full blocks, then one line per member, then as many members as still fit.
  let caption = compose(digest.members.map(fullBlock).join('\n\n'))
  if (caption.length > CAPTION_BUDGET) {
    caption = compose(digest.members.map(collapsedLine).join('\n'))
  }
  if (caption.length > CAPTION_BUDGET) {
    const lines = digest.members.map(collapsedLine)
    let kept = lines.length
    while (kept > 0) {
      const rest = digest.members.length - kept
      const body = [...lines.slice(0, kept), ...(rest > 0 ? [escapeHtml(t.moreMembers(rest))] : [])]
      caption = compose(body.join('\n'))
      if (caption.length <= CAPTION_BUDGET) break
      kept -= 1
    }
  }

  const replyMarkup: InlineKeyboardMarkup = {
    inline_keyboard: digest.parts.slice(0, MAX_BUTTONS).map((part) => [
      {
        text: t.button(
          shortName(part.displayName),
          money(part.amount, locale),
          digest.parts.filter((other) => other.memberId === part.memberId).length > 1
            ? label(part)
            : null
        ),
        callback_data: paidCallback(part.kind, part.period, part.revision, part.memberId)
      }
    ])
  }

  const imageView: OverdueDigestImageView = {
    title: t.imageTitle,
    dateLabel: t.imageDate(date),
    totalLabel: t.imageTotal,
    total: totalsText(digest.totals, locale),
    members: digest.members.slice(0, MAX_IMAGE_MEMBERS).map((member) => ({
      name: imageSafeName(member.displayName),
      total: totalsText(member.totals, locale),
      chips: member.parts.slice(0, MAX_IMAGE_CHIPS).map((part) => ({
        kind: part.kind,
        label: `${part.bills.length > 0 ? chipBills(part.bills) : t.imageKind(part.kind)} · ${monthLabel(part.period, digest.localDate, locale)}`,
        amount: money(part.amount, locale)
      })),
      moreChips: Math.max(0, member.parts.length - MAX_IMAGE_CHIPS),
      detail: breakdownDetail(member, digest.utilityBreakdowns.get(member.memberId), locale)
    })),
    moreMembers: Math.max(0, digest.members.length - MAX_IMAGE_MEMBERS),
    note: digest.members
      .slice(0, MAX_IMAGE_MEMBERS)
      .some((member) => (digest.utilityBreakdowns.get(member.memberId)?.roundingMinor ?? 0n) !== 0n)
      ? billImageCopy[locale].roundingNote
      : null
  }

  return { caption, photoCaption, replyMarkup, imageView }
}

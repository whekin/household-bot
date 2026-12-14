import type { FinanceDashboard, FinanceDashboardPaymentKindSummary } from '@household/application'
import { formatDayDisplay, formatMoneyDisplay, formatMonthDisplay, Money } from '@household/domain'
import type { FinancePaymentKind } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { contributionTreats, ownContributionsByMember } from './bill-image-content'
import { escapeHtml } from './html'
import { getBotTranslations, type BotLocale } from './i18n'
import { financeViewCopy } from './i18n/finance-views'
import { paymentCardCopy } from './i18n/payment-cards'
import { planIncludesPurchases, purchaseBalanceLine } from './purchase-balance-line'
import { buildHeldBillNotice } from './purchase-review-content'
import { buildUtilitiesReminderReplyMarkup } from './reminder-topic-utilities'
import { buildMiniAppDirectLink } from './telegram-deep-links'

export type PaymentReminderKind = FinancePaymentKind
export type PaymentReminderViewMode = 'compact' | 'details'
export type PaymentReminderDispatchKind = 'utilities' | 'rent_warning' | 'rent_due'

export const PAYMENT_REMINDER_PAID_CALLBACK_PREFIX = 'pr:p:'
// A UUID without dashes leaves eight bytes for the revision even on a utilities
// receipt (Telegram callback data is limited to 64 bytes).
export function paidCallback(
  kind: PaymentReminderKind,
  period: string,
  revision: string | undefined,
  memberId?: string
) {
  const payer = memberId ? ':' + (revision ? memberId.replaceAll('-', '') : memberId) : ''
  return `${PAYMENT_REMINDER_PAID_CALLBACK_PREFIX}${kind}:${period}${payer}${revision ? ':' + revision : ''}`
}

export const PAYMENT_REMINDER_DETAILS_CALLBACK_PREFIX = 'pr:d:'

export interface PaymentReminderMessageContent {
  text: string
  parseMode: 'HTML'
  replyMarkup?: InlineKeyboardMarkup
}

export interface PaymentReminderContentInput {
  locale: BotLocale
  kind: PaymentReminderKind
  dispatchKind: PaymentReminderDispatchKind
  period: string
  dashboard: FinanceDashboard
  viewMode: PaymentReminderViewMode
  botUsername?: string
  miniAppUrl?: string
  /**
   * The /bill photo draws the purchase arithmetic, so its caption leaves it out.
   * `members-only` also drops the per-bill lines when the caption would not fit.
   */
  captionFor?: 'bill-photo' | 'bill-photo-members-only'
}

export type PaymentReminderRenderSurface =
  | 'billing-reminder-prompt'
  | 'payment-instruction'
  | 'scheduled-reminder'

type PaymentReminderRenderInput = PaymentReminderContentInput & {
  surface: PaymentReminderRenderSurface
}

function moneyText(amount: Money, locale: BotLocale): string {
  return formatMoneyDisplay(amount.amountMinor, amount.currency, locale)
}

export function formatBillingMonth(locale: BotLocale, period: string): string {
  return formatMonthDisplay(period, locale)
}

function formatDueDate(locale: BotLocale, dueDate: string): string {
  return formatDayDisplay(dueDate, locale)
}

function paymentKindSummary(
  dashboard: FinanceDashboard,
  period: string,
  kind: PaymentReminderKind
): FinanceDashboardPaymentKindSummary | null {
  return (
    dashboard.paymentPeriods
      ?.find((summary) => summary.period === period)
      ?.kinds.find((summary) => summary.kind === kind) ?? null
  )
}

function rentDestinationLines(dashboard: FinanceDashboard, locale: BotLocale): string[] {
  const copy = paymentCardCopy[locale]
  const destinations =
    dashboard.rentBillingState.paymentDestinations ?? dashboard.rentPaymentDestinations ?? []
  if (destinations.length === 0) {
    return [escapeHtml(getBotTranslations(locale).reminders.noRentDestinations)]
  }

  return destinations.flatMap((destination, index) => {
    const title = [destination.bankName, destination.label]
      .filter((value): value is string => Boolean(value))
      .join(' · ')

    return [
      ...(index > 0 ? [''] : []),
      `🏦 ${escapeHtml(title)}`,
      ...(destination.recipientName ? [escapeHtml(copy.recipient(destination.recipientName))] : []),
      `<code>${escapeHtml(destination.account)}</code>`,
      ...(destination.note ? [escapeHtml(destination.note)] : []),
      ...(destination.link ? [escapeHtml(destination.link)] : [])
    ]
  })
}

function rentMemberAmountLines(dashboard: FinanceDashboard, locale: BotLocale): string[] {
  const rent = paymentKindSummary(dashboard, dashboard.period, 'rent')
  const suggested = new Map(
    rent?.unresolvedMembers.map((row) => [row.memberId, row.suggestedAmount])
  )
  return dashboard.rentBillingState.memberSummaries.map((member) =>
    member.remaining.amountMinor > 0n
      ? `⏳ <b>${escapeHtml(member.displayName)}</b> · ${escapeHtml(moneyText(suggested.get(member.memberId) ?? member.remaining, locale))}`
      : `✅ <s>${escapeHtml(member.displayName)}</s>`
  )
}

// Group utility obligations by member so everyone finds their own block once,
// instead of scanning a flat per-bill list to spot the lines that are theirs.
function utilitiesByMemberLines(input: {
  dashboard: FinanceDashboard
  locale: BotLocale
  period: string
  /** Show how to pay each open bill: the payments-topic card is where people pay from. */
  withPaymentDetails: boolean
  /** The purchase arithmetic is drawn elsewhere (the /bill photo). */
  withPurchaseLines: boolean
  withBillLines: boolean
}): string[] {
  const t = getBotTranslations(input.locale).reminders
  const copy = paymentCardCopy[input.locale]
  const summary = paymentKindSummary(input.dashboard, input.period, 'utilities')
  const plan = input.dashboard.utilityBillingPlan
  const categories = plan?.categories ?? []
  const unresolvedById = new Map(
    (summary?.unresolvedMembers ?? []).map((member) => [member.memberId, member])
  )
  const planSummaryById = new Map(
    (plan?.memberSummaries ?? []).map((member) => [member.memberId, member])
  )
  const purchaseBalanceById = new Map(
    input.dashboard.members.map((member) => [member.memberId, member.purchaseOffset])
  )
  const utilityShareById = new Map(
    input.dashboard.members.map((member) => [member.memberId, member.utilityShare])
  )
  const ownContributionById = ownContributionsByMember(input.dashboard)
  const categoriesByMember = new Map<string, (typeof categories)[number][]>()
  for (const category of categories) {
    categoriesByMember.set(category.assignedMemberId, [
      ...(categoriesByMember.get(category.assignedMemberId) ?? []),
      category
    ])
  }

  // Unresolved members first (in summary order), then any remaining assignees.
  const orderedMemberIds: string[] = []
  const nameById = new Map<string, string>()
  for (const member of summary?.unresolvedMembers ?? []) {
    orderedMemberIds.push(member.memberId)
    nameById.set(member.memberId, member.displayName)
  }
  for (const member of plan?.memberSummaries ?? []) {
    nameById.set(member.memberId, member.displayName)
  }
  for (const category of categories) {
    if (!orderedMemberIds.includes(category.assignedMemberId)) {
      orderedMemberIds.push(category.assignedMemberId)
      nameById.set(category.assignedMemberId, category.assignedDisplayName)
    }
  }
  // A member can owe nothing on the plan and still hold a shared-purchase
  // position — most sharply the one the household owes, since being owed is what
  // empties their plan row. Without this they drop out of the list entirely and
  // their balance is never stated.
  for (const member of input.dashboard.members) {
    const planTarget = planSummaryById.get(member.memberId)?.fairShare.amountMinor
    const shapedByPurchases =
      member.purchaseOffset.amountMinor !== 0n ||
      (planTarget !== undefined && planTarget !== member.utilityShare.amountMinor)
    if (!orderedMemberIds.includes(member.memberId) && shapedByPurchases) {
      orderedMemberIds.push(member.memberId)
      nameById.set(member.memberId, member.displayName)
    }
  }

  if (orderedMemberIds.length === 0) {
    return ['• ' + escapeHtml(t.noUtilityPlan)]
  }

  const lines: string[] = []
  for (const memberId of orderedMemberIds) {
    const memberCategories = categoriesByMember.get(memberId) ?? []
    const unresolved = unresolvedById.get(memberId)
    const displayName = nameById.get(memberId) ?? memberId
    const total =
      unresolved?.suggestedAmount ??
      (memberCategories.length > 0
        ? memberCategories
            .slice(1)
            .reduce(
              (sum, category) => sum.add(category.assignedAmount),
              memberCategories[0]!.assignedAmount
            )
        : (planSummaryById.get(memberId)?.assignedThisCycle ??
          Money.zero(input.dashboard.currency)))
    // `paidAmount` is the whole bill's payments, whoever made them, so on a split
    // bill one member paying their share would tick everyone else's line as well.
    // Count only what this member put toward this bill.
    const isPaidByThisMember = (category: (typeof categories)[number]): boolean =>
      category.remainingAmount.amountMinor <= 0n
    // Their bills are covered by their own money: the amount below their name is
    // what they contributed, not another sum to hand over. Saying so keeps it out
    // of the running total a reader adds up from this list.
    const settledEverythingAssigned =
      !unresolved && memberCategories.length > 0 && memberCategories.every(isPaidByThisMember)

    if (lines.length > 0) {
      lines.push('')
    }
    lines.push(
      settledEverythingAssigned
        ? `✅ <s>${escapeHtml(displayName)}</s>`
        : `${total.amountMinor <= 0n ? '✅' : '⏳'} <b>${escapeHtml(displayName)}</b> · ${escapeHtml(
            total.amountMinor <= 0n ? copy.nothingToPayNow : moneyText(total, input.locale)
          )}`
    )
    // A contribution is part of what the member pays but not of their own bill; the
    // treat itself is told once, above the list.
    const ownContribution = ownContributionById.get(memberId) ?? 0n
    const planSummary = planSummaryById.get(memberId)
    if (ownContribution > 0n && planSummary) {
      const currency = input.dashboard.currency
      const ownBill =
        planSummary.vendorPaid.amountMinor +
        planSummary.assignedThisCycle.amountMinor -
        ownContribution
      lines.push(
        `   ${escapeHtml(
          copy.ownBill(
            moneyText(Money.fromMinor(ownBill > 0n ? ownBill : 0n, currency), input.locale)
          )
        )}`
      )
    }
    for (const category of input.withBillLines ? memberCategories : []) {
      const paidMinor = category.assignedAmount.amountMinor - category.remainingAmount.amountMinor
      const paidByMember = isPaidByThisMember(category)
      const partial =
        !paidByMember && paidMinor > 0n
          ? ` · ${escapeHtml(
              copy.alreadyPaid(
                moneyText(
                  Money.fromMinor(paidMinor, category.assignedAmount.currency),
                  input.locale
                )
              )
            )}`
          : ''
      lines.push(
        `${paidByMember ? '   ✅' : '   •'} ${escapeHtml(category.billName)} · ${escapeHtml(
          moneyText(paidByMember ? category.assignedAmount : category.remainingAmount, input.locale)
        )}${partial ? ` ${copy.left}${partial}` : ''}`
      )
      if (input.withPaymentDetails && !paidByMember) {
        lines.push(...paymentDetailLines(category.paymentDetails, input.locale))
      }
    }
    const purchaseLine = !input.withPurchaseLines
      ? null
      : purchaseBalanceLine({
          locale: input.locale,
          currency: input.dashboard.currency,
          policy: input.dashboard.paymentBalanceAdjustmentPolicy,
          memberSummaries: plan?.memberSummaries ?? null,
          memberId,
          utilityShare: utilityShareById.get(memberId) ?? null,
          liveOffset: purchaseBalanceById.get(memberId) ?? null
        })
    if (purchaseLine) {
      lines.push(`   ${escapeHtml(purchaseLine)}`)
    }
  }

  return lines
}

type UtilityPlanCategory = NonNullable<FinanceDashboard['utilityBillingPlan']>['categories'][number]

function paymentDetailLines(
  details: UtilityPlanCategory['paymentDetails'],
  locale: BotLocale
): string[] {
  if (!details) {
    return []
  }
  const t = financeViewCopy[locale]
  return [
    details.providerName ? t.billProvider(details.providerName) : null,
    details.customerNumber ? t.billCustomerNumber(details.customerNumber) : null,
    details.paymentLink ? t.billLink(details.paymentLink) : null,
    details.note ? t.billNote(details.note) : null
  ].flatMap((line) => (line ? [`     ${escapeHtml(line)}`] : []))
}

/** Bills still open on the plan whose account number can be copied with one tap. */
function utilityAccountCopyButtons(
  dashboard: FinanceDashboard
): InlineKeyboardMarkup['inline_keyboard'][number] {
  const seen = new Set<string>()
  return (dashboard.utilityBillingPlan?.categories ?? []).flatMap((category) => {
    const account = category.paymentDetails?.customerNumber?.trim()
    if (
      !account ||
      account.length > 256 ||
      category.remainingAmount.amountMinor <= 0n ||
      seen.has(account)
    ) {
      return []
    }
    seen.add(account)
    return [{ text: `📋 ${category.billName.slice(0, 40)}`, copy_text: { text: account } }]
  })
}

function isKindFullyPaid(summary: FinanceDashboardPaymentKindSummary | null): boolean {
  return !summary || summary.totalRemaining.amountMinor <= 0n
}

function buildKeyboard(input: PaymentReminderRenderInput): InlineKeyboardMarkup {
  const t = getBotTranslations(input.locale).reminders
  const copy = paymentCardCopy[input.locale]
  const summary = paymentKindSummary(input.dashboard, input.period, input.kind)
  const fullyPaid = isKindFullyPaid(summary)
  const dashboardUrl = buildMiniAppDirectLink(
    input.botUsername,
    fullyPaid ? undefined : `pay_${input.kind}_${input.period}`
  )
  const rows: InlineKeyboardMarkup['inline_keyboard'] = []
  // Short actions share rows two at a time; the paid button leads.
  const actions: InlineKeyboardMarkup['inline_keyboard'][number] = []

  if (!fullyPaid && !input.dashboard.balanceUpdatePending) {
    actions.push({
      text: input.kind === 'utilities' ? t.paidUtilitiesButton : t.paidButton,
      callback_data: paidCallback(input.kind, input.period, summary?.revision)
    })
  }

  if (input.kind === 'rent' && !fullyPaid) {
    const destinations =
      input.dashboard.rentBillingState.paymentDestinations ??
      input.dashboard.rentPaymentDestinations ??
      []
    for (const destination of destinations) {
      if (destination.account.length === 0 || destination.account.length > 256) {
        continue
      }
      actions.push({
        text: copy.copyAccount((destination.bankName ?? destination.label).slice(0, 40)),
        copy_text: { text: destination.account }
      })
    }
  }

  if (input.kind === 'utilities' && input.surface === 'payment-instruction' && !fullyPaid) {
    actions.push(...utilityAccountCopyButtons(input.dashboard))
  }

  for (let index = 0; index < actions.length; index += 2) {
    rows.push(actions.slice(index, index + 2))
  }

  if (input.kind === 'utilities' && input.surface === 'billing-reminder-prompt') {
    rows.push(
      ...buildUtilitiesReminderReplyMarkup(input.locale, {
        ...(input.miniAppUrl ? { miniAppUrl: input.miniAppUrl } : {}),
        ...(input.botUsername ? { botUsername: input.botUsername } : {}),
        period: input.period
      }).inline_keyboard.slice(0, 1)
    )
  }

  if (dashboardUrl) {
    rows.push([{ text: t.openDashboardButton, url: dashboardUrl }])
  }

  return { inline_keyboard: rows }
}

export function buildPaymentReminderMessageContentForSurface(
  input: PaymentReminderRenderInput
): PaymentReminderMessageContent {
  const copy = paymentCardCopy[input.locale]
  if (input.dashboard.purchaseReview?.kind === input.kind)
    return {
      ...buildHeldBillNotice({
        locale: input.locale,
        period: input.period,
        kind: input.kind,
        botUsername: input.botUsername
      }),
      parseMode: 'HTML'
    }
  const summary = paymentKindSummary(input.dashboard, input.period, input.kind)
  const fullyPaid = isKindFullyPaid(summary)
  const lines: string[] = []

  if (input.kind === 'rent') {
    const members = input.dashboard.rentBillingState.memberSummaries.filter(
      (member) => member.due.amountMinor > 0n
    )
    const paidCount = members.filter((member) => member.remaining.amountMinor <= 0n).length
    if (fullyPaid) {
      lines.push(
        copy.rentPaidTitle(input.period),
        escapeHtml(
          // «Все 1 оплатили» reads wrong; one member is just «Все оплатили».
          copy.everyonePaid(
            members.length > 1 ? members.length : null,
            summary ? moneyText(summary.totalDue, input.locale) : ''
          )
        )
      )
    } else {
      lines.push(
        copy.rentTitle(
          input.period,
          escapeHtml(formatDueDate(input.locale, input.dashboard.rentBillingState.dueDate))
        ),
        escapeHtml(
          copy.rentProgress(
            paidCount,
            members.length,
            moneyText(summary!.totalRemaining, input.locale)
          )
        ),
        '',
        ...rentMemberAmountLines(input.dashboard, input.locale),
        '',
        ...rentDestinationLines(input.dashboard, input.locale)
      )
    }
  } else {
    const dueDate = input.dashboard.utilityBillingPlan
      ? escapeHtml(formatDueDate(input.locale, input.dashboard.utilityBillingPlan.dueDate))
      : null
    if (fullyPaid) {
      lines.push(copy.utilitiesPaidTitle(input.period))
    } else {
      lines.push(
        copy.utilitiesTitle(input.period, dueDate),
        escapeHtml(copy.remaining(moneyText(summary!.totalRemaining, input.locale)))
      )
      const nameOf = (memberId: string) =>
        input.dashboard.members.find((member) => member.memberId === memberId)?.displayName ?? '—'
      const money = (minor: bigint) =>
        moneyText(Money.fromMinor(minor, input.dashboard.currency), input.locale)
      // The /bill picture draws it in its own banner.
      for (const treat of input.captionFor ? [] : contributionTreats(input.dashboard)) {
        lines.push(
          escapeHtml(
            copy.treat(
              nameOf(treat.memberId),
              money(treat.amountMinor),
              treat.eachMinor === null ? null : money(treat.eachMinor)
            )
          )
        )
      }
      if (
        !input.captionFor &&
        planIncludesPurchases({
          policy: input.dashboard.paymentBalanceAdjustmentPolicy,
          memberSummaries: input.dashboard.utilityBillingPlan?.memberSummaries ?? null,
          members: input.dashboard.members
        })
      ) {
        lines.push(escapeHtml(copy.purchasesExplained))
      }
      lines.push(
        '',
        ...utilitiesByMemberLines({
          dashboard: input.dashboard,
          locale: input.locale,
          period: input.period,
          withPaymentDetails: input.surface === 'payment-instruction',
          withPurchaseLines: !input.captionFor,
          withBillLines: input.captionFor !== 'bill-photo-members-only'
        })
      )
      if (input.surface === 'scheduled-reminder') {
        lines.push('', escapeHtml(copy.screenshotHint))
      }
    }
  }

  if (input.dashboard.balanceUpdatePending) {
    lines.push(
      '',
      escapeHtml(getBotTranslations(input.locale).payments.balanceUpdatePendingReminder)
    )
  }

  return {
    text: lines.join('\n'),
    parseMode: 'HTML',
    replyMarkup: buildKeyboard(input)
  }
}

export function buildScheduledPaymentReminderContent(
  input: PaymentReminderContentInput
): PaymentReminderMessageContent {
  return buildPaymentReminderMessageContentForSurface({
    ...input,
    surface: 'scheduled-reminder'
  })
}

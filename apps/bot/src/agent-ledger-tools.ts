import {
  buildBalanceStatement,
  ledgerHistoryTotals,
  type FinanceCommandService,
  type FinanceDashboard,
  type LedgerHistoryEntry,
  type LedgerHistoryKind
} from '@household/application'
import { BillingPeriod, Money, nowInstant } from '@household/domain'
import type { FinanceMemberRecord } from '@household/ports'

import type { ToolSessionToolDefinition } from './openai-tool-session'

/** Tool output is paid for again on every step of a session, so rows are capped. */
const MAX_ROWS = 60
const MAX_MONTHS = 12
const MAX_TITLE_LENGTH = 60
const MAX_SHARE_ITEMS = 15
const ROUNDING_CORRECTION = 'rounding correction'

const LEDGER_KINDS: readonly LedgerHistoryKind[] = ['payment', 'purchase', 'utility', 'transfer']

export const listLedgerToolDefinition: ToolSessionToolDefinition = {
  name: 'list_ledger',
  description: [
    'What was recorded in any months, closed ones included: payments, purchases, utility bills, direct transfers between members. Use for "how much did I pay since June", "who bought what in September", and to find a record to check, edit or delete.',
    'from_period and to_period are YYYY-MM, inclusive, 12 months at most; leave both out for the current and previous month. Payments and utility bills go by the month they were billed for, purchases and transfers by the day they happened.',
    'member_id: whose payments or purchases. include_ids: only when a record will be edited or deleted.',
    '`totals` are exact and cover every matching record, even when `rows` had to be cut: quote them, never add rows up yourself. Only the months in `covered` were read; about any other month you know nothing yet. For one member, `closedMonths` says what each closed month was made of.'
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      from_period: { type: 'string' },
      to_period: { type: 'string' },
      kind: { type: 'string', enum: [...LEDGER_KINDS] },
      member_id: { type: 'string' },
      include_ids: { type: 'boolean' }
    },
    additionalProperties: false
  }
}

function money(amount: Money): string {
  return `${amount.toMajorString()} ${amount.currency}`
}

function minor(amountMinor: bigint, currency: Money['currency']): string {
  return Money.fromMinor(amountMinor, currency).toMajorString()
}

function readPeriod(value: unknown): BillingPeriod | null | 'invalid' {
  if (value === undefined || value === null || value === '') return null
  try {
    return typeof value === 'string' ? BillingPeriod.fromString(value.trim()) : 'invalid'
  } catch {
    return 'invalid'
  }
}

function monthsApart(from: BillingPeriod, to: BillingPeriod): number {
  return (to.year - from.year) * 12 + (to.month - from.month)
}

export async function listLedger(
  context: {
    financeService: Pick<
      FinanceCommandService,
      'listLedgerHistory' | 'listCycleHistory' | 'listMembers'
    >
    timezone: string
  },
  args: Record<string, unknown>
): Promise<unknown> {
  const requestedFrom = readPeriod(args.from_period)
  const requestedTo = readPeriod(args.to_period)
  if (requestedFrom === 'invalid' || requestedTo === 'invalid') {
    return { error: 'invalid_period', instruction: 'Use YYYY-MM.' }
  }
  const today = nowInstant().toZonedDateTimeISO(context.timezone)
  const current = BillingPeriod.fromString(today.toPlainDate().toString().slice(0, 7))
  const to =
    requestedTo ??
    (requestedFrom && monthsApart(current, requestedFrom) > 0 ? requestedFrom : current)
  let from = requestedFrom ?? (requestedTo ? requestedTo : current.previous())
  if (monthsApart(from, to) < 0) {
    return { error: 'from_period_is_after_to_period' }
  }
  const askedFrom = from
  while (monthsApart(from, to) >= MAX_MONTHS) from = from.next()

  const members = await context.financeService.listMembers()
  const memberId = typeof args.member_id === 'string' ? args.member_id.trim() : ''
  if (memberId && !members.some((member) => member.id === memberId)) {
    return { error: 'unknown_member_id' }
  }
  const kind = LEDGER_KINDS.find((known) => known === args.kind)
  const showsClosedMonths = Boolean(memberId) && (kind === undefined || kind === 'payment')

  const [history, closedMonths] = await Promise.all([
    context.financeService.listLedgerHistory({
      fromPeriod: from.toString(),
      toPeriod: to.toString()
    }),
    showsClosedMonths ? context.financeService.listCycleHistory() : Promise.resolve([])
  ])
  const nameOf = (id: string | null) =>
    id === null ? null : (members.find((member) => member.id === id)?.displayName ?? id)
  const entries = history.entries.filter(
    (entry) =>
      (!kind || entry.kind === kind) &&
      (!memberId || entry.memberId === memberId || entry.toMemberId === memberId)
  )
  const includeIds = args.include_ids === true
  const rows = entries.slice(0, MAX_ROWS)

  return {
    covered: `${from.toString()}..${to.toString()}`,
    complete: rows.length === entries.length && askedFrom.toString() === from.toString(),
    ...(rows.length < entries.length
      ? {
          olderRowsNotShown: entries.length - rows.length,
          hint: 'Ask for fewer months to see them.'
        }
      : {}),
    ...(askedFrom.toString() === from.toString()
      ? {}
      : { notRead: `${askedFrom.toString()}..${from.previous().toString()}` }),
    ...(history.periodsWithoutBilling.length > 0
      ? { monthsWithNoBillsKept: history.periodsWithoutBilling }
      : {}),
    totals: ledgerHistoryTotals(entries).map((total) => ({
      ...(total.memberId ? { who: nameOf(total.memberId) } : {}),
      kind: [total.isRoundingAdjustment ? ROUNDING_CORRECTION : total.kind, total.paymentKind]
        .filter(Boolean)
        .join(':'),
      amount: money(total.amount),
      count: total.count,
      ...(total.isRoundingAdjustment ? { note: 'not money anyone paid' } : {})
    })),
    ...(showsClosedMonths
      ? {
          closedMonths: closedMonths
            .filter((month) => month.period >= from.toString() && month.period <= to.toString())
            .flatMap((month) => {
              const line = month.members.find((member) => member.memberId === memberId)
              return line
                ? [
                    {
                      month: month.period,
                      rent: line.rentShare.toMajorString(),
                      utilities: line.utilityShare.toMajorString(),
                      purchases: line.purchaseOffset.toMajorString(),
                      due: line.netDue.toMajorString(),
                      paid: line.paid.toMajorString(),
                      remaining: money(line.remaining)
                    }
                  ]
                : []
            })
        }
      : {}),
    columns: ['date', 'bill', 'kind', 'who', 'amount', 'what', ...(includeIds ? ['id'] : [])],
    rows: rows.map((entry) => [
      entry.date,
      entry.billingPeriod,
      entry.paymentKind ? `${entry.kind}:${entry.paymentKind}` : entry.kind,
      nameOf(entry.memberId),
      money(entry.amount),
      describe(entry, nameOf),
      ...(includeIds ? [entry.paidToProvider ? null : entry.id] : [])
    ])
  }
}

function describe(
  entry: LedgerHistoryEntry,
  nameOf: (id: string | null) => string | null
): string | null {
  if (entry.toMemberId) return `to ${nameOf(entry.toMemberId)}`
  if (entry.isRoundingAdjustment) return ROUNDING_CORRECTION
  const title =
    entry.title && entry.title.length > MAX_TITLE_LENGTH
      ? `${entry.title.slice(0, MAX_TITLE_LENGTH)}…`
      : entry.title
  return entry.paidToProvider ? `straight to the provider: ${title}` : title
}

/**
 * How one member's amount is made up, from what the finance service already computed for
 * the bill and the mini app already shows to everyone: nothing is calculated here.
 */
export function explainShare(dashboard: FinanceDashboard, member: FinanceMemberRecord): unknown {
  const line = dashboard.members.find((entry) => entry.memberId === member.id)
  if (dashboard.purchaseReview) return { status: 'review_pending' }
  if (!line) return { status: 'no_share_in_this_month' }

  const { currency } = dashboard
  const statement = buildBalanceStatement(dashboard).members.find(
    (entry) => entry.memberId === member.id
  )
  const month = statement?.months.at(-1)
  const plan = dashboard.utilityBillingPlan?.memberSummaries.find(
    (entry) => entry.memberId === member.id
  )
  const bills = dashboard.ledger.filter((entry) => entry.kind === 'utility')

  return {
    who: member.displayName,
    month: dashboard.period,
    currency,
    ...(line.daysPresent === undefined ? {} : { daysAtHome: line.daysPresent }),
    rentShare: line.rentShare.toMajorString(),
    utilitiesShare: line.utilityShare.toMajorString(),
    householdUtilityBills: bills.map(
      (bill) => `${bill.title}: ${bill.displayAmount.toMajorString()}`
    ),
    purchases: {
      note: 'plus raises what they pay, minus lowers it',
      total: line.purchaseOffset.toMajorString(),
      countedIn: dashboard.paymentBalanceAdjustmentPolicy,
      ...(month
        ? {
            carriedFromEarlierMonths: minor(month.openingMinor, currency),
            thisMonth: month.items.slice(0, MAX_SHARE_ITEMS).map((item) => ({
              what: item.title ?? item.kind,
              share: minor(item.amountMinor, currency),
              ...(item.purchaseAmountMinor === null
                ? {}
                : { of: minor(item.purchaseAmountMinor, currency) }),
              ...(item.payerDisplayName ? { paidBy: item.payerDisplayName } : {})
            })),
            ...(month.items.length > MAX_SHARE_ITEMS
              ? { itemsNotShown: month.items.length - MAX_SHARE_ITEMS }
              : {})
          }
        : {})
    },
    ...(plan
      ? {
          utilitiesPayment: {
            note: 'what the utilities plan asks them to transfer',
            shareWithPurchases: plan.fairShare.toMajorString(),
            alreadyPaidToProviders: plan.vendorPaid.toMajorString(),
            toTransfer: plan.assignedThisCycle.toMajorString(),
            ...(plan.rounding ? { rounding: plan.rounding.toMajorString() } : {}),
            movesToNextMonth: plan.projectedDeltaAfterPlan.toMajorString()
          }
        }
      : {}),
    monthTotal: line.netDue.toMajorString(),
    paid: line.paid.toMajorString(),
    remaining: line.remaining.toMajorString()
  }
}

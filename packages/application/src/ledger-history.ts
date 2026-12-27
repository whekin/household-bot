import { BillingPeriod, Money, type CurrencyCode } from '@household/domain'
import type { FinancePaymentKind, FinanceRepository } from '@household/ports'

export type LedgerHistoryKind = 'payment' | 'purchase' | 'utility' | 'transfer'

export interface LedgerHistoryEntry {
  id: string
  kind: LedgerHistoryKind
  /** Local date of the payment, purchase or bill. */
  date: string
  /** The bill (YYYY-MM) it counts in. A purchase can go into a later one than its own month. */
  billingPeriod: string
  /** Who paid or bought; null for a utility bill, which belongs to the whole household. */
  memberId: string | null
  /** Who received a direct transfer. */
  toMemberId?: string
  amount: Money
  title: string | null
  paymentKind?: FinancePaymentKind
  isRoundingAdjustment?: boolean
  /** Paid straight to the provider, outside any payment record: it has no payment to edit. */
  paidToProvider?: boolean
}

export interface LedgerHistory {
  /** Every month asked for that has billing records, oldest first. */
  periods: readonly string[]
  /** Months asked for that the household kept no bills in. */
  periodsWithoutBilling: readonly string[]
  /** All of them, newest first, as entered: no currency conversion. */
  entries: readonly LedgerHistoryEntry[]
}

export interface LedgerHistoryTotal {
  memberId: string | null
  kind: LedgerHistoryKind
  paymentKind?: FinancePaymentKind
  /** Corrections that close a rounding gap: nobody paid them. */
  isRoundingAdjustment?: true
  amount: Money
  count: number
}

function monthsBetween(from: string, to: string): string[] {
  const months: string[] = []
  let period = BillingPeriod.fromString(from)
  while (period.toString() <= to) {
    months.push(period.toString())
    period = period.next()
  }
  return months
}

/**
 * What was recorded in a range of months, closed ones included. Payments and utility bills
 * go by billing month; purchases and transfers by the day they happened, because "who bought
 * what in September" asks about September, not about the bill it went into.
 */
export async function listLedgerHistory(input: {
  repository: Pick<
    FinanceRepository,
    | 'listCycles'
    | 'listPaymentRecordsForCycles'
    | 'listUtilityBillsForCycles'
    | 'listUtilityVendorPaymentFactsForCycles'
    | 'listParsedPurchases'
    | 'listRepayments'
  >
  timezone: string
  /** The bill a purchase goes into, by the household's own rule. */
  billingPeriodOf: (
    purchase: Awaited<ReturnType<FinanceRepository['listParsedPurchases']>>[number]
  ) => string
  fromPeriod: string
  toPeriod: string
}): Promise<LedgerHistory> {
  const { repository } = input
  const months = new Set(monthsBetween(input.fromPeriod, input.toPeriod))
  const cycles = (await repository.listCycles()).filter((cycle) => months.has(cycle.period))
  const periodByCycleId = new Map(cycles.map((cycle) => [cycle.id, cycle.period]))
  const cycleIds = [...periodByCycleId.keys()]
  const [payments, utilityBills, providerPayments, purchases, repayments] = await Promise.all([
    repository.listPaymentRecordsForCycles(cycleIds),
    repository.listUtilityBillsForCycles(cycleIds),
    repository.listUtilityVendorPaymentFactsForCycles(cycleIds),
    repository.listParsedPurchases(),
    repository.listRepayments()
  ])
  const localDate = (instant: { toZonedDateTimeISO: (timezone: string) => object }) =>
    String(instant.toZonedDateTimeISO(input.timezone)).slice(0, 10)

  const entries: LedgerHistoryEntry[] = [
    ...payments.map((payment) => ({
      id: payment.id,
      kind: 'payment' as const,
      date: localDate(payment.recordedAt),
      billingPeriod: periodByCycleId.get(payment.cycleId)!,
      memberId: payment.memberId,
      amount: Money.fromMinor(payment.amountMinor, payment.currency),
      title: null,
      paymentKind: payment.kind,
      ...(payment.isRoundingAdjustment ? { isRoundingAdjustment: true } : {})
    })),
    // A payment record already holds the provider payments it was made of.
    ...providerPayments
      .filter((fact) => fact.paymentRecordId === null)
      .map((fact) => ({
        id: fact.id,
        kind: 'payment' as const,
        date: localDate(fact.recordedAt),
        billingPeriod: periodByCycleId.get(fact.cycleId)!,
        memberId: fact.payerMemberId,
        amount: Money.fromMinor(fact.amountMinor, fact.currency),
        title: fact.billName,
        paymentKind: 'utilities' as const,
        paidToProvider: true
      })),
    ...utilityBills.flatMap(({ cycleId, bills }) =>
      bills.map((bill) => ({
        id: bill.id,
        kind: 'utility' as const,
        date: localDate(bill.createdAt),
        billingPeriod: periodByCycleId.get(cycleId)!,
        memberId: null,
        amount: Money.fromMinor(bill.amountMinor, bill.currency),
        title: bill.billName
      }))
    ),
    ...purchases.map((purchase) => ({
      id: purchase.id,
      kind: 'purchase' as const,
      date: localDate(purchase.occurredAt ?? purchase.recordedAt),
      billingPeriod: input.billingPeriodOf(purchase),
      memberId: purchase.payerMemberId,
      amount: Money.fromMinor(purchase.amountMinor, purchase.currency),
      title: purchase.description
    })),
    ...repayments
      .filter((record) => record.kind === 'transfer' && record.status === 'confirmed')
      .map((record) => ({
        id: record.id,
        kind: 'transfer' as const,
        date: record.occurredOn.slice(0, 10),
        billingPeriod: record.occurredOn.slice(0, 7),
        memberId: record.fromMemberId,
        toMemberId: record.toMemberId,
        amount: Money.fromMinor(record.amountMinor, record.currency),
        title: null
      }))
  ]

  return {
    periods: cycles.map((cycle) => cycle.period).toSorted(),
    periodsWithoutBilling: [...months].filter(
      (month) => !cycles.some((cycle) => cycle.period === month)
    ),
    entries: entries
      .filter((entry) =>
        entry.kind === 'purchase' || entry.kind === 'transfer'
          ? months.has(entry.date.slice(0, 7))
          : true
      )
      .toSorted(
        (left, right) => right.date.localeCompare(left.date) || left.id.localeCompare(right.id)
      )
  }
}

/**
 * Exact sums per member, kind and currency; different currencies are never added up, and
 * rounding corrections never count as paid.
 */
export function ledgerHistoryTotals(
  entries: readonly LedgerHistoryEntry[]
): readonly LedgerHistoryTotal[] {
  const totals = new Map<string, LedgerHistoryTotal>()
  for (const entry of entries) {
    const currency: CurrencyCode = entry.amount.currency
    const isRoundingAdjustment = entry.isRoundingAdjustment === true
    const key = [
      entry.memberId,
      entry.kind,
      entry.paymentKind,
      currency,
      isRoundingAdjustment
    ].join('|')
    const total = totals.get(key)
    totals.set(key, {
      memberId: entry.memberId,
      kind: entry.kind,
      ...(entry.paymentKind ? { paymentKind: entry.paymentKind } : {}),
      ...(isRoundingAdjustment ? { isRoundingAdjustment } : {}),
      amount: total ? total.amount.add(entry.amount) : entry.amount,
      count: (total?.count ?? 0) + 1
    })
  }
  return [...totals.values()]
}

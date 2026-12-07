import type { MiniAppDashboard } from '@/api'
import type { MonthBill } from '@/features/month/month-model'
import { majorStringToMinor } from '@/lib/money'

/**
 * What the member still owes toward this month's utilities, as their pay screen shows
 * it (plan rounding and earlier payments included). The server works out the part of
 * a payment beyond it the same way.
 */
export function utilitiesOwedMinor(dashboard: MiniAppDashboard, memberId: string): bigint {
  const row = dashboard.paymentPeriods
    ?.find((summary) => summary.period === dashboard.period)
    ?.kinds.find((kind) => kind.kind === 'utilities')
    ?.unresolvedMembers.find((member) => member.memberId === memberId)
  const owed = row ? majorStringToMinor(row.remainingMajor) : 0n
  return owed > 0n ? owed : 0n
}

/** Bills still open to pay, the member's own first, in plan order otherwise. */
export function payableBills(bills: readonly MonthBill[], memberId: string): MonthBill[] {
  const mine = (bill: MonthBill) =>
    bill.assignees.some(
      (assignee) =>
        assignee.memberId === memberId && majorStringToMinor(assignee.remainingMajor) > 0n
    )
  return bills
    .filter((bill) => majorStringToMinor(bill.remainingMajor) > 0n)
    .toSorted((left, right) => Number(mine(right)) - Number(mine(left)))
}

/** The member's own part of a bill still to pay; zero when the bill is not theirs. */
export function myPartMinor(bill: MonthBill, memberId: string): bigint {
  return bill.assignees
    .filter((assignee) => assignee.memberId === memberId)
    .reduce((sum, assignee) => sum + majorStringToMinor(assignee.remainingMajor), 0n)
}

export type BillPaymentSplit = {
  /** What the payment covers of the member's own month. */
  towardShareMinor: bigint
  /** What the member still owes for the month after it. */
  owedAfterMinor: bigint
  /** Beyond the member's own month: a gift, or owed back by the others. */
  beyondMinor: bigint
  /** Left on the bill after it. */
  billLeftAfterMinor: bigint
  /** More than is left on the bill: nothing can be saved. */
  overBill: boolean
}

export function billPaymentSplit(input: {
  paidMinor: bigint
  owedMinor: bigint
  billLeftMinor: bigint
}): BillPaymentSplit {
  const { paidMinor, owedMinor, billLeftMinor } = input
  const towardShareMinor = paidMinor < owedMinor ? paidMinor : owedMinor
  return {
    towardShareMinor,
    owedAfterMinor: owedMinor - towardShareMinor,
    beyondMinor: paidMinor - towardShareMinor,
    billLeftAfterMinor: billLeftMinor > paidMinor ? billLeftMinor - paidMinor : 0n,
    overBill: paidMinor > billLeftMinor
  }
}

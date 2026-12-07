import { buildBalanceStatement } from './balance-statement'
import type { FinanceDashboard } from './finance-command-service'

export interface BalanceInconsistency {
  check:
    | 'movement_not_zero_sum'
    | 'statement_off_balance'
    | 'left_member_balance'
    | 'shares_off_bills'
    | 'plan_off_bills'
  detail: string
}

/**
 * Money facts that must hold on every dashboard. A broken one means the numbers the
 * household sees are wrong somewhere, so it is worth waking the operator for.
 *
 * - Every purchase, transfer and outside repayment moves balances by a zero sum:
 *   what one member owes, others are owed.
 * - Each member's statement ends at their purchase balance.
 * - A member who left holds no purchase balance: the month split ignores it, so the
 *   other side of it would silently stay with the rest of the household.
 * - The members' utility shares add up to the month's utility bills.
 * - A standing plan routes at least the month's utility bills.
 */
export function findBalanceInconsistencies(
  dashboard: FinanceDashboard
): readonly BalanceInconsistency[] {
  const found: BalanceInconsistency[] = []

  const bySource = new Map<string, bigint>()
  for (const movement of dashboard.balanceMovements ?? []) {
    if (movement.kind === 'month_settled') continue
    const key = `${movement.kind}:${movement.sourceId ?? ''}`
    bySource.set(key, (bySource.get(key) ?? 0n) + movement.amountMinor)
  }
  for (const [key, sum] of bySource) {
    if (sum !== 0n) {
      found.push({ check: 'movement_not_zero_sum', detail: `${key} sums to ${sum}` })
    }
  }

  const statement = buildBalanceStatement(dashboard)
  for (const member of dashboard.members) {
    const line = statement.members.find((entry) => entry.memberId === member.memberId)
    if (line?.balanceMinor !== member.purchaseOffset.amountMinor) {
      found.push({
        check: 'statement_off_balance',
        detail: `${member.memberId}: statement ${line?.balanceMinor ?? 'missing'}, balance ${member.purchaseOffset.amountMinor}`
      })
    }
  }

  const current = new Set(
    dashboard.members.filter((member) => member.status !== 'left').map((member) => member.memberId)
  )
  const leftBalances = new Map<string, bigint>()
  for (const movement of dashboard.balanceMovements ?? []) {
    if (current.has(movement.memberId)) continue
    leftBalances.set(
      movement.memberId,
      (leftBalances.get(movement.memberId) ?? 0n) + movement.amountMinor
    )
  }
  for (const [memberId, balanceMinor] of leftBalances) {
    if (balanceMinor !== 0n) {
      found.push({
        check: 'left_member_balance',
        detail: `${memberId} left with balance ${balanceMinor}`
      })
    }
  }

  const billsMinor = dashboard.ledger
    .filter((entry) => entry.kind === 'utility')
    .reduce((sum, entry) => sum + entry.displayAmount.amountMinor, 0n)
  const sharesMinor = dashboard.members.reduce(
    (sum, member) => sum + member.utilityShare.amountMinor,
    0n
  )
  if (sharesMinor !== billsMinor) {
    found.push({
      check: 'shares_off_bills',
      detail: `utility shares ${sharesMinor}, bills ${billsMinor}`
    })
  }

  const plan = dashboard.utilityBillingPlan
  if (plan && (plan.status === 'active' || plan.status === 'settled')) {
    const routedMinor = plan.memberSummaries.reduce(
      (sum, summary) =>
        sum + summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor,
      0n
    )
    // Short only: paying a vendor more than a corrected bill is not a routing fault.
    if (routedMinor < billsMinor) {
      found.push({
        check: 'plan_off_bills',
        detail: `plan v${plan.version} routes ${routedMinor}, bills ${billsMinor}`
      })
    }
  }

  return found
}

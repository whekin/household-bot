import { describe, expect, test } from 'bun:test'

import { Money } from '@household/domain'

import { findBalanceInconsistencies } from './balance-invariants'
import type { FinanceBalanceMovement, FinanceDashboard } from './finance-command-service'

const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')

function dashboard(input: {
  movements: FinanceBalanceMovement[]
  offsets: [bigint, bigint]
  shares?: [bigint, bigint]
  assigned?: [bigint, bigint]
}): FinanceDashboard {
  const [shareA, shareB] = input.shares ?? [5000n, 5000n]
  const [assignedA, assignedB] = input.assigned ?? [6000n, 4000n]
  const member = (memberId: string, utilityShare: bigint, offset: bigint) =>
    ({
      memberId,
      displayName: memberId,
      utilityShare: gel(utilityShare),
      purchaseOffset: gel(offset)
    }) as FinanceDashboard['members'][number]
  const summary = (memberId: string, assigned: bigint) => ({
    memberId,
    displayName: memberId,
    fairShare: gel(assigned),
    vendorPaid: gel(0n),
    assignedThisCycle: gel(assigned),
    projectedDeltaAfterPlan: gel(0n)
  })
  return {
    period: '2026-12',
    currency: 'GEL',
    paymentBalanceAdjustmentPolicy: 'utilities',
    members: [member('a', shareA, input.offsets[0]), member('b', shareB, input.offsets[1])],
    ledger: [{ id: 'gas', kind: 'utility', displayAmount: gel(10000n) }],
    utilityBillingPlan: {
      version: 3,
      status: 'active',
      memberSummaries: [summary('a', assignedA), summary('b', assignedB)]
    },
    balanceMovements: input.movements
  } as unknown as FinanceDashboard
}

const soap = (memberId: string, amountMinor: bigint): FinanceBalanceMovement => ({
  memberId,
  period: '2026-12',
  kind: 'purchase',
  sourceId: 'soap',
  title: 'Мыло',
  amountMinor
})

describe('balance invariants', () => {
  test('a consistent month has nothing to report', () => {
    expect(
      findBalanceInconsistencies(
        dashboard({ movements: [soap('a', 1000n), soap('b', -1000n)], offsets: [1000n, -1000n] })
      )
    ).toEqual([])
  })

  test('a member who left with a balance is reported', () => {
    // Вика paid for the soap and left; Алиса still owes her 10 ₾.
    const found = findBalanceInconsistencies(
      dashboard({ movements: [soap('a', 1000n), soap('c', -1000n)], offsets: [1000n, 0n] })
    )
    expect(found).toEqual([{ check: 'left_member_balance', detail: 'c left with balance -1000' }])
  })

  test('reports each broken fact', () => {
    const found = findBalanceInconsistencies(
      dashboard({
        // The soap moved Алиса 10 ₾ but Борис only 9 ₾.
        movements: [soap('a', 1000n), soap('b', -900n)],
        offsets: [1000n, -1000n],
        shares: [5000n, 4900n],
        assigned: [6000n, 3900n]
      })
    )
    expect(found.map((item) => item.check)).toEqual([
      'movement_not_zero_sum',
      'statement_off_balance',
      'shares_off_bills',
      'plan_off_bills'
    ])
  })
})

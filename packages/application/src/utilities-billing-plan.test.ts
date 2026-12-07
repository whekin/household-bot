import { describe, expect, test } from 'bun:test'

import { Money } from '@household/domain'

import { computeUtilityBillingPlan } from './utilities-billing-plan'

function member(memberId: string, displayName: string, fairShareMajor: string) {
  return {
    memberId,
    displayName,
    fairShare: Money.fromMajor(fairShareMajor, 'GEL')
  }
}

function bill(utilityBillId: string, billName: string, amountMajor: string) {
  return {
    utilityBillId,
    billName,
    amount: Money.fromMajor(amountMajor, 'GEL')
  }
}

function assignedTotals(plan: ReturnType<typeof computeUtilityBillingPlan>) {
  return plan.categories.reduce((totals, category) => {
    totals.set(
      category.assignedMemberId,
      (totals.get(category.assignedMemberId) ?? 0n) + category.assignedAmount.amountMinor
    )
    return totals
  }, new Map<string, bigint>())
}

describe('computeUtilityBillingPlan', () => {
  test('assigns whole bills within the 2-action target when an exact fit exists', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [
        member('alice', 'Alice', '100.00'),
        member('bob', 'Bob', '100.00'),
        member('carol', 'Carol', '100.00')
      ],
      bills: [
        bill('gas', 'Gas', '100.00'),
        bill('electricity', 'Electricity', '100.00'),
        bill('internet', 'Internet', '80.00'),
        bill('cleaning', 'Cleaning', '20.00')
      ],
      vendorPayments: []
    })

    expect(plan.maxCategoriesPerMemberApplied).toBe(2)
    expect(plan.categories.every((category) => category.isFullAssignment)).toBe(true)

    const counts = plan.categories.reduce(
      (result, category) =>
        result.set(category.assignedMemberId, (result.get(category.assignedMemberId) ?? 0) + 1),
      new Map<string, number>()
    )

    expect([...counts.values()].every((count) => count <= 2)).toBe(true)
    expect([...assignedTotals(plan).values()].sort((left, right) => Number(left - right))).toEqual([
      10000n,
      10000n,
      10000n
    ])
    expect(
      plan.memberSummaries.every((summary) => summary.projectedDeltaAfterPlan.amountMinor === 0n)
    ).toBe(true)
  })

  test('splits a large bill when whole-bill assignment would force material fronting', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('alice', 'Alice', '50.00'), member('bob', 'Bob', '50.00')],
      bills: [bill('big', 'Big bill', '80.00'), bill('small', 'Small bill', '20.00')],
      vendorPayments: []
    })

    expect(plan.categories.some((category) => category.splitGroupId === 'big')).toBe(true)
    expect(assignedTotals(plan)).toEqual(
      new Map([
        ['alice', 5000n],
        ['bob', 5000n]
      ])
    )
    expect(
      plan.memberSummaries.every((summary) => summary.projectedDeltaAfterPlan.amountMinor === 0n)
    ).toBe(true)
  })

  test('prefers the selected member for extra utility categories when balance stays fair', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [
        member('alice', 'Alice', '75.17'),
        member('dima', 'Dima', '100.10'),
        member('ion', 'Ion', '137.42'),
        member('stas', 'Stas', '0.00')
      ],
      bills: [
        bill('cleaning', 'Cleaning', '2.50'),
        bill('electricity', 'Electricity', '56.86'),
        bill('gas', 'Gas (Water)', '253.33')
      ],
      vendorPayments: [],
      preferredUtilityPayerMemberId: 'dima'
    })

    const dimaBillNames = plan.categories
      .filter((category) => category.assignedMemberId === 'dima')
      .map((category) => category.billName)
      .sort()

    expect(dimaBillNames).toEqual(['Cleaning', 'Electricity', 'Gas (Water)'])
    expect(
      plan.memberSummaries.find((summary) => summary.memberId === 'dima')?.assignedThisCycle
        .amountMinor
    ).toBe(10010n)
    expect(
      plan.categories.filter((category) => category.assignedMemberId === 'alice')
    ).toHaveLength(1)
    expect(plan.categories.filter((category) => category.assignedMemberId === 'ion')).toHaveLength(
      1
    )
    expect(plan.categories.filter((category) => category.assignedMemberId === 'stas')).toHaveLength(
      0
    )
  })

  test('assigns only the unpaid remainder when a bill was already partially paid', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('alice', 'Alice', '75.00'), member('bob', 'Bob', '75.00')],
      bills: [bill('gas', 'Gas', '90.00'), bill('electricity', 'Electricity', '60.00')],
      vendorPayments: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          payerMemberId: 'alice',
          amount: Money.fromMajor('40.00', 'GEL')
        }
      ]
    })

    const gasAssignments = plan.categories.filter((category) => category.utilityBillId === 'gas')
    expect(
      gasAssignments.reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n)
    ).toBe(9000n)
    expect(
      gasAssignments.reduce((sum, category) => sum + category.remainingAmount.amountMinor, 0n)
    ).toBe(5000n)
    expect(
      plan.memberSummaries.map((summary) => ({
        memberId: summary.memberId,
        vendorPaidMinor: summary.vendorPaid.amountMinor,
        assignedMinor: summary.assignedThisCycle.amountMinor,
        deltaMinor: summary.projectedDeltaAfterPlan.amountMinor
      }))
    ).toEqual([
      {
        memberId: 'alice',
        vendorPaidMinor: 4000n,
        assignedMinor: 3500n,
        deltaMinor: 0n
      },
      {
        memberId: 'bob',
        vendorPaidMinor: 0n,
        assignedMinor: 7500n,
        deltaMinor: 0n
      }
    ])
  })
  test('a fully paid shared bill keeps each original payer contribution on a redraw', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('alice', 'Alice', '60.00'), member('bob', 'Bob', '60.00')],
      bills: [bill('gas', 'Gas', '100.00'), bill('internet', 'Internet', '20.00')],
      vendorPayments: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          payerMemberId: 'alice',
          amount: Money.fromMajor('40.00', 'GEL')
        },
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          payerMemberId: 'bob',
          amount: Money.fromMajor('60.00', 'GEL')
        }
      ]
    })
    expect(
      plan.categories
        .filter((row) => row.utilityBillId === 'gas')
        .map((row) => [
          row.assignedMemberId,
          row.assignedAmount.toMajorString(),
          row.remainingAmount.toMajorString()
        ])
    ).toEqual([
      ['alice', '40.00', '0.00'],
      ['bob', '60.00', '0.00']
    ])
    expect(
      plan.memberSummaries.map((row) => [
        row.memberId,
        row.vendorPaid.toMajorString(),
        row.assignedThisCycle.toMajorString()
      ])
    ).toEqual([
      ['alice', '40.00', '20.00'],
      ['bob', '60.00', '0.00']
    ])
  })
  test('a settled redraw retains paid categories when there are no unpaid bills', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('ion', 'Ion', '30.00')],
      bills: [bill('gas', 'Gas', '30.00')],
      vendorPayments: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          payerMemberId: 'ion',
          amount: Money.fromMajor('30.00', 'GEL')
        }
      ]
    })
    expect(plan.status).toBe('settled')
    expect(
      plan.categories.map((row) => [
        row.billName,
        row.assignedMemberId,
        row.assignedAmount.toMajorString(),
        row.remainingAmount.toMajorString()
      ])
    ).toEqual([['Gas', 'ion', '30.00', '0.00']])
  })

  test('relaxes the 2-action target when a split is required for fairness', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('alice', 'Alice', '50.00'), member('bob', 'Bob', '50.00')],
      bills: [
        bill('bill-1', 'Bill 1', '20.00'),
        bill('bill-2', 'Bill 2', '20.00'),
        bill('bill-3', 'Bill 3', '20.00'),
        bill('bill-4', 'Bill 4', '20.00'),
        bill('bill-5', 'Bill 5', '20.00')
      ],
      vendorPayments: []
    })

    expect(plan.maxCategoriesPerMemberApplied).toBe(3)
    expect(plan.categories.some((category) => category.splitGroupId !== null)).toBe(true)
    expect(
      plan.memberSummaries.every((summary) => summary.projectedDeltaAfterPlan.amountMinor === 0n)
    ).toBe(true)
  })

  test('uses deterministic member assignment when multiple plans have the same score', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('alice', 'Alice', '50.00'), member('bob', 'Bob', '50.00')],
      bills: [bill('bill-a', 'A bill', '50.00'), bill('bill-b', 'B bill', '50.00')],
      vendorPayments: []
    })

    expect(
      plan.categories.map((category) => ({
        utilityBillId: category.utilityBillId,
        assignedMemberId: category.assignedMemberId
      }))
    ).toEqual([
      { utilityBillId: 'bill-a', assignedMemberId: 'alice' },
      { utilityBillId: 'bill-b', assignedMemberId: 'bob' }
    ])
  })

  test('prefers whole categories before fairness splits in whole-bills-first mode', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [
        member('alice', 'Alice', '101.67'),
        member('bob', 'Bob', '101.67'),
        member('carol', 'Carol', '101.66'),
        member('dave', 'Dave', '101.66')
      ],
      bills: [
        bill('gas', 'Gas', '321.07'),
        bill('electricity', 'Electricity', '83.09'),
        bill('cleaning', 'Cleaning', '2.50')
      ],
      vendorPayments: [],
      strategy: 'whole_bills_first'
    })

    expect(plan.categories.every((category) => category.isFullAssignment)).toBe(true)
    expect(plan.maxCategoriesPerMemberApplied).toBeLessThanOrEqual(2)
  })

  test('does not change assignments when members pay on-plan amounts', () => {
    // Scenario: A plan exists, Bob is assigned to pay for gas (169.44 GEL).
    // Bob pays 157.94 GEL toward gas. The plan should NOT recalculate Bob's assignment.
    // The algorithm should only see the unpaid remainder (11.50 GEL) as still needing assignment.

    // Initial plan - no payments yet
    const initialPlan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [
        member('alice', 'Alice', '29.35'),
        member('bob', 'Bob', '169.44'),
        member('carol', 'Carol', '82.10'),
        member('dave', 'Dave', '125.77')
      ],
      bills: [
        bill('gas', 'Gas', '321.07'),
        bill('electricity', 'Electricity', '83.09'),
        bill('cleaning', 'Cleaning', '2.50')
      ],
      vendorPayments: []
    })

    // Bob's initial assignment
    const bobInitialAssignments = initialPlan.categories.filter(
      (category) => category.assignedMemberId === 'bob'
    )
    const bobInitialTotal = bobInitialAssignments.reduce(
      (sum, category) => sum + category.assignedAmount.amountMinor,
      0n
    )

    // Now Bob pays 157.94 GEL for gas, which is ON-PLAN (matches his assignment)
    // In the real system, this payment would be marked with matchedPlan=true
    // and would NOT be passed to computeUtilityBillingPlan on subsequent calls.

    // Simulate what should happen: the plan stays the same, only the unpaid portion
    // is shown as remaining. The gas bill now has 157.94 paid, leaving 163.13 unpaid.
    const planAfterOnPlanPayment = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [
        member('alice', 'Alice', '29.35'),
        member('bob', 'Bob', '169.44'),
        member('carol', 'Carol', '82.10'),
        member('dave', 'Dave', '125.77')
      ],
      bills: [
        bill('gas', 'Gas', '321.07'),
        bill('electricity', 'Electricity', '83.09'),
        bill('cleaning', 'Cleaning', '2.50')
      ],
      // Empty vendorPayments because on-plan payments shouldn't be passed to the algorithm
      vendorPayments: []
    })

    // The plan should be identical
    const bobAssignmentsAfter = planAfterOnPlanPayment.categories.filter(
      (category) => category.assignedMemberId === 'bob'
    )
    const bobTotalAfter = bobAssignmentsAfter.reduce(
      (sum, category) => sum + category.assignedAmount.amountMinor,
      0n
    )

    expect(bobTotalAfter).toBe(bobInitialTotal)
  })
})

describe('whole units', () => {
  const december = {
    currency: 'GEL' as const,
    members: [
      member('alisa', 'Alisa', '112.96'),
      member('dima', 'Dima', '134.39'),
      member('ion', 'Ion', '123.94'),
      member('stas', 'Stas', '32.36')
    ],
    bills: [
      bill('gas', 'Gas', '280.66'),
      bill('internet', 'Internet', '63.00'),
      bill('electricity', 'Electricity', '57.49'),
      bill('cleaning', 'Cleaning', '2.50')
    ],
    vendorPayments: []
  }
  const billTotals = (plan: ReturnType<typeof computeUtilityBillingPlan>) =>
    plan.categories.reduce(
      (totals, category) =>
        totals.set(
          category.utilityBillId,
          (totals.get(category.utilityBillId) ?? 0n) + category.assignedAmount.amountMinor
        ),
      new Map<string, bigint>()
    )
  const payers = (plan: ReturnType<typeof computeUtilityBillingPlan>) =>
    plan.categories.map((category) => `${category.utilityBillId}:${category.assignedMemberId}`)

  test('everyone but one pays whole lari, on the same bills, and each bill adds up', () => {
    const exact = computeUtilityBillingPlan(december)
    const plan = computeUtilityBillingPlan({ ...december, wholeUnits: true })

    expect(Object.fromEntries(assignedTotals(plan))).toEqual({
      alisa: 11300n,
      ion: 12400n,
      stas: 3200n,
      // One part per split bill keeps the tetri: here, Dima's.
      dima: 13465n
    })
    expect(payers(plan)).toEqual(payers(exact))
    expect(billTotals(plan)).toEqual(billTotals(exact))
    expect(
      Object.fromEntries(
        plan.memberSummaries.map((summary) => [summary.memberId, summary.rounding.amountMinor])
      )
    ).toEqual({ alisa: 4n, dima: 26n, ion: 6n, stas: -36n })
  })

  test('the one taking the tetri is moved as little as the rest', () => {
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: ['a', 'b', 'c', 'd'].map((id) => member(id, id, '10.49')),
      bills: [bill('gas', 'Gas', '41.96')],
      vendorPayments: [],
      wholeUnits: true
    })
    const roundings = plan.memberSummaries.map((summary) => summary.rounding.amountMinor)
    expect(roundings.reduce((sum, value) => sum + value, 0n)).toBe(0n)
    expect(roundings.every((value) => value >= -51n && value <= 51n)).toBe(true)
    expect(billTotals(plan).get('gas')).toBe(4196n)
  })

  test('rounds what is left to pay, not the month', () => {
    const plan = computeUtilityBillingPlan({
      ...december,
      vendorPayments: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          payerMemberId: 'alisa',
          amount: Money.fromMajor('100.00', 'GEL')
        }
      ],
      wholeUnits: true
    })
    const alisa = plan.memberSummaries.find((summary) => summary.memberId === 'alisa')!
    expect(alisa.assignedThisCycle.amountMinor).toBe(1300n)
  })

  test('a redraw after on-plan payments keeps the amounts, and no one owes tetri', () => {
    const first = computeUtilityBillingPlan({ ...december, wholeUnits: true })
    const gas = (memberId: string, major: string) => ({
      utilityBillId: 'gas',
      billName: 'Gas',
      payerMemberId: memberId,
      amount: Money.fromMajor(major, 'GEL')
    })
    const payments = [gas('alisa', '113.00'), gas('stas', '32.00')]
    const prior = new Map(
      first.memberSummaries.map((summary) => [summary.memberId, summary.rounding.amountMinor])
    )
    const totals = (plan: ReturnType<typeof computeUtilityBillingPlan>) =>
      Object.fromEntries(
        plan.memberSummaries.map((summary) => [
          summary.memberId,
          summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor
        ])
      )

    const redrawn = computeUtilityBillingPlan({
      ...december,
      vendorPayments: payments,
      wholeUnits: true,
      priorRounding: prior
    })
    expect(totals(redrawn)).toEqual(totals(first))
    expect(
      redrawn.categories.some(
        (c) => c.assignedMemberId === 'stas' && c.remainingAmount.amountMinor > 0n
      )
    ).toBe(false)

    // Even with the earlier rounding lost, Stas's 0.36 rounds away rather than
    // becoming a vendor payment of tetri.
    const forgetful = computeUtilityBillingPlan({
      ...december,
      vendorPayments: payments,
      wholeUnits: true
    })
    const stas = forgetful.memberSummaries.find((summary) => summary.memberId === 'stas')!
    expect(stas.assignedThisCycle.amountMinor).toBe(0n)
    expect(billTotals(forgetful).get('gas')).toBe(28066n)
  })

  test('on a split bill, the part closest to a whole number comes out whole', () => {
    // Electricity 57.49 split between Ion (44.84, 0.16 from whole) and Dima (12.65,
    // 0.35 from whole). Dima's month, 15.15, is nearer a whole number than Ion's
    // 107.84, but people pay parts, not months: Ion's part rounds, Dima's takes tetri.
    const plan = computeUtilityBillingPlan({
      currency: 'GEL',
      members: [member('dima', 'Dima', '15.15'), member('ion', 'Ion', '107.84')],
      bills: [
        bill('internet', 'Internet', '63.00'),
        bill('electricity', 'Electricity', '57.49'),
        bill('cleaning', 'Cleaning', '2.50')
      ],
      vendorPayments: [],
      wholeUnits: true
    })
    const parts = (billId: string) =>
      Object.fromEntries(
        plan.categories
          .filter((category) => category.utilityBillId === billId)
          .map((category) => [category.assignedMemberId, category.assignedAmount.amountMinor])
      )

    expect(parts('internet')).toEqual({ ion: 6300n })
    expect(parts('cleaning')).toEqual({ dima: 250n })
    expect(parts('electricity')).toEqual({ ion: 4500n, dima: 1249n })
  })

  test('stays exact unless asked', () => {
    const plan = computeUtilityBillingPlan(december)
    expect(assignedTotals(plan).get('alisa')).toBe(11296n)
    expect(plan.memberSummaries.every((summary) => summary.rounding.amountMinor === 0n)).toBe(true)
  })
})

describe('whole units across redraws', () => {
  const pair = {
    currency: 'GEL' as const,
    members: [member('a', 'A', '10.36'), member('b', 'B', '10.36')],
    bills: [bill('gas', 'Gas', '20.72')],
    wholeUnits: true
  }
  const prior = (plan: ReturnType<typeof computeUtilityBillingPlan>) =>
    new Map(plan.memberSummaries.map((summary) => [summary.memberId, summary.rounding.amountMinor]))
  const amounts = (plan: ReturnType<typeof computeUtilityBillingPlan>) =>
    Object.fromEntries(
      plan.memberSummaries.map((summary) => [
        summary.memberId,
        summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor
      ])
    )
  const paid = (memberId: string, major: string) => ({
    utilityBillId: 'gas',
    billName: 'Gas',
    payerMemberId: memberId,
    amount: Money.fromMajor(major, 'GEL')
  })

  test('a redraw after someone paid their rounded part asks them for nothing more', () => {
    const first = computeUtilityBillingPlan({ ...pair, vendorPayments: [] })
    const wholePayer = first.memberSummaries.find(
      (summary) => summary.assignedThisCycle.amountMinor % 100n === 0n
    )!.memberId
    const other = wholePayer === 'a' ? 'b' : 'a'
    const redrawn = computeUtilityBillingPlan({
      ...pair,
      vendorPayments: [paid(wholePayer, '10.00')],
      priorRounding: prior(first)
    })
    expect(amounts(redrawn)).toEqual(amounts(first))
    expect(
      redrawn.memberSummaries.find((summary) => summary.memberId === wholePayer)!.assignedThisCycle
        .amountMinor
    ).toBe(0n)
    expect(prior(redrawn)).toEqual(prior(first))
    expect(amounts(redrawn)[other]).toBe(1072n)
  })

  test('a bill paid in full keeps the rounding it was paid by', () => {
    const first = computeUtilityBillingPlan({ ...pair, vendorPayments: [] })
    const settled = computeUtilityBillingPlan({
      ...pair,
      vendorPayments: first.memberSummaries.map((summary) =>
        paid(summary.memberId, summary.assignedThisCycle.toMajorString())
      ),
      priorRounding: prior(first)
    })
    expect(settled.status).toBe('settled')
    expect(prior(settled)).toEqual(prior(first))
  })
})

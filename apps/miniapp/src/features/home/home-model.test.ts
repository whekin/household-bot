import { describe, expect, test } from 'bun:test'

import { dashboard, period, unresolved } from '../../test/dashboard-fixtures'
import { buildHomeModel, buysSummary, paymentWindows } from './home-model'

const today = (day: number, month = 10) => ({ year: 2026, month, day })

describe('buildHomeModel', () => {
  test('owes what paymentPeriods lists for the member, counting days to the due date', () => {
    const model = buildHomeModel({
      dashboard: dashboard({ paymentPeriods: [period('2026-10', { utilities: '55.33' })] }),
      memberId: 'me',
      today: today(6)
    })

    expect(model.status).toBe('due')
    expect(model.totalDueMajor).toBe('55.33')
    expect(model.obligations).toEqual([
      expect.objectContaining({
        kind: 'utilities',
        dueDate: '2026-10-10',
        daysLeft: 4,
        overdue: false
      })
    ])
  })

  test('marks an older month and a passed due date as overdue and lists them first', () => {
    const model = buildHomeModel({
      dashboard: dashboard({
        paymentPeriods: [
          period('2026-10', { utilities: '55.33', rent: '800.00' }),
          period('2026-09', { utilities: '61.20', current: false })
        ]
      }),
      memberId: 'me',
      today: today(16)
    })

    expect(model.status).toBe('overdue')
    expect(model.totalDueMajor).toBe('916.53')
    expect(model.obligations.map((entry) => [entry.key, entry.overdue])).toEqual([
      ['2026-09:utilities', true],
      ['2026-10:utilities', true],
      ['2026-10:rent', false]
    ])
  })

  test('ignores other members and settled rows', () => {
    const summary = period('2026-10')
    summary.kinds[1]!.unresolvedMembers = [
      unresolved('someone-else', '40.00'),
      { ...unresolved('me', '0.00'), effectivelySettled: true }
    ]
    const model = buildHomeModel({
      dashboard: dashboard({ paymentPeriods: [summary] }),
      memberId: 'me',
      today: today(6)
    })

    expect(model.status).toBe('clear')
    expect(model.obligations).toEqual([])
  })

  test('when clear, points at the next window that has not opened yet', () => {
    const model = buildHomeModel({
      dashboard: dashboard(),
      memberId: 'me',
      today: today(12)
    })

    expect(model.next).toEqual({
      kind: 'rent',
      startDate: '2026-10-15',
      endDate: '2026-10-20',
      estimateMajor: '800.00'
    })
  })

  test("after rent, the next window is next month's utilities without an estimate", () => {
    const model = buildHomeModel({ dashboard: dashboard(), memberId: 'me', today: today(25) })

    expect(model.next).toEqual({
      kind: 'utilities',
      startDate: '2026-11-01',
      endDate: '2026-11-10',
      estimateMajor: null
    })
  })

  test("offers this month's rent ahead before its window, with the day the rate is fixed", () => {
    const model = buildHomeModel({
      dashboard: dashboard({ rentSourceCurrency: 'USD' }),
      memberId: 'me',
      today: today(7)
    })

    expect(model.rentAhead).toEqual(
      expect.objectContaining({
        key: '2026-10:rent:ahead',
        kind: 'rent',
        amountMajor: '800.00',
        dueDate: '2026-10-20',
        ahead: true,
        rateFixedOn: '2026-10-15'
      })
    )
    expect(model.status).toBe('clear')
  })

  test('rent paid ahead leaves nothing to offer and drops its window from "next"', () => {
    const paid = dashboard()
    paid.rentBillingState.memberSummaries[0]!.paidMajor = '800.00'
    paid.rentBillingState.memberSummaries[0]!.remainingMajor = '0.00'
    const model = buildHomeModel({ dashboard: paid, memberId: 'me', today: today(7) })

    expect(model.rentAhead).toBeNull()
    expect(model.paidThisPeriod).toEqual([{ kind: 'rent', amountMajor: '800.00' }])
    expect(model.next?.kind).toBe('utilities')
  })

  test('once the rent window opens, rent is owed, not offered ahead', () => {
    const model = buildHomeModel({
      dashboard: dashboard({ paymentPeriods: [period('2026-10', { rent: '800.00' })] }),
      memberId: 'me',
      today: today(16)
    })

    expect(model.rentAhead).toBeNull()
    expect(model.obligations.map((entry) => entry.key)).toEqual(['2026-10:rent'])
  })

  test('lists only my unpaid plan bills, with provider details matched by name', () => {
    const model = buildHomeModel({
      dashboard: dashboard({
        paymentPeriods: [period('2026-10', { utilities: '55.33' })],
        utilityCategories: [
          {
            slug: 'water',
            name: 'Water',
            providerName: 'GWP',
            customerNumber: '998877',
            paymentLink: null,
            note: null
          }
        ],
        utilityBillingPlan: {
          version: 1,
          status: 'active',
          dueDate: '2026-10-10',
          updatedFromVersion: null,
          reason: null,
          memberSummaries: [],
          categories: [
            {
              utilityBillId: 'water',
              billName: 'water ',
              billTotalMajor: '42.00',
              assignedAmountMajor: '42.00',
              remainingAmountMajor: '42.00',
              assignedMemberId: 'me',
              assignedDisplayName: 'me',
              paidAmountMajor: '0.00',
              isFullAssignment: true,
              splitGroupId: null
            },
            {
              utilityBillId: 'internet',
              billName: 'Internet',
              billTotalMajor: '80.00',
              assignedAmountMajor: '13.33',
              remainingAmountMajor: '0.00',
              assignedMemberId: 'me',
              assignedDisplayName: 'me',
              paidAmountMajor: '13.33',
              isFullAssignment: false,
              splitGroupId: 'internet'
            }
          ]
        }
      }),
      memberId: 'me',
      today: today(6)
    })

    expect(model.myBills).toEqual([
      expect.objectContaining({
        billId: 'water',
        amountMajor: '42.00',
        providerName: 'GWP',
        customerNumber: '998877'
      })
    ])
  })
})

describe('paymentWindows', () => {
  test('starts the utilities window in the previous month when the reminder day is after the due day', () => {
    const [utilities] = paymentWindows(
      { utilitiesReminderDay: 28, utilitiesDueDay: 5, rentWarningDay: 15, rentDueDay: 20 },
      '2026-03'
    )
    expect(utilities).toEqual({ kind: 'utilities', startDate: '2026-02-28', endDate: '2026-03-05' })
  })
})

describe('buysSummary', () => {
  test('says the direction instead of a sign and follows the house policy', () => {
    const owed = dashboard()
    owed.members[0]!.purchaseOffsetMajor = '-40.00'
    expect(buysSummary(owed, 'me')).toEqual({
      buysBalanceMajor: '-40.00',
      buysDirection: 'owed',
      buysSettleThrough: 'utilities'
    })

    const owes = dashboard({ paymentBalanceAdjustmentPolicy: 'separate' })
    owes.members[0]!.purchaseOffsetMajor = '12.50'
    expect(buysSummary(owes, 'me')).toMatchObject({
      buysDirection: 'owe',
      buysSettleThrough: 'direct'
    })
  })
})

test('partial rent shows the amount the confirmation records and carries the quoted revision', () => {
  const month = period('2026-10', { rent: '89.75' })
  month.kinds[0]!.unresolvedMembers[0]!.suggestedAmountMajor = '90.00'
  month.kinds[0]!.revision = 'quote123'
  const model = buildHomeModel({
    dashboard: dashboard({ paymentPeriods: [month] }),
    memberId: 'me',
    today: today(18)
  })
  expect(model.totalDueMajor).toBe('90.00')
  expect(model.obligations[0]).toMatchObject({ amountMajor: '90.00', revision: 'quote123' })
})

test('a pending rent review keeps utilities payable and hides the advance shortcut', () => {
  const input = dashboard({
    purchaseReview: { kind: 'rent', period: '2026-10', approved: 1, reviewers: 3 },
    paymentPeriods: [period('2026-10', { utilities: '55.33', rent: '800.00' })]
  })
  for (const day of [6, 18]) {
    const model = buildHomeModel({ dashboard: input, memberId: 'me', today: today(day) })
    expect(model.totalDueMajor).toBe('55.33')
    expect(model.obligations.map((o) => o.kind)).toEqual(['utilities'])
    expect(model.rentAhead).toBeNull()
  }
})

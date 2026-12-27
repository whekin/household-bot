import { describe, expect, test } from 'bun:test'

import type { FinanceDashboard, LedgerHistoryEntry } from '@household/application'
import { Money, nowInstant } from '@household/domain'

import { explainShare, listLedger } from './agent-ledger-tools'
import { maxTokensInText } from './openai-token-bounds'

const gel = (major: string) => Money.fromMajor(major, 'GEL')
const members = [
  { id: 'nina', displayName: 'Нина' },
  { id: 'luka', displayName: 'Лука' }
].map((member) => ({ ...member, telegramUserId: member.id, rentShareWeight: 1, isAdmin: false }))

function entry(patch: Partial<LedgerHistoryEntry> & { id: string }): LedgerHistoryEntry {
  return {
    kind: 'payment',
    date: '2026-07-18',
    billingPeriod: '2026-07',
    memberId: 'nina',
    amount: gel('455.00'),
    title: null,
    ...(patch.kind && patch.kind !== 'payment' ? {} : { paymentKind: 'rent' as const }),
    ...patch
  }
}

function ledger(entries: LedgerHistoryEntry[], periodsWithoutBilling: string[] = []) {
  const asked: Array<{ fromPeriod: string; toPeriod: string }> = []
  const month = {
    memberId: 'nina',
    displayName: 'Нина',
    rentShare: gel('455.00'),
    utilityShare: gel('30.00'),
    purchaseOffset: gel('-12.50'),
    netDue: gel('472.50'),
    paid: gel('472.50'),
    remaining: gel('0.00')
  }
  const read = (args: Record<string, unknown>) =>
    listLedger(
      {
        timezone: 'Asia/Tbilisi',
        financeService: {
          listMembers: async () => members,
          listLedgerHistory: async (input) => {
            asked.push(input)
            return { periods: [], periodsWithoutBilling, entries }
          },
          listCycleHistory: async () =>
            ['2026-08', '2026-07', '2026-05'].map((period) => ({
              period,
              members: [month]
            })) as never
        }
      },
      args
    ) as Promise<Record<string, any>>
  return { asked, read }
}

describe('listLedger', () => {
  test('answers for one member over several months, with exact totals and what they were for', async () => {
    const { asked, read } = ledger([
      entry({ id: 'a' }),
      entry({ id: 'b', amount: gel('0.10') }),
      entry({ id: 'c', memberId: 'luka' }),
      entry({ id: 'd', kind: 'purchase', title: 'Порошок', amount: gel('0.20') })
    ])
    const result = await read({
      from_period: '2026-06',
      to_period: '2026-08',
      member_id: 'nina',
      kind: 'payment'
    })

    expect(asked).toEqual([{ fromPeriod: '2026-06', toPeriod: '2026-08' }])
    expect(result).toMatchObject({
      covered: '2026-06..2026-08',
      complete: true,
      totals: [{ who: 'Нина', kind: 'payment:rent', amount: '455.10 GEL', count: 2 }]
    })
    expect(result.closedMonths.map((month: { month: string }) => month.month)).toEqual([
      '2026-08',
      '2026-07'
    ])
    expect(result.closedMonths[0]).toMatchObject({ purchases: '-12.50', due: '472.50' })
    expect(result.rows).toEqual([
      ['2026-07-18', '2026-07', 'payment:rent', 'Нина', '455.00 GEL', null],
      ['2026-07-18', '2026-07', 'payment:rent', 'Нина', '0.10 GEL', null]
    ])
  })

  test('keeps rounding corrections out of what was paid, and shows them apart', async () => {
    const { read } = ledger([
      entry({ id: 'a', paymentKind: 'utilities', amount: gel('30.00') }),
      entry({
        id: 'b',
        paymentKind: 'utilities',
        amount: gel('0.04'),
        isRoundingAdjustment: true
      })
    ])
    const { totals, rows } = await read({ member_id: 'nina' })
    expect(totals).toEqual([
      { who: 'Нина', kind: 'payment:utilities', amount: '30.00 GEL', count: 1 },
      {
        who: 'Нина',
        kind: 'rounding correction:utilities',
        amount: '0.04 GEL',
        count: 1,
        note: 'not money anyone paid'
      }
    ])
    expect(rows).toHaveLength(2)
  })

  test('says when rows were cut, while the totals still cover everything', async () => {
    const { read } = ledger(
      Array.from({ length: 75 }, (_, index) =>
        entry({ id: `p${index}`, kind: 'purchase', title: 'Хлеб', amount: gel('1.01') })
      )
    )
    const result = await read({ kind: 'purchase' })
    expect(result).toMatchObject({ complete: false, olderRowsNotShown: 15 })
    expect(result.rows).toHaveLength(60)
    expect(result.totals).toEqual([
      { who: 'Нина', kind: 'purchase', amount: '75.75 GEL', count: 75 }
    ])
  })

  test('never claims more months than it read', async () => {
    const { asked, read } = ledger([], ['2025-10'])
    expect(await read({ from_period: '2025-01', to_period: '2026-08' })).toMatchObject({
      covered: '2025-09..2026-08',
      complete: false,
      notRead: '2025-01..2025-08',
      monthsWithNoBillsKept: ['2025-10']
    })
    expect(asked).toEqual([{ fromPeriod: '2025-09', toPeriod: '2026-08' }])
  })

  test('reads the current and previous month by default, and one month when only it is named', async () => {
    const { asked, read } = ledger([])
    await read({})
    await read({ to_period: '2026-07' })
    const today = nowInstant().toZonedDateTimeISO('Asia/Tbilisi').toPlainDate()
    expect(asked).toEqual([
      {
        fromPeriod: today.subtract({ months: 1 }).toString().slice(0, 7),
        toPeriod: today.toString().slice(0, 7)
      },
      { fromPeriod: '2026-07', toPeriod: '2026-07' }
    ])
  })

  test('rejects what it cannot read', async () => {
    const { read } = ledger([])
    expect(await read({ from_period: 'июнь' })).toMatchObject({ error: 'invalid_period' })
    expect(await read({ from_period: '2026-08', to_period: '2026-06' })).toEqual({
      error: 'from_period_is_after_to_period'
    })
    expect(await read({ member_id: 'ghost' })).toEqual({ error: 'unknown_member_id' })
  })

  test('gives ids only on request, and none for money that is not a payment record', async () => {
    const { read } = ledger([
      entry({ id: 'payment-1' }),
      entry({ id: 'fact-1', title: 'Газ', paidToProvider: true })
    ])
    expect(JSON.stringify(await read({}))).not.toContain('payment-1')
    const result = await read({ include_ids: true })
    expect(result.rows.map((row: unknown[]) => row.slice(-2))).toEqual([
      [null, 'payment-1'],
      ['straight to the provider: Газ', null]
    ])
  })

  test('half a year of one member stays cheap to send back', async () => {
    const { read } = ledger(
      Array.from({ length: 14 }, (_, index) => entry({ id: `payment-${index}` }))
    )
    const result = await read({
      from_period: '2026-03',
      to_period: '2026-08',
      member_id: 'nina',
      kind: 'payment'
    })
    expect(maxTokensInText(JSON.stringify(result))).toBeLessThan(1_600)
  })
})

describe('explainShare', () => {
  const dashboard = {
    period: '2026-07',
    currency: 'GEL',
    paymentBalanceAdjustmentPolicy: 'utilities',
    members: [
      {
        memberId: 'nina',
        displayName: 'Нина',
        daysPresent: 31,
        rentShare: gel('455.00'),
        utilityShare: gel('32.00'),
        purchaseOffset: gel('15.00'),
        netDue: gel('502.00'),
        paid: gel('455.00'),
        remaining: gel('47.00')
      }
    ],
    ledger: [
      { id: 'gas', kind: 'utility', title: 'Газ', displayAmount: gel('64.00') },
      { id: 'soap', kind: 'purchase', title: 'Порошок', displayAmount: gel('30.00') }
    ],
    balanceMovements: [
      {
        memberId: 'nina',
        period: '2026-07',
        kind: 'purchase',
        sourceId: 'soap',
        title: 'Порошок',
        byMemberId: 'luka',
        amountMinor: 1500n
      }
    ],
    utilityBillingPlan: {
      memberSummaries: [
        {
          memberId: 'nina',
          fairShare: gel('47.00'),
          vendorPaid: gel('0.00'),
          assignedThisCycle: gel('47.00'),
          projectedDeltaAfterPlan: gel('0.00'),
          rounding: gel('0.00')
        }
      ]
    }
  } as unknown as FinanceDashboard

  test('names the parts the finance service computed', () => {
    expect(explainShare(dashboard, members[0]!)).toMatchObject({
      who: 'Нина',
      month: '2026-07',
      daysAtHome: 31,
      utilitiesShare: '32.00',
      householdUtilityBills: ['Газ: 64.00'],
      purchases: {
        total: '15.00',
        countedIn: 'utilities',
        carriedFromEarlierMonths: '0.00',
        thisMonth: [{ what: 'Порошок', share: '15.00', of: '30.00' }]
      },
      utilitiesPayment: { shareWithPurchases: '47.00', toTransfer: '47.00' },
      remaining: '47.00'
    })
  })

  test('explains nothing while the bill waits for its purchase review', () => {
    const waiting = { ...dashboard, purchaseReview: { kind: 'utilities' } } as never
    expect(explainShare(waiting, members[0]!)).toEqual({ status: 'review_pending' })
    expect(explainShare(dashboard, members[1]!)).toEqual({ status: 'no_share_in_this_month' })
  })
})

import { describe, expect, test } from 'bun:test'

import { instantFromIso } from '@household/domain'

import { ledgerHistoryTotals, listLedgerHistory } from './ledger-history'

type Repository = Parameters<typeof listLedgerHistory>[0]['repository']

const payment = (id: string, cycleId: string, memberId: string, amountMinor: bigint) => ({
  id,
  cycleId,
  memberId,
  kind: 'rent' as const,
  amountMinor,
  currency: 'GEL' as const,
  recordedAt: instantFromIso('2026-07-18T10:00:00Z')
})

const purchase = (id: string, occurredAt: string, billingPeriod: string, payer = 'nina') => ({
  id,
  cycleId: null,
  createdByMemberId: payer,
  payerMemberId: payer,
  amountMinor: 1050n,
  currency: 'GEL' as const,
  description: 'Порошок',
  occurredAt: instantFromIso(occurredAt),
  recordedAt: instantFromIso(occurredAt),
  billingPeriod,
  billingPeriodOverride: null,
  coreVersion: 1
})

function repository(overrides: Partial<Repository> = {}): Repository {
  const cycles = [
    { id: 'c6', period: '2026-06', currency: 'GEL' as const, closedAt: '2026-07-01' },
    { id: 'c7', period: '2026-07', currency: 'GEL' as const, closedAt: '2026-08-01' },
    { id: 'c9', period: '2026-09', currency: 'GEL' as const }
  ]
  const only = <T extends { cycleId: string }>(rows: T[], ids: readonly string[]) =>
    rows.filter((row) => ids.includes(row.cycleId))
  return {
    listCycles: async () => cycles as never,
    listPaymentRecordsForCycles: async (ids) =>
      only(
        [
          payment('p6', 'c6', 'nina', 45500n),
          payment('p7', 'c7', 'nina', 45501n),
          payment('p7-luka', 'c7', 'luka', 1n)
        ],
        ids
      ),
    listUtilityBillsForCycles: async (ids) =>
      ids.map((cycleId) => ({
        cycleId,
        bills:
          cycleId === 'c7'
            ? [
                {
                  id: 'gas',
                  billName: 'Газ',
                  amountMinor: 2030n,
                  currency: 'GEL' as const,
                  createdByMemberId: 'luka',
                  createdAt: instantFromIso('2026-07-04T10:00:00Z')
                }
              ]
            : []
      })) as never,
    listUtilityVendorPaymentFactsForCycles: async (ids) =>
      only(
        [
          { id: 'direct', cycleId: 'c7', paymentRecordId: null },
          { id: 'inside-a-payment', cycleId: 'c7', paymentRecordId: 'p7' }
        ].map((fact) => ({
          ...fact,
          utilityBillId: 'gas',
          billName: 'Газ',
          payerMemberId: 'nina',
          amountMinor: 2030n,
          currency: 'GEL' as const,
          recordedAt: instantFromIso('2026-07-05T10:00:00Z')
        })),
        ids
      ) as never,
    listParsedPurchases: async () => [
      purchase('september', '2026-09-10T10:00:00Z', '2026-10'),
      purchase('august', '2026-08-31T19:00:00Z', '2026-09'),
      // 1 September in Tbilisi, still 31 August in UTC.
      purchase('midnight', '2026-08-31T21:00:00Z', '2026-09', 'luka')
    ],
    listRepayments: async () =>
      [
        { id: 'sent', status: 'confirmed', occurredOn: '2026-09-02' },
        { id: 'unconfirmed', status: 'pending', occurredOn: '2026-09-03' }
      ].map((record) => ({
        ...record,
        kind: 'transfer',
        fromMemberId: 'luka',
        toMemberId: 'nina',
        amountMinor: 700n,
        currency: 'GEL',
        requestId: null,
        createdAt: '2026-09-02T10:00:00Z'
      })) as never,
    ...overrides
  }
}

const list = (fromPeriod: string, toPeriod: string) =>
  listLedgerHistory({
    repository: repository(),
    timezone: 'Asia/Tbilisi',
    billingPeriodOf: (record) => record.billingPeriod ?? '',
    fromPeriod,
    toPeriod
  })

describe('listLedgerHistory', () => {
  test('reads closed months, and says which months had no bills', async () => {
    const history = await list('2026-05', '2026-08')
    expect(history.periods).toEqual(['2026-06', '2026-07'])
    expect(history.periodsWithoutBilling).toEqual(['2026-05', '2026-08'])
    expect(history.entries.map((entry) => entry.id)).toEqual([
      'august',
      'p6',
      'p7',
      'p7-luka',
      'direct',
      'gas'
    ])
  })

  test('takes purchases by the local day they were made, not by their bill', async () => {
    const history = await list('2026-09', '2026-09')
    expect(history.entries.map((entry) => [entry.id, entry.date, entry.billingPeriod])).toEqual([
      ['september', '2026-09-10', '2026-10'],
      ['sent', '2026-09-02', '2026-09'],
      ['midnight', '2026-09-01', '2026-09']
    ])
  })

  test('counts money paid straight to a provider once', async () => {
    const { entries } = await list('2026-07', '2026-07')
    expect(entries.filter((entry) => entry.paidToProvider).map((entry) => entry.id)).toEqual([
      'direct'
    ])
  })
})

test('ledgerHistoryTotals adds exact minor units per member, kind and currency', async () => {
  const { entries } = await list('2026-06', '2026-07')
  const totals = ledgerHistoryTotals([...entries, { ...entries[0]!, id: 'again' }]).map((total) => [
    total.memberId,
    total.kind,
    total.paymentKind,
    total.amount.toMajorString(),
    total.count
  ])
  expect(totals).toEqual([
    ['nina', 'payment', 'rent', '1365.01', 3],
    ['luka', 'payment', 'rent', '0.01', 1],
    ['nina', 'payment', 'utilities', '20.30', 1],
    [null, 'utility', undefined, '20.30', 1]
  ])
})

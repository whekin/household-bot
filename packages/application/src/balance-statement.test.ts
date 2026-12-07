import { describe, expect, test } from 'bun:test'

import { Money } from '@household/domain'

import { buildBalanceStatement } from './balance-statement'
import type { FinanceBalanceMovement, FinanceDashboard } from './finance-command-service'

const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')

function dashboard(movements: FinanceBalanceMovement[]): FinanceDashboard {
  const member = (memberId: string, displayName: string, offset: bigint) =>
    ({ memberId, displayName, purchaseOffset: gel(offset) }) as FinanceDashboard['members'][number]
  return {
    period: '2026-12',
    currency: 'GEL',
    paymentBalanceAdjustmentPolicy: 'utilities',
    members: [member('a', 'Алиса', 900n), member('b', 'Борис', -900n)],
    ledger: [
      {
        id: 'soap',
        kind: 'purchase',
        title: 'Мыло',
        memberId: 'b',
        payerMemberId: 'b',
        amount: gel(3000n),
        currency: 'GEL',
        displayAmount: gel(3000n),
        displayCurrency: 'GEL',
        fxRateMicros: null,
        fxEffectiveDate: null,
        actorDisplayName: 'Борис',
        occurredAt: '2026-11-03T10:00:00Z',
        paymentKind: null
      }
    ],
    balanceMovements: movements
  } as unknown as FinanceDashboard
}

const movement = (
  input: Partial<FinanceBalanceMovement> &
    Pick<FinanceBalanceMovement, 'memberId' | 'period' | 'amountMinor'>
): FinanceBalanceMovement => ({
  kind: 'purchase',
  sourceId: null,
  title: null,
  ...input
})

describe('balance statement', () => {
  test('walks each member month by month and ends at their balance', () => {
    const statement = buildBalanceStatement(
      dashboard([
        // November: Борис bought soap for three; Алиса paid 4 ₾ over her share.
        movement({
          memberId: 'a',
          period: '2026-11',
          amountMinor: 1000n,
          sourceId: 'soap',
          title: 'Мыло'
        }),
        movement({
          memberId: 'b',
          period: '2026-11',
          amountMinor: -1000n,
          sourceId: 'soap',
          title: 'Мыло'
        }),
        movement({
          memberId: 'b',
          period: '2026-11',
          amountMinor: -1000n,
          sourceId: 'soap',
          title: 'Мыло'
        }),
        movement({
          memberId: 'a',
          period: '2026-11',
          kind: 'month_settled',
          amountMinor: -400n,
          month: { kind: 'utilities', shareMinor: 10000n, paidMinor: 10400n, remainingMinor: 0n }
        }),
        // December: a transfer from Борис to Алиса.
        movement({
          memberId: 'a',
          period: '2026-12',
          kind: 'transfer',
          amountMinor: 300n,
          sourceId: 't1'
        }),
        movement({
          memberId: 'b',
          period: '2026-12',
          kind: 'transfer',
          amountMinor: -300n,
          sourceId: 't1'
        })
      ])
    )

    const [alice, boris] = statement.members
    expect(
      alice!.months.map((month) => [month.period, month.openingMinor, month.closingMinor])
    ).toEqual([
      ['2026-11', 0n, 600n],
      ['2026-12', 600n, 900n]
    ])
    expect(alice!.balanceMinor).toBe(900n)
    expect(alice!.months[0]!.settled).toEqual({
      kind: 'utilities',
      shareMinor: 10000n,
      paidMinor: 10400n,
      remainingMinor: 0n,
      amountMinor: -400n
    })
    expect(alice!.months[1]!.transfersMinor).toBe(300n)

    // The payer's per-member movements read as one line, with the purchase behind it.
    expect(boris!.months[0]!.items).toEqual([
      {
        kind: 'purchase',
        sourceId: 'soap',
        title: 'Мыло',
        amountMinor: -2000n,
        purchaseAmountMinor: 3000n,
        payerMemberId: 'b',
        payerDisplayName: 'Борис',
        occurredAt: '2026-11-03T10:00:00Z'
      }
    ])
    expect(boris!.balanceMinor).toBe(-2300n)
  })
})

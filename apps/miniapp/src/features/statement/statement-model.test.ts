import { describe, expect, test } from 'bun:test'

import type { MiniAppBalanceStatement, MiniAppBalanceStatementMonth } from '@/api'
import { demoScenarioIds, getDemoScenarioState } from '@/demo/miniapp-demo'
import {
  monthAddsUp,
  monthSummary,
  orderedMembers,
  pickMember,
  signedParts,
  statementMonth,
  statementMonths
} from './statement-model'

function month(
  period: string,
  input: Partial<MiniAppBalanceStatementMonth> = {}
): MiniAppBalanceStatementMonth {
  return {
    period,
    openingMajor: '0.00',
    closingMajor: '0.00',
    purchasesMajor: '0.00',
    transfersMajor: '0.00',
    settledOutsideMajor: '0.00',
    settled: null,
    items: [],
    ...input
  }
}

function statement(): MiniAppBalanceStatement {
  return {
    period: '2026-12',
    currency: 'GEL',
    policy: 'utilities',
    members: [
      {
        memberId: 'el',
        displayName: 'El',
        balanceMajor: '22.04',
        months: [
          month('2026-11', {
            openingMajor: '0.00',
            purchasesMajor: '102.00',
            transfersMajor: '-31.47',
            settled: {
              kind: 'utilities',
              shareMajor: '67.72',
              paidMajor: '116.21',
              remainingMajor: '0.00',
              amountMajor: '-48.49'
            },
            closingMajor: '22.04',
            items: [
              {
                kind: 'purchase',
                sourceId: 'p-1',
                title: 'Groceries',
                amountMajor: '102.00',
                purchaseAmountMajor: '306.00',
                payerMemberId: 'me',
                payerDisplayName: 'Me',
                occurredAt: '2026-11-03T10:00:00.000Z'
              },
              {
                kind: 'transfer',
                sourceId: 't-1',
                title: null,
                amountMajor: '-31.47',
                purchaseAmountMajor: null,
                payerMemberId: null,
                payerDisplayName: null,
                occurredAt: '2026-11-20T10:00:00.000Z'
              }
            ]
          }),
          month('2026-12', {
            openingMajor: '22.04',
            purchasesMajor: '-31.54',
            closingMajor: '-9.50',
            items: [
              {
                kind: 'purchase',
                sourceId: 'p-2',
                title: 'Soap',
                amountMajor: '-31.54',
                purchaseAmountMajor: '47.31',
                payerMemberId: 'el',
                payerDisplayName: 'El',
                occurredAt: '2026-12-02T10:00:00.000Z'
              }
            ]
          })
        ]
      },
      { memberId: 'me', displayName: 'Me', balanceMajor: '0.00', months: [] }
    ]
  }
}

describe('signedParts', () => {
  test('says the sign and the direction, and keeps the amount absolute', () => {
    expect(signedParts('22.04')).toEqual({ sign: '+', absoluteMajor: '22.04', tone: 'owe' })
    expect(signedParts('-31.54')).toEqual({ sign: '−', absoluteMajor: '31.54', tone: 'owed' })
    expect(signedParts('0.00')).toEqual({ sign: '', absoluteMajor: '0.00', tone: 'even' })
  })
})

describe('members', () => {
  test('puts the viewer first', () => {
    expect(orderedMembers(statement(), 'me').map((member) => member.memberId)).toEqual(['me', 'el'])
  })

  test('picks the requested member, else the viewer, else the first one', () => {
    expect(pickMember(statement(), 'el', 'me')?.memberId).toBe('el')
    expect(pickMember(statement(), null, 'me')?.memberId).toBe('me')
    expect(pickMember(statement(), 'gone', 'nobody')?.memberId).toBe('el')
  })
})

describe('statementMonths', () => {
  const el = statement().members[0]!
  const months = statementMonths(statement(), el)

  test('lists months newest first and marks the open bill', () => {
    expect(months.map((entry) => [entry.period, entry.isCurrent])).toEqual([
      ['2026-12', true],
      ['2026-11', false]
    ])
  })

  test('splits the open bill the way /bill does: Purchases + Carried = end balance', () => {
    expect(months[0]!.bill).toEqual({ purchasesMajor: '-31.54', carryMajor: '22.04' })
    expect(months[1]!.bill).toBeNull()
  })

  test('drops zero lines and sorts items by kind', () => {
    const [current, closed] = months
    expect(current!.transfersMajor).toBeNull()
    expect(current!.settledOutsideMajor).toBeNull()
    expect(closed!.transfersMajor).toBe('-31.47')
    expect(closed!.purchases.map((item) => item.title)).toEqual(['Groceries'])
    expect(closed!.transfers.map((item) => item.key)).toEqual(['transfer:t-1'])
  })

  test("marks the member's own purchases", () => {
    expect(months[0]!.purchases[0]!.own).toBe(true)
    expect(months[1]!.purchases[0]!.own).toBe(false)
  })
})

describe('statementMonth', () => {
  test("finds one member's month, or nothing", () => {
    expect(statementMonth(statement(), 'el', '2026-11')?.closingMajor).toBe('22.04')
    expect(statementMonth(statement(), 'me', '2026-11')).toBeNull()
  })
})

describe('monthSummary', () => {
  test('puts transfers and outside repayments together, and leaves out what is zero', () => {
    const [closed, current] = statement().members[0]!.months
    expect(monthSummary({ ...closed!, settledOutsideMajor: '1.47' })).toEqual({
      purchasesMajor: '102.00',
      directMajor: '-30.00',
      settledMajor: '-48.49',
      closingMajor: '22.04'
    })
    expect(monthSummary(current!)).toEqual({
      purchasesMajor: '-31.54',
      directMajor: null,
      settledMajor: null,
      closingMajor: '-9.50'
    })
  })
})

describe('monthAddsUp', () => {
  test('checks opening + movements = closing in minor units', () => {
    const [closed, current] = statement().members[0]!.months
    expect(monthAddsUp(closed!)).toBe(true)
    expect(monthAddsUp(current!)).toBe(true)
    expect(monthAddsUp({ ...current!, closingMajor: '-9.49' })).toBe(false)
  })

  test('holds for every demo scenario, which ends on the dashboard balance', () => {
    for (const id of demoScenarioIds) {
      const { dashboard, statement: demo } = getDemoScenarioState(id, {
        periodOverride: '2026-12'
      })
      for (const member of demo.members) {
        expect(member.months.every(monthAddsUp)).toBe(true)
        expect(member.months.at(-1)?.closingMajor).toBe(member.balanceMajor)
        const line = dashboard.members.find((entry) => entry.memberId === member.memberId)
        expect(member.balanceMajor).toBe(line?.purchaseOffsetMajor ?? '')
        const paid = member.months.flatMap((entry) => (entry.settled ? [entry.settled] : []))
        expect(paid.every((settled) => !settled.paidMajor.startsWith('-'))).toBe(true)
      }
    }
  })
})

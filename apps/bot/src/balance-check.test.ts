import { describe, expect, test } from 'bun:test'

import type { FinanceDashboard } from '@household/application'
import { Money, Temporal } from '@household/domain'

import { createBalanceCheckService } from './balance-check'

function brokenDashboard(): FinanceDashboard {
  return {
    period: '2026-12',
    currency: 'GEL',
    paymentBalanceAdjustmentPolicy: 'utilities',
    members: [
      {
        memberId: 'a',
        displayName: 'a',
        utilityShare: Money.fromMinor(100n, 'GEL'),
        purchaseOffset: Money.zero('GEL')
      }
    ],
    ledger: [],
    utilityBillingPlan: null,
    balanceMovements: []
  } as unknown as FinanceDashboard
}

describe('daily balance check', () => {
  test('logs an error for a broken fact, once a day per household', async () => {
    let clock = Temporal.Instant.from('2026-12-07T10:00:00Z')
    const errors: Array<Record<string, unknown>> = []
    let builds = 0
    const service = createBalanceCheckService({
      householdConfigurationRepository: {
        listHouseholdTargets: async () =>
          [
            { householdId: 'h1', telegramChatId: '-1', locale: 'ru' },
            { householdId: 'h1', telegramChatId: '-1', locale: 'ru' }
          ] as never
      },
      financeServiceForHousehold: () => ({
        generateDashboard: async () => {
          builds += 1
          return brokenDashboard()
        }
      }),
      now: () => clock,
      logger: {
        info: () => {},
        error: (fields: Record<string, unknown>) => errors.push(fields)
      } as never
    })

    await service.tick()
    await service.tick()
    expect(builds).toBe(1)
    expect(errors).toMatchObject([
      {
        event: 'balance_check.failed',
        householdId: 'h1',
        error: 'shares_off_bills: utility shares 100, bills 0'
      }
    ])

    clock = clock.add({ hours: 24 })
    await service.tick()
    expect(builds).toBe(2)
  })
})

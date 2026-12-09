import { findBalanceInconsistencies, type FinanceCommandService } from '@household/application'
import { Temporal } from '@household/domain'
import type { Logger } from '@household/observability'
import type { HouseholdConfigurationRepository } from '@household/ports'

const CHECK_EVERY_HOURS = 24

/**
 * Once a day per household, checks the open month's numbers against the money facts
 * that must always hold (see findBalanceInconsistencies). A broken one is logged as
 * an error, which reaches the operator as an ops alert: wrong balances are found the
 * day they appear, not when someone in the chat notices.
 */
export function createBalanceCheckService(options: {
  householdConfigurationRepository: Pick<HouseholdConfigurationRepository, 'listHouseholdTargets'>
  financeServiceForHousehold: (
    householdId: string
  ) => Pick<FinanceCommandService, 'generateDashboard'>
  now?: () => Temporal.Instant
  logger?: Logger
}): { tick(): Promise<void> } {
  const now = options.now ?? (() => Temporal.Now.instant())
  // Per process: a restart checks again, which is cheap and harmless.
  const checkedAt = new Map<string, Temporal.Instant>()

  async function check(householdId: string) {
    const dashboard = await options.financeServiceForHousehold(householdId).generateDashboard()
    if (!dashboard) return
    const found = findBalanceInconsistencies(dashboard)
    if (found.length === 0) {
      options.logger?.info(
        { event: 'balance_check.passed', householdId, period: dashboard.period },
        'Balances add up'
      )
      return
    }
    options.logger?.error(
      {
        event: 'balance_check.failed',
        householdId,
        period: dashboard.period,
        error: found.map((item) => `${item.check}: ${item.detail}`).join('; ')
      },
      'Balances do not add up'
    )
  }

  return {
    async tick() {
      const targets = await options.householdConfigurationRepository.listHouseholdTargets()
      const householdIds = [...new Set(targets.map((target) => target.householdId))]
      for (const householdId of householdIds) {
        const last = checkedAt.get(householdId)
        if (last && Temporal.Instant.compare(last.add({ hours: CHECK_EVERY_HOURS }), now()) > 0) {
          continue
        }
        checkedAt.set(householdId, now())
        try {
          await check(householdId)
        } catch (error) {
          options.logger?.error(
            { event: 'balance_check.crashed', householdId, error },
            'Could not check balances'
          )
        }
      }
    }
  }
}

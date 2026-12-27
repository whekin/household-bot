import {
  AI_DEFAULT_MODEL,
  AI_DEFAULT_MONTHLY_LIMIT_MICRO_USD,
  type AiBudgetState,
  type AiModel
} from '@household/domain'
import type { AiBudgetRepository } from '@household/ports'

import { createOpenAiClient } from './openai-client'

/** Starts on the default settings with nothing spent; `days` can be filled to simulate spend. */
export function createInMemoryAiBudget(
  initial: { mainModel?: AiModel; monthlyLimitMicroUsd?: bigint } = {}
) {
  const days = new Map<string, bigint>()
  const reported = new Set<string>()
  const reservations: Array<{ model: AiModel; amountMicroUsd: bigint }> = []
  const settings = {
    mainModel: initial.mainModel ?? AI_DEFAULT_MODEL,
    monthlyLimitMicroUsd: initial.monthlyLimitMicroUsd ?? AI_DEFAULT_MONTHLY_LIMIT_MICRO_USD,
    revision: 0
  }
  const state = (day: string): AiBudgetState => ({
    ...settings,
    monthSpentMicroUsd: [...days]
      .filter(([spentOn]) => spentOn.startsWith(day.slice(0, 7)))
      .reduce((sum, [, spent]) => sum + spent, 0n),
    daySpentMicroUsd: days.get(day) ?? 0n
  })

  const repository: AiBudgetRepository = {
    getState: async (day) => state(day),
    async reserve(today, decide) {
      const day = today()
      const decision = decide(state(day))
      if (decision.status === 'reserved') {
        const { model, amountMicroUsd } = decision
        reservations.push({ model, amountMicroUsd })
        days.set(day, (days.get(day) ?? 0n) + amountMicroUsd)
      }
      return { decision, revision: settings.revision, day }
    },
    async settle(input) {
      days.set(input.day, days.get(input.day)! + input.actualMicroUsd - input.reservedMicroUsd)
    },
    async updateSettings(input) {
      Object.assign(settings, input, { revision: settings.revision + 1 })
    },
    async reportOnce(input) {
      const key = `${input.event}:${input.period}:${input.revision}`
      if (reported.has(key)) return false
      reported.add(key)
      return true
    }
  }

  return { days, reservations, repository }
}

export function createTestOpenAiClient(
  overrides: Partial<Parameters<typeof createOpenAiClient>[0]> = {}
) {
  return createOpenAiClient({
    apiKey: 'test-key',
    budget: createInMemoryAiBudget().repository,
    ...overrides
  })
}

/** Today's spend at a level where the main model, or any model, no longer fits. */
export function spendToday(budget: ReturnType<typeof createInMemoryAiBudget>, microUsd: bigint) {
  budget.days.set(new Date().toISOString().slice(0, 10), microUsd)
}

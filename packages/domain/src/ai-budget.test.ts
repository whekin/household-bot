import { describe, expect, test } from 'bun:test'

import {
  AI_MODELS,
  aiActualMicroUsd,
  aiBudgetMode,
  aiWorstCaseMicroUsd,
  decideAiRequest,
  isAiModel,
  parseAiMonthlyLimit,
  type AiBudgetState,
  type AiRequestNeeds
} from './ai-budget'

const state = (patch: Partial<AiBudgetState> = {}): AiBudgetState => ({
  mainModel: 'gpt-6.1-terra',
  monthlyLimitMicroUsd: 1_000_000n,
  revision: 0,
  monthSpentMicroUsd: 0n,
  daySpentMicroUsd: 0n,
  ...patch
})

// Worst case: Luna 1000, Terra 10000, Sol 20000 micro-dollars.
const needs: AiRequestNeeds = {
  role: 'assistant',
  maxInputTokens: () => 4000,
  maxOutputTokens: 1000
}
const at = (patch: Partial<AiBudgetState>, more: Partial<AiRequestNeeds> = {}) =>
  decideAiRequest(state(patch), { ...needs, ...more })

describe('decideAiRequest', () => {
  test.each([
    // The main model fits its share exactly, and one micro-dollar less does not.
    [{ daySpentMicroUsd: 90_000n }, 'gpt-6.1-terra', 10_000n, null],
    [{ daySpentMicroUsd: 90_001n }, 'gpt-6-luna', 1_000n, 'day'],
    [{ monthSpentMicroUsd: 790_000n }, 'gpt-6.1-terra', 10_000n, null],
    [{ monthSpentMicroUsd: 790_001n }, 'gpt-6-luna', 1_000n, 'month'],
    [{ mainModel: 'gpt-6.2-sol', daySpentMicroUsd: 80_000n }, 'gpt-6.2-sol', 20_000n, null],
    [{ mainModel: 'gpt-6.2-sol', daySpentMicroUsd: 80_001n }, 'gpt-6-luna', 1_000n, 'day'],
    // The economy model runs up to 98% of the limit, 15% of it a day.
    [{ daySpentMicroUsd: 149_000n }, 'gpt-6-luna', 1_000n, 'day'],
    [{ monthSpentMicroUsd: 979_000n }, 'gpt-6-luna', 1_000n, 'month'],
    // As the main model it has no share to run out of.
    [{ mainModel: 'gpt-6-luna', daySpentMicroUsd: 149_000n }, 'gpt-6-luna', 1_000n, null]
  ] as const)('%j → %s', (patch, model, amountMicroUsd, economyBecause) => {
    expect(at(patch)).toEqual({ status: 'reserved', model, amountMicroUsd, economyBecause })
  })

  test.each([...AI_MODELS])('stops at the limit whatever the main model is: %s', (mainModel) => {
    expect(at({ mainModel, daySpentMicroUsd: 149_001n })).toEqual({
      status: 'refused',
      period: 'day'
    })
    expect(at({ mainModel, monthSpentMicroUsd: 979_001n })).toEqual({
      status: 'refused',
      period: 'month'
    })
  })

  test.each([...AI_MODELS])(
    'sorts messages on Terra, then Luna, with %s as the main model',
    (mainModel) => {
      const model = (daySpentMicroUsd: bigint) => {
        const decision = at({ mainModel, daySpentMicroUsd }, { role: 'classifier' })
        return decision.status === 'reserved' ? decision.model : decision.status
      }
      expect([model(0n), model(90_001n), model(149_001n)]).toEqual([
        'gpt-6.1-terra',
        'gpt-6-luna',
        'refused'
      ])
    }
  )

  test('keeps a conversation on the economy model once it moved', () => {
    expect(at({}, { economyOnly: true })).toMatchObject({
      model: 'gpt-6-luna',
      economyBecause: null
    })
  })
})

describe('aiBudgetMode', () => {
  test('follows spend and limit', () => {
    expect(aiBudgetMode(state())).toBe('main')
    expect(aiBudgetMode(state({ daySpentMicroUsd: 95_000n }))).toBe('economy')
    expect(aiBudgetMode(state({ monthSpentMicroUsd: 850_000n }))).toBe('economy')
    expect(aiBudgetMode(state({ daySpentMicroUsd: 150_000n }))).toBe('paused_day')
    expect(aiBudgetMode(state({ monthSpentMicroUsd: 980_000n }))).toBe('paused_month')
    expect(
      aiBudgetMode(state({ monthSpentMicroUsd: 1_000_000n, monthlyLimitMicroUsd: 2_000_000n }))
    ).toBe('main')
    expect(aiBudgetMode(state({ mainModel: 'gpt-6-luna', daySpentMicroUsd: 95_000n }))).toBe('main')
  })

  test.each([...AI_MODELS])('%s can answer at the lowest limit an admin can set', (mainModel) => {
    expect(aiBudgetMode(state({ mainModel, monthlyLimitMicroUsd: 500_000n }))).toBe('main')
  })
})

describe('AI prices', () => {
  test('differ per model, for the worst case and the real one', () => {
    const cost = (model: (typeof AI_MODELS)[number]) => [
      aiWorstCaseMicroUsd(model, { maxInputTokens: 4000, maxOutputTokens: 1000 }),
      // 1000 plain, 2000 cached, 400 written, 100 output.
      aiActualMicroUsd(model, {
        inputTokens: 3400,
        cachedTokens: 2000,
        cacheWriteTokens: 400,
        outputTokens: 100
      })
    ]
    expect(cost('gpt-6-luna')).toEqual([1_000n, 220n])
    expect(cost('gpt-6.1-terra')).toEqual([10_000n, 2_100n])
    expect(cost('gpt-6.2-sol')).toEqual([20_000n, 4_200n])
  })

  test('round up, and charge the write rate when writes are not reported', () => {
    const tokens = { inputTokens: 1, cachedTokens: 0, outputTokens: 0 }
    expect(aiActualMicroUsd('gpt-6.1-terra', { ...tokens, cacheWriteTokens: 0 })).toBe(1n)
    expect(aiActualMicroUsd('gpt-6.1-terra', { ...tokens, cacheWriteTokens: null })).toBe(2n)
  })

  test('rise for the whole request past the long-context threshold', () => {
    const cost = (maxInputTokens: number) =>
      aiWorstCaseMicroUsd('gpt-6.1-terra', { maxInputTokens, maxOutputTokens: 1000 })
    expect(cost(272_000)).toBe(345_000n)
    expect(cost(272_001)).toBe(687_503n)
  })
})

test('parseAiMonthlyLimit takes plain dollars from 0.50 to 5', () => {
  expect(['0.50', '1', ' 1.5 ', '5.00'].map(parseAiMonthlyLimit)).toEqual([
    500_000n,
    1_000_000n,
    1_500_000n,
    5_000_000n
  ])
  for (const raw of ['', '0', '0.49', '5.01', '50', '-1', '1e0', '1.005', '1,5', '$1', 'NaN'])
    expect([raw, parseAiMonthlyLimit(raw)]).toEqual([raw, null])
})

test('isAiModel knows only the selectable models', () => {
  expect(isAiModel('gpt-6.2-sol')).toBe(true)
  for (const value of ['gpt-6.3-astra', 'toString', undefined]) expect(isAiModel(value)).toBe(false)
})

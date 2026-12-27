import { parseMajorToMinor } from './display'

/** Models an admin can choose, cheapest first. */
export const AI_MODELS = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'] as const
export type AiModel = (typeof AI_MODELS)[number]

export const AI_DEFAULT_MODEL: AiModel = 'gpt-6.1-terra'
/** Takes over when the main model has used its share of the limit. */
export const AI_ECONOMY_MODEL: AiModel = 'gpt-6-luna'
/**
 * Sorts chat messages whatever the main model is: it runs with reasoning effort `none`,
 * which Sol rejects, and a payment missed there is lost silently.
 */
const AI_CLASSIFIER_MODEL: AiModel = 'gpt-6.1-terra'

export const AI_DEFAULT_MONTHLY_LIMIT_MICRO_USD = 1_000_000n
export const AI_MIN_MONTHLY_LIMIT_MICRO_USD = 500_000n
/** In code on purpose: a typo in the settings must not become an expensive month. */
export const AI_MAX_MONTHLY_LIMIT_MICRO_USD = 5_000_000n

/** Billionths of a dollar per token: $1 per 1M tokens is 1000. */
interface AiModelPrice {
  input: bigint
  cachedInput: bigint
  /** 30-minute prompt cache writes, the default lifetime; the only one the bot uses. */
  cacheWrite: bigint
  output: bigint
}

/**
 * Standard-tier prices, checked 2026-12-27:
 * https://developers.openai.com/api/docs/pricing.md
 */
const PRICES: Record<AiModel, AiModelPrice> = {
  'gpt-6-luna': { input: 100n, cachedInput: 10n, cacheWrite: 125n, output: 500n },
  'gpt-6.1-terra': { input: 1000n, cachedInput: 50n, cacheWrite: 1250n, output: 5000n },
  'gpt-6.2-sol': { input: 2000n, cachedInput: 100n, cacheWrite: 2500n, output: 10000n }
}

/** Above this many input tokens the whole request costs 2x input and 1.5x output. */
const SHORT_CONTEXT_MAX_INPUT_TOKENS = 272_000

export interface AiTokenUsage {
  inputTokens: number
  cachedTokens: number
  /** Null when the response does not say. */
  cacheWriteTokens: number | null
  outputTokens: number
}

export function isAiModel(value: unknown): value is AiModel {
  return (AI_MODELS as readonly unknown[]).includes(value)
}

function microUsd(inputNanoUsd: bigint, outputNanoUsd: bigint, inputTokens: number): bigint {
  const total =
    inputTokens > SHORT_CONTEXT_MAX_INPUT_TOKENS
      ? inputNanoUsd * 2n + (outputNanoUsd * 3n + 1n) / 2n
      : inputNanoUsd + outputNanoUsd
  return (total + 999n) / 1000n
}

/** The most a request can cost: every input token written to the cache, all output used. */
export function aiWorstCaseMicroUsd(
  model: AiModel,
  request: { maxInputTokens: number; maxOutputTokens: number }
): bigint {
  const price = PRICES[model]
  return microUsd(
    BigInt(request.maxInputTokens) * price.cacheWrite,
    BigInt(request.maxOutputTokens) * price.output,
    request.maxInputTokens
  )
}

/** Each input token is billed once: as a cache read, a cache write, or plain input. */
export function aiActualMicroUsd(model: AiModel, usage: AiTokenUsage): bigint {
  const price = PRICES[model]
  const uncached = usage.inputTokens - usage.cachedTokens - (usage.cacheWriteTokens ?? 0)
  return microUsd(
    BigInt(usage.cachedTokens) * price.cachedInput +
      BigInt(usage.cacheWriteTokens ?? 0) * price.cacheWrite +
      // Without a write count, any of the rest may have been a write.
      BigInt(uncached) * (usage.cacheWriteTokens === null ? price.cacheWrite : price.input),
    BigInt(usage.outputTokens) * price.output,
    usage.inputTokens
  )
}

/** "1.50" → 1500000n without a float; null when it is not an amount within the bounds. */
export function parseAiMonthlyLimit(raw: string): bigint | null {
  const cents = parseMajorToMinor(raw)
  const microUsd = cents === null ? null : cents * 10_000n
  return microUsd !== null &&
    microUsd >= AI_MIN_MONTHLY_LIMIT_MICRO_USD &&
    microUsd <= AI_MAX_MONTHLY_LIMIT_MICRO_USD
    ? microUsd
    : null
}

export type AiBudgetPeriod = 'day' | 'month'

export interface AiBudgetState {
  mainModel: AiModel
  monthlyLimitMicroUsd: bigint
  /** Grows with every change of the two settings above. */
  revision: number
  /** Spend in the current UTC month and day, requests in flight at their worst case. */
  monthSpentMicroUsd: bigint
  daySpentMicroUsd: bigint
}

export interface AiRequestNeeds {
  role: 'assistant' | 'classifier'
  /** Stay on the economy model, for a conversation that already moved to it. */
  economyOnly?: boolean
  maxInputTokens: (model: AiModel) => number
  maxOutputTokens: number
}

export type AiRequestDecision =
  | {
      status: 'reserved'
      model: AiModel
      amountMicroUsd: bigint
      /** Which share of the main model ran out, if that is why the economy model answers. */
      economyBecause: AiBudgetPeriod | null
    }
  | { status: 'refused'; period: AiBudgetPeriod }

/** Shares of the monthly limit, in percent. The daily ones keep one evening from eating it all. */
const MAIN_MODEL_SHARE = { month: 80n, day: 10n }
/** The month stops short of the limit: a request can, in theory, cost more than it reserved. */
const TOTAL_SHARE = { month: 98n, day: 15n }

/**
 * Which model a request may use, priced at that model's worst case: the main one within its
 * share of the limit, then the economy one, then none.
 */
export function decideAiRequest(state: AiBudgetState, needs: AiRequestNeeds): AiRequestDecision {
  const priced = (model: AiModel) =>
    aiWorstCaseMicroUsd(model, {
      maxInputTokens: needs.maxInputTokens(model),
      maxOutputTokens: needs.maxOutputTokens
    })
  const exceeded = (
    amountMicroUsd: bigint,
    share: Record<AiBudgetPeriod, bigint>
  ): AiBudgetPeriod | null => {
    const cap = (percent: bigint) => (state.monthlyLimitMicroUsd * percent) / 100n
    if (state.monthSpentMicroUsd + amountMicroUsd > cap(share.month)) return 'month'
    if (state.daySpentMicroUsd + amountMicroUsd > cap(share.day)) return 'day'
    return null
  }

  const preferred = needs.economyOnly
    ? AI_ECONOMY_MODEL
    : needs.role === 'classifier'
      ? AI_CLASSIFIER_MODEL
      : state.mainModel
  let economyBecause: AiBudgetPeriod | null = null
  if (preferred !== AI_ECONOMY_MODEL) {
    const amountMicroUsd = priced(preferred)
    economyBecause = exceeded(amountMicroUsd, MAIN_MODEL_SHARE)
    if (!economyBecause) {
      return { status: 'reserved', model: preferred, amountMicroUsd, economyBecause }
    }
  }

  const amountMicroUsd = priced(AI_ECONOMY_MODEL)
  const period = exceeded(amountMicroUsd, TOTAL_SHARE)
  if (period) return { status: 'refused', period }
  return {
    status: 'reserved',
    model: AI_ECONOMY_MODEL,
    amountMicroUsd,
    // With the economy model chosen as the main one, nothing has changed for anybody.
    economyBecause: state.mainModel === AI_ECONOMY_MODEL ? null : economyBecause
  }
}

export type AiBudgetMode = 'main' | 'economy' | 'paused_day' | 'paused_month'

/** What a usual question to the bot would get right now. */
export function aiBudgetMode(state: AiBudgetState): AiBudgetMode {
  const decision = decideAiRequest(state, {
    role: 'assistant',
    // The prompt, the tools and a few messages of context, at their upper bound.
    maxInputTokens: () => 11_000,
    maxOutputTokens: 700
  })
  if (decision.status === 'refused') {
    return decision.period === 'day' ? 'paused_day' : 'paused_month'
  }
  return decision.model === state.mainModel ? 'main' : 'economy'
}

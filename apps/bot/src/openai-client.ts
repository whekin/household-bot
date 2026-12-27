import {
  AI_ECONOMY_MODEL,
  aiActualMicroUsd,
  decideAiRequest,
  type AiBudgetPeriod,
  type AiModel,
  type AiRequestNeeds,
  type AiTokenUsage
} from '@household/domain'
import type { AiBudgetRepository } from '@household/ports'
import type { Logger } from '@household/observability'

const RESPONSES_URL = 'https://api.openai.com/v1/responses'
const MAX_API_ERROR_MESSAGE_LENGTH = 2_000
/** Requests take turns, so one stuck database call must not hold up all of them. */
const DEFAULT_STORE_TIMEOUT_MS = 5_000
/** OpenAI refuses these before running the model: nothing was billed. */
const UNBILLED_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 429])
/** https://developers.openai.com/api/docs/guides/error-codes.md; the type is often the first. */
const NO_CREDIT_CODES: ReadonlySet<unknown> = new Set([
  'insufficient_quota',
  'credit_balance_exhausted'
])

export interface OpenAiOutputItem {
  type?: string
  name?: string
  call_id?: string
  arguments?: string
  content?: { type?: string; text?: string }[]
}

export interface OpenAiResponse {
  status?: string
  incomplete_details?: { reason?: string } | null
  output?: OpenAiOutputItem[]
  output_text?: string | null
  /** Null when the response carried no usable token counts. */
  tokens: AiTokenUsage | null
  /** The model that answered. */
  model: AiModel
}

export interface OpenAiRequest {
  purpose: 'agent' | 'wake_classifier' | 'utility_image'
  /** Stay on the economy model, for a conversation that already moved to it. */
  economyOnly?: boolean
  /** Responses API fields valid for every model; the client adds model, output cap and tier. */
  body: Record<string, unknown>
  /** Must not be lower than what OpenAI can count for `body`: the reservation rests on it. */
  maxInputTokens: (model: AiModel) => number
  maxOutputTokens: number
  timeoutMs: number
}

export interface OpenAiClient {
  /** Throws `OpenAiBudgetExhaustedError` without calling OpenAI when a cap is reached. */
  respond(request: OpenAiRequest): Promise<OpenAiResponse>
}

/** An expected refusal, already reported to the operator: not a failure to alert about. */
export class OpenAiBudgetExhaustedError extends Error {
  constructor(
    readonly period: AiBudgetPeriod,
    /** The UTC day of the refusal, `YYYY-MM-DD`. */
    readonly day: string,
    /** Revision of the budget settings that refused: new settings, new notice. */
    readonly revision: number
  ) {
    super(`OpenAI ${period} budget is used up`)
  }
}

/** No answer from the AI, whoever is to blame: OpenAI, the network or the spend store. */
export class OpenAiUnavailableError extends Error {}

export class OpenAiRequestError extends OpenAiUnavailableError {
  constructor(
    readonly status: number,
    readonly requestId: string | null,
    readonly apiMessage: string,
    /** Set when only the operator can fix it; the client has then already reported it. */
    readonly accountEvent: 'openai.no_credit' | 'openai.key_rejected' | null = null
  ) {
    super(
      `OpenAI request failed with status ${status}${
        requestId ? ` (request ${requestId})` : ''
      }: ${apiMessage}`
    )
  }
}

async function readRequestError(response: Response): Promise<OpenAiRequestError> {
  const { status } = response
  const body = (await response.text()).trim()
  let error: { message?: unknown; code?: unknown; type?: unknown } = {}
  try {
    error = (JSON.parse(body) as { error?: typeof error } | null)?.error ?? {}
  } catch {}

  const message = typeof error.message === 'string' ? error.message.trim() : ''
  return new OpenAiRequestError(
    status,
    response.headers.get('x-request-id'),
    (message || body || 'OpenAI API returned an empty error body').slice(
      0,
      MAX_API_ERROR_MESSAGE_LENGTH
    ),
    status === 401
      ? 'openai.key_rejected'
      : status === 429 && (NO_CREDIT_CODES.has(error.code) || NO_CREDIT_CODES.has(error.type))
        ? 'openai.no_credit'
        : null
  )
}

function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => deadline.reject(new Error(`The spend store did not answer in ${timeoutMs} ms`)),
    timeoutMs
  )
  return Promise.race([work, deadline.promise]).finally(() => clearTimeout(timer))
}

function readUsage(raw: unknown): AiTokenUsage | null {
  const usage = raw as {
    input_tokens?: unknown
    output_tokens?: unknown
    input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null
  } | null
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

  const inputTokens = count(usage?.input_tokens)
  const outputTokens = count(usage?.output_tokens)
  const cachedTokens = count(usage?.input_tokens_details?.cached_tokens) ?? 0
  const cacheWriteTokens = count(usage?.input_tokens_details?.cache_write_tokens)
  if (
    inputTokens === null ||
    outputTokens === null ||
    cachedTokens + (cacheWriteTokens ?? 0) > inputTokens
  ) {
    return null
  }
  return { inputTokens, cachedTokens, cacheWriteTokens, outputTokens }
}

function unavailable(error: unknown): never {
  if (error instanceof OpenAiUnavailableError || error instanceof OpenAiBudgetExhaustedError) {
    throw error
  }
  throw new OpenAiUnavailableError(error instanceof Error ? error.message : String(error), {
    cause: error
  })
}

/**
 * The only way the bot talks to OpenAI. Every request first reserves its worst-case
 * cost, so the shared key cannot be spent past the admin's limit, and then settles to its
 * real one. The same step picks the model: the main one while its share lasts, then the
 * economy one. A failed request never changes the model, only the budget does.
 */
export function createOpenAiClient(options: {
  apiKey: string
  budget: AiBudgetRepository
  /** Plain news for the operator, as opposed to error logs, which alert on their own. */
  notifyOperator?: (text: string) => Promise<void>
  now?: () => Date
  storeTimeoutMs?: number
  logger?: Pick<Logger, 'info' | 'warn' | 'error'>
}): OpenAiClient {
  const now = options.now ?? (() => new Date())
  const today = () => now().toISOString().slice(0, 10)
  const stored = <T>(work: Promise<T>) =>
    withDeadline(work, options.storeTimeoutMs ?? DEFAULT_STORE_TIMEOUT_MS)
  /** Running requests, with what each still holds at its worst case. */
  const inFlight = new Map<Promise<void>, { day: string; amountMicroUsd: bigint }>()
  /** A switch to the economy model that running requests may or may not turn out to explain. */
  let unconfirmedSwitch: { day: string; needs: AiRequestNeeds } | null = null
  let lastTurn: Promise<unknown> = Promise.resolve()

  async function reserve(needs: AiRequestNeeds) {
    while (true) {
      // Past the deadline the reservation may still land, and then stays counted as spent.
      const { decision, revision, day } = await stored(
        options.budget.reserve(today, (state) => decideAiRequest(state, needs))
      )
      if (decision.status === 'reserved') {
        if (decision.economyBecause) {
          if (inFlight.size === 0) void reportEconomy(decision.economyBecause, day, revision)
          else unconfirmedSwitch = { day, needs }
        }
        const { model, amountMicroUsd } = decision
        const finished = Promise.withResolvers<void>()
        inFlight.set(finished.promise, { day, amountMicroUsd })
        return {
          day,
          model,
          amountMicroUsd,
          finish() {
            inFlight.delete(finished.promise)
            finished.resolve()
            if (unconfirmedSwitch) void inTurn(confirmSwitch).catch(reportFailed)
          }
        }
      }

      // Running requests hold their worst case, several times their real cost. Wait for
      // that room to come back before telling anyone the budget is gone.
      if (inFlight.size > 0) {
        await Promise.race(inFlight.keys())
        continue
      }

      const { period } = decision
      if (await stored(reportOnce('paused', period, day, revision))) {
        options.logger?.error(
          { event: `openai.${period}_budget_exhausted`, day },
          `The AI limit is used up: no AI replies until the next UTC ${period}, or until an ` +
            'admin raises the limit in the mini app'
        )
      }
      throw new OpenAiBudgetExhaustedError(period, day, revision)
    }
  }

  /**
   * With other requests holding their worst case, the main model may well be back in a
   * moment, and that is no news. So a switch is told once spend alone explains it.
   */
  async function confirmSwitch() {
    if (!unconfirmedSwitch) return
    const { day, needs } = unconfirmedSwitch
    const running = [...inFlight.values()]
    // Taken before the state is read: a request settled in between only delays the news.
    const held = (among: typeof running) =>
      among.reduce((sum, request) => sum + request.amountMicroUsd, 0n)
    const heldThisMonth = held(running.filter((r) => r.day.slice(0, 7) === day.slice(0, 7)))
    const heldThisDay = held(running.filter((r) => r.day === day))
    const state = await stored(options.budget.getState(day))
    const decision = decideAiRequest(
      {
        ...state,
        monthSpentMicroUsd: state.monthSpentMicroUsd - heldThisMonth,
        daySpentMicroUsd: state.daySpentMicroUsd - heldThisDay
      },
      needs
    )
    // Refused means even the economy model is out, and that has its own report.
    const confirmed = decision.status === 'reserved' && decision.economyBecause
    if (confirmed || running.length === 0) unconfirmedSwitch = null
    if (confirmed) void reportEconomy(confirmed, day, state.revision)
  }

  function reportOnce(
    event: 'economy' | 'paused',
    period: AiBudgetPeriod,
    day: string,
    revision: number
  ) {
    return options.budget.reportOnce({
      event,
      period: period === 'day' ? day : day.slice(0, 7),
      revision
    })
  }

  async function reportEconomy(period: AiBudgetPeriod, day: string, revision: number) {
    try {
      if (!(await reportOnce('economy', period, day, revision))) return
      options.logger?.info(
        { event: 'openai.economy_model', period, day },
        'The main model has used its share of the AI limit'
      )
      await options.notifyOperator?.(
        `ℹ️ The main AI model has used its share for this UTC ${period}. ` +
          `${AI_ECONOMY_MODEL} answers until the next one.`
      )
    } catch (error) {
      reportFailed(error)
    }
  }

  function reportFailed(error: unknown) {
    options.logger?.warn(
      { event: 'openai.economy_report_failed', error },
      'The operator was not told about the economy model'
    )
  }

  // In turn, so a refusal always sees every request that already holds a reservation.
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = lastTurn.then(work)
    lastTurn = turn.catch(() => {})
    return turn
  }

  return {
    async respond(request) {
      const reservation = await inTurn(() =>
        reserve({
          role: request.purpose === 'wake_classifier' ? 'classifier' : 'assistant',
          economyOnly: request.economyOnly ?? false,
          maxInputTokens: request.maxInputTokens,
          maxOutputTokens: request.maxOutputTokens
        })
      ).catch(unavailable)

      try {
        // Unless OpenAI refused to run it, a failed request keeps its reservation: it may
        // have been billed.
        const response = await fetch(RESPONSES_URL, {
          method: 'POST',
          signal: AbortSignal.timeout(request.timeoutMs),
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            ...request.body,
            model: reservation.model,
            max_output_tokens: request.maxOutputTokens,
            // Without this a project setting can switch requests to Fast at twice the price.
            service_tier: 'default'
          })
        })
        if (!response.ok) {
          const error = await readRequestError(response)
          if (error.accountEvent) {
            options.logger?.error(
              { event: error.accountEvent, purpose: request.purpose, error },
              error.accountEvent === 'openai.no_credit'
                ? 'The OpenAI balance is empty: no AI replies until it is topped up'
                : 'OpenAI rejected the API key: no AI replies until it is replaced'
            )
          }
          if (UNBILLED_STATUSES.has(error.status)) await settle(request, reservation, 0n)
          throw error
        }

        const payload = (await response.json()) as Omit<OpenAiResponse, 'tokens' | 'model'> & {
          usage?: unknown
        }
        const tokens = readUsage(payload.usage)
        if (tokens) {
          await settle(request, reservation, aiActualMicroUsd(reservation.model, tokens), tokens)
        }
        return { ...payload, tokens, model: reservation.model }
      } catch (error) {
        return unavailable(error)
      } finally {
        reservation.finish()
      }
    }
  }

  async function settle(
    request: OpenAiRequest,
    reservation: { day: string; model: AiModel; amountMicroUsd: bigint },
    costMicroUsd: bigint,
    tokens?: AiTokenUsage
  ) {
    const fields = {
      purpose: request.purpose,
      model: reservation.model,
      ...tokens,
      costMicroUsd: costMicroUsd.toString(),
      reservedMicroUsd: reservation.amountMicroUsd.toString()
    }
    try {
      await stored(
        options.budget.settle({
          day: reservation.day,
          reservedMicroUsd: reservation.amountMicroUsd,
          actualMicroUsd: costMicroUsd
        })
      )
    } catch (error) {
      // An answer is paid for, so it is still used; the spend stays overcounted.
      options.logger?.error(
        { event: 'openai.settle_failed', ...fields, error },
        'OpenAI spend was not settled'
      )
      return
    }
    options.logger?.info({ event: 'openai.request_settled', ...fields }, 'OpenAI request settled')
    if (costMicroUsd > reservation.amountMicroUsd) {
      options.logger?.error(
        { event: 'openai.reservation_too_small', ...fields },
        'OpenAI request cost more than was reserved for it'
      )
    }
  }
}

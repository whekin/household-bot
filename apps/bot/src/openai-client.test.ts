import { afterEach, describe, expect, test } from 'bun:test'

import { createInMemoryAiBudget, createTestOpenAiClient } from './ai-budget.test-fixture'
import { OpenAiBudgetExhaustedError, type OpenAiRequest } from './openai-client'
import { maxTokensInOwnText, maxTokensInText } from './openai-token-bounds'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// Reserves 4000 × $1.25/M + 1000 × $5/M = $0.01.
const request: OpenAiRequest = {
  purpose: 'agent',
  body: { input: 'hi' },
  maxInputTokens: () => 4000,
  maxOutputTokens: 1000,
  timeoutMs: 1000
}
const RESERVED = 10_000n
const RESERVED_LUNA = 1_000n
// 1000 plain, 2000 cached, 400 written, 100 output: 1000 + 100 + 500 + 500.
const usage = {
  input_tokens: 3400,
  output_tokens: 100,
  input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 400 }
}
const ACTUAL = 2_100n
const ACTUAL_LUNA = 220n
const DAY = '2026-12-05'
const now = () => new Date(`${DAY}T10:00:00Z`)

function mockFetch(respond: () => Promise<Response> | Response) {
  const bodies: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return respond()
  }) as unknown as typeof fetch
  return bodies
}

function recordingLogger() {
  const errors: string[] = []
  return {
    errors,
    logger: {
      info() {},
      warn() {},
      error: (fields: unknown) => errors.push((fields as { event: string }).event)
    }
  }
}

describe('createOpenAiClient', () => {
  test('settles the reservation to the billed usage, at standard-tier prices', async () => {
    const budget = createInMemoryAiBudget()
    const bodies = mockFetch(() => Response.json({ output_text: 'ok', usage }))

    await createTestOpenAiClient({ budget: budget.repository, now }).respond(request)

    expect(budget.days).toEqual(new Map([[DAY, ACTUAL]]))
    expect(bodies[0]).toEqual({
      input: 'hi',
      model: 'gpt-6.1-terra',
      max_output_tokens: 1000,
      service_tier: 'default'
    })
  })

  test('moves to the economy model at its prices, and tells the operator once', async () => {
    const budget = createInMemoryAiBudget()
    const bodies = mockFetch(() => Response.json({ output_text: 'ok', usage }))
    const { errors, logger } = recordingLogger()
    const news: string[] = []
    const client = createTestOpenAiClient({
      budget: budget.repository,
      now,
      logger,
      notifyOperator: async (text) => void news.push(text)
    })

    budget.days.set(DAY, 100_000n - RESERVED)
    expect((await client.respond(request)).model).toBe('gpt-6.1-terra')
    budget.days.set(DAY, 100_000n - RESERVED + 1n)
    const response = await client.respond(request)
    await client.respond(request)

    expect(response.model).toBe('gpt-6-luna')
    expect(bodies.map((body) => body.model)).toEqual(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-luna'])
    expect(budget.reservations[1]?.amountMicroUsd).toBe(RESERVED_LUNA)
    expect(budget.days.get(DAY)).toBe(100_000n - RESERVED + 1n + ACTUAL_LUNA * 2n)
    expect(news).toHaveLength(1)
    expect(news[0]).toContain('gpt-6-luna answers')
    expect(errors).toEqual([])
  })

  test('a failed or unanswered operator message does not touch the reply', async () => {
    const budget = createInMemoryAiBudget()
    budget.days.set(DAY, 100_000n)
    mockFetch(() => Response.json({ output_text: 'ok', usage }))
    const client = createTestOpenAiClient({
      budget: budget.repository,
      now,
      notifyOperator: () => Promise.reject(new Error('blocked by the user'))
    })
    expect((await client.respond(request)).output_text).toBe('ok')
  })

  test('an error from the main model is not a reason to try another one', async () => {
    const bodies = mockFetch(() => new Response('oops', { status: 503 }))
    await expect(createTestOpenAiClient().respond(request)).rejects.toMatchObject({ status: 503 })
    expect(bodies.map((body) => body.model)).toEqual(['gpt-6.1-terra'])
  })

  const rejected: Array<[number, string, string | null]> = [
    [400, 'invalid_request_error', null],
    [401, 'invalid_api_key', 'openai.key_rejected'],
    [403, 'unsupported_country_region_territory', null],
    [429, 'rate_limit_exceeded', null],
    [429, 'insufficient_quota', 'openai.no_credit'],
    [429, 'credit_balance_exhausted', 'openai.no_credit']
  ]
  test.each(rejected)('a request refused with %i %s costs nothing', async (status, code, event) => {
    const budget = createInMemoryAiBudget()
    budget.days.set(DAY, 7n)
    mockFetch(() => Response.json({ error: { message: 'No.', code } }, { status }))
    const { errors, logger } = recordingLogger()
    const client = createTestOpenAiClient({ budget: budget.repository, now, logger })

    await expect(client.respond(request)).rejects.toMatchObject({ status })
    expect(budget.days).toEqual(new Map([[DAY, 7n]]))
    expect(errors).toEqual(event ? [event] : [])
  })

  test('refuses once even the economy model does not fit', async () => {
    const budget = createInMemoryAiBudget()
    const bodies = mockFetch(() => Response.json({ output_text: 'ok' }))
    const client = createTestOpenAiClient({ budget: budget.repository, now })

    budget.days.set(DAY, 150_000n - RESERVED_LUNA)
    await client.respond(request)
    expect(bodies).toHaveLength(1)
    await expect(client.respond(request)).rejects.toMatchObject({ period: 'day', revision: 0 })
    expect(bodies).toHaveLength(1)
  })

  const unknownUsage: Array<[string, () => Promise<Response> | Response]> = [
    ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a server error', () => new Response('oops', { status: 500 })],
    ['a request timeout status', () => new Response('oops', { status: 408 })],
    ['a body that is not JSON', () => new Response('<html>')],
    ['a response without usage', () => Response.json({ output_text: 'ok' })],
    [
      'usage that does not add up',
      () =>
        Response.json({
          usage: { ...usage, input_tokens_details: { cached_tokens: 9999 } }
        })
    ]
  ]
  for (const [what, respond] of unknownUsage) {
    test(`keeps the whole reservation after ${what}`, async () => {
      const budget = createInMemoryAiBudget()
      mockFetch(respond)
      await createTestOpenAiClient({ budget: budget.repository })
        .respond(request)
        .catch(() => {})
      expect([...budget.days.values()]).toEqual([RESERVED])
    })
  }

  test('does not call OpenAI when the spend store fails', async () => {
    const bodies = mockFetch(() => Response.json({ usage }))
    const client = createTestOpenAiClient({
      budget: {
        ...createInMemoryAiBudget().repository,
        reserve: () => Promise.reject(new Error('database is down'))
      }
    })

    await expect(client.respond(request)).rejects.toThrow('database is down')
    // A failed turn does not block the ones behind it.
    await expect(client.respond(request)).rejects.toThrow('database is down')
    expect(bodies).toHaveLength(0)
  })

  test('still returns a paid answer when settling fails, and reports it', async () => {
    mockFetch(() => Response.json({ output_text: 'ok', usage }))
    const { errors, logger } = recordingLogger()
    const client = createTestOpenAiClient({
      budget: {
        ...createInMemoryAiBudget().repository,
        settle: () => Promise.reject(new Error('database is down'))
      },
      logger
    })

    expect((await client.respond(request)).output_text).toBe('ok')
    expect(errors).toEqual(['openai.settle_failed'])
  })

  test('a spend store that hangs refuses this request and lets the next one through', async () => {
    const bodies = mockFetch(() => Response.json({ output_text: 'ok', usage }))
    const budget = createInMemoryAiBudget()
    const { reserve } = budget.repository
    let calls = 0
    const client = createTestOpenAiClient({
      budget: {
        ...budget.repository,
        reserve: (...args) => (++calls === 1 ? new Promise(() => {}) : reserve(...args))
      },
      storeTimeoutMs: 20
    })

    const [stuck, next] = await Promise.allSettled([
      client.respond(request),
      client.respond(request)
    ])
    expect(stuck.status).toBe('rejected')
    expect(next.status).toBe('fulfilled')
    expect(bodies).toHaveLength(1)
  })

  test('a settlement that hangs keeps the answer and the whole reservation', async () => {
    mockFetch(() => Response.json({ output_text: 'ok', usage }))
    const budget = createInMemoryAiBudget()
    const { errors, logger } = recordingLogger()
    const client = createTestOpenAiClient({
      budget: { ...budget.repository, settle: () => new Promise(() => {}) },
      logger,
      now,
      storeTimeoutMs: 20
    })
    expect((await client.respond(request)).output_text).toBe('ok')
    expect((await client.respond(request)).output_text).toBe('ok')
    expect(budget.days).toEqual(new Map([[DAY, RESERVED * 2n]]))
    expect(errors).toEqual(['openai.settle_failed', 'openai.settle_failed'])
  })

  test('parallel requests share the main model, then the economy one, never past a cap', async () => {
    const budget = createInMemoryAiBudget()
    const bodies = mockFetch(() => new Response('oops', { status: 500 }))
    const { errors, logger } = recordingLogger()
    const news: string[] = []
    const client = createTestOpenAiClient({
      budget: budget.repository,
      now,
      logger,
      notifyOperator: async (text) => void news.push(text)
    })

    const results = await Promise.allSettled(
      Array.from({ length: 70 }, () => client.respond(request))
    )
    const sent = (model: string) => bodies.filter((body) => body.model === model).length
    // $0.10 holds ten of the main model, the next $0.05 fifty of the economy one.
    expect([sent('gpt-6.1-terra'), sent('gpt-6-luna')]).toEqual([10, 50])
    expect(
      results.filter(
        (result) =>
          result.status === 'rejected' && result.reason instanceof OpenAiBudgetExhaustedError
      )
    ).toHaveLength(10)
    expect(budget.days.get(DAY)).toBe(150_000n)
    expect(errors).toEqual(['openai.day_budget_exhausted'])
    // Everything ran out at once: the pause is the news, not a model that no longer answers.
    await Bun.sleep(5)
    expect(news).toEqual([])
  })

  test('waits for running requests before calling the budget used up', async () => {
    const budget = createInMemoryAiBudget({ mainModel: 'gpt-6-luna' })
    budget.days.set(DAY, 150_000n - RESERVED_LUNA * 2n)
    let running = 0
    let mostRunning = 0
    mockFetch(async () => {
      running += 1
      mostRunning = Math.max(mostRunning, running)
      await Bun.sleep(5)
      running -= 1
      return Response.json({ usage })
    })
    const { errors, logger } = recordingLogger()
    const client = createTestOpenAiClient({ budget: budget.repository, now, logger })

    await Promise.all(Array.from({ length: 5 }, () => client.respond(request)))
    expect(mostRunning).toBe(2)
    expect(budget.days.get(DAY)).toBe(150_000n - RESERVED_LUNA * 2n + ACTUAL_LUNA * 5n)
    expect(errors).toEqual([])
  })

  test('a model held up only by running requests is not news', async () => {
    const budget = createInMemoryAiBudget()
    // Room for one worst case, and for another once the first has settled to its real cost.
    budget.days.set(DAY, 100_000n - RESERVED - 5_000n)
    mockFetch(async () => {
      await Bun.sleep(2)
      return Response.json({ usage })
    })
    const news: string[] = []
    const client = createTestOpenAiClient({
      budget: budget.repository,
      now,
      notifyOperator: async (text) => void news.push(text)
    })
    const [first, second] = await Promise.all([client.respond(request), client.respond(request)])
    expect([first.model, second.model]).toEqual(['gpt-6.1-terra', 'gpt-6-luna'])
    await Bun.sleep(5)
    expect(news).toEqual([])
  })

  test('a real switch is news even while another request is running', async () => {
    const budget = createInMemoryAiBudget()
    // The first request turns out to cost enough to leave no room for a second one.
    budget.days.set(DAY, 100_000n - RESERVED)
    mockFetch(async () => {
      await Bun.sleep(2)
      return Response.json({ usage })
    })
    const news: string[] = []
    const client = createTestOpenAiClient({
      budget: {
        ...budget.repository,
        settle: (input) => budget.repository.settle({ ...input, actualMicroUsd: RESERVED })
      },
      now,
      notifyOperator: async (text) => void news.push(text)
    })
    await Promise.all([client.respond(request), client.respond(request), client.respond(request)])
    await Bun.sleep(5)
    expect(news).toHaveLength(1)
    await client.respond(request)
    await Bun.sleep(5)
    expect(news).toHaveLength(1)
  })

  test('new settings apply to the next request, both ways', async () => {
    const budget = createInMemoryAiBudget()
    budget.days.set(DAY, 90_000n)
    mockFetch(() => Response.json({ output_text: 'ok' }))
    const { errors, logger } = recordingLogger()
    const client = createTestOpenAiClient({ budget: budget.repository, now, logger })
    const model = async () => (await client.respond(request)).model
    const save = budget.repository.updateSettings

    await save({ monthlyLimitMicroUsd: 500_000n })
    await expect(client.respond(request)).rejects.toMatchObject({ revision: 1 })
    await expect(client.respond(request)).rejects.toMatchObject({ revision: 1 })
    await save({ monthlyLimitMicroUsd: 2_000_000n })
    expect(await model()).toBe('gpt-6.1-terra')
    await save({ mainModel: 'gpt-6.2-sol' })
    expect(await model()).toBe('gpt-6.2-sol')
    await save({ mainModel: 'gpt-6-luna' })
    expect(await model()).toBe('gpt-6-luna')
    await save({ monthlyLimitMicroUsd: 500_000n })
    await expect(client.respond(request)).rejects.toMatchObject({ revision: 5 })
    // The first pause was reported once; a pause under new settings is reported again.
    expect(errors).toEqual(['openai.day_budget_exhausted', 'openai.day_budget_exhausted'])
  })

  test('settles on the day it reserved, and starts each day and month afresh', async () => {
    const budget = createInMemoryAiBudget({ mainModel: 'gpt-6-luna' })
    let at = new Date('2026-12-30T23:59:59Z')
    let next = new Date('2026-12-31T00:00:01Z')
    mockFetch(() => {
      at = next
      return Response.json({ usage })
    })
    const client = createTestOpenAiClient({ budget: budget.repository, now: () => at })

    await client.respond(request)
    expect(budget.days).toEqual(new Map([['2026-12-30', ACTUAL_LUNA]]))

    budget.days.set('2026-12-30', 1_000_000n)
    await expect(client.respond(request)).rejects.toMatchObject({
      period: 'month',
      day: '2026-12-31'
    })
    at = next = new Date('2027-01-01T00:00:00Z')
    await client.respond(request)
    expect(budget.days.get('2027-01-01')).toBe(ACTUAL_LUNA)
  })

  test('reports a request that outgrew its reservation', async () => {
    mockFetch(() => Response.json({ usage: { input_tokens: 9000, output_tokens: 1000 } }))
    const { errors, logger } = recordingLogger()
    await createTestOpenAiClient({ logger }).respond(request)
    expect(errors).toEqual(['openai.reservation_too_small'])
  })
})

test('bounds text by bytes, with Russian letters as one token each', () => {
  expect(maxTokensInText('Привет, ok')).toBe(10)
  expect(maxTokensInText('₾🏠')).toBe(7)
  expect(maxTokensInOwnText('abcdef₾')).toBe(5)
})

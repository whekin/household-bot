import { afterEach, describe, expect, test } from 'bun:test'

import {
  createInMemoryAiBudget,
  createTestOpenAiClient,
  spendToday
} from './ai-budget.test-fixture'
import { OpenAiBudgetExhaustedError } from './openai-client'
import { runToolSession, ToolSessionAbortedError } from './openai-tool-session'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockOpenAi(responses: unknown[]) {
  const requests: Array<Record<string, unknown>> = []
  let index = 0

  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    requests.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>)
    const payload = responses[Math.min(index, responses.length - 1)]
    index += 1
    return new Response(JSON.stringify(payload), { status: 200 })
  }) as typeof fetch

  return requests
}

const baseInput = {
  client: createTestOpenAiClient(),
  timeoutMs: 5000,
  systemPrompt: 'system',
  contextPrompt: 'context',
  userMessage: 'сколько я должен?',
  tools: [
    {
      name: 'get_bill_status',
      description: 'bill',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  ]
}

describe('runToolSession', () => {
  test('returns plain text when the model does not call tools', async () => {
    mockOpenAi([
      {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Привет!' }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      }
    ])

    const result = await runToolSession({
      ...baseInput,
      executeTool: async () => ({ result: {} })
    })

    expect(result.text).toBe('Привет!')
    expect(result.toolCallCount).toBe(0)
    expect(result.totalTokens).toBe(15)
  })

  test('executes a tool call, feeds the output back, and returns the final text', async () => {
    const requests = mockOpenAi([
      {
        output: [
          {
            type: 'function_call',
            name: 'get_bill_status',
            call_id: 'call-1',
            arguments: '{}'
          }
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      },
      {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Остаток 469 GEL.' }] }],
        usage: { input_tokens: 20, output_tokens: 6, total_tokens: 26 }
      }
    ])

    const toolCalls: string[] = []
    const result = await runToolSession({
      ...baseInput,
      executeTool: async (call) => {
        toolCalls.push(call.name)
        return { result: { remaining: '469 GEL' } }
      }
    })

    expect(toolCalls).toEqual(['get_bill_status'])
    expect(result.text).toBe('Остаток 469 GEL.')
    expect(result.toolCallCount).toBe(1)
    expect(result.totalTokens).toBe(41)

    const secondRequest = requests[1] as { input: Array<{ type?: string; output?: string }> }
    const toolOutput = secondRequest.input.find((item) => item.type === 'function_call_output')
    expect(toolOutput?.output).toBe(JSON.stringify({ remaining: '469 GEL' }))
  })

  test('a card ends the turn before the next tool or model call', async () => {
    const requests = mockOpenAi([
      {
        output: [
          {
            type: 'function_call',
            name: 'propose_payment',
            call_id: 'call-1',
            arguments: '{"kind":"rent"}'
          },
          { type: 'function_call', name: 'propose_chore', call_id: 'call-2', arguments: '{}' }
        ]
      },
      {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Готово, записал!' }] }]
      }
    ])

    const result = await runToolSession({
      ...baseInput,
      executeTool: async () => ({ result: { status: 'card_posted' }, cardPosted: true })
    })

    expect(result.cardPosted).toBe(true)
    expect(result.text).toBeNull()
    expect(result.toolCallCount).toBe(1)
    expect(requests).toHaveLength(1)
  })

  const purchase = (id: string, args: string) => ({
    type: 'function_call',
    name: 'propose_purchase',
    call_id: id,
    arguments: args
  })

  test('joins mergeable calls of one answer before running them', async () => {
    mockOpenAi([{ output: [purchase('1', '{"items":["a"]}'), purchase('2', '{"items":["b"]}')] }])
    const ran: unknown[] = []
    const result = await runToolSession({
      ...baseInput,
      mergeCalls: (_name, first, next) => ({
        items: [...(first.items as string[]), ...(next.items as string[])]
      }),
      executeTool: async (call) => {
        ran.push(call.arguments)
        return { result: {}, cardPosted: true }
      }
    })
    expect(ran).toEqual([{ items: ['a', 'b'] }])
    expect(result.droppedCalls).toEqual([])
  })

  test('answers every joined call when the turn goes on', async () => {
    const requests = mockOpenAi([
      { output: [purchase('1', '{"items":["a"]}'), purchase('2', '{"items":["b"]}')] },
      { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ок' }] }] }
    ])
    await runToolSession({
      ...baseInput,
      mergeCalls: (_name, first) => first,
      executeTool: async () => ({ result: { error: 'too_many_purchases' } })
    })
    const input = (requests[1] as { input: Array<{ type?: string; call_id?: string }> }).input
    expect(
      input.filter((item) => item.type === 'function_call_output').map((item) => item.call_id)
    ).toEqual(['1', '2'])
  })

  test('names the calls a card left undone, but not repeats of what was done', async () => {
    mockOpenAi([
      {
        output: [
          purchase('1', '{"items":["a"]}'),
          purchase('2', '{"items":["a"]}'),
          purchase('3', '{"items":["b"]}'),
          { type: 'function_call', name: 'propose_payment', call_id: '4', arguments: '{oops' }
        ]
      }
    ])
    const result = await runToolSession({
      ...baseInput,
      executeTool: async () => ({ result: {}, cardPosted: true })
    })
    expect(result.toolCallCount).toBe(1)
    expect(result.droppedCalls).toEqual(['propose_purchase', 'propose_payment'])
  })

  test('names the calls that posted nothing before the card, but not settled ones', async () => {
    mockOpenAi([
      {
        output: [
          { type: 'function_call', name: 'propose_payment', call_id: '1', arguments: '{}' },
          { type: 'function_call', name: 'cancel_pending_proposal', call_id: '2', arguments: '{}' },
          purchase('3', '{"items":["a"]}')
        ]
      }
    ])
    const result = await runToolSession({
      ...baseInput,
      executeTool: async ({ name }) =>
        name === 'propose_purchase'
          ? { result: {}, cardPosted: true }
          : name === 'propose_payment'
            ? { result: { status: 'no_action' } }
            : { result: {}, settled: true }
    })
    expect(result.droppedCalls).toEqual(['propose_payment'])
    expect(result.cardFrom).toEqual({ name: 'propose_purchase', arguments: { items: ['a'] } })
  })

  test('names the calls that posted nothing in earlier answers', async () => {
    mockOpenAi([
      {
        output: [{ type: 'function_call', name: 'propose_payment', call_id: '1', arguments: '{}' }]
      },
      { output: [purchase('2', '{"items":["a"]}')] }
    ])
    const result = await runToolSession({
      ...baseInput,
      executeTool: async ({ name }) =>
        name === 'propose_purchase'
          ? { result: {}, cardPosted: true }
          : { result: { error: 'several_unpaid_months' } }
    })
    expect(result.droppedCalls).toEqual([])
    expect(result.unansweredCalls).toEqual([{ name: 'propose_payment', arguments: {} }])
  })

  test('a tool that could not tell the member anything fails the turn', async () => {
    const requests = mockOpenAi([{ output: [purchase('1', '{}')] }])
    await expect(
      runToolSession({
        ...baseInput,
        executeTool: () => Promise.reject(new ToolSessionAbortedError('Telegram is down'))
      })
    ).rejects.toThrow('Telegram is down')
    expect(requests).toHaveLength(1)
  })

  test('passes an error result to the model when tool arguments are invalid JSON', async () => {
    const requests = mockOpenAi([
      {
        output: [
          {
            type: 'function_call',
            name: 'get_bill_status',
            call_id: 'call-1',
            arguments: '{broken'
          }
        ]
      },
      {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Не вышло.' }] }]
      }
    ])

    const result = await runToolSession({
      ...baseInput,
      executeTool: async () => {
        throw new Error('should not be called')
      }
    })

    expect(result.text).toBe('Не вышло.')
    const secondRequest = requests[1] as { input: Array<{ type?: string; output?: string }> }
    const toolOutput = secondRequest.input.find((item) => item.type === 'function_call_output')
    expect(toolOutput?.output).toBe(JSON.stringify({ error: 'invalid_arguments_json' }))
  })

  test('tells the model a crashed tool is not worth retrying', async () => {
    const requests = mockOpenAi([
      {
        output: [
          {
            type: 'function_call',
            name: 'propose_payment',
            call_id: 'call-1',
            arguments: '{"kind":"rent"}'
          }
        ]
      },
      {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Не прошло.' }] }]
      }
    ])

    const result = await runToolSession({
      ...baseInput,
      executeTool: async () => {
        throw new Error('NBG request failed: 503')
      }
    })

    expect(result.text).toBe('Не прошло.')
    const secondRequest = requests[1] as { input: Array<{ type?: string; output?: string }> }
    const toolOutput = secondRequest.input.find((item) => item.type === 'function_call_output')
    expect(toolOutput?.output).toBe(
      JSON.stringify({ error: 'tool_execution_failed', retryable: false })
    )
  })

  test('logs the status and request id for failed API requests', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'Bad schema'
          }
        }),
        {
          status: 400,
          headers: {
            'x-request-id': 'req_test_123'
          }
        }
      )) as unknown as typeof fetch
    const errors: unknown[] = []

    const request = runToolSession({
      ...baseInput,
      executeTool: async () => ({ result: {} }),
      logger: {
        info() {},
        warn() {},
        error(obj) {
          errors.push(obj)
        }
      }
    })

    await expect(request).rejects.toThrow(
      'OpenAI request failed with status 400 (request req_test_123): Bad schema'
    )
    expect(errors).toEqual([
      {
        event: 'tool_session.api_error',
        status: 400,
        requestId: 'req_test_123',
        errorMessage: 'Bad schema'
      }
    ])
  })

  test('stops at the iteration limit and returns no text', async () => {
    mockOpenAi([
      {
        output: [
          {
            type: 'function_call',
            name: 'get_bill_status',
            call_id: 'call-loop',
            arguments: '{}'
          }
        ]
      }
    ])

    const result = await runToolSession({
      ...baseInput,
      maxIterations: 3,
      executeTool: async () => ({ result: {} })
    })

    expect(result.text).toBeNull()
    expect(result.toolCallCount).toBe(3)
  })

  test('drops an answer cut off by the output limit, tool calls included', async () => {
    mockOpenAi([
      {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'import bpy  # first ha' }] },
          { type: 'function_call', name: 'get_bill_status', call_id: 'c', arguments: '{"a' }
        ],
        usage: { input_tokens: 10, output_tokens: 700 }
      }
    ])
    let toolCalls = 0

    const result = await runToolSession({
      ...baseInput,
      executeTool: async () => {
        toolCalls += 1
        return { result: {} }
      }
    })

    expect(result).toMatchObject({ text: null, cardPosted: false, cutOff: true })
    expect(toolCalls).toBe(0)
  })

  const toolCall = {
    output: [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque' },
      { type: 'function_call', name: 'get_bill_status', call_id: 'c', arguments: '{}' }
    ],
    usage: { input_tokens: 1000, output_tokens: 100 }
  }
  const answer = {
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'Готово' }] }],
    usage: { input_tokens: 1200, output_tokens: 20 }
  }

  test('reserves every step, with exact counts from the second one on', async () => {
    mockOpenAi([toolCall, answer])
    const budget = createInMemoryAiBudget()

    await runToolSession({
      ...baseInput,
      client: createTestOpenAiClient({ budget: budget.repository }),
      executeTool: async () => ({ result: 'привет' })
    })

    expect(budget.reservations).toHaveLength(2)
    // 1100 known tokens, 8 for «"привет"», 300 framing, then 700 output tokens.
    expect(budget.reservations[1]).toEqual({
      model: 'gpt-6.1-terra',
      amountMicroUsd: (1408n * 1250n + 700n * 5000n) / 1000n
    })
  })

  test('moves to the economy model midway, replays the reasoning and stays there', async () => {
    const requests = mockOpenAi([toolCall, toolCall, answer])
    const budget = createInMemoryAiBudget()
    let toolCalls = 0

    const result = await runToolSession({
      ...baseInput,
      client: createTestOpenAiClient({ budget: budget.repository }),
      executeTool: async () => {
        toolCalls += 1
        // The main share runs out during the first tool and is back by the second.
        spendToday(budget, toolCalls === 1 ? 99_000n : 0n)
        return { result: {} }
      }
    })

    expect(result.text).toBe('Готово')
    expect(requests.map((request) => request.model)).toEqual([
      'gpt-6.1-terra',
      'gpt-6-luna',
      'gpt-6-luna'
    ])
    expect(requests[1]?.input).toContainEqual(toolCall.output[0])
    expect(requests[1]?.input).toContainEqual(toolCall.output[1])
    // Terra's token count says nothing about Luna: the text bound applies, output included.
    const textBound = (budget.reservations[1]!.amountMicroUsd * 1000n - 700n * 500n) / 125n
    expect(textBound).toBeGreaterThan(1408n)
  })

  test('a refusal midway stops the session', async () => {
    const requests = mockOpenAi([toolCall])
    const budget = createInMemoryAiBudget()

    const session = runToolSession({
      ...baseInput,
      client: createTestOpenAiClient({ budget: budget.repository }),
      executeTool: async () => {
        spendToday(budget, 150_000n)
        return { result: {} }
      }
    })

    await expect(session).rejects.toBeInstanceOf(OpenAiBudgetExhaustedError)
    expect(requests).toHaveLength(1)
  })
})

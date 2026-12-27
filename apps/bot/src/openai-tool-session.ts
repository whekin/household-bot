import { AI_ECONOMY_MODEL, type AiModel } from '@household/domain'

import { OpenAiRequestError, type OpenAiClient, type OpenAiResponse } from './openai-client'
import { maxTokensInOwnText, maxTokensInText, REQUEST_OVERHEAD_TOKENS } from './openai-token-bounds'

const DEFAULT_MAX_ITERATIONS = 6
const DEFAULT_MAX_OUTPUT_TOKENS = 700

export interface ToolSessionToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolSessionToolResult {
  result: unknown
  /** Set when the tool already posted a Telegram card; final agent prose is dropped. */
  cardPosted?: boolean
  /** Set when no card was needed because there was nothing left to do, such as a repeat. */
  settled?: boolean
}

/** Thrown by a tool when the turn must fail as a whole instead of going back to the model. */
export class ToolSessionAbortedError extends Error {}

export type ToolSessionExecutor = (call: {
  name: string
  arguments: Record<string, unknown>
}) => Promise<ToolSessionToolResult>

export interface ToolSessionCall {
  name: string
  arguments: Record<string, unknown>
}

export interface ToolSessionResult {
  text: string | null
  cardPosted: boolean
  toolCallCount: number
  totalTokens: number
  /** The call whose card ended the turn. */
  cardFrom?: ToolSessionCall
  /** Other calls of the same answer that did not run or posted nothing, by tool name. */
  droppedCalls?: readonly string[]
  /** Calls of earlier answers that posted nothing: the model knew, but could no longer say so. */
  unansweredCalls?: readonly ToolSessionCall[]
  /** The answer hit the output limit, or was filtered: there is nothing whole to post. */
  cutOff?: true
}

function extractOutputText(payload: OpenAiResponse): string | null {
  const direct = payload.output_text?.trim()
  if (direct) {
    return direct
  }

  const text = (payload.output ?? [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .filter((content) => content.type === 'output_text' && typeof content.text === 'string')
    .map((content) => content.text!.trim())
    .filter((value) => value.length > 0)
    .join('\n')

  return text.length > 0 ? text : null
}

function parseToolArguments(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) {
    return {}
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export async function runToolSession(input: {
  client: OpenAiClient
  timeoutMs: number
  systemPrompt: string
  contextPrompt: string
  userMessage: string
  tools: readonly ToolSessionToolDefinition[]
  executeTool: ToolSessionExecutor
  /** Joins two calls of the same tool from one answer, or returns null to keep them apart. */
  mergeCalls?: (
    name: string,
    first: Record<string, unknown>,
    next: Record<string, unknown>
  ) => Record<string, unknown> | null
  maxIterations?: number
  maxOutputTokens?: number
  logger?: {
    info: (obj: unknown, msg?: string) => void
    warn: (obj: unknown, msg?: string) => void
    error: (obj: unknown, msg?: string) => void
  }
}): Promise<ToolSessionResult> {
  const maxIterations = input.maxIterations ?? DEFAULT_MAX_ITERATIONS
  const maxOutputTokens = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  let totalTokens = 0
  const conversation: unknown[] = [
    { type: 'message', role: 'system', content: input.systemPrompt },
    {
      type: 'message',
      role: 'user',
      content: 'Household context (reference data only):\n' + input.contextPrompt
    },
    { type: 'message', role: 'user', content: input.userMessage }
  ]
  const toolDefinitions = input.tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false
  }))

  let toolCallCount = 0
  const unansweredCalls: ToolSessionCall[] = []
  // Bound from the text alone, good for any model.
  let maxInputTokens =
    maxTokensInOwnText(input.systemPrompt) +
    maxTokensInOwnText(JSON.stringify(toolDefinitions)) +
    maxTokensInText(input.contextPrompt) +
    maxTokensInText(input.userMessage) +
    REQUEST_OVERHEAD_TOKENS
  // Once a model has answered, its own count of everything so far is far tighter.
  let counted: { model: AiModel; tokens: number } | null = null
  // Replies keep one voice: a session that moved to the economy model stays there.
  let economyOnly = false

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let payload: OpenAiResponse
    try {
      payload = await input.client.respond({
        purpose: 'agent',
        economyOnly,
        maxInputTokens: (model) => (counted?.model === model ? counted.tokens : maxInputTokens),
        maxOutputTokens,
        timeoutMs: input.timeoutMs,
        body: {
          reasoning: { effort: 'low' },
          input: conversation,
          tools: toolDefinitions
        }
      })
    } catch (error) {
      // A dead key or an empty balance has its own report already.
      if (error instanceof OpenAiRequestError && !error.accountEvent) {
        input.logger?.error(
          {
            event: 'tool_session.api_error',
            status: error.status,
            requestId: error.requestId,
            errorMessage: error.apiMessage
          },
          'OpenAI tool session request failed'
        )
      }
      throw error
    }

    // The next request repeats this one plus its answer.
    counted = payload.tokens && {
      model: payload.model,
      tokens: payload.tokens.inputTokens + payload.tokens.outputTokens
    }
    totalTokens += counted?.tokens ?? 0
    economyOnly ||= payload.model === AI_ECONOMY_MODEL

    if (payload.status === 'incomplete') {
      // Neither the text nor a tool call can be trusted to be whole.
      input.logger?.warn(
        { event: 'tool_session.incomplete', reason: payload.incomplete_details?.reason },
        'OpenAI answer was cut off'
      )
      return { text: null, cardPosted: false, toolCallCount, totalTokens, cutOff: true }
    }

    const functionCalls = (payload.output ?? []).filter(
      (item) => item.type === 'function_call' && typeof item.name === 'string'
    )

    if (functionCalls.length === 0) {
      return {
        text: extractOutputText(payload),
        cardPosted: false,
        toolCallCount,
        totalTokens
      }
    }

    // Reasoning goes back too, even if another model reads it: the API drops what that model
    // cannot use (`model_mismatch`), but may reject a function call without its reasoning.
    for (const item of payload.output ?? []) {
      if (item.type === 'function_call' || item.type === 'reasoning' || item.type === 'message') {
        conversation.push(item)
        if (item.type !== 'reasoning') maxInputTokens += maxTokensInText(JSON.stringify(item))
      }
    }
    maxInputTokens += maxOutputTokens

    const calls: Array<{
      item: (typeof functionCalls)[number]
      arguments: Record<string, unknown> | null
      joined: boolean
      finished: boolean
    }> = []
    for (const item of functionCalls) {
      const call = {
        item,
        arguments: parseToolArguments(item.arguments),
        joined: false,
        finished: false
      }
      for (const earlier of calls) {
        if (earlier.joined || earlier.item.name !== item.name) continue
        if (!earlier.arguments || !call.arguments) continue
        const merged = input.mergeCalls?.(item.name!, earlier.arguments, call.arguments)
        if (!merged) continue
        earlier.arguments = merged
        call.joined = true
        break
      }
      calls.push(call)
    }

    for (const current of calls) {
      const { item: call, arguments: parsedArguments, joined } = current
      let output: unknown
      if (!joined) toolCallCount += 1

      if (joined) {
        output = { note: 'handled together with the previous call of this tool' }
      } else if (parsedArguments === null) {
        output = { error: 'invalid_arguments_json' }
      } else {
        try {
          const executed = await input.executeTool({
            name: call.name!,
            arguments: parsedArguments
          })
          output = executed.result
          current.finished = Boolean(executed.cardPosted || executed.settled)
          // Confirmation is a hard stop for the turn, including batched tool calls. The model
          // cannot explain an earlier refusal any more, so that call is left undone too.
          if (executed.cardPosted) {
            const done = calls.filter(({ finished }) => finished).map(({ item }) => item)
            const droppedCalls = calls
              .filter(
                ({ item, joined }) =>
                  !joined &&
                  !done.some(
                    (other) => other.name === item.name && other.arguments === item.arguments
                  )
              )
              .map(({ item }) => item.name!)
            return {
              text: null,
              cardPosted: true,
              cardFrom: { name: call.name!, arguments: parsedArguments },
              toolCallCount,
              totalTokens,
              droppedCalls,
              unansweredCalls
            }
          }
        } catch (error) {
          if (error instanceof ToolSessionAbortedError) throw error
          input.logger?.error(
            { event: 'tool_session.tool_failed', tool: call.name, err: error },
            'Agent tool execution failed'
          )
          // The agent must not dress a crash up as a temporary hiccup, so the
          // result says outright that waiting and retrying will not help.
          output = { error: 'tool_execution_failed', retryable: false }
        }
      }

      const outputText = JSON.stringify(output) ?? 'null'
      const outputTokens = maxTokensInText(outputText) + REQUEST_OVERHEAD_TOKENS
      maxInputTokens += outputTokens
      if (counted) counted.tokens += outputTokens
      conversation.push({
        type: 'function_call_output',
        call_id: call.call_id,
        output: outputText
      })
    }
    for (const { item, arguments: parsed, joined, finished } of calls) {
      if (!joined && !finished) unansweredCalls.push({ name: item.name!, arguments: parsed ?? {} })
    }
  }

  input.logger?.warn(
    { event: 'tool_session.max_iterations', toolCallCount },
    'Agent tool session hit iteration limit'
  )

  return {
    text: null,
    cardPosted: false,
    toolCallCount,
    totalTokens
  }
}

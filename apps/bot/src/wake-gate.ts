import { extractOpenAiResponseText, parseJsonFromResponseText } from './openai-responses'

export type WakeGateTopicRole = 'payments' | 'purchase' | 'reminders' | 'feedback' | 'generic'

export interface WakeGateDecision {
  wake: boolean
  reason:
    | 'mention'
    | 'reply_to_bot'
    | 'active_workflow'
    | 'conversation_followup'
    | 'addressed'
    | 'payment_fact'
    | 'purchase_fact'
    | 'notification_request'
    | 'silent'
    | 'classifier_unavailable'
}

export interface WakeClassifierVerdict {
  addressedToBot: boolean
  completedPaymentFact: boolean
  completedPurchaseFact: boolean
  notificationRequest: boolean
}

export interface WakeClassifierMessage {
  speaker: string
  isBot: boolean
  text: string
}

export interface WakeConversationMessage extends WakeClassifierMessage {
  senderTelegramUserId: string | null
  sentAtEpochMilliseconds: number | null
}

export type WakeClassifier = (input: {
  messageText: string
  topicRole: WakeGateTopicRole
  recentMessages: readonly WakeClassifierMessage[]
  replyToText: string | null
  hasAttachment?: boolean
}) => Promise<WakeClassifierVerdict | null>

const BOT_NAME_PATTERN =
  /(?:^|[^\p{L}\p{N}])(?:бот[а-яё]{0,3}|кожур[а-яё]{0,3}|кожор[а-яё]{0,3}|bot|kojori)(?=$|[^\p{L}\p{N}])/iu

const CONVERSATION_FOLLOW_UP_WINDOW_MS = 5 * 60_000
const COMPLETED_PURCHASE_VERB_PATTERN =
  /(?:^|[^\p{L}])(?:купил(?:а|и)?|приобр[её]л(?:а|и)?|bought|purchased)(?=$|[^\p{L}])/iu
const EXPLICIT_PURCHASE_AMOUNT_PATTERN =
  /\d+(?:[.,]\d{1,2})?\s*(?:₾|gel|lari|лари|usd|\$|доллар(?:а|ов)?)(?=$|[^\p{L}])/iu

export function looksLikeCompletedPurchaseFact(messageText: string): boolean {
  if (messageText.includes('?') || !EXPLICIT_PURCHASE_AMOUNT_PATTERN.test(messageText)) {
    return false
  }

  const verb = COMPLETED_PURCHASE_VERB_PATTERN.exec(messageText)
  if (!verb) {
    return false
  }

  const verbText = verb[0].trim()
  const verbStart = verb.index + verb[0].indexOf(verbText)
  const before = messageText
    .slice(0, verbStart)
    .trimEnd()
    .match(/[\p{L}]+$/u)?.[0]
    ?.toLowerCase()
  const after = messageText
    .slice(verbStart + verbText.length)
    .trimStart()
    .match(/^[\p{L}]+/u)?.[0]
    ?.toLowerCase()

  return before !== 'не' && after !== 'бы'
}

/**
 * A receipt photo captioned with a price is how members log a purchase without any verb.
 * The caption alone carries no item, so the bot wakes and asks for it.
 */
export function looksLikeCapturedReceipt(input: {
  messageText: string
  hasAttachment: boolean
}): boolean {
  return (
    input.hasAttachment &&
    !input.messageText.includes('?') &&
    EXPLICIT_PURCHASE_AMOUNT_PATTERN.test(input.messageText)
  )
}

export function isRecentBotConversationFollowUp(input: {
  senderTelegramUserId: string
  messageSentAtEpochMilliseconds: number
  recentMessages: readonly WakeConversationMessage[]
}): boolean {
  const previousMessage = input.recentMessages.at(-2)
  const botMessage = input.recentMessages.at(-1)

  if (
    !previousMessage ||
    !botMessage ||
    previousMessage.isBot ||
    !botMessage.isBot ||
    previousMessage.senderTelegramUserId !== input.senderTelegramUserId ||
    botMessage.sentAtEpochMilliseconds === null
  ) {
    return false
  }

  const ageMs = input.messageSentAtEpochMilliseconds - botMessage.sentAtEpochMilliseconds
  return ageMs >= 0 && ageMs <= CONVERSATION_FOLLOW_UP_WINDOW_MS
}

export function mentionsBotName(messageText: string, botUsername?: string | null): boolean {
  if (BOT_NAME_PATTERN.test(messageText)) {
    return true
  }

  return Boolean(botUsername && messageText.toLowerCase().includes(`@${botUsername.toLowerCase()}`))
}

const WAKE_CLASSIFIER_SYSTEM_PROMPT = `You watch one message in a shared household Telegram chat and answer three yes/no questions. Household members talk to each other here; the bot ("Кожур"/"Kojori") must stay out of human conversations.

1. addressedToBot — the sender is speaking TO the bot: summoning it, asking it something, answering its question, or giving it an instruction. Talking ABOUT the bot ("бот тупит", "this bot is gpt2.0"), addressing another person, or coordinating plans between people is NOT addressing the bot. When unsure, answer false.

2. completedPaymentFact — the message states a household member has COMPLETED a rent or utilities payment (e.g. "оплатил коммуналку", "закинул за себя и за Иона", "paid rent"). Future intent ("надо оплатить", "завтра закину", "могу оплатить"), offers, requests to others, and questions are NOT payment facts. When unsure, answer false.

3. completedPurchaseFact — the message logs a shared household purchase that already happened. In the purchase topic members usually log one with no verb at all: a bare item and its price ("Корм малому 15 лари", "Корм Меймун - 20 лари", "Крючки 3 лари"), and a receipt photo captioned with only a price ("28gel", "21,5 лари") counts too — the bot asks for the missing item itself. Wording with a verb ("купил корм 12 лари", "крючки 3 лари, купила") counts the same; masculine and feminine forms are equivalent. Plans, wishes, questions, offers, and price comparisons ("холодильник стоит 800 лари", "сколько стоил корм?") are NOT purchase facts. Outside the purchase topic, require the message to actually state a purchase.

4. notificationRequest — the message asks to schedule, set, move, or cancel a household reminder/notification (e.g. "напомни завтра про уборку", "напомни оплатить свет 24-го"). Ordinary chatter about plans is NOT a request. When unsure, answer false.

Answer strictly from the message and short context. Return JSON only.`

export function createOpenAiWakeClassifier(
  apiKey: string | undefined,
  model: string,
  timeoutMs: number,
  logger?: {
    error: (obj: unknown, msg?: string) => void
  }
): WakeClassifier | undefined {
  if (!apiKey) {
    return undefined
  }

  return async (input) => {
    const abortController = new AbortController()
    const timeout = setTimeout(() => abortController.abort(), timeoutMs)

    try {
      const contextLines = input.recentMessages
        .slice(-6)
        .map((message) => `${message.isBot ? 'BOT' : message.speaker}: ${message.text}`)

      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        signal: abortController.signal,
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model,
          reasoning: { effort: 'none' },
          input: [
            {
              type: 'message',
              role: 'system',
              content: WAKE_CLASSIFIER_SYSTEM_PROMPT
            },
            {
              type: 'message',
              role: 'user',
              content: [
                `Topic role: ${input.topicRole}`,
                input.hasAttachment ? 'The new message carries a photo or document.' : null,
                contextLines.length > 0 ? `Recent messages:\n${contextLines.join('\n')}` : null,
                input.replyToText ? `The new message replies to: ${input.replyToText}` : null,
                `New message:\n${input.messageText}`
              ]
                .filter(Boolean)
                .join('\n\n')
            }
          ],
          text: {
            format: {
              type: 'json_schema',
              name: 'wake_verdict',
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  addressedToBot: { type: 'boolean' },
                  completedPaymentFact: { type: 'boolean' },
                  completedPurchaseFact: { type: 'boolean' },
                  notificationRequest: { type: 'boolean' }
                },
                required: [
                  'addressedToBot',
                  'completedPaymentFact',
                  'completedPurchaseFact',
                  'notificationRequest'
                ]
              }
            }
          }
        })
      })

      if (!response.ok) {
        logger?.error(
          { event: 'wake_classifier.api_error', status: response.status },
          'Wake classifier API error'
        )
        return null
      }

      const payload = (await response.json()) as Record<string, unknown>
      const text = extractOpenAiResponseText(payload)
      const parsed = parseJsonFromResponseText<WakeClassifierVerdict>(text ?? '')
      if (!parsed || typeof parsed !== 'object') {
        logger?.error(
          { event: 'wake_classifier.unparseable', model },
          'Wake classifier returned no verdict'
        )
        return null
      }

      return {
        addressedToBot: parsed.addressedToBot === true,
        completedPaymentFact: parsed.completedPaymentFact === true,
        completedPurchaseFact: parsed.completedPurchaseFact === true,
        notificationRequest: parsed.notificationRequest === true
      }
    } catch (error) {
      logger?.error({ event: 'wake_classifier.failed', err: error }, 'Wake classifier failed')
      return null
    } finally {
      clearTimeout(timeout)
    }
  }
}

export async function assessWake(input: {
  messageText: string
  topicRole: WakeGateTopicRole
  isExplicitMention: boolean
  isReplyToBot: boolean
  hasActiveWorkflow: boolean
  hasRecentBotConversation: boolean
  botUsername?: string | null
  recentMessages: readonly WakeClassifierMessage[]
  replyToText?: string | null
  hasAttachment?: boolean
  classifier?: WakeClassifier
}): Promise<WakeGateDecision> {
  if (input.isExplicitMention) {
    return { wake: true, reason: 'mention' }
  }

  if (input.isReplyToBot) {
    return { wake: true, reason: 'reply_to_bot' }
  }

  if (input.hasActiveWorkflow) {
    return { wake: true, reason: 'active_workflow' }
  }

  if (
    input.topicRole === 'purchase' &&
    (looksLikeCompletedPurchaseFact(input.messageText) ||
      looksLikeCapturedReceipt({
        messageText: input.messageText,
        hasAttachment: input.hasAttachment ?? false
      }))
  ) {
    return { wake: true, reason: 'purchase_fact' }
  }

  const namePresent = mentionsBotName(input.messageText, input.botUsername)
  const factCheckNeeded =
    input.topicRole === 'payments' ||
    input.topicRole === 'purchase' ||
    input.topicRole === 'reminders'

  if ((!namePresent && !input.hasRecentBotConversation && !factCheckNeeded) || !input.classifier) {
    return { wake: false, reason: 'silent' }
  }

  const verdict = await input.classifier({
    messageText: input.messageText,
    topicRole: input.topicRole,
    recentMessages: input.recentMessages,
    replyToText: input.replyToText ?? null,
    hasAttachment: input.hasAttachment ?? false
  })

  if (!verdict) {
    // Logged apart from 'silent', so a payment dropped by a classifier outage is traceable.
    return { wake: false, reason: 'classifier_unavailable' }
  }

  if (input.hasRecentBotConversation && verdict.addressedToBot) {
    return { wake: true, reason: 'conversation_followup' }
  }

  if (namePresent && verdict.addressedToBot) {
    return { wake: true, reason: 'addressed' }
  }

  // The reminders topic is where the payment card lives, so members report payments there too.
  if (
    (input.topicRole === 'payments' || input.topicRole === 'reminders') &&
    verdict.completedPaymentFact
  ) {
    return { wake: true, reason: 'payment_fact' }
  }

  if (input.topicRole === 'purchase' && verdict.completedPurchaseFact) {
    return { wake: true, reason: 'purchase_fact' }
  }

  // Reminders can be asked for in any topic, so this wake reason is not gated by role.
  if (verdict.notificationRequest) {
    return { wake: true, reason: 'notification_request' }
  }

  return { wake: false, reason: 'silent' }
}

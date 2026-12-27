import { afterEach, describe, expect, test } from 'bun:test'

import { AI_MODELS } from '@household/domain'

import {
  createInMemoryAiBudget,
  createTestOpenAiClient,
  spendToday
} from './ai-budget.test-fixture'
import {
  assessWake,
  createOpenAiWakeClassifier,
  isRecentBotConversationFollowUp,
  looksLikeCapturedReceipt,
  looksLikeCompletedPurchaseFact,
  mentionsBotName,
  type WakeClassifier
} from './wake-gate'

function classifierStub(
  verdict: {
    addressedToBot?: boolean
    completedPaymentFact?: boolean
    completedPurchaseFact?: boolean
    notificationRequest?: boolean
  } | null
): { classifier: WakeClassifier; calls: number[] } {
  const calls: number[] = []
  return {
    calls,
    classifier: async () => {
      calls.push(1)
      return verdict === null
        ? null
        : {
            addressedToBot: verdict.addressedToBot ?? false,
            completedPaymentFact: verdict.completedPaymentFact ?? false,
            completedPurchaseFact: verdict.completedPurchaseFact ?? false,
            notificationRequest: verdict.notificationRequest ?? false
          }
    }
  }
}

const baseInput = {
  topicRole: 'generic' as const,
  isExplicitMention: false,
  isReplyToBot: false,
  hasActiveWorkflow: false,
  hasRecentBotConversation: false,
  botUsername: 'kojori_bot',
  recentMessages: []
}

const recentAgentExchange = [
  {
    speaker: 'Стас',
    isBot: false,
    text: 'А почему это смешно?',
    senderTelegramUserId: '10002',
    sentAtEpochMilliseconds: 1_000
  },
  {
    speaker: 'BOT',
    isBot: true,
    text: 'Потому что коммуналка приходит без жалости ))',
    senderTelegramUserId: '999000',
    sentAtEpochMilliseconds: 2_000
  }
]

describe('mentionsBotName', () => {
  test('detects Russian bot names and username', () => {
    expect(mentionsBotName('Кожур, сколько я должен?')).toBe(true)
    expect(mentionsBotName('бот, ты тут?')).toBe(true)
    expect(mentionsBotName('спроси у кожори')).toBe(true)
    expect(mentionsBotName('@kojori_bot оплатил', 'kojori_bot')).toBe(true)
  })

  test('does not fire inside other words', () => {
    expect(mentionsBotName('забота о доме')).toBe(false)
    expect(mentionsBotName('мы работаем')).toBe(false)
  })
})

describe('looksLikeCompletedPurchaseFact', () => {
  test('recognizes a multiline feminine purchase caption with an explicit amount', () => {
    expect(looksLikeCompletedPurchaseFact('Крючки на кухню\n3 лари\nКупила')).toBe(true)
  })

  test('rejects hypothetical and negated purchase wording', () => {
    expect(looksLikeCompletedPurchaseFact('Купила бы крючки за 3 лари')).toBe(false)
    expect(looksLikeCompletedPurchaseFact('Крючки 3 лари, но не купила')).toBe(false)
    expect(looksLikeCompletedPurchaseFact('Кто купил крючки за 3 лари?')).toBe(false)
  })
})

describe('looksLikeCapturedReceipt', () => {
  test('recognizes a photo captioned with only a price', () => {
    expect(looksLikeCapturedReceipt({ messageText: '28gel', hasAttachment: true })).toBe(true)
    expect(looksLikeCapturedReceipt({ messageText: 'Корм\n21,5 лари', hasAttachment: true })).toBe(
      true
    )
  })

  test('ignores the same caption without an attachment, and questions', () => {
    expect(looksLikeCapturedReceipt({ messageText: '28gel', hasAttachment: false })).toBe(false)
    expect(
      looksLikeCapturedReceipt({ messageText: 'это 28 лари или больше?', hasAttachment: true })
    ).toBe(false)
  })
})

describe('assessWake', () => {
  test('wakes on explicit mention, reply, and active workflow without the classifier', async () => {
    const { classifier, calls } = classifierStub({ addressedToBot: false })

    expect(
      (
        await assessWake({
          ...baseInput,
          messageText: 'привет',
          isExplicitMention: true,
          classifier
        })
      ).reason
    ).toBe('mention')
    expect(
      (await assessWake({ ...baseInput, messageText: 'да', isReplyToBot: true, classifier })).reason
    ).toBe('reply_to_bot')
    expect(
      (await assessWake({ ...baseInput, messageText: 'да', hasActiveWorkflow: true, classifier }))
        .reason
    ).toBe('active_workflow')
    expect(calls).toHaveLength(0)
  })

  test('wakes for a verified continuation of a recent bot conversation', async () => {
    const { classifier, calls } = classifierStub({ addressedToBot: true })
    const decision = await assessWake({
      ...baseInput,
      messageText: 'Давай другой анекдот',
      hasRecentBotConversation: true,
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'conversation_followup' })
    expect(calls).toHaveLength(1)
  })

  test('stays silent when a likely continuation is actually addressed to a housemate', async () => {
    const { classifier, calls } = classifierStub({ addressedToBot: false })
    const decision = await assessWake({
      ...baseInput,
      messageText: 'Ион, давай лучше другой анекдот',
      hasRecentBotConversation: true,
      classifier
    })

    expect(decision).toEqual({ wake: false, reason: 'silent' })
    expect(calls).toHaveLength(1)
  })

  test('stays silent for human-to-human coordination without calling the classifier', async () => {
    const { classifier, calls } = classifierStub({ addressedToBot: true })

    const decision = await assessWake({
      ...baseInput,
      messageText: 'Давай я твою долю оплачу, а ты, как вернёшься, отдашь с остальным?',
      classifier
    })

    expect(decision.wake).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('talking about the bot stays silent when the classifier says not addressed', async () => {
    const { classifier, calls } = classifierStub({ addressedToBot: false })

    const decision = await assessWake({
      ...baseInput,
      messageText: 'этот бот gpt2.0 от силы',
      classifier
    })

    expect(decision.wake).toBe(false)
    expect(calls).toHaveLength(1)
  })

  test('addressing the bot by name wakes when the classifier confirms', async () => {
    const { classifier } = classifierStub({ addressedToBot: true })

    const decision = await assessWake({
      ...baseInput,
      messageText: 'Бот, сколько я должен за коммуналку?',
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'addressed' })
  })

  test('future payment intent in the payments topic stays silent', async () => {
    const { classifier, calls } = classifierStub({ completedPaymentFact: false })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'payments',
      messageText: 'Так, сегодня надо бы дооплатить',
      classifier
    })

    expect(decision.wake).toBe(false)
    expect(calls).toHaveLength(1)
  })

  test('a completed payment report in the payments topic wakes', async () => {
    const { classifier } = classifierStub({ completedPaymentFact: true })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'payments',
      messageText: 'Оплатил за себя и за иона',
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'payment_fact' })
  })

  test('a clear completed purchase caption wakes without relying on the classifier', async () => {
    const { classifier, calls } = classifierStub({ completedPurchaseFact: false })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'purchase',
      messageText: 'Крючки на кухню\n3 лари\nКупила',
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'purchase_fact' })
    expect(calls).toHaveLength(0)
  })

  test('a receipt photo captioned with a price wakes without the classifier', async () => {
    const { classifier, calls } = classifierStub({ completedPurchaseFact: false })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'purchase',
      messageText: '28gel',
      hasAttachment: true,
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'purchase_fact' })
    expect(calls).toHaveLength(0)
  })

  test('a verbless purchase line wakes when the classifier recognizes it', async () => {
    const { classifier, calls } = classifierStub({ completedPurchaseFact: true })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'purchase',
      messageText: 'Корм малому \n15 лари',
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'purchase_fact' })
    expect(calls).toHaveLength(1)
  })

  test('tells the classifier when the message carries an attachment', async () => {
    const seen: (boolean | undefined)[] = []
    const classifier: WakeClassifier = async (input) => {
      seen.push(input.hasAttachment)
      return {
        addressedToBot: false,
        completedPaymentFact: false,
        completedPurchaseFact: false,
        notificationRequest: false
      }
    }

    await assessWake({
      ...baseInput,
      topicRole: 'purchase',
      messageText: 'вот чек',
      hasAttachment: true,
      classifier
    })

    expect(seen).toEqual([true])
  })

  test('a payment fact outside the payments topic does not wake', async () => {
    const { classifier } = classifierStub({ completedPaymentFact: true })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'purchase',
      messageText: 'Оплатил аренду',
      classifier
    })

    expect(decision.wake).toBe(false)
  })

  test('a notification request outside the reminders topic wakes too', async () => {
    const { classifier } = classifierStub({ notificationRequest: true })

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'payments',
      messageText: 'напомни завтра Диме позвонить в Магти',
      classifier
    })

    expect(decision).toEqual({ wake: true, reason: 'notification_request' })
  })

  test('classifier failure means silence, reported as its own reason', async () => {
    const { classifier } = classifierStub(null)

    const decision = await assessWake({
      ...baseInput,
      topicRole: 'payments',
      messageText: 'Оплатил аренду 469 лари',
      classifier
    })

    expect(decision).toEqual({ wake: false, reason: 'classifier_unavailable' })
  })

  test('missing classifier means silence for non-deterministic triggers', async () => {
    const decision = await assessWake({
      ...baseInput,
      topicRole: 'payments',
      messageText: 'Оплатил аренду 469 лари'
    })

    expect(decision.wake).toBe(false)

    const followUpDecision = await assessWake({
      ...baseInput,
      messageText: 'Давай другой анекдот',
      hasRecentBotConversation: true
    })
    expect(followUpDecision).toEqual({ wake: false, reason: 'silent' })
  })
})

describe('isRecentBotConversationFollowUp', () => {
  test('continues a fresh exchange between the same member and the bot', () => {
    expect(
      isRecentBotConversationFollowUp({
        senderTelegramUserId: '10002',
        messageSentAtEpochMilliseconds: 60_000,
        recentMessages: recentAgentExchange
      })
    ).toBe(true)
  })

  test('stays silent after another housemate joins the conversation', () => {
    expect(
      isRecentBotConversationFollowUp({
        senderTelegramUserId: '10002',
        messageSentAtEpochMilliseconds: 60_000,
        recentMessages: [
          ...recentAgentExchange,
          {
            speaker: 'Ион',
            isBot: false,
            text: 'Стас, давай лучше без анекдотов',
            senderTelegramUserId: '10003',
            sentAtEpochMilliseconds: 30_000
          }
        ]
      })
    ).toBe(false)
  })

  test('does not reuse a stale or unrelated bot message', () => {
    expect(
      isRecentBotConversationFollowUp({
        senderTelegramUserId: '10002',
        messageSentAtEpochMilliseconds: 5 * 60_000 + 2_001,
        recentMessages: recentAgentExchange
      })
    ).toBe(false)

    expect(
      isRecentBotConversationFollowUp({
        senderTelegramUserId: '10003',
        messageSentAtEpochMilliseconds: 60_000,
        recentMessages: recentAgentExchange
      })
    ).toBe(false)
  })
})

describe('createOpenAiWakeClassifier', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })
  const verdict = {
    addressedToBot: true,
    completedPaymentFact: false,
    completedPurchaseFact: false,
    notificationRequest: false
  }
  const message = {
    messageText: 'бот, привет',
    topicRole: 'payments' as const,
    recentMessages: [],
    replyToText: null
  }

  test('caps its output and settles to the real cost', async () => {
    const requests: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({
        output_text: JSON.stringify(verdict),
        usage: {
          input_tokens: 700,
          output_tokens: 30,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }
        }
      })
    }) as unknown as typeof fetch
    const budget = createInMemoryAiBudget()
    const classify = createOpenAiWakeClassifier(
      createTestOpenAiClient({ budget: budget.repository }),
      1000
    )

    expect(await classify(message)).toEqual(verdict)
    expect(requests[0]?.max_output_tokens).toBe(200)
    expect([...budget.days.values()]).toEqual([850n])
  })

  for (const mainModel of AI_MODELS) {
    test(`never asks Sol, with ${mainModel} as the main model`, async () => {
      const requests: Array<Record<string, unknown>> = []
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)))
        return Response.json({ output_text: JSON.stringify(verdict) })
      }) as unknown as typeof fetch
      const budget = createInMemoryAiBudget({ mainModel })
      const classify = createOpenAiWakeClassifier(
        createTestOpenAiClient({ budget: budget.repository }),
        1000
      )

      await classify(message)
      spendToday(budget, 100_000n)
      await classify(message)
      expect(requests.map((request) => [request.model, request.reasoning])).toEqual([
        ['gpt-6.1-terra', { effort: 'none' }],
        ['gpt-6-luna', { effort: 'none' }]
      ])
    })
  }

  test('an exhausted budget means no verdict, no request and no error', async () => {
    let requests = 0
    globalThis.fetch = (async () => {
      requests++
      return Response.json({})
    }) as unknown as typeof fetch
    const errors: unknown[] = []
    const budget = createInMemoryAiBudget()
    spendToday(budget, 150_000n)
    const classify = createOpenAiWakeClassifier(
      createTestOpenAiClient({ budget: budget.repository }),
      1000,
      { error: (event) => errors.push(event) }
    )

    expect(await classify(message)).toBeNull()
    expect(requests).toBe(0)
    expect(errors).toEqual([])
  })
})

import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'

import type { FinanceCommandService } from '@household/application'
import { instantFromIso, Money, Temporal } from '@household/domain'
import type {
  HouseholdConfigurationRepository,
  TelegramPendingActionRecord,
  TelegramPendingActionRepository,
  TopicMessageHistoryRecord,
  TopicMessageHistoryRepository
} from '@household/ports'

import {
  createInMemoryAiBudget,
  createTestOpenAiClient,
  spendToday
} from './ai-budget.test-fixture'
import { createTelegramBot } from './bot'
import { addressingLine, agentReplyText, registerHouseholdAgent } from './household-agent'
import { HouseholdContextCache } from './household-context-cache'
import type { WakeClassifier } from './wake-gate'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockAgentModel(replyText: string): { calls: Array<{ body: string }> } {
  const calls: Array<{ body: string }> = []
  globalThis.fetch = (async (
    _input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    calls.push({ body: String(init?.body ?? '') })
    return new Response(
      JSON.stringify({
        output: [{ type: 'message', content: [{ type: 'output_text', text: replyText }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      }),
      { status: 200 }
    )
  }) as unknown as typeof fetch
  return { calls }
}

function mockToolCallModel(call: { name: string; arguments: Record<string, unknown> }): {
  calls: Array<{ body: string }>
} {
  const calls: Array<{ body: string }> = []
  globalThis.fetch = (async (
    _input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    calls.push({ body: String(init?.body ?? '') })
    const output =
      calls.length === 1
        ? [
            {
              type: 'function_call',
              name: call.name,
              call_id: 'call-1',
              arguments: JSON.stringify(call.arguments)
            }
          ]
        : [{ type: 'message', content: [{ type: 'output_text', text: 'Готово' }] }]

    return new Response(
      JSON.stringify({
        output,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      }),
      { status: 200 }
    )
  }) as unknown as typeof fetch
  return { calls }
}

function createAgentBot(calls: Array<{ method: string; payload: unknown }>) {
  const bot = createTelegramBot('000000:test-token')

  bot.botInfo = {
    id: 999000,
    is_bot: true,
    first_name: 'Household Test Bot',
    username: 'household_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: true,
    allows_users_to_create_topics: false
  }

  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload })
    return {
      ok: true,
      result: {
        message_id: calls.length + 100,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 5555, type: 'private' },
        text: 'ok'
      }
    } as never
  })

  return bot
}

function dmUpdate(text: string, fromId = 10002) {
  return {
    update_id: 9001,
    message: {
      message_id: 71,
      date: Math.floor(Date.now() / 1000),
      chat: { id: fromId, type: 'private' },
      from: { id: fromId, is_bot: false, first_name: 'Mia' },
      text
    }
  } as never
}

function groupUpdate(text: string, fromId = 10002, sequence = 0) {
  return {
    update_id: 9002 + sequence,
    message: {
      message_id: 72 + sequence,
      date: Math.floor(Date.now() / 1000) + sequence,
      chat: { id: -10012345, type: 'supergroup' },
      from: { id: fromId, is_bot: false, first_name: 'Mia' },
      text
    }
  } as never
}

function createHistoryRepositoryFake(): TopicMessageHistoryRepository & {
  records: TopicMessageHistoryRecord[]
} {
  const records: TopicMessageHistoryRecord[] = []
  return {
    records,
    async saveMessage(input) {
      records.push(input)
    },
    async listRecentThreadMessages(input) {
      return records
        .filter(
          (record) =>
            record.householdId === input.householdId &&
            record.telegramChatId === input.telegramChatId &&
            record.telegramThreadId === input.telegramThreadId
        )
        .slice(-input.limit)
    },
    async listRecentChatMessages(input) {
      return records
        .filter(
          (record) =>
            record.householdId === input.householdId &&
            record.telegramChatId === input.telegramChatId &&
            record.messageSentAt !== null &&
            record.messageSentAt.epochMilliseconds >= input.sentAtOrAfter.epochMilliseconds
        )
        .slice(-input.limit)
    }
  }
}

function createPromptRepositoryFake(): TelegramPendingActionRepository {
  const pending = new Map<string, TelegramPendingActionRecord>()
  const key = (chatId: string, userId: string, action: string) => `${chatId}:${userId}:${action}`

  return {
    async upsertPendingAction(input) {
      pending.set(key(input.telegramChatId, input.telegramUserId, input.action), input)
      return input
    },
    async getPendingAction(chatId, userId, action) {
      if (action) {
        return pending.get(key(chatId, userId, action)) ?? null
      }
      return (
        [...pending.values()].find(
          (entry) => entry.telegramChatId === chatId && entry.telegramUserId === userId
        ) ?? null
      )
    },
    async clearPendingAction(chatId, userId, action) {
      for (const [entryKey, entry] of pending.entries()) {
        if (entry.telegramChatId !== chatId || entry.telegramUserId !== userId) {
          continue
        }
        if (action && entry.action !== action) {
          continue
        }
        pending.delete(entryKey)
      }
    },
    async clearPendingActionsForChat() {}
  }
}

function createHouseholdRepositoryFake(memberships: number): HouseholdConfigurationRepository {
  return {
    listHouseholdMembersByTelegramUserId: async () =>
      Array.from({ length: memberships }, (_, index) => ({
        id: `member-${index + 1}`,
        householdId: `household-${index + 1}`,
        telegramUserId: '10002',
        displayName: 'Mia',
        status: 'active',
        preferredLocale: 'ru',
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      })),
    getHouseholdMember: async () => ({ status: 'active' }),
    findHouseholdTopicByTelegramContext: async () => null,
    getTelegramHouseholdChat: async () => null,
    getHouseholdChatByHouseholdId: async () => ({
      householdId: 'household-1',
      householdName: 'Test',
      telegramChatId: '-10012345',
      telegramChatType: 'supergroup',
      title: 'Test',
      defaultLocale: 'ru'
    }),
    getHouseholdBillingSettings: async () => ({
      householdId: 'household-1',
      settlementCurrency: 'GEL',
      rentAmountMinor: 70000n,
      rentCurrency: 'USD',
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 4,
      utilitiesReminderDay: 3,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi'
    })
  } as unknown as HouseholdConfigurationRepository
}

function createGroupHouseholdRepositoryFake(): HouseholdConfigurationRepository {
  return {
    ...createHouseholdRepositoryFake(1),
    getTelegramHouseholdChat: async () => ({
      householdId: 'household-1',
      householdName: 'Test',
      telegramChatId: '-10012345',
      telegramChatType: 'supergroup',
      title: 'Test',
      defaultLocale: 'ru'
    })
  } as unknown as HouseholdConfigurationRepository
}

function createFinanceServiceFake(): FinanceCommandService {
  return {
    getMemberByTelegramUserId: async () => ({
      id: 'member-1',
      telegramUserId: '10002',
      displayName: 'Mia',
      rentShareWeight: 1,
      isAdmin: false
    }),
    listMembers: async () => [
      {
        id: 'member-1',
        telegramUserId: '10002',
        displayName: 'Mia',
        rentShareWeight: 1,
        isAdmin: false
      }
    ],
    generateDashboard: async () => ({
      period: '2026-07',
      currency: 'GEL',
      totalDue: Money.zero('GEL'),
      totalPaid: Money.zero('GEL'),
      totalRemaining: Money.zero('GEL'),
      members: [],
      ledger: []
    })
  } as unknown as FinanceCommandService
}

const agentOptions = {
  promptRepository: createPromptRepositoryFake(),
  client: createTestOpenAiClient(),
  timeoutMs: 5000
}

const followUpWakeClassifier: WakeClassifier = async (input) => ({
  addressedToBot: input.messageText === 'Давай другой анекдот',
  completedPaymentFact: false,
  completedPurchaseFact: false,
  notificationRequest: false
})

describe('registerHouseholdAgent in private chats', () => {
  test('answers DM messages without a wake gate', async () => {
    const model = mockAgentModel('Привет, Мия!')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: {
        ...createHouseholdRepositoryFake(1),
        getHouseholdAssistantConfig: async () => ({
          householdId: 'household-1',
          assistantContext: null,
          assistantTone: 'Call the household cat the financial director.'
        })
      },
      financeServiceForHousehold: () => createFinanceServiceFake(),
      contextCache: new HouseholdContextCache()
    })

    await bot.handleUpdate(dmUpdate('привет'))

    const reply = calls.find((call) => call.method === 'sendMessage')
    expect((reply?.payload as { text: string } | undefined)?.text).toBe('Привет, Мия!')
    expect(model.calls.length).toBe(1)

    const requestBody = JSON.parse(model.calls[0]?.body ?? '{}') as {
      input?: Array<{ role?: string; content?: string }>
    }
    const systemPrompt = requestBody.input?.find((message) => message.role === 'system')?.content
    expect(systemPrompt).toContain('relaxed, positive contemporary group chat')
    expect(systemPrompt).toContain('Smileys: none by default')
    expect(systemPrompt).toContain('never one in an answer about money')
    expect(systemPrompt).toContain('no apologies, excuses or jokes about yourself')
    expect(systemPrompt).toContain('custom instructions may refine your personality')
    expect(systemPrompt).toContain('no offer to do it in private chat')
    expect(systemPrompt).toContain('Never claim or promise that you changed them')
    expect(systemPrompt).toContain('always call get_rent_settings')
    expect(systemPrompt).toContain('Notification lines such as')
    expect(systemPrompt).toContain('describe changes that were already saved')
    expect(systemPrompt).toContain('Do not volunteer capability disclaimers')
    expect(systemPrompt).toContain('facts saved in the household system from real-world agreements')
    expect(systemPrompt).toContain('is who recorded it')
    expect(systemPrompt).toContain('paid in advance («заранее»')
    expect(systemPrompt).toContain("only when this month's rent is already settled")
    expect(systemPrompt).toContain('not whoever answered your clarifying question')
    expect(systemPrompt).toContain('prefer a fresh, specific observation')
    expect(systemPrompt).toContain('after “не смешно” or “давай другой”')
    expect(systemPrompt).toContain('change both the premise and the structure')
    expect(systemPrompt).toContain('Never promise that a joke is funny')

    const contextPrompt = requestBody.input?.filter((message) => message.role === 'user')[0]
      ?.content
    expect(contextPrompt).toContain('Household custom instructions:')
    expect(contextPrompt).toContain('Call the household cat the financial director.')
  })

  test('lists stored fact keys in the context prompt without their bodies', async () => {
    const model = mockAgentModel('Пароль в закрепе')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: {
        ...createHouseholdRepositoryFake(1),
        listHouseholdFacts: async () => [
          {
            id: 'fact-wifi',
            householdId: 'household-1',
            key: 'wifi',
            title: 'Wi-Fi',
            body: 'Сеть Kojori, пароль hunter2',
            updatedByMemberId: null,
            createdAt: instantFromIso('2026-07-01T10:00:00.000Z'),
            updatedAt: instantFromIso('2026-07-01T10:00:00.000Z')
          }
        ]
      },
      financeServiceForHousehold: () => createFinanceServiceFake(),
      contextCache: new HouseholdContextCache()
    })

    await bot.handleUpdate(dmUpdate('какой пароль от вайфая'))

    const requestBody = JSON.parse(model.calls[0]?.body ?? '{}') as {
      input?: Array<{ role?: string; content?: string }>
      tools?: Array<{ name?: string }>
    }
    const contextPrompt = requestBody.input?.filter((message) => message.role === 'user')[0]
      ?.content
    expect(contextPrompt).toContain('Stored household facts')
    expect(contextPrompt).toContain('wifi — Wi-Fi')
    expect(contextPrompt).not.toContain('hunter2')
    expect(requestBody.tools?.map((tool) => tool.name)).toContain('get_household_facts')
  })

  test('posts nothing when the model chooses silence', async () => {
    const model = mockAgentModel(' <silent> ')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      contextCache: new HouseholdContextCache()
    })

    await bot.handleUpdate(dmUpdate('ну и погодка'))

    expect(model.calls.length).toBe(1)
    expect(calls.find((call) => call.method === 'sendMessage')).toBeUndefined()
  })

  test('tells non-members there is no household', async () => {
    const model = mockAgentModel('unused')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(0),
      financeServiceForHousehold: () => createFinanceServiceFake()
    })

    await bot.handleUpdate(dmUpdate('привет'))

    const reply = calls.find((call) => call.method === 'sendMessage')
    expect(reply).toBeDefined()
    expect(model.calls.length).toBe(0)
  })

  test('blames the AI only when it is the AI that failed', async () => {
    mockAgentModel('unused')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => ({
        ...createFinanceServiceFake(),
        listMembers: () => Promise.reject(new Error('database is down'))
      })
    })
    await bot.handleUpdate(dmUpdate('привет'))
    expect((calls.at(-1)!.payload as { text: string }).text).toBe(
      '⚠️ Не могу ответить прямо сейчас. Попробуйте через минуту.'
    )
  })

  test('sends a fixed fallback when a DM agent request fails', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), {
        status: 401,
        headers: { 'x-request-id': 'req_dm_failure' }
      })) as unknown as typeof fetch
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake()
    })

    await bot.handleUpdate(dmUpdate('привет'))

    const reply = calls.find((call) => call.method === 'sendMessage')
    expect((reply?.payload as { text: string } | undefined)?.text).toBe(
      '⚠️ ИИ сейчас недоступен. Покупки и оплаты можно внести в приложении.'
    )
  })

  test('stays silent in groups without an addressing signal', async () => {
    const model = mockAgentModel('unused')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createGroupHouseholdRepositoryFake(),
      financeServiceForHousehold: () => createFinanceServiceFake()
    })

    await bot.handleUpdate(groupUpdate('давай я твою долю оплачу, а ты вернёшь потом'))

    expect(calls.find((call) => call.method === 'sendMessage')).toBeUndefined()
    expect(model.calls.length).toBe(0)
  })

  test('continues a fresh same-member bot conversation without another mention', async () => {
    const model = mockAgentModel('Вот ещё один анекдот ))')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    const historyRepository = createHistoryRepositoryFake()

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createGroupHouseholdRepositoryFake(),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      historyRepository,
      wakeClassifier: followUpWakeClassifier
    })

    await bot.handleUpdate(groupUpdate('@household_test_bot расскажи анекдот'))
    await bot.handleUpdate(groupUpdate('Давай другой анекдот', 10002, 1))

    expect(model.calls).toHaveLength(2)
    expect(calls.filter((call) => call.method === 'sendMessage')).toHaveLength(2)
    expect(historyRepository.records.map((record) => record.isBot)).toEqual([
      false,
      true,
      false,
      true
    ])

    const secondRequest = JSON.parse(model.calls[1]?.body ?? '{}') as {
      input?: Array<{ role?: string; content?: string }>
    }
    const secondContext = secondRequest.input?.filter((message) => message.role === 'user')[0]
      ?.content
    expect(secondContext).toContain('BOT: Вот ещё один анекдот')
    expect(secondContext).not.toContain('))')
    expect(secondRequest.input?.at(-1)?.content).toBe('Давай другой анекдот')
  })

  test('does not continue after another housemate interrupts the exchange', async () => {
    const model = mockAgentModel('Вот ещё один анекдот ))')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    const historyRepository = createHistoryRepositoryFake()

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createGroupHouseholdRepositoryFake(),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      historyRepository,
      wakeClassifier: followUpWakeClassifier
    })

    await bot.handleUpdate(groupUpdate('@household_test_bot расскажи анекдот'))
    await bot.handleUpdate(groupUpdate('Стас, давай лучше без анекдотов', 10003, 1))
    await bot.handleUpdate(groupUpdate('Давай другой анекдот', 10002, 2))

    expect(model.calls).toHaveLength(1)
    expect(calls.filter((call) => call.method === 'sendMessage')).toHaveLength(1)
  })

  test('does not join a same-member message addressed to a housemate', async () => {
    const model = mockAgentModel('Вот ещё один анекдот ))')
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    const historyRepository = createHistoryRepositoryFake()

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createGroupHouseholdRepositoryFake(),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      historyRepository,
      wakeClassifier: followUpWakeClassifier
    })

    await bot.handleUpdate(groupUpdate('@household_test_bot расскажи анекдот'))
    await bot.handleUpdate(groupUpdate('Ион, давай лучше другой анекдот', 10002, 1))

    expect(model.calls).toHaveLength(1)
    expect(calls.filter((call) => call.method === 'sendMessage')).toHaveLength(1)
  })
})

describe('registerHouseholdAgent budget', () => {
  function createProcessedMessagesFake() {
    const claimed = new Set<string>()
    const claim = (input: { source: string; sourceMessageKey: string }) => {
      const key = `${input.source}:${input.sourceMessageKey}`
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    }
    return {
      deliverOnce: async <T>(input: never, send: () => Promise<T>) =>
        claim(input) ? { sent: true as const, result: await send() } : { sent: false as const },
      claimMessage: async (input: never) => ({ claimed: claim(input) }),
      releaseMessage: async () => {}
    }
  }

  function setup(input: {
    period?: 'day' | 'month'
    repository?: HouseholdConfigurationRepository
  }) {
    const budget = createInMemoryAiBudget()
    spendToday(budget, input.period === 'month' ? 1_000_000n : 150_000n)
    const model = mockAgentModel('unused')
    const calls: Array<{ method: string; payload: unknown }> = []
    const errors: string[] = []
    const logger = {
      info() {},
      warn() {},
      error: (fields: { event: string }) => errors.push(fields.event)
    } as never
    const bot = createAgentBot(calls)
    registerHouseholdAgent(bot, {
      ...agentOptions,
      client: createTestOpenAiClient({
        budget: budget.repository,
        logger
      }),
      householdConfigurationRepository: input.repository ?? createGroupHouseholdRepositoryFake(),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      processedBotMessageRepository: createProcessedMessagesFake(),
      logger
    })
    const texts = () =>
      calls
        .filter((call) => call.method === 'sendMessage')
        .map((call) => (call.payload as { text: string }).text)
    return { bot, model, errors, texts, budget }
  }

  test('says once per chat that replies are paused, and alerts the operator once', async () => {
    const { bot, model, errors, texts } = setup({ period: 'day' })

    await bot.handleUpdate(groupUpdate('@household_test_bot сколько я должен?', 10002, 1))
    await bot.handleUpdate(groupUpdate('@household_test_bot ау', 10002, 2))
    expect(texts()).toEqual([
      '🤖 Ответы ИИ на паузе до завтра. Покупки и оплаты можно внести в приложении.'
    ])

    await bot.handleUpdate(dmUpdate('привет'))
    expect(texts()).toHaveLength(2)
    expect(model.calls).toHaveLength(0)
    expect(errors).toEqual(['openai.day_budget_exhausted'])
  })

  test('answers again after the limit is raised, and pauses with a new notice', async () => {
    const { bot, model, errors, texts, budget } = setup({
      repository: createHouseholdRepositoryFake(1)
    })
    const ask = async () => {
      await bot.handleUpdate({
        ...(dmUpdate('привет') as object),
        update_id: Math.random()
      } as never)
      return texts()
    }

    expect(await ask()).toHaveLength(1)
    expect(await ask()).toHaveLength(1)
    expect(model.calls).toHaveLength(0)

    await budget.repository.updateSettings({ monthlyLimitMicroUsd: 2_000_000n })
    expect((await ask()).at(-1)).toBe('unused')
    expect(model.calls).toHaveLength(1)

    await budget.repository.updateSettings({ monthlyLimitMicroUsd: 500_000n })
    expect((await ask()).at(-1)).toContain('на паузе до завтра')
    expect(await ask()).toHaveLength(3)
    expect(errors).toEqual(['openai.day_budget_exhausted', 'openai.day_budget_exhausted'])
  })

  test('names next month once the month is spent', async () => {
    const { bot, errors, texts } = setup({
      period: 'month',
      repository: createHouseholdRepositoryFake(1)
    })

    await bot.handleUpdate(dmUpdate('привет'))
    expect(texts()).toEqual([
      '🤖 Ответы ИИ на паузе до следующего месяца. Покупки и оплаты можно внести в приложении.'
    ])
    expect(errors).toEqual(['openai.month_budget_exhausted'])
  })

  test('stays silent when nobody spoke to the bot', async () => {
    const { bot, texts } = setup({
      repository: {
        ...createGroupHouseholdRepositoryFake(),
        findHouseholdTopicByTelegramContext: async () => ({
          householdId: 'household-1',
          role: 'purchase',
          telegramThreadId: '7',
          topicName: null
        })
      }
    })
    const update = groupUpdate('купил молоко 5 лари') as { message: Record<string, unknown> }
    update.message.message_thread_id = 7

    await bot.handleUpdate(update as never)
    expect(texts()).toEqual([])
  })

  test('a normal question reserves about a sixth of the main daily share', async () => {
    mockAgentModel('ок')
    const budget = createInMemoryAiBudget()
    const historyRepository = createHistoryRepositoryFake()
    const bot = createAgentBot([])
    registerHouseholdAgent(bot, {
      ...agentOptions,
      client: createTestOpenAiClient({ budget: budget.repository }),
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => ({
        ...createFinanceServiceFake(),
        getMemberByTelegramUserId: async () => ({
          id: 'member-1',
          telegramUserId: '10002',
          displayName: 'Mia',
          rentShareWeight: 1,
          isAdmin: true
        })
      }),
      chores: {} as never,
      purchaseRepository: {} as never,
      historyRepository
    })

    await bot.handleUpdate(dmUpdate('сколько я должен за коммуналку в этом месяце?'))
    expect(budget.reservations[0]?.amountMicroUsd).toBeLessThan(20_000n)

    // A chat full of pasted walls of text must still leave room for several questions.
    for (let index = 0; index < 12; index += 1) {
      await historyRepository.saveMessage({
        householdId: 'household-1',
        telegramChatId: '10002',
        telegramThreadId: null,
        telegramMessageId: `wall-${index}`,
        telegramUpdateId: null,
        senderTelegramUserId: '10002',
        senderDisplayName: 'Mia',
        isBot: false,
        rawText: 'ы'.repeat(4096),
        messageSentAt: Temporal.Now.instant()
      })
    }
    await bot.handleUpdate(dmUpdate('привет'))
    expect(budget.reservations[1]?.amountMicroUsd).toBeLessThan(35_000n)
  })

  test('posts a fixed line instead of an answer cut off by the output limit', async () => {
    globalThis.fetch = (async () =>
      Response.json({ status: 'incomplete', output_text: 'import bpy\ndef ma' })) as never
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    registerHouseholdAgent(bot, {
      ...agentOptions,
      client: createTestOpenAiClient(),
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake()
    })

    await bot.handleUpdate(dmUpdate('напиши длинный скрипт'))
    const sent = calls.filter((call) => call.method === 'sendMessage')
    expect(sent.map((call) => (call.payload as { text: string }).text)).toEqual([
      'Ответ вышел слишком длинным. Попробуйте спросить короче или по частям.'
    ])
  })
})

describe('registerHouseholdAgent when OpenAI refuses', () => {
  function setup(respond: () => Response | Promise<Response>) {
    globalThis.fetch = (async () => respond()) as never
    const calls: Array<{ method: string; payload: unknown }> = []
    const errors: string[] = []
    const logger = {
      info() {},
      warn() {},
      error: (fields: { event: string }) => errors.push(fields.event)
    } as never
    const bot = createAgentBot(calls)
    registerHouseholdAgent(bot, {
      ...agentOptions,
      client: createTestOpenAiClient({ logger }),
      householdConfigurationRepository: {
        ...createGroupHouseholdRepositoryFake(),
        findHouseholdTopicByTelegramContext: async () => ({
          householdId: 'household-1',
          role: 'purchase',
          telegramThreadId: '7',
          topicName: null
        })
      },
      financeServiceForHousehold: () => createFinanceServiceFake(),
      logger
    })
    const texts = () =>
      calls
        .filter((call) => call.method === 'sendMessage')
        .map((call) => (call.payload as { text: string }).text)
    return { bot, errors, texts }
  }
  const refusal = (status: number, code: string) => () =>
    Response.json({ error: { message: 'No.', code } }, { status })

  afterEach(() => {
    setSystemTime()
  })

  test('tells a group once an hour, and only when someone spoke to the bot', async () => {
    const { bot, texts } = setup(() => Promise.reject(new TypeError('fetch failed')))
    const unaddressed = groupUpdate('купил молоко 5 лари') as { message: Record<string, unknown> }
    unaddressed.message.message_thread_id = 7
    await bot.handleUpdate(unaddressed as never)
    expect(texts()).toEqual([])

    const start = Date.now()
    await bot.handleUpdate(groupUpdate('@household_test_bot сколько я должен?', 10002, 1))
    await bot.handleUpdate(groupUpdate('@household_test_bot ау', 10002, 2))
    setSystemTime(start + 59 * 60_000)
    await bot.handleUpdate(groupUpdate('@household_test_bot ау', 10002, 3))
    expect(texts()).toEqual([
      '⚠️ ИИ сейчас недоступен. Покупки и оплаты можно внести в приложении.'
    ])
    setSystemTime(start + 61 * 60_000)
    await bot.handleUpdate(groupUpdate('@household_test_bot ау', 10002, 4))
    expect(texts()).toHaveLength(2)
  })

  test.each([
    [429, 'credit_balance_exhausted', ['openai.no_credit']],
    [429, 'insufficient_quota', ['openai.no_credit']],
    [401, 'invalid_api_key', ['openai.key_rejected']],
    [429, 'rate_limit_exceeded', ['tool_session.api_error', 'agent.failed']]
  ] as const)('reports %i %s to the operator as %j', async (status, code, events) => {
    const { bot, errors } = setup(refusal(status, code))
    await bot.handleUpdate(groupUpdate('@household_test_bot сколько я должен?'))
    expect(errors).toEqual([...events])
  })
})

describe('registerHouseholdAgent several changes in one message', () => {
  test('says so when a posted card left another change undone', async () => {
    const call = (name: string, args: unknown, id: string) => ({
      type: 'function_call',
      name,
      call_id: id,
      arguments: JSON.stringify(args)
    })
    globalThis.fetch = (async () =>
      Response.json({
        output: [
          call('cancel_pending_proposal', {}, '1'),
          call('propose_notification', { text: 'мусор', local_date: '2027-01-02' }, '2'),
          call('get_bill_status', {}, '3'),
          call('propose_payment', { kind: 'rent' }, '4')
        ]
      })) as never
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      notificationDraftPublisher: { publish: async () => ({ status: 'card_posted' }) } as never
    })
    await bot.handleUpdate(dmUpdate('отмени то, напомни про мусор, и я оплатил аренду'))
    const texts = calls
      .filter((sent) => sent.method === 'sendMessage')
      .map((sent) => (sent.payload as { text: string }).text)
    expect(texts.at(-1)).toBe(
      '⏳ Остальное из этого сообщения пока не учтено. Пришлите его отдельным сообщением.'
    )
  })
})

describe('registerHouseholdAgent smileys', () => {
  async function talk(replies: string[]) {
    const historyRepository = createHistoryRepositoryFake()
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      historyRepository
    })
    for (const reply of replies) {
      mockAgentModel(reply)
      await bot.handleUpdate(dmUpdate('ну как ты там'))
    }
    return calls
      .filter((call) => call.method === 'sendMessage')
      .map((call) => (call.payload as { text: string }).text)
  }

  test('one in banter, and not again while the last one is still in view', async () => {
    expect(await talk(['живой))', 'а то))'])).toEqual(['живой)', 'а то'])
  })

  test('none in an answer built on tool results', async () => {
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    let step = 0
    globalThis.fetch = (async () => {
      step += 1
      return Response.json({
        output:
          step === 1
            ? [{ type: 'function_call', name: 'get_household_info', call_id: 'c', arguments: '{}' }]
            : [{ type: 'message', content: [{ type: 'output_text', text: 'Осталось 47 ₾))' }] }]
      })
    }) as unknown as typeof fetch
    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake()
    })
    await bot.handleUpdate(dmUpdate('сколько мне платить?'))
    expect(
      (calls.find((call) => call.method === 'sendMessage')!.payload as { text: string }).text
    ).toBe('Осталось 47 ₾')
  })
})

describe('registerHouseholdAgent outside the household', () => {
  const outsiders: Array<[string, HouseholdConfigurationRepository, FinanceCommandService]> = [
    ['an unregistered group', createHouseholdRepositoryFake(0), createFinanceServiceFake()],
    [
      'a stranger in the household group',
      createGroupHouseholdRepositoryFake(),
      { ...createFinanceServiceFake(), getMemberByTelegramUserId: async () => null }
    ],
    [
      'a former member still in the group',
      {
        ...createGroupHouseholdRepositoryFake(),
        getHouseholdMember: async () => ({ status: 'left' }) as never
      },
      createFinanceServiceFake()
    ]
  ]

  for (const [who, householdConfigurationRepository, financeService] of outsiders) {
    test(`${who} reaches neither the classifier nor the model`, async () => {
      const model = mockAgentModel('unused')
      let classified = 0
      const bot = createAgentBot([])
      registerHouseholdAgent(bot, {
        ...agentOptions,
        householdConfigurationRepository,
        financeServiceForHousehold: () => financeService,
        wakeClassifier: async () => {
          classified += 1
          return null
        }
      })

      await bot.handleUpdate(groupUpdate('@household_test_bot привет', 10002, 1))
      await bot.handleUpdate(groupUpdate('бот, привет', 10002, 2))

      expect(model.calls).toHaveLength(0)
      expect(classified).toBe(0)
    })
  }
})

describe('registerHouseholdAgent reminder tools', () => {
  test('routes propose_notification to the notification draft publisher', async () => {
    const model = mockToolCallModel({
      name: 'propose_notification',
      arguments: {
        text: 'Дима, позвони в Магти',
        local_date: '2026-07-31',
        hour: 12,
        minute: 0,
        assignee_member_id: 'member-1'
      }
    })
    const calls: Array<{ method: string; payload: unknown }> = []
    const bot = createAgentBot(calls)
    const published: Array<Record<string, unknown>> = []

    registerHouseholdAgent(bot, {
      ...agentOptions,
      householdConfigurationRepository: createHouseholdRepositoryFake(1),
      financeServiceForHousehold: () => createFinanceServiceFake(),
      notificationDraftPublisher: {
        async publish(input) {
          published.push({ text: input.text, localDate: input.localDate, hour: input.hour })
          return { status: 'card_posted' }
        }
      }
    })

    await bot.handleUpdate(dmUpdate('напомни завтра Диме о звонке в Магти в 12 дня'))

    expect(published).toEqual([
      { text: 'Дима, позвони в Магти', localDate: '2026-07-31', hour: 12 }
    ])
    expect(model.calls).toHaveLength(1)
    expect(calls.some((call) => call.method === 'sendMessage')).toBe(false)
  })
})

describe('addressingLine', () => {
  const line = (input: Partial<Parameters<typeof addressingLine>[0]>) =>
    addressingLine({
      reason: 'silent',
      tagged: false,
      repliesToBot: false,
      namesBot: false,
      ...input
    })

  test('says the message is to the bot whatever woke it', () => {
    // A pending card or a purchase wakes the bot first, yet the sender still named it.
    expect(line({ reason: 'addressed', namesBot: true })).toContain('calls you by name')
    expect(line({ reason: 'purchase_fact', tagged: true })).toContain('tagged you')
    expect(line({ reason: 'payment_fact', repliesToBot: true })).toContain('replies to your own')
  })

  test('leaves a bare bot mention for the model to judge', () => {
    // «Саша, бот вчера напоминал…» names the bot but is said to Саша.
    const mention = line({ reason: 'active_workflow', namesBot: true })
    expect(mention).toContain('judge from it whether it is said to you')
    expect(mention).not.toContain('calls you by name')
  })

  test('says nobody spoke to it only when nothing points at it', () => {
    expect(line({ reason: 'active_workflow' })).toContain('nobody tagged, replied to, or named you')
    expect(line({ reason: 'conversation_followup' })).toContain('following up')
    expect(line({ reason: 'private_chat' })).toBeNull()
  })
})

test('agentReplyText drops only the silence marker', () => {
  expect(agentReplyText('<silent>')).toBeNull()
  expect(agentReplyText('\n<silent>\n')).toBeNull()
  expect(agentReplyText(null)).toBeNull()
  expect(agentReplyText('Окей)', true)).toBe('Окей)')
  expect(agentReplyText('Аренда оплачена))')).toBe('Аренда оплачена')
  expect(agentReplyText('))')).toBeNull()
})

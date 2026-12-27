import { describe, expect, test } from 'bun:test'

import type { FinanceCommandService } from '@household/application'
import { instantFromIso, Money, nowInstant } from '@household/domain'
import type { TelegramPendingActionRecord, TelegramPendingActionRepository } from '@household/ports'

import { createTelegramBot } from './bot'
import {
  registerReminderTopicUtilities,
  REMINDER_UTILITY_GUIDED_CALLBACK,
  REMINDER_UTILITY_TEMPLATE_CALLBACK
} from './reminder-topic-utilities'
import { purchaseReviewsOff } from './purchase-review-test-desk'

function reminderCallbackUpdate(
  data: string,
  fromId = 10002,
  updateId = 2001,
  callbackId = 'callback-1'
) {
  return {
    update_id: updateId,
    callback_query: {
      id: callbackId,
      from: {
        id: fromId,
        is_bot: false,
        first_name: 'Mia'
      },
      chat_instance: 'instance-1',
      data,
      message: {
        message_id: 77,
        date: Math.floor(Date.now() / 1000),
        message_thread_id: 555,
        is_topic_message: true,
        chat: {
          id: -10012345,
          type: 'supergroup'
        },
        text: 'Utilities reminder'
      }
    }
  }
}

function reminderMessageUpdate(text: string, fromId = 10002) {
  return {
    update_id: 2002,
    message: {
      message_id: 88,
      date: Math.floor(Date.now() / 1000),
      message_thread_id: 555,
      is_topic_message: true,
      chat: {
        id: -10012345,
        type: 'supergroup'
      },
      from: {
        id: fromId,
        is_bot: false,
        first_name: 'Mia'
      },
      text
    }
  }
}

function createPromptRepository(): TelegramPendingActionRepository & {
  current: () => TelegramPendingActionRecord | null
  expire: () => void
} {
  let pending: TelegramPendingActionRecord | null = null

  return {
    current: () => pending,
    expire: () => {
      if (!pending) {
        return
      }

      pending = {
        ...pending,
        expiresAt: instantFromIso('2000-01-01T00:00:00.000Z')
      }
    },
    async upsertPendingAction(input) {
      pending = input
      return input
    },
    async getPendingAction() {
      if (!pending) {
        return null
      }

      if (
        pending.expiresAt &&
        pending.expiresAt.epochMilliseconds <= nowInstant().epochMilliseconds
      ) {
        pending = null
        return null
      }

      return pending
    },
    async consumePendingActionByPayloadValue(telegramChatId, telegramUserId, action, key, value) {
      if (
        !pending ||
        pending.telegramChatId !== telegramChatId ||
        pending.telegramUserId !== telegramUserId ||
        pending.action !== action ||
        pending.payload[key] !== value
      ) {
        return null
      }

      if (
        pending.expiresAt &&
        pending.expiresAt.epochMilliseconds <= nowInstant().epochMilliseconds
      ) {
        pending = null
        return null
      }

      const consumed = pending
      pending = null
      return consumed
    },
    async clearPendingAction() {
      pending = null
    },
    async clearPendingActionsForChat(telegramChatId, action) {
      if (!pending || pending.telegramChatId !== telegramChatId) {
        return
      }

      if (action && pending.action !== action) {
        return
      }

      pending = null
    }
  }
}

function createHouseholdRepository(topicRole: 'payments' = 'payments') {
  return {
    getHouseholdMember: async () => ({ status: 'active' }) as never,
    getTelegramHouseholdChat: async () => ({
      householdId: 'household-1',
      householdName: 'Kojori House',
      telegramChatId: '-10012345',
      telegramChatType: 'supergroup',
      title: 'Kojori House',
      defaultLocale: 'ru' as const
    }),
    getHouseholdChatByHouseholdId: async () => ({
      householdId: 'household-1',
      householdName: 'Kojori House',
      telegramChatId: '-10012345',
      telegramChatType: 'supergroup',
      title: 'Kojori House',
      defaultLocale: 'ru' as const
    }),
    getHouseholdTopicBinding: async () => ({
      householdId: 'household-1',
      role: topicRole,
      telegramThreadId: '555',
      topicName: 'Счета и оплаты'
    }),
    findHouseholdTopicByTelegramContext: async () => ({
      householdId: 'household-1',
      role: topicRole,
      telegramThreadId: '555',
      topicName: 'Счета и оплаты'
    }),
    getHouseholdBillingSettings: async () => ({
      householdId: 'household-1',
      settlementCurrency: 'GEL' as const,
      paymentBalanceAdjustmentPolicy: 'utilities' as const,
      rentAmountMinor: null,
      rentCurrency: 'USD' as const,
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 4,
      utilitiesReminderDay: 3,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi'
    }),
    listHouseholdUtilityCategories: async () => [
      {
        id: 'cat-1',
        householdId: 'household-1',
        slug: 'electricity',
        name: 'Electricity',
        sortOrder: 1,
        isActive: true
      },
      {
        id: 'cat-2',
        householdId: 'household-1',
        slug: 'water',
        name: 'Water',
        sortOrder: 2,
        isActive: true
      }
    ]
  }
}

function createFinanceService(): FinanceCommandService & {
  addedUtilityBills: Array<{
    billName: string
    amountMajor: string
    createdByMemberId: string
    currency?: string
    periodArg?: string
  }>
} {
  return {
    addedUtilityBills: [],
    purchaseReviews: purchaseReviewsOff(),
    previewPurchasePosition: async () => {
      throw new Error('Unexpected purchase review')
    },
    changePurchasePosition: async () => {
      throw new Error('Unexpected purchase review')
    },
    capturePaymentFundingContext: async () => undefined,
    reconcilePaymentPurchaseAllocations: async () => {},
    repayments: { execute: async () => [] },
    contributions: {
      prepare: async () => {
        throw new Error('unused')
      },
      execute: async () => ({ contributions: [], periods: [] })
    },
    chipIns: { view: async () => null, canStart: async () => false, execute: async () => null },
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
    listCycleHistory: async () => [],
    listLedgerHistory: async () => ({ periods: [], periodsWithoutBilling: [], entries: [] }),
    getOpenCycle: async () => null,
    preparePaymentPeriod: async () => null,
    ensureExpectedCycle: async () => ({
      id: 'cycle-1',
      period: '2026-03',
      currency: 'GEL'
    }),
    getAdminCycleState: async () => ({
      cycle: null,
      rentRule: null,
      utilityBills: []
    }),
    openCycle: async () => ({
      id: 'cycle-1',
      period: '2026-03',
      currency: 'GEL'
    }),
    closeCycle: async () => null,
    setRent: async () => null,
    addUtilityBill: async function (
      billName,
      amountMajor,
      createdByMemberId,
      currencyArg,
      periodArg
    ) {
      if (currencyArg) {
        this.addedUtilityBills.push({
          billName,
          amountMajor,
          createdByMemberId,
          currency: currencyArg,
          ...(periodArg ? { periodArg } : {})
        })
      } else {
        this.addedUtilityBills.push({
          billName,
          amountMajor,
          createdByMemberId,
          ...(periodArg ? { periodArg } : {})
        })
      }

      return {
        amount: undefined as never,
        currency: 'GEL',
        period: '2026-03'
      }
    },
    addUtilityBills: async function (entries, createdByMemberId, currencyArg, periodArg) {
      for (const entry of entries) {
        this.addedUtilityBills.push({
          billName: entry.billName,
          amountMajor: entry.amountMajor,
          createdByMemberId,
          ...(currencyArg ? { currency: currencyArg } : {}),
          ...(periodArg ? { periodArg } : {})
        })
      }

      return {
        entries: [],
        currency: 'GEL',
        period: '2026-03'
      }
    },
    updateUtilityBill: async () => null,
    deleteUtilityBill: async () => false,
    updatePurchase: async () => null,
    deletePurchase: async () => false,
    addPayment: async () => null,
    closePaymentPeriod: async () => null,
    addPurchase: async () => ({
      purchaseId: 'test-purchase',
      amount: Money.fromMinor(0n, 'GEL'),
      currency: 'GEL'
    }),
    updatePayment: async () => null,
    deleteUtilityVendorPaymentFact: async () => true,
    deletePayment: async () => false,
    getPayment: async () => null,
    getPurchase: async () => null,
    generateCurrentBillPlan: async () => null,
    resolveUtilityBillAsPlanned: async () => null,
    recordUtilityVendorPayment: async () => null,
    recordUtilityReimbursement: async () => null,
    rebalanceUtilityPlan: async () => null,
    generateDashboard: async () => null,
    ensureDashboardMaterialized: async () => null,
    refreshUtilityBillingPlan: async () => null,
    setPurchaseBill: async () => ({ status: 'not_found' as const }),
    previewUtilityBillingPlanRefresh: async () => null,
    generateBillingAuditExport: async () => null,
    generateStatement: async () => null,
    manuallyResolvePurchase: async () => ({
      purchaseId: 'test-purchase',
      resolvedAmount: Money.fromMajor('0.00', 'GEL')
    })
  }
}

function setupBot(
  options: {
    paymentInstructionStatuses?: string[]
    topicRole?: 'payments'
  } = {}
) {
  const bot = createTelegramBot('000000:test-token')
  const calls: Array<{ method: string; payload: unknown }> = []
  const promptRepository = createPromptRepository()
  const financeService = createFinanceService()
  const repository = createHouseholdRepository(options.topicRole)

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
      result: true
    } as never
  })

  registerReminderTopicUtilities({
    bot,
    householdConfigurationRepository: repository as never,
    promptRepository,
    financeServiceForHousehold: () => financeService,
    ...(options.paymentInstructionStatuses
      ? {
          paymentInstructionPublisher: {
            sendPaymentInstruction: async (input) => {
              options.paymentInstructionStatuses?.push(
                `${input.householdId}:${input.kind}:${input.period}`
              )
              return { status: 'sent' }
            }
          }
        }
      : {})
  })

  return {
    repository,
    bot,
    calls,
    promptRepository,
    financeService
  }
}

describe('registerReminderTopicUtilities', () => {
  test('starts utility entry from reminder cards in the payments topic', async () => {
    const { bot, calls } = setupBot({ topicRole: 'payments' })

    await bot.handleUpdate(
      reminderCallbackUpdate(`${REMINDER_UTILITY_GUIDED_CALLBACK}:2026-08`) as never
    )

    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        callback_query_id: 'callback-1',
        text: 'Вводим по шагам.'
      }
    })
    expect(calls[1]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: expect.stringContaining('Electricity'),
        message_thread_id: 555
      }
    })
  })

  test('outside a topic the entry buttons say what to do instead of spinning', async () => {
    const { bot, calls } = setupBot({ topicRole: 'payments' })
    const update = reminderCallbackUpdate(`${REMINDER_UTILITY_GUIDED_CALLBACK}:2026-08`)
    const {
      message_thread_id: _thread,
      is_topic_message: _topic,
      ...message
    } = update.callback_query.message

    await bot.handleUpdate({
      ...update,
      callback_query: { ...update.callback_query, message }
    } as never)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: { text: expect.stringContaining('ответьте на это сообщение'), show_alert: true }
    })
  })

  test('runs the guided reminder flow and records utility bills on confirmation', async () => {
    const { bot, calls, financeService, promptRepository } = setupBot()

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_GUIDED_CALLBACK) as never)
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        callback_query_id: 'callback-1',
        text: 'Вводим по шагам.'
      }
    })
    expect(calls[1]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: 'Electricity (1 из 2): сумма в лари? Нет счёта — отправьте 0.',
        message_thread_id: 555
      }
    })

    calls.length = 0
    await bot.handleUpdate(reminderMessageUpdate('55') as never)
    expect(calls[0]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: expect.stringContaining('Water (2 из 2)')
      }
    })

    calls.length = 0
    await bot.handleUpdate(reminderMessageUpdate('12.5') as never)
    expect(calls[0]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: '💡 Коммуналка за март\n\nElectricity: 55 ₾\nWater: 12.50 ₾\n\nВсего: 67.50 ₾',
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: '✅ Сохранить',
                callback_data: expect.stringMatching(/^reminder_util:confirm:[^:]+$/)
              },
              {
                text: 'Отмена',
                callback_data: expect.stringMatching(/^reminder_util:cancel:[^:]+$/)
              }
            ]
          ]
        }
      }
    })

    const confirmProposalId = (
      promptRepository.current()?.payload as {
        proposalId?: string
      } | null
    )?.proposalId
    const confirmCallbackData = `reminder_util:confirm:${confirmProposalId ?? 'missing'}`
    calls.length = 0
    await bot.handleUpdate(reminderCallbackUpdate(confirmCallbackData ?? 'missing') as never)

    expect(financeService.addedUtilityBills).toEqual([
      {
        billName: 'Electricity',
        amountMajor: '55.00',
        createdByMemberId: 'member-1',
        currency: 'GEL',
        periodArg: '2026-03'
      },
      {
        billName: 'Water',
        amountMajor: '12.50',
        createdByMemberId: 'member-1',
        currency: 'GEL',
        periodArg: '2026-03'
      }
    ])
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        text: '✅ Коммуналка за март сохранена — 2 счёта.'
      }
    })
  })

  test('parses the filled template and turns it into a confirmation proposal', async () => {
    const { bot, calls, promptRepository } = setupBot()

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_TEMPLATE_CALLBACK) as never)

    expect(calls[1]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: [
          '💡 <b>Коммуналка за март</b>',
          '',
          'Впишите суммы в лари и отправьте сюда:',
          '<pre>Electricity: \nWater: </pre>',
          'Пусто или 0 — счёт пропустим.',
          '',
          'Или ответьте на напоминание скриншотом из Credo или TBC.'
        ].join('\n'),
        parse_mode: 'HTML',
        message_thread_id: 555
      }
    })

    calls.length = 0
    await bot.handleUpdate(reminderMessageUpdate('Electricity: 22\nWater: 12,5') as never)

    expect(calls[0]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: expect.stringContaining('Electricity: 22 ₾')
      }
    })
    expect(
      (
        promptRepository.current()?.payload as {
          entries?: Array<{ billName: string; amountMajor: string }>
        } | null
      )?.entries
    ).toEqual([
      { billName: 'Electricity', amountMajor: '22.00' },
      { billName: 'Water', amountMajor: '12.50' }
    ])
  })

  test('uses the reminder callback period when saving template utility bills', async () => {
    const paymentInstructionStatuses: string[] = []
    const { bot, financeService, promptRepository } = setupBot({
      paymentInstructionStatuses
    })

    await bot.handleUpdate(
      reminderCallbackUpdate(`${REMINDER_UTILITY_TEMPLATE_CALLBACK}:2026-06`) as never
    )
    await bot.handleUpdate(reminderMessageUpdate('Electricity: 22\nWater: 0') as never)

    const confirmProposalId = (
      promptRepository.current()?.payload as {
        proposalId?: string
      } | null
    )?.proposalId
    await bot.handleUpdate(
      reminderCallbackUpdate(`reminder_util:confirm:${confirmProposalId ?? 'missing'}`) as never
    )

    expect(financeService.addedUtilityBills).toEqual([
      {
        billName: 'Electricity',
        amountMajor: '22.00',
        createdByMemberId: 'member-1',
        currency: 'GEL',
        periodArg: '2026-06'
      }
    ])
    expect(paymentInstructionStatuses).toEqual(['household-1:utilities:2026-06'])
  })

  test('treats blank or removed template lines as skipped categories', async () => {
    const { bot, calls } = setupBot()

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_TEMPLATE_CALLBACK) as never)

    calls.length = 0
    await bot.handleUpdate(reminderMessageUpdate('Electricity: 22\nWater: ') as never)

    expect(calls[0]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: expect.stringContaining('Electricity: 22 ₾')
      }
    })

    calls.length = 0
    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_TEMPLATE_CALLBACK) as never)
    calls.length = 0
    await bot.handleUpdate(reminderMessageUpdate('Electricity: 22') as never)

    expect(calls[0]).toMatchObject({
      method: 'sendMessage',
      payload: {
        text: expect.stringContaining('Electricity: 22 ₾')
      }
    })
  })

  test('treats expired pending reminder submissions as unavailable', async () => {
    const { bot, calls, promptRepository } = setupBot()

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_GUIDED_CALLBACK) as never)
    await bot.handleUpdate(reminderMessageUpdate('55') as never)
    await bot.handleUpdate(reminderMessageUpdate('12') as never)
    const confirmProposalId = (
      promptRepository.current()?.payload as {
        proposalId?: string
      } | null
    )?.proposalId
    const confirmCallbackData = `reminder_util:confirm:${confirmProposalId ?? 'missing'}`
    promptRepository.expire()
    calls.length = 0

    await bot.handleUpdate(reminderCallbackUpdate(confirmCallbackData ?? 'missing') as never)

    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        text: 'Это уже неактуально.',
        show_alert: true
      }
    })
  })

  test('does not re-confirm after the pending submission was already cleared', async () => {
    const { bot, calls, promptRepository } = setupBot()

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_GUIDED_CALLBACK) as never)
    await bot.handleUpdate(reminderMessageUpdate('55') as never)
    await bot.handleUpdate(reminderMessageUpdate('12') as never)
    const confirmProposalId = (
      promptRepository.current()?.payload as {
        proposalId?: string
      } | null
    )?.proposalId
    const confirmCallbackData = `reminder_util:confirm:${confirmProposalId ?? 'missing'}`
    await bot.handleUpdate(reminderCallbackUpdate(confirmCallbackData ?? 'missing') as never)
    calls.length = 0

    await bot.handleUpdate(reminderCallbackUpdate(confirmCallbackData ?? 'missing') as never)

    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        text: 'Это уже неактуально.',
        show_alert: true
      }
    })
  })

  test('someone who moved out while entering bills cannot save them', async () => {
    const { bot, financeService, promptRepository, repository } = setupBot()

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_TEMPLATE_CALLBACK) as never)
    await bot.handleUpdate(reminderMessageUpdate('Electricity: 22\nWater: 0') as never)
    const proposalId = (promptRepository.current()?.payload as { proposalId?: string } | null)
      ?.proposalId
    ;(repository as { getHouseholdMember: unknown }).getHouseholdMember = async () => ({
      status: 'left'
    })

    await bot.handleUpdate(
      reminderCallbackUpdate(`reminder_util:confirm:${proposalId ?? 'missing'}`) as never
    )

    expect(financeService.addedUtilityBills).toEqual([])
  })

  test('consumes a confirmation proposal before side effects so duplicate callbacks cannot double-save', async () => {
    const paymentInstructionStatuses: string[] = []
    const { bot, calls, financeService, promptRepository } = setupBot({
      paymentInstructionStatuses
    })

    await bot.handleUpdate(reminderCallbackUpdate(REMINDER_UTILITY_TEMPLATE_CALLBACK) as never)
    await bot.handleUpdate(reminderMessageUpdate('Electricity: 22\nWater: 0') as never)

    const confirmProposalId = (
      promptRepository.current()?.payload as {
        proposalId?: string
      } | null
    )?.proposalId
    const confirmCallbackData = `reminder_util:confirm:${confirmProposalId ?? 'missing'}`
    calls.length = 0

    await Promise.all([
      bot.handleUpdate(
        reminderCallbackUpdate(confirmCallbackData, 10002, 3001, 'callback-a') as never
      ),
      bot.handleUpdate(
        reminderCallbackUpdate(confirmCallbackData, 10002, 3002, 'callback-b') as never
      )
    ])

    expect(financeService.addedUtilityBills).toEqual([
      {
        billName: 'Electricity',
        amountMajor: '22.00',
        createdByMemberId: 'member-1',
        currency: 'GEL',
        periodArg: '2026-03'
      }
    ])
    expect(paymentInstructionStatuses).toEqual(['household-1:utilities:2026-03'])
    expect(
      calls.filter(
        (call) =>
          call.method === 'answerCallbackQuery' &&
          (call.payload as { text?: string }).text === '✅ Коммуналка за март сохранена — 1 счёт.'
      )
    ).toHaveLength(1)
    expect(
      calls.filter(
        (call) =>
          call.method === 'answerCallbackQuery' &&
          (call.payload as { text?: string }).text === 'Это уже неактуально.'
      )
    ).toHaveLength(1)
  })
})

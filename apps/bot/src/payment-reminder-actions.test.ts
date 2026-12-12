import { FinanceWriteRefusedError } from '@household/ports'
import { paidCallback } from './payment-reminder-content'
import { describe, expect, test } from 'bun:test'

import type {
  FinanceClosePaymentPeriodResult,
  FinanceCommandService,
  FinanceDashboard,
  HouseholdAuditNotificationService
} from '@household/application'
import { Money, Temporal } from '@household/domain'
import type { Logger } from '@household/observability'

import { createTelegramBot } from './bot'
import { registerPaymentReminderActions } from './payment-reminder-actions'

function rentReminderCallbackUpdate(data: string, threadId = 555) {
  return {
    update_id: 3001,
    callback_query: {
      id: `callback-${data}-${threadId}`,
      from: {
        id: 10002,
        is_bot: false,
        first_name: 'Mia'
      },
      chat_instance: 'instance-1',
      data,
      message: {
        message_id: 77,
        date: Math.floor(Date.now() / 1000),
        message_thread_id: threadId,
        is_topic_message: true,
        chat: {
          id: -10012345,
          type: 'supergroup'
        },
        text: 'Rent reminder'
      }
    }
  }
}

function paymentDashboard(remainingMinor = 46900n): FinanceDashboard {
  const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')

  return {
    period: '2026-05',
    currency: 'GEL',
    timezone: 'Asia/Tbilisi',
    rentWarningDay: 10,
    rentDueDay: 15,
    utilitiesReminderDay: 20,
    utilitiesDueDay: 25,
    paymentBalanceAdjustmentPolicy: 'utilities',
    rentPaymentDestinations: [
      {
        label: 'Rent',
        recipientName: 'Landlord',
        bankName: 'Bank',
        account: 'GE00',
        note: null,
        link: null
      }
    ],
    totalDue: gel(46900n),
    totalPaid: gel(46900n - remainingMinor),
    totalRemaining: gel(remainingMinor),
    billingStage: 'rent',
    rentSourceAmount: gel(46900n),
    rentDisplayAmount: gel(46900n),
    rentFxRateMicros: null,
    rentFxEffectiveDate: null,
    rentBillingState: {
      dueDate: '2026-05-15',
      paymentDestinations: null,
      memberSummaries: [
        {
          memberId: 'member-1',
          displayName: 'Mia',
          due: gel(46900n),
          paid: gel(46900n - remainingMinor),
          remaining: gel(remainingMinor)
        }
      ]
    },
    utilityBillingPlan: null,
    members: [
      {
        memberId: 'member-1',
        displayName: 'Mia',
        status: 'active',
        rentShare: gel(46900n),
        utilityShare: gel(0n),
        purchaseOffset: gel(0n),
        netDue: gel(46900n),
        paid: gel(46900n - remainingMinor),
        remaining: gel(remainingMinor),
        overduePayments: [],
        explanations: []
      }
    ],
    paymentPeriods: [
      {
        period: '2026-05',
        utilityTotal: gel(0n),
        hasOverdueBalance: false,
        isCurrentPeriod: true,
        kinds: [
          {
            kind: 'rent',
            totalDue: gel(46900n),
            totalPaid: gel(46900n - remainingMinor),
            totalRemaining: gel(remainingMinor),
            unresolvedMembers:
              remainingMinor > 0n
                ? [
                    {
                      memberId: 'member-1',
                      displayName: 'Mia',
                      suggestedAmount: gel(remainingMinor),
                      baseDue: gel(remainingMinor),
                      paid: gel(46900n - remainingMinor),
                      remaining: gel(remainingMinor),
                      effectivelySettled: false
                    }
                  ]
                : []
          },
          {
            kind: 'utilities',
            totalDue: gel(0n),
            totalPaid: gel(0n),
            totalRemaining: gel(0n),
            unresolvedMembers: []
          }
        ]
      }
    ],
    ledger: []
  }
}

function utilityPaymentDashboard(): FinanceDashboard {
  const base = paymentDashboard()
  const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')

  return {
    ...base,
    billingStage: 'utilities',
    totalDue: gel(12000n),
    totalPaid: gel(0n),
    totalRemaining: gel(12000n),
    utilityBillingPlan: {
      id: 'plan-1',
      version: 1,
      status: 'active',
      dueDate: '2026-05-25',
      updatedFromVersion: null,
      reason: null,
      categories: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          billTotal: gel(12000n),
          assignedAmount: gel(12000n),
          remainingAmount: gel(12000n),
          assignedMemberId: 'member-1',
          assignedDisplayName: 'Mia',
          paidAmount: gel(0n),
          isFullAssignment: true,
          splitGroupId: null
        }
      ],
      memberSummaries: [
        {
          memberId: 'member-1',
          displayName: 'Mia',
          fairShare: gel(12000n),
          vendorPaid: gel(0n),
          assignedThisCycle: gel(12000n),
          projectedDeltaAfterPlan: gel(0n)
        }
      ]
    },
    paymentPeriods: [
      {
        period: '2026-05',
        utilityTotal: gel(12000n),
        hasOverdueBalance: false,
        isCurrentPeriod: true,
        kinds: [
          {
            kind: 'rent',
            totalDue: gel(0n),
            totalPaid: gel(0n),
            totalRemaining: gel(0n),
            unresolvedMembers: []
          },
          {
            kind: 'utilities',
            totalDue: gel(12000n),
            totalPaid: gel(0n),
            totalRemaining: gel(12000n),
            unresolvedMembers: [
              {
                memberId: 'member-1',
                displayName: 'Mia',
                suggestedAmount: gel(12000n),
                baseDue: gel(12000n),
                paid: gel(0n),
                remaining: gel(12000n),
                effectivelySettled: false
              }
            ]
          }
        ]
      }
    ]
  }
}

function createHouseholdRepository(
  options: { reminderThreadId?: string; paymentsThreadId?: string; formerMember?: boolean } = {}
) {
  const reminderThreadId = options.reminderThreadId ?? '555'
  const paymentsThreadId = options.paymentsThreadId ?? '777'
  const chat = {
    householdId: 'household-1',
    householdName: 'Kojori House',
    telegramChatId: '-10012345',
    telegramChatType: 'supergroup',
    title: 'Kojori House',
    defaultLocale: 'en' as const
  }

  return {
    getTelegramHouseholdChat: async () => chat,
    getHouseholdChatByHouseholdId: async () => chat,
    getHouseholdTopicBinding: async (_householdId: string, role: string) => ({
      householdId: 'household-1',
      role: role === 'payments' ? ('payments' as const) : ('chores' as const),
      telegramThreadId: role === 'payments' ? paymentsThreadId : reminderThreadId,
      topicName: role === 'payments' ? 'Payments' : 'Дела по дому'
    }),
    findHouseholdTopicByTelegramContext: async (input: { telegramThreadId: string }) =>
      input.telegramThreadId === reminderThreadId
        ? {
            householdId: 'household-1',
            // This month's cards still sit in the topic that became the chores topic.
            role: 'chores' as const,
            telegramThreadId: reminderThreadId,
            topicName: 'Дела по дому'
          }
        : input.telegramThreadId === paymentsThreadId
          ? {
              householdId: 'household-1',
              role: 'payments' as const,
              telegramThreadId: paymentsThreadId,
              topicName: 'Payments'
            }
          : null,
    getHouseholdMember: async () =>
      options.formerMember ? ({ status: 'left' } as never) : ({ status: 'active' } as never),
    listHouseholdMembersByTelegramUserId: async () => []
  }
}

const RECEIPT_SENDER_ID = '6a318dd6-c150-4c33-b9b4-ca94635c019c'

function createFinanceService(): FinanceCommandService & {
  closeInputs: Parameters<FinanceCommandService['closePaymentPeriod']>[0][]
  duplicateMode: boolean
  actorIsAdmin: boolean
} {
  const service = {
    closeInputs: [] as Parameters<FinanceCommandService['closePaymentPeriod']>[0][],
    duplicateMode: false,
    actorIsAdmin: false,
    getMemberByTelegramUserId: async () => ({
      id: 'member-1',
      telegramUserId: '10002',
      displayName: 'Mia',
      rentShareWeight: 1,
      isAdmin: service.actorIsAdmin
    }),
    listMembers: async () => [
      {
        id: 'member-1',
        telegramUserId: '10002',
        displayName: 'Mia',
        rentShareWeight: 1,
        isAdmin: service.actorIsAdmin
      },
      {
        id: RECEIPT_SENDER_ID,
        telegramUserId: '10001',
        displayName: 'Alisa',
        rentShareWeight: 1,
        isAdmin: false
      }
    ],
    generateDashboard: async () => paymentDashboard(),
    closePaymentPeriod: async (
      input: Parameters<FinanceCommandService['closePaymentPeriod']>[0]
    ) => {
      service.closeInputs.push(input)
      const alreadyPaid = service.duplicateMode || service.closeInputs.length > 1
      return {
        period: '2026-05',
        kind: input.kind,
        closedMembers: alreadyPaid
          ? []
          : [
              {
                memberId: 'member-1',
                displayName: 'Mia',
                amount: Money.fromMinor(46900n, 'GEL')
              }
            ],
        skippedMembers: alreadyPaid
          ? [
              {
                memberId: 'member-1',
                displayName: 'Mia',
                reason: 'already_settled' as const
              }
            ]
          : [],
        dashboard: paymentDashboard(0n)
      } satisfies FinanceClosePaymentPeriodResult
    }
  }

  return service as unknown as FinanceCommandService & {
    closeInputs: Parameters<FinanceCommandService['closePaymentPeriod']>[0][]
    duplicateMode: boolean
    actorIsAdmin: boolean
  }
}

function setupBot(
  options: {
    reminderThreadId?: string
    paymentsThreadId?: string
    formerMember?: boolean
    dashboard?: FinanceDashboard
    failAudit?: boolean
    overdueDigests?: Parameters<typeof registerPaymentReminderActions>[0]['overdueDigests']
    livePaymentCardService?: Parameters<
      typeof registerPaymentReminderActions
    >[0]['livePaymentCardService']
    paymentCards?: Parameters<typeof registerPaymentReminderActions>[0]['paymentCards']
  } = {}
) {
  const bot = createTelegramBot('000000:test-token')
  const calls: Array<{ method: string; payload: unknown }> = []
  const financeService = createFinanceService()
  if (options.dashboard) {
    financeService.generateDashboard = async () => options.dashboard!
  }
  const auditEvents: unknown[] = []
  const auditNotificationService = {
    recordEvent: async (input: Parameters<HouseholdAuditNotificationService['recordEvent']>[0]) => {
      if (options.failAudit) throw new Error('audit topic is gone')
      auditEvents.push(input)
      return {} as never
    }
  } as unknown as HouseholdAuditNotificationService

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

  const loggedErrors: Array<{ event: unknown }> = []
  const logger = {
    error: (fields: { event: unknown }) => loggedErrors.push(fields),
    warn: () => {},
    info: () => {},
    debug: () => {}
  } as unknown as Logger

  registerPaymentReminderActions({
    bot,
    householdConfigurationRepository: createHouseholdRepository(options),
    financeServiceForHousehold: () => financeService,
    auditNotificationService,
    ...(options.overdueDigests ? { overdueDigests: options.overdueDigests } : {}),
    ...(options.livePaymentCardService
      ? { livePaymentCardService: options.livePaymentCardService }
      : {}),
    ...(options.paymentCards ? { paymentCards: options.paymentCards } : {}),
    logger
  })

  return {
    bot,
    calls,
    financeService,
    auditEvents,
    loggedErrors
  }
}

describe('registerPaymentReminderActions', () => {
  test('records the clicking member as paid and refreshes the reminder', async () => {
    const { bot, calls, financeService, auditEvents } = setupBot()

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05') as never)

    expect(financeService.closeInputs).toEqual([
      {
        kind: 'rent',
        memberIds: ['member-1'],
        actorMemberId: 'member-1',
        periodArg: '2026-05',
        expectedRevision: ''
      }
    ])
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        text: 'Payment marked'
      }
    })
    expect(calls.some((call) => call.method === 'editMessageText')).toBe(true)
    const editCall = calls.find((call) => call.method === 'editMessageText')
    expect(JSON.stringify(editCall?.payload)).not.toContain('pr:d:')
    expect(JSON.stringify(editCall?.payload)).not.toContain('pr:c:')
    expect(auditEvents).toHaveLength(1)
    expect(auditEvents[0]).toMatchObject({
      metadata: {
        closedMembers: [
          { memberId: 'member-1', displayName: 'Mia', amountMinor: '46900', currency: 'GEL' }
        ]
      }
    })
  })

  test('a month that cannot be closed from a button says so and keeps the button', async () => {
    const { bot, calls, financeService } = setupBot()
    financeService.closePaymentPeriod = async () => null

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:utilities:2026-05') as never)

    expect(calls).toEqual([
      {
        method: 'answerCallbackQuery',
        payload: expect.objectContaining({
          text: 'This payment can’t be marked with a button. Ask an admin to record it.',
          show_alert: true
        })
      }
    ])
  })

  test('accepts payment buttons from the payments topic', async () => {
    const { bot, calls, financeService } = setupBot()

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05', 777) as never)

    expect(financeService.closeInputs).toEqual([
      {
        kind: 'rent',
        memberIds: ['member-1'],
        actorMemberId: 'member-1',
        periodArg: '2026-05',
        expectedRevision: ''
      }
    ])
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        text: 'Payment marked'
      }
    })
  })

  test('keeps utility entry buttons hidden when payment-topic instructions refresh', async () => {
    const { bot, calls } = setupBot({ dashboard: utilityPaymentDashboard() })

    await bot.handleUpdate(
      rentReminderCallbackUpdate('pr:d:utilities:2026-05:details', 777) as never
    )

    const editCall = calls.find((call) => call.method === 'editMessageText')
    expect(JSON.stringify(editCall?.payload)).toContain('pr:p:utilities:2026-05')
    expect(JSON.stringify(editCall?.payload)).not.toContain('pr:d:')
    expect(JSON.stringify(editCall?.payload)).not.toContain('reminder_util:guided')
    expect(JSON.stringify(editCall?.payload)).not.toContain('reminder_util:template')
  })

  test('a reminder in the payments topic is redrawn as a reminder, not a payment card', async () => {
    const { bot, calls } = setupBot({
      dashboard: utilityPaymentDashboard(),
      paymentCards: {
        findPaymentCard: async (input) => ({
          householdId: 'household-1',
          kind: 'utilities',
          period: '2026-05',
          surface: 'reminder',
          locale: 'en',
          telegramChatId: input.telegramChatId,
          telegramThreadId: '777',
          telegramMessageId: input.telegramMessageId,
          createdAt: Temporal.Instant.from('2026-05-01T00:00:00Z'),
          updatedAt: Temporal.Instant.from('2026-05-01T00:00:00Z')
        })
      }
    })

    await bot.handleUpdate(
      rentReminderCallbackUpdate('pr:d:utilities:2026-05:details', 777) as never
    )

    const editCall = calls.find((call) => call.method === 'editMessageText')
    // Only the reminder carries the hint about entering bills by reply.
    expect(JSON.stringify(editCall?.payload)).toContain('Reply to this message')
  })

  test('someone who moved out cannot press the buttons, admin or not', async () => {
    const { bot, calls, financeService } = setupBot({ formerMember: true })

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05') as never)

    expect(financeService.closeInputs).toEqual([])
    expect(calls[0]).toMatchObject({ method: 'answerCallbackQuery' })
  })

  test('a card in a topic that is no longer bound still works', async () => {
    const { bot, financeService } = setupBot()

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05', 999) as never)

    expect(financeService.closeInputs).toHaveLength(1)
  })

  test('treats duplicate paid clicks as already paid without a duplicate audit event', async () => {
    const { bot, calls, auditEvents } = setupBot()

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05') as never)
    calls.length = 0
    auditEvents.length = 0

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05') as never)

    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: {
        text: 'Already paid'
      }
    })
    expect(auditEvents).toEqual([])
  })

  test('tells the member when marking the payment fails instead of leaving the button spinning', async () => {
    const { bot, calls, financeService, auditEvents, loggedErrors } = setupBot()
    financeService.closePaymentPeriod = async () => {
      throw new Error('Payment funding changed; retry reconciliation')
    }

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05') as never)

    expect(calls).toEqual([
      {
        method: 'answerCallbackQuery',
        payload: {
          callback_query_id: 'callback-pr:p:rent:2026-05-555',
          text: 'The payment was not marked. Try again in a minute.',
          show_alert: true
        }
      }
    ])
    expect(auditEvents).toEqual([])
    expect(loggedErrors).toMatchObject([{ event: 'payment_reminder.mark_paid_failed' }])
  })

  test('a recorded payment is confirmed even when reporting it fails', async () => {
    const { bot, calls, financeService, loggedErrors } = setupBot({ failAudit: true })

    await bot.handleUpdate(rentReminderCallbackUpdate('pr:p:rent:2026-05') as never)

    expect(financeService.closeInputs).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: { text: 'Payment marked' }
    })
    expect(loggedErrors).toMatchObject([{ event: 'payment_reminder.after_payment_failed' }])
  })

  describe('receipt buttons, which name the sender', () => {
    const receiptButton = `pr:p:rent:2026-05:${RECEIPT_SENDER_ID.replaceAll('-', '')}:123abc_-`
    // A pressed message carries its keyboard; settling strips the pressed button.
    const withButtons = (update: ReturnType<typeof rentReminderCallbackUpdate>, extra = {}) => ({
      ...update,
      callback_query: {
        ...update.callback_query,
        message: {
          ...update.callback_query.message,
          ...extra,
          reply_markup: {
            inline_keyboard: [[{ text: 'Alisa: rent', callback_data: receiptButton }]]
          }
        }
      }
    })

    test('another member cannot mark the sender as paid', async () => {
      const { bot, calls, financeService, auditEvents } = setupBot()

      await bot.handleUpdate(rentReminderCallbackUpdate(receiptButton) as never)

      expect(financeService.closeInputs).toEqual([])
      expect(auditEvents).toEqual([])
      expect(calls).toMatchObject([
        {
          method: 'answerCallbackQuery',
          payload: { text: 'Only Alisa or an admin can mark this', show_alert: true }
        }
      ])
    })

    test('an admin records the sender, not themselves, and the reply only loses its button', async () => {
      const { bot, calls, financeService, auditEvents } = setupBot()
      financeService.actorIsAdmin = true

      await bot.handleUpdate(withButtons(rentReminderCallbackUpdate(receiptButton)) as never)

      expect(financeService.closeInputs).toEqual([
        {
          kind: 'rent',
          memberIds: [RECEIPT_SENDER_ID],
          actorMemberId: 'member-1',
          periodArg: '2026-05',
          expectedRevision: '123abc_-'
        }
      ])
      expect(auditEvents).toMatchObject([
        {
          actorMemberId: 'member-1',
          summaryText: "Mia marked Alisa's rent paid for May",
          metadata: { memberId: RECEIPT_SENDER_ID }
        }
      ])
      // The receipt reply is not redrawn as a payment card.
      const edit = calls.find((call) => call.method === 'editMessageText')
      expect(edit?.payload).toMatchObject({ text: 'Rent reminder\n✅ Recorded.' })
    })

    test('on the daily photo message, the last button turns into a "Recorded" caption line', async () => {
      const { bot, calls, financeService } = setupBot()
      financeService.actorIsAdmin = true
      const update = rentReminderCallbackUpdate(receiptButton)
      const { text: _text, ...messageWithoutText } = update.callback_query.message
      const photoUpdate = withButtons(
        {
          ...update,
          callback_query: { ...update.callback_query, message: messageWithoutText as never }
        },
        {
          photo: [{ file_id: 'p', file_unique_id: 'u', width: 10, height: 10 }],
          caption: 'Unpaid as of May 20',
          caption_entities: [{ type: 'bold', offset: 0, length: 19 }]
        }
      )

      await bot.handleUpdate(photoUpdate as never)

      expect(calls.some((call) => call.method === 'editMessageText')).toBe(false)
      expect(calls.find((call) => call.method === 'editMessageCaption')?.payload).toMatchObject({
        caption: 'Unpaid as of May 20\n✅ Recorded.',
        caption_entities: [{ type: 'bold', offset: 0, length: 19 }],
        reply_markup: { inline_keyboard: [] }
      })
    })

    test('on the live daily digest, the whole digest is redrawn instead', async () => {
      const shown = { telegramChatId: '-10012345', telegramMessageId: '77' }
      const redraws: string[] = []
      const overdueDigests = {
        find: async () => shown,
        redraw: async (householdId: string) => {
          redraws.push(householdId)
          return shown
        }
      }
      const { bot, calls, financeService } = setupBot({ overdueDigests })
      financeService.actorIsAdmin = true

      await bot.handleUpdate(withButtons(rentReminderCallbackUpdate(receiptButton)) as never)

      expect(financeService.closeInputs).toHaveLength(1)
      expect(redraws).toHaveLength(1)
      expect(
        calls.filter((call) =>
          ['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup'].includes(call.method)
        )
      ).toEqual([])

      // The live cards redraw it with every payment; it is not drawn twice.
      const refreshed: string[] = []
      const withCards = setupBot({
        overdueDigests,
        livePaymentCardService: {
          refresh: async (input: { householdId: string }) => {
            refreshed.push(input.householdId)
            return []
          }
        } as never
      })
      withCards.financeService.actorIsAdmin = true
      redraws.length = 0
      await withCards.bot.handleUpdate(
        withButtons(rentReminderCallbackUpdate(receiptButton)) as never
      )
      expect(refreshed.length).toBeGreaterThan(0)
      expect(redraws).toEqual([])
    })

    test('the last payment, which removes the digest, leaves it alone', async () => {
      let removed = false
      const { bot, calls, financeService } = setupBot({
        overdueDigests: {
          find: async () =>
            removed ? null : { telegramChatId: '-10012345', telegramMessageId: '77' },
          redraw: async () => null
        },
        livePaymentCardService: {
          refresh: async () => {
            removed = true
            return []
          }
        } as never
      })
      financeService.actorIsAdmin = true

      await bot.handleUpdate(withButtons(rentReminderCallbackUpdate(receiptButton)) as never)

      expect(removed).toBe(true)
      expect(
        calls.filter((call) =>
          ['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup'].includes(call.method)
        )
      ).toEqual([])
    })

    test('a failed digest lookup still records the audit event', async () => {
      const { bot, financeService, auditEvents } = setupBot({
        overdueDigests: {
          find: async () => {
            throw new Error('pool exhausted')
          },
          redraw: async () => null
        }
      })
      financeService.actorIsAdmin = true

      await bot.handleUpdate(withButtons(rentReminderCallbackUpdate(receiptButton)) as never)

      expect(auditEvents).toHaveLength(1)
    })

    test('an older digest that is no longer the live one only loses its button', async () => {
      const overdueDigests = {
        find: async () => ({ telegramChatId: '-10012345', telegramMessageId: '78' }),
        redraw: async () => null
      }
      const { bot, calls, financeService } = setupBot({ overdueDigests })
      financeService.actorIsAdmin = true

      await bot.handleUpdate(withButtons(rentReminderCallbackUpdate(receiptButton)) as never)

      expect(calls.find((call) => call.method === 'editMessageText')?.payload).toMatchObject({
        text: 'Rent reminder\n✅ Recorded.'
      })
    })
  })
})

test('a changed plan on a named utility button asks for a fresh bill without recording success', async () => {
  const { bot, financeService, calls, auditEvents } = setupBot()
  financeService.actorIsAdmin = true
  let checked = false
  financeService.closePaymentPeriod = async (input) => {
    checked = input.expectedRevision === 'abc123_-' && input.memberIds?.[0] === RECEIPT_SENDER_ID
    throw new FinanceWriteRefusedError('Changed', 'state_changed')
  }
  const data = paidCallback('utilities', '2026-05', 'abc123_-', RECEIPT_SENDER_ID)
  expect(new TextEncoder().encode(data)).toHaveLength(64)
  await bot.handleUpdate(rentReminderCallbackUpdate(data) as never)
  expect(checked).toBe(true)
  expect(auditEvents).toHaveLength(0)
  expect(calls[0]).toMatchObject({
    method: 'answerCallbackQuery',
    payload: { show_alert: true, text: expect.stringContaining('/bill') }
  })
})

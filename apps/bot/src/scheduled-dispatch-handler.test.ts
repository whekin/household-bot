import { describe, expect, test } from 'bun:test'

import type { FinanceDashboard, ScheduledDispatchService } from '@household/application'
import { Money, Temporal } from '@household/domain'
import type {
  AdHocNotificationRecord,
  HouseholdMemberRecord,
  HouseholdTelegramChatRecord,
  HouseholdTopicBindingRecord,
  ScheduledDispatchRecord
} from '@household/ports'

import type { LivePaymentCardService } from './live-payment-cards'
import { createScheduledDispatchHandler } from './scheduled-dispatch-handler'
import { utilitiesDashboard } from './utilities-dashboard.test-fixture'

function scheduledDispatch(
  input: Partial<ScheduledDispatchRecord> &
    Pick<ScheduledDispatchRecord, 'id' | 'householdId' | 'kind'>
): ScheduledDispatchRecord {
  return {
    id: input.id,
    householdId: input.householdId,
    kind: input.kind,
    dueAt: input.dueAt ?? Temporal.Now.instant().subtract({ minutes: 1 }),
    timezone: input.timezone ?? 'Asia/Tbilisi',
    status: input.status ?? 'scheduled',
    provider: input.provider ?? 'self-hosted',
    providerDispatchId: input.providerDispatchId ?? 'provider-1',
    adHocNotificationId: input.adHocNotificationId ?? null,
    period: input.period ?? null,
    sentAt: input.sentAt ?? null,
    cancelledAt: input.cancelledAt ?? null,
    createdAt: input.createdAt ?? Temporal.Instant.from('2026-03-24T00:00:00Z'),
    updatedAt: input.updatedAt ?? Temporal.Instant.from('2026-03-24T00:00:00Z')
  }
}

function notification(input: Partial<AdHocNotificationRecord> = {}): AdHocNotificationRecord {
  return {
    id: input.id ?? 'notif-1',
    householdId: input.householdId ?? 'household-1',
    creatorMemberId: input.creatorMemberId ?? 'creator',
    assigneeMemberId: input.assigneeMemberId ?? null,
    originalRequestText: 'raw',
    notificationText: input.notificationText ?? 'Reminder text',
    timezone: input.timezone ?? 'Asia/Tbilisi',
    scheduledFor: input.scheduledFor ?? Temporal.Now.instant().subtract({ minutes: 1 }),
    timePrecision: input.timePrecision ?? 'exact',
    deliveryMode: input.deliveryMode ?? 'topic',
    dmRecipientMemberIds: input.dmRecipientMemberIds ?? [],
    status: input.status ?? 'scheduled',
    sourceTelegramChatId: input.sourceTelegramChatId ?? null,
    sourceTelegramThreadId: input.sourceTelegramThreadId ?? null,
    sentAt: input.sentAt ?? null,
    cancelledAt: input.cancelledAt ?? null,
    cancelledByMemberId: input.cancelledByMemberId ?? null,
    createdAt: input.createdAt ?? Temporal.Instant.from('2026-03-24T00:00:00Z'),
    updatedAt: input.updatedAt ?? Temporal.Instant.from('2026-03-24T00:00:00Z')
  }
}

const noDirectDeliveries = {
  listDeliveredRecipients: async () => {
    throw new Error('unexpected direct delivery')
  },
  markRecipientDelivered: async () => {
    throw new Error('unexpected direct delivery')
  }
}

describe('createScheduledDispatchHandler', () => {
  test('delivers ad hoc topic notifications exactly once and marks them sent', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-1',
      householdId: 'household-1',
      kind: 'ad_hoc_notification',
      adHocNotificationId: 'notif-1'
    })
    const sentTopicMessages: string[] = []
    const markedNotifications: string[] = []
    const markedDispatches: string[] = []

    const service: ScheduledDispatchService = {
      scheduleAdHocNotification: async () => dispatch,
      cancelAdHocNotification: async () => {},
      reconcileHouseholdBuiltInDispatches: async () => {},
      reconcileAllBuiltInDispatches: async () => {},
      listDueDispatches: async () => [dispatch],
      getDispatchById: async () => dispatch,
      claimDispatch: async () => true,
      releaseDispatch: async () => {},
      markDispatchSent: async (dispatchId) => {
        markedDispatches.push(dispatchId)
        return dispatch
      }
    }

    const handler = createScheduledDispatchHandler({
      scheduledDispatchService: service,
      adHocNotificationRepository: {
        ...noDirectDeliveries,
        async getNotificationById() {
          return notification({
            id: 'notif-1',
            scheduledFor: dispatch.dueAt,
            notificationText: 'Dima, reminder landed.'
          })
        },
        async markNotificationSent(notificationId) {
          markedNotifications.push(notificationId)
          return null
        }
      },
      householdConfigurationRepository: {
        async getHouseholdChatByHouseholdId(): Promise<HouseholdTelegramChatRecord | null> {
          return {
            householdId: 'household-1',
            householdName: 'Kojori',
            telegramChatId: 'chat-1',
            telegramChatType: 'supergroup',
            title: 'Kojori',
            defaultLocale: 'ru'
          }
        },
        async getHouseholdTopicBinding(): Promise<HouseholdTopicBindingRecord | null> {
          return {
            householdId: 'household-1',
            role: 'chores',
            telegramThreadId: '103',
            topicName: 'Chores'
          }
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      sendTopicMessage: async (input) => {
        sentTopicMessages.push(`${input.chatId}:${input.threadId}:${input.text}`)
      },
      sendDirectMessage: async () => {
        throw new Error('not used')
      }
    })

    const response = await handler.handle(
      new Request('http://localhost/jobs/dispatch/dispatch-1', { method: 'POST' }),
      'dispatch-1'
    )
    const payload = (await response.json()) as { ok: boolean; dispatchId: string; outcome: string }

    expect(payload.ok).toBe(true)
    expect(payload.outcome).toBe('sent')
    // Asked for without a source chat: it goes to the main chat, whatever topics exist.
    expect(sentTopicMessages).toEqual(['chat-1:null:Dima, reminder landed.'])
    expect(markedNotifications).toEqual(['notif-1'])
    expect(markedDispatches).toEqual(['dispatch-1'])
  })

  test('tags the assignee so the reminder pings them', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-1',
      householdId: 'household-1',
      kind: 'ad_hoc_notification',
      adHocNotificationId: 'notif-1'
    })
    const sentTopicMessages: string[] = []

    const service: ScheduledDispatchService = {
      scheduleAdHocNotification: async () => dispatch,
      cancelAdHocNotification: async () => {},
      reconcileHouseholdBuiltInDispatches: async () => {},
      reconcileAllBuiltInDispatches: async () => {},
      listDueDispatches: async () => [dispatch],
      getDispatchById: async () => dispatch,
      claimDispatch: async () => true,
      releaseDispatch: async () => {},
      markDispatchSent: async () => dispatch
    }

    const handler = createScheduledDispatchHandler({
      scheduledDispatchService: service,
      adHocNotificationRepository: {
        ...noDirectDeliveries,
        async getNotificationById() {
          return notification({
            id: 'notif-1',
            scheduledFor: dispatch.dueAt,
            assigneeMemberId: 'dima',
            notificationText: 'Дима, позвони в Магти',
            sourceTelegramChatId: 'chat-1',
            sourceTelegramThreadId: '2033'
          })
        },
        async markNotificationSent() {
          return null
        }
      },
      householdConfigurationRepository: {
        async getHouseholdChatByHouseholdId(): Promise<HouseholdTelegramChatRecord | null> {
          throw new Error('not used')
        },
        async getHouseholdTopicBinding(): Promise<HouseholdTopicBindingRecord | null> {
          throw new Error('not used')
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return [
            {
              id: 'dima',
              householdId: 'household-1',
              telegramUserId: '10002',
              displayName: 'Дима',
              status: 'active',
              preferredLocale: 'ru',
              householdDefaultLocale: 'ru',
              rentShareWeight: 1,
              isAdmin: false
            }
          ]
        }
      },
      sendTopicMessage: async (input) => {
        sentTopicMessages.push(input.text)
      },
      sendDirectMessage: async () => {
        throw new Error('not used')
      }
    })

    await handler.handle(
      new Request('http://localhost/jobs/dispatch/dispatch-1', { method: 'POST' }),
      'dispatch-1'
    )

    expect(sentTopicMessages).toEqual(['<a href="tg://user?id=10002">Дима</a>, позвони в Магти'])
  })

  test('delivers a notification created in a private chat without a topic thread', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-1',
      householdId: 'household-1',
      kind: 'ad_hoc_notification',
      adHocNotificationId: 'notif-1'
    })
    const sentTopicMessages: string[] = []

    const service: ScheduledDispatchService = {
      scheduleAdHocNotification: async () => dispatch,
      cancelAdHocNotification: async () => {},
      reconcileHouseholdBuiltInDispatches: async () => {},
      reconcileAllBuiltInDispatches: async () => {},
      listDueDispatches: async () => [dispatch],
      getDispatchById: async () => dispatch,
      claimDispatch: async () => true,
      releaseDispatch: async () => {},
      markDispatchSent: async () => dispatch
    }

    const handler = createScheduledDispatchHandler({
      scheduledDispatchService: service,
      adHocNotificationRepository: {
        ...noDirectDeliveries,
        async getNotificationById() {
          return notification({
            id: 'notif-1',
            scheduledFor: dispatch.dueAt,
            notificationText: 'Позвонить в Магти',
            sourceTelegramChatId: '10002',
            sourceTelegramThreadId: null
          })
        },
        async markNotificationSent() {
          return null
        }
      },
      householdConfigurationRepository: {
        async getHouseholdChatByHouseholdId(): Promise<HouseholdTelegramChatRecord | null> {
          throw new Error('not used')
        },
        async getHouseholdTopicBinding(): Promise<HouseholdTopicBindingRecord | null> {
          throw new Error('not used')
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      sendTopicMessage: async (input) => {
        sentTopicMessages.push(`${input.chatId}:${input.threadId}:${input.text}`)
      },
      sendDirectMessage: async () => {
        throw new Error('not used')
      }
    })

    const response = await handler.handle(
      new Request('http://localhost/jobs/dispatch/dispatch-1', { method: 'POST' }),
      'dispatch-1'
    )
    const payload = (await response.json()) as { ok: boolean; outcome: string }

    expect(payload.outcome).toBe('sent')
    expect(sentTopicMessages).toEqual(['10002:null:Позвонить в Магти'])
  })

  test('ignores stale ad hoc dispatch callbacks after a reschedule', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-1',
      householdId: 'household-1',
      kind: 'ad_hoc_notification',
      adHocNotificationId: 'notif-1',
      dueAt: Temporal.Instant.from('2026-03-24T08:00:00Z')
    })
    let released = false

    const service: ScheduledDispatchService = {
      scheduleAdHocNotification: async () => dispatch,
      cancelAdHocNotification: async () => {},
      reconcileHouseholdBuiltInDispatches: async () => {},
      reconcileAllBuiltInDispatches: async () => {},
      listDueDispatches: async () => [dispatch],
      getDispatchById: async () => dispatch,
      claimDispatch: async () => true,
      releaseDispatch: async () => {
        released = true
      },
      markDispatchSent: async () => dispatch
    }

    const handler = createScheduledDispatchHandler({
      scheduledDispatchService: service,
      adHocNotificationRepository: {
        ...noDirectDeliveries,
        async getNotificationById() {
          return notification({
            id: 'notif-1',
            scheduledFor: Temporal.Instant.from('2026-03-24T09:00:00Z')
          })
        },
        async markNotificationSent() {
          throw new Error('not used')
        }
      },
      householdConfigurationRepository: {
        async getHouseholdChatByHouseholdId() {
          return null
        },
        async getHouseholdTopicBinding() {
          return null
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      sendTopicMessage: async () => {
        throw new Error('should not send')
      },
      sendDirectMessage: async () => {
        throw new Error('should not send')
      }
    })

    const response = await handler.handle(
      new Request('http://localhost/jobs/dispatch/dispatch-1', { method: 'POST' }),
      'dispatch-1'
    )
    const payload = (await response.json()) as { ok: boolean; dispatchId: string; outcome: string }

    expect(payload.ok).toBe(true)
    expect(payload.outcome).toBe('stale')
    expect(released).toBe(true)
  })

  test('sends a payment reminder to the payments topic and reconciles the schedule', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-utilities',
      householdId: 'household-1',
      kind: 'utilities',
      period: '2026-03'
    })
    const sent: Array<{ chatId: string; threadId: string | null; text: string }> = []
    const topicRoles: string[] = []
    const markedDispatches: string[] = []
    const reconciledHouseholds: string[] = []

    const service: ScheduledDispatchService = {
      scheduleAdHocNotification: async () => dispatch,
      cancelAdHocNotification: async () => {},
      reconcileHouseholdBuiltInDispatches: async (householdId) => {
        reconciledHouseholds.push(householdId)
      },
      reconcileAllBuiltInDispatches: async () => {},
      listDueDispatches: async () => [dispatch],
      getDispatchById: async () => dispatch,
      claimDispatch: async () => true,
      releaseDispatch: async () => {},
      markDispatchSent: async (dispatchId) => {
        markedDispatches.push(dispatchId)
        return dispatch
      }
    }

    const handler = createScheduledDispatchHandler({
      scheduledDispatchService: service,
      adHocNotificationRepository: {
        ...noDirectDeliveries,
        async getNotificationById() {
          throw new Error('not used')
        },
        async markNotificationSent() {
          throw new Error('not used')
        }
      },
      householdConfigurationRepository: {
        async getHouseholdChatByHouseholdId(): Promise<HouseholdTelegramChatRecord | null> {
          return {
            householdId: 'household-1',
            householdName: 'Kojori',
            telegramChatId: 'chat-1',
            telegramChatType: 'supergroup',
            title: 'Kojori',
            defaultLocale: 'en'
          }
        },
        async getHouseholdTopicBinding(
          _householdId,
          role
        ): Promise<HouseholdTopicBindingRecord | null> {
          topicRoles.push(role)
          return {
            householdId: 'household-1',
            role: 'payments',
            telegramThreadId: '501',
            topicName: 'Payments'
          }
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      sendTopicMessage: async (message) => {
        sent.push({ chatId: message.chatId, threadId: message.threadId, text: message.text })
        return { telegramMessageId: 'reminder-1' }
      },
      sendDirectMessage: async () => {
        throw new Error('not used')
      }
    })

    const response = await handler.handleDueDispatches(
      new Request('http://localhost/jobs/dispatch-due?limit=10', { method: 'POST' })
    )
    const payload = (await response.json()) as {
      ok: boolean
      scanned: number
      results: Array<{
        dispatchId: string
        householdId: string | null
        kind: string | null
        outcome: string
      }>
    }

    expect(payload.ok).toBe(true)
    expect(payload.scanned).toBe(1)
    expect(payload.results).toEqual([
      {
        dispatchId: 'dispatch-utilities',
        householdId: 'household-1',
        kind: 'utilities',
        outcome: 'sent'
      }
    ])
    expect(topicRoles).toEqual(['payments'])
    expect(sent).toEqual([
      { chatId: 'chat-1', threadId: '501', text: '💡 Time to enter utilities for March' }
    ])
    expect(markedDispatches).toEqual(['dispatch-utilities'])
    expect(reconciledHouseholds).toEqual(['household-1'])
  })

  describe('built-in reminders that must not be lost', () => {
    function harness(input: {
      generateDashboard?: () => Promise<never>
      sendTopicMessage?: () => Promise<{ telegramMessageId: string }>
    }) {
      const dispatch = scheduledDispatch({
        id: 'dispatch-rent',
        householdId: 'household-1',
        kind: 'rent_warning',
        period: '2026-03'
      })
      const directTexts: Array<{ threadId: string | null; text: string }> = []
      const markedDispatches: string[] = []
      const releasedDispatches: string[] = []
      const service: ScheduledDispatchService = {
        scheduleAdHocNotification: async () => dispatch,
        cancelAdHocNotification: async () => {},
        reconcileHouseholdBuiltInDispatches: async () => {},
        reconcileAllBuiltInDispatches: async () => {},
        listDueDispatches: async () => [dispatch],
        getDispatchById: async () => dispatch,
        claimDispatch: async () => true,
        releaseDispatch: async (dispatchId) => {
          releasedDispatches.push(dispatchId)
        },
        markDispatchSent: async (dispatchId) => {
          markedDispatches.push(dispatchId)
          return dispatch
        }
      }
      const handler = createScheduledDispatchHandler({
        scheduledDispatchService: service,
        adHocNotificationRepository: {
          ...noDirectDeliveries,
          async getNotificationById() {
            throw new Error('not used')
          },
          async markNotificationSent() {
            throw new Error('not used')
          }
        },
        householdConfigurationRepository: {
          async getHouseholdChatByHouseholdId(): Promise<HouseholdTelegramChatRecord | null> {
            return {
              householdId: 'household-1',
              householdName: 'Kojori',
              telegramChatId: 'chat-1',
              telegramChatType: 'supergroup',
              title: 'Kojori',
              defaultLocale: 'en'
            }
          },
          async getHouseholdTopicBinding(): Promise<HouseholdTopicBindingRecord | null> {
            return null
          },
          async getHouseholdBillingSettings() {
            throw new Error('not used')
          },
          async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
            return []
          }
        },
        ...(input.generateDashboard
          ? {
              financeServiceForHousehold: () =>
                ({ generateDashboard: input.generateDashboard }) as never
            }
          : {}),
        sendTopicMessage: async (message) => {
          directTexts.push({ threadId: message.threadId, text: message.text })
          return input.sendTopicMessage
            ? await input.sendTopicMessage()
            : { telegramMessageId: 'direct-1' }
        },
        sendDirectMessage: async () => {
          throw new Error('not used')
        }
      })
      async function run() {
        const response = await handler.handleDueDispatches(
          new Request('http://localhost/jobs/dispatch-due?limit=10', { method: 'POST' })
        )
        const payload = (await response.json()) as { results: Array<{ outcome: string }> }
        return payload.results.map((result) => result.outcome)
      }
      return { run, directTexts, markedDispatches, releasedDispatches }
    }

    test('without a payments topic the reminder goes to the main chat', async () => {
      const h = harness({})

      expect(await h.run()).toEqual(['sent'])
      expect(h.directTexts).toHaveLength(1)
      expect(h.directTexts[0]!.threadId).toBeNull()
      expect(h.markedDispatches).toEqual(['dispatch-rent'])
    })

    test('a reminder nobody could deliver stays due for the next tick', async () => {
      const h = harness({
        sendTopicMessage: async () => {
          throw new Error('Telegram is down')
        }
      })

      expect(await h.run()).toEqual(['error'])
      expect(h.markedDispatches).toEqual([])
      expect(h.releasedDispatches).toEqual(['dispatch-rent'])
    })

    test('a failing dashboard still sends the reminder with minimal content', async () => {
      const h = harness({
        generateDashboard: async () => {
          throw new Error('exchange rate unavailable')
        }
      })

      expect(await h.run()).toEqual(['sent'])
      expect(h.directTexts).toHaveLength(1)
      expect(h.markedDispatches).toEqual(['dispatch-rent'])
    })
  })

  describe('the utilities reminder', () => {
    function harness(dashboard: FinanceDashboard) {
      const dispatch = scheduledDispatch({
        id: 'dispatch-utilities',
        householdId: 'household-1',
        kind: 'utilities',
        period: '2026-12'
      })
      const texts: string[] = []
      const instructions: string[] = []
      const photos: Array<{ threadId: string | null; caption: string; replyMarkup?: unknown }> = []
      const registered: Parameters<LivePaymentCardService['register']>[0][] = []
      const markedDispatches: string[] = []
      const service: ScheduledDispatchService = {
        scheduleAdHocNotification: async () => dispatch,
        cancelAdHocNotification: async () => {},
        reconcileHouseholdBuiltInDispatches: async () => {},
        reconcileAllBuiltInDispatches: async () => {},
        listDueDispatches: async () => [dispatch],
        getDispatchById: async () => dispatch,
        claimDispatch: async () => true,
        releaseDispatch: async () => {},
        markDispatchSent: async (dispatchId) => {
          markedDispatches.push(dispatchId)
          return dispatch
        }
      }
      const handler = createScheduledDispatchHandler({
        scheduledDispatchService: service,
        adHocNotificationRepository: {
          ...noDirectDeliveries,
          async getNotificationById() {
            throw new Error('not used')
          },
          async markNotificationSent() {
            throw new Error('not used')
          }
        },
        householdConfigurationRepository: {
          async getHouseholdChatByHouseholdId(): Promise<HouseholdTelegramChatRecord | null> {
            return {
              householdId: 'household-1',
              householdName: 'Kojori',
              telegramChatId: 'chat-1',
              telegramChatType: 'supergroup',
              title: 'Kojori',
              defaultLocale: 'ru'
            }
          },
          async getHouseholdTopicBinding(): Promise<HouseholdTopicBindingRecord | null> {
            return {
              householdId: 'household-1',
              role: 'payments',
              telegramThreadId: '501',
              topicName: 'Payments'
            }
          },
          async getHouseholdBillingSettings() {
            throw new Error('not used')
          },
          async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
            return []
          }
        },
        financeServiceForHousehold: () => ({ generateDashboard: async () => dashboard }) as never,
        paymentInstructionPublisher: {
          sendPaymentInstruction: async (input) => {
            instructions.push(`${input.kind}:${input.period}`)
            return { status: 'sent' }
          }
        },
        livePaymentCardService: {
          freeze: async () => {},
          register: async (input) => {
            registered.push(input)
          },
          refresh: async () => []
        },
        sendTopicMessage: async (message) => {
          texts.push(message.text)
          return { telegramMessageId: 'text-1' }
        },
        sendTopicPhoto: async (input) => {
          photos.push(input)
          return { telegramMessageId: 'photo-1' }
        },
        sendDirectMessage: async () => {
          throw new Error('not used')
        }
      })
      async function run() {
        const response = await handler.handleDueDispatches(
          new Request('http://localhost/jobs/dispatch-due?limit=10', { method: 'POST' })
        )
        const payload = (await response.json()) as { results: Array<{ outcome: string }> }
        return payload.results.map((result) => result.outcome)
      }
      return { run, texts, instructions, photos, registered, markedDispatches }
    }

    test('is the bill picture once the plan exists, and refreshes as one', async () => {
      const h = harness(utilitiesDashboard())

      expect(await h.run()).toEqual(['sent'])
      expect(h.texts).toEqual([])
      expect(h.photos).toHaveLength(1)
      expect(h.photos[0]!.threadId).toBe('501')
      expect(h.photos[0]!.caption).toContain('Коммуналка за декабрь')
      // Members still reply to it with bill screenshots.
      expect(h.photos[0]!.caption).toContain('Счета можно внести ответом на это сообщение')
      expect(JSON.stringify(h.photos[0]!.replyMarkup)).toContain('pr:p:utilities:2026-12')
      expect(h.registered).toEqual([
        {
          householdId: 'household-1',
          kind: 'utilities',
          period: '2026-12',
          surface: 'reminder-photo',
          locale: 'ru',
          telegramChatId: 'chat-1',
          telegramThreadId: '501',
          telegramMessageId: 'photo-1',
          dashboard: expect.anything()
        }
      ])
      // The payment card with account numbers follows the picture.
      expect(h.instructions).toEqual(['utilities:2026-12'])
      expect(h.markedDispatches).toEqual(['dispatch-utilities'])
    }, 30_000)

    test('a bill held for the review says nothing: the review card is already there', async () => {
      const h = harness({
        ...utilitiesDashboard(),
        purchaseReview: {
          kind: 'utilities',
          billingPeriod: '2026-12',
          pendingIds: ['a'],
          reviewerIds: ['a'],
          objectionCount: 0
        }
      })
      expect(await h.run()).toEqual(['held'])
      expect(h.texts).toEqual([])
      expect(h.photos).toEqual([])
      expect(h.registered).toEqual([])
      expect(h.instructions).toEqual([])
      expect(h.markedDispatches).toEqual(['dispatch-utilities'])
    })
    test('still asks for the bills while the review holds the month', async () => {
      const h = harness({
        ...utilitiesDashboard(),
        utilityBillingPlan: null,
        paymentPeriods: [
          { period: '2026-12', utilityTotal: Money.zero('GEL'), kinds: [] }
        ] as never,
        purchaseReview: {
          kind: 'utilities',
          billingPeriod: '2026-12',
          pendingIds: ['a'],
          reviewerIds: ['a'],
          objectionCount: 0
        }
      })
      expect(await h.run()).toEqual(['sent'])
      expect(h.texts).toHaveLength(1)
      expect(h.texts[0]).not.toContain('ждёт проверки покупок')
      expect(h.registered).toEqual([])
    })
    test('stays text while there is no plan yet', async () => {
      const h = harness({ ...utilitiesDashboard(), utilityBillingPlan: null })

      expect(await h.run()).toEqual(['sent'])
      expect(h.photos).toEqual([])
      expect(h.texts).toHaveLength(1)
      // A prompt to enter bills is no plan card: the payment card shows the plan later.
      expect(h.registered).toEqual([])
      expect(h.instructions).toEqual([])
      expect(h.markedDispatches).toEqual(['dispatch-utilities'])
    })
  })
})

test('after a failed DM, a new worker retries only missing active recipients', async () => {
  const dispatch = scheduledDispatch({
    id: 'dispatch-1',
    householdId: 'household-1',
    kind: 'ad_hoc_notification',
    adHocNotificationId: 'notif-1'
  })
  const sent: string[] = []
  const delivered = new Set<string>()
  let done = false
  let released = 0
  const messages: string[] = []
  const run = async () => {
    const handler = createScheduledDispatchHandler({
      scheduledDispatchService: {
        getDispatchById: async () => dispatch,
        claimDispatch: async () => true,
        releaseDispatch: async () => {
          released++
        },
        markDispatchSent: async () => {
          done = true
          return dispatch
        }
      } as unknown as ScheduledDispatchService,
      adHocNotificationRepository: {
        getNotificationById: async () =>
          notification({
            deliveryMode: 'dm_selected',
            dmRecipientMemberIds: ['a', 'b', 'b', 'c', 'former'],
            scheduledFor: dispatch.dueAt
          }),
        markNotificationSent: async () => null,
        listDeliveredRecipients: async () => [...delivered],
        markRecipientDelivered: async (_householdId, _notificationId, memberId) => {
          delivered.add(memberId)
        }
      },
      householdConfigurationRepository: {
        getHouseholdChatByHouseholdId: async () => null,
        getHouseholdTopicBinding: async () => null,
        getHouseholdBillingSettings: async () => {
          throw new Error('unused')
        },
        listHouseholdMembers: async () =>
          ['a', 'b', 'c', 'former'].map((id) => ({
            id,
            householdId: dispatch.householdId,
            displayName: id,
            telegramUserId: id,
            status: id === 'former' ? ('left' as const) : ('active' as const),
            preferredLocale: id === 'a' ? ('ru' as const) : null,
            householdDefaultLocale: 'en' as const,
            rentShareWeight: 1,
            isAdmin: false
          }))
      },
      sendTopicMessage: async () => {
        throw new Error('unexpected topic delivery')
      },
      sendDirectMessage: async ({ telegramUserId, text }) => {
        messages.push(text)
        sent.push(telegramUserId)
        if (telegramUserId === 'b' && sent.filter((id) => id === 'b').length === 1)
          throw new Error('private details from Telegram')
      }
    })
    return handler.handle(
      new Request('http://localhost/jobs/dispatch/dispatch-1', { method: 'POST' }),
      dispatch.id
    )
  }
  const failed = await run()
  expect(failed.status).toBe(500)
  expect(await failed.text()).not.toContain('private details')
  expect(released).toBe(1)
  expect(messages).toEqual([
    '⏰ Напоминание: Reminder text',
    '⏰ Reminder: Reminder text',
    '⏰ Reminder: Reminder text'
  ])
  expect(sent).toEqual(['a', 'b', 'c'])
  expect(done).toBe(false)
  expect((await run()).status).toBe(200)
  expect(sent).toEqual(['a', 'b', 'c', 'b'])
  expect(done).toBe(true)
})

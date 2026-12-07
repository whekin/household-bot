import { describe, expect, test } from 'bun:test'

import type {
  FinanceDashboard,
  HouseholdAuditNotificationService,
  ScheduledDispatchService
} from '@household/application'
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
    provider: input.provider ?? 'gcp-cloud-tasks',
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

function createAuditNotificationServiceStub(options: { delivered?: boolean } = {}) {
  const delivered = options.delivered ?? true
  const events: Parameters<HouseholdAuditNotificationService['recordEvent']>[0][] = []
  const service: HouseholdAuditNotificationService = {
    recordEvent: async (input) => {
      events.push(input)
      return {
        id: `audit-${events.length}`,
        householdId: input.householdId,
        actorMemberId: input.actorMemberId ?? null,
        actorDisplayName: input.actorDisplayName,
        eventType: input.eventType,
        category: input.category,
        summaryText: input.summaryText,
        metadata: input.metadata ?? {},
        // Delivered like the real feed; undelivered models a disabled category or
        // a swallowed Telegram error.
        deliveryStatus: delivered ? 'sent' : 'failed',
        deliveredTelegramChatId: delivered ? 'chat-1' : null,
        deliveredTelegramThreadId: delivered ? '501' : null,
        deliveredTelegramMessageId: delivered ? `audit-message-${events.length}` : null,
        deliveryError: null,
        createdAt: Temporal.Instant.from('2026-03-24T00:00:00Z')
      }
    }
  }
  return { service, events }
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
            role: 'reminders',
            telegramThreadId: '103',
            topicName: 'Reminders'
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
    expect(sentTopicMessages).toEqual(['chat-1:103:Dima, reminder landed.'])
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

  test('routes built-in due dispatches through audit notifications and reconciles schedule', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-utilities',
      householdId: 'household-1',
      kind: 'utilities',
      period: '2026-03'
    })
    const audit = createAuditNotificationServiceStub()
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
          return {
            householdId: 'household-1',
            role: 'notifications',
            telegramThreadId: '501',
            topicName: 'Notifications'
          }
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      auditNotificationService: audit.service,
      sendTopicMessage: async () => {
        throw new Error('direct topic send should be delegated to audit service')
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
    expect(audit.events).toMatchObject([
      {
        householdId: 'household-1',
        actorMemberId: null,
        actorDisplayName: 'System',
        category: 'period_events',
        eventType: 'period.utilities',
        deliveryTopicRole: 'reminders',
        metadata: {
          dispatchId: 'dispatch-utilities',
          kind: 'utilities',
          period: '2026-03'
        }
      }
    ])
    expect(audit.events[0]?.summaryText).toBe('💡 Time to enter utilities for March')
    expect(markedDispatches).toEqual(['dispatch-utilities'])
    expect(reconciledHouseholds).toEqual(['household-1'])
  })

  test('publishes payment instructions for utilities dispatches when a plan exists', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-utilities',
      householdId: 'household-1',
      kind: 'utilities',
      period: '2026-06'
    })
    const paymentInstructions: string[] = []
    const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')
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
          return {
            householdId: 'household-1',
            role: 'reminders',
            telegramThreadId: '103',
            topicName: 'Reminders'
          }
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      financeServiceForHousehold: () =>
        ({
          generateDashboard: async () => ({
            period: '2026-06',
            currency: 'GEL',
            timezone: 'Asia/Tbilisi',
            rentWarningDay: 1,
            rentDueDay: 5,
            utilitiesReminderDay: 1,
            utilitiesDueDay: 5,
            paymentBalanceAdjustmentPolicy: 'utilities',
            rentPaymentDestinations: null,
            totalDue: gel(1000n),
            totalPaid: gel(0n),
            totalRemaining: gel(1000n),
            billingStage: 'utilities',
            rentSourceAmount: gel(0n),
            rentDisplayAmount: gel(0n),
            rentFxRateMicros: null,
            rentFxEffectiveDate: null,
            utilityBillingPlan: {
              id: 'plan-1',
              version: 1,
              status: 'active',
              dueDate: '2026-06-05',
              updatedFromVersion: null,
              reason: null,
              categories: [
                {
                  utilityBillId: 'electricity',
                  billName: 'Electricity',
                  billTotal: gel(1000n),
                  assignedAmount: gel(1000n),
                  remainingAmount: gel(1000n),
                  assignedMemberId: 'member-1',
                  assignedDisplayName: 'Mia',
                  paidAmount: gel(0n),
                  isFullAssignment: true,
                  splitGroupId: null
                }
              ],
              memberSummaries: []
            },
            rentBillingState: {
              dueDate: '2026-06-05',
              paymentDestinations: null,
              memberSummaries: []
            },
            members: [],
            paymentPeriods: [],
            ledger: []
          })
        }) as never,
      paymentInstructionPublisher: {
        sendPaymentInstruction: async (input) => {
          paymentInstructions.push(`${input.householdId}:${input.kind}:${input.period}`)
          return { status: 'sent' }
        }
      },
      sendTopicMessage: async () => {},
      sendDirectMessage: async () => {
        throw new Error('not used')
      }
    })

    await handler.handle(
      new Request('http://localhost/jobs/dispatch/dispatch-utilities', { method: 'POST' }),
      'dispatch-utilities'
    )

    expect(paymentInstructions).toEqual(['household-1:utilities:2026-06'])
  })

  test('still sends the reminder when payment instruction publishing fails', async () => {
    const dispatch = scheduledDispatch({
      id: 'dispatch-rent',
      householdId: 'household-1',
      kind: 'rent_due',
      period: '2026-06'
    })
    const sentTopicMessages: string[] = []
    const markedDispatches: string[] = []
    const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')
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
          return {
            householdId: 'household-1',
            role: 'reminders',
            telegramThreadId: '103',
            topicName: 'Reminders'
          }
        },
        async getHouseholdBillingSettings() {
          throw new Error('not used')
        },
        async listHouseholdMembers(): Promise<readonly HouseholdMemberRecord[]> {
          return []
        }
      },
      financeServiceForHousehold: () =>
        ({
          generateDashboard: async () => ({
            period: '2026-06',
            currency: 'GEL',
            timezone: 'Asia/Tbilisi',
            rentWarningDay: 1,
            rentDueDay: 5,
            utilitiesReminderDay: 1,
            utilitiesDueDay: 5,
            paymentBalanceAdjustmentPolicy: 'utilities',
            rentPaymentDestinations: null,
            totalDue: gel(1000n),
            totalPaid: gel(0n),
            totalRemaining: gel(1000n),
            billingStage: 'rent',
            rentSourceAmount: gel(1000n),
            rentDisplayAmount: gel(1000n),
            rentFxRateMicros: null,
            rentFxEffectiveDate: null,
            utilityBillingPlan: null,
            rentBillingState: {
              dueDate: '2026-06-05',
              paymentDestinations: null,
              memberSummaries: []
            },
            members: [],
            paymentPeriods: [],
            ledger: []
          })
        }) as never,
      paymentInstructionPublisher: {
        sendPaymentInstruction: async () => {
          throw new Error('payments topic unavailable')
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
      new Request('http://localhost/jobs/dispatch/dispatch-rent', { method: 'POST' }),
      'dispatch-rent'
    )
    const payload = (await response.json()) as { ok: boolean; dispatchId: string; outcome: string }

    expect(payload).toEqual({ ok: true, dispatchId: 'dispatch-rent', outcome: 'sent' })
    expect(sentTopicMessages).toHaveLength(1)
    expect(markedDispatches).toEqual(['dispatch-rent'])
  })

  describe('built-in reminders that must not be lost', () => {
    function harness(input: {
      auditDelivered: boolean
      generateDashboard?: () => Promise<never>
      sendTopicMessage?: () => Promise<{ telegramMessageId: string }>
    }) {
      const dispatch = scheduledDispatch({
        id: 'dispatch-rent',
        householdId: 'household-1',
        kind: 'rent_warning',
        period: '2026-03'
      })
      const audit = createAuditNotificationServiceStub({ delivered: input.auditDelivered })
      const directTexts: string[] = []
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
        auditNotificationService: audit.service,
        ...(input.generateDashboard
          ? {
              financeServiceForHousehold: () =>
                ({ generateDashboard: input.generateDashboard }) as never
            }
          : {}),
        sendTopicMessage: async (message) => {
          directTexts.push(message.text)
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
      return { run, audit, directTexts, markedDispatches, releasedDispatches }
    }

    test('a reminder the audit feed did not deliver is sent directly', async () => {
      const h = harness({ auditDelivered: false })

      expect(await h.run()).toEqual(['sent'])
      expect(h.audit.events).toHaveLength(1)
      expect(h.directTexts).toHaveLength(1)
      expect(h.markedDispatches).toEqual(['dispatch-rent'])
    })

    test('a reminder nobody could deliver stays due for the next tick', async () => {
      const h = harness({
        auditDelivered: false,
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
        auditDelivered: true,
        generateDashboard: async () => {
          throw new Error('exchange rate unavailable')
        }
      })

      expect(await h.run()).toEqual(['sent'])
      expect(h.audit.events).toHaveLength(1)
      expect(h.directTexts).toEqual([])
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
      const audit = createAuditNotificationServiceStub()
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
              role: 'reminders',
              telegramThreadId: '501',
              topicName: 'Reminders'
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
        auditNotificationService: audit.service,
        livePaymentCardService: {
          freeze: async () => {},
          register: async (input) => {
            registered.push(input)
          },
          refresh: async () => []
        },
        sendTopicMessage: async () => {
          throw new Error('text goes through the audit feed')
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
      return { run, audit, photos, registered, markedDispatches }
    }

    test('is the bill picture once the plan exists, and refreshes as one', async () => {
      const h = harness(utilitiesDashboard())

      expect(await h.run()).toEqual(['sent'])
      expect(h.audit.events).toEqual([])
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
      expect(h.markedDispatches).toEqual(['dispatch-utilities'])
    }, 30_000)

    test('stays text while there is no plan yet', async () => {
      const h = harness({ ...utilitiesDashboard(), utilityBillingPlan: null })

      expect(await h.run()).toEqual(['sent'])
      expect(h.photos).toEqual([])
      expect(h.audit.events).toHaveLength(1)
      expect(h.audit.events[0]!.deliveryTopicRole).toBe('reminders')
      expect(h.registered.map((card) => card.surface)).toEqual(['reminder'])
      expect(h.markedDispatches).toEqual(['dispatch-utilities'])
    })
  })
})

import { describe, expect, test } from 'bun:test'

import { Temporal } from '@household/domain'
import type {
  CreateHouseholdAuditEventInput,
  HouseholdAuditEventRecord,
  HouseholdAuditNotificationRepository,
  HouseholdConfigurationRepository,
  HouseholdNotificationSettingsRecord,
  UpdateHouseholdAuditEventDeliveryInput,
  UpdateHouseholdNotificationSettingsInput
} from '@household/ports'

import {
  createHouseholdAuditNotificationService,
  getAuditNotificationDetails,
  renderAuditNotification
} from './household-audit-notification-service'
import type { HouseholdPaymentProgress } from './payment-progress'

class AuditNotificationRepositoryStub implements HouseholdAuditNotificationRepository {
  events = new Map<string, HouseholdAuditEventRecord>()
  dedupeKeys = new Set<string>()
  settings: HouseholdNotificationSettingsRecord = {
    householdId: 'household-1',
    periodEvents: true,
    planEvents: true,
    purchaseEvents: true,
    paymentEvents: true,
    createdAt: Temporal.Instant.from('2026-01-01T00:00:00Z'),
    updatedAt: Temporal.Instant.from('2026-01-01T00:00:00Z')
  }

  async createAuditEvent(
    input: CreateHouseholdAuditEventInput
  ): Promise<HouseholdAuditEventRecord | null> {
    if (input.dedupeKey) {
      if (this.dedupeKeys.has(input.dedupeKey)) {
        return null
      }
      this.dedupeKeys.add(input.dedupeKey)
    }
    const record: HouseholdAuditEventRecord = {
      id: `event-${this.events.size + 1}`,
      householdId: input.householdId,
      actorMemberId: input.actorMemberId ?? null,
      actorDisplayName: input.actorDisplayName,
      eventType: input.eventType,
      category: input.category,
      summaryText: input.summaryText,
      metadata: input.metadata ?? {},
      deliveryStatus: input.deliveryStatus ?? 'pending',
      deliveredTelegramChatId: null,
      deliveredTelegramThreadId: null,
      deliveredTelegramMessageId: null,
      deliveryError: null,
      createdAt: input.createdAt
    }
    this.events.set(record.id, record)
    return record
  }

  async getNotificationSettings(): Promise<HouseholdNotificationSettingsRecord> {
    return this.settings
  }

  async getAuditEventById(eventId: string): Promise<HouseholdAuditEventRecord | null> {
    return this.events.get(eventId) ?? null
  }

  async updateNotificationSettings(
    input: UpdateHouseholdNotificationSettingsInput
  ): Promise<HouseholdNotificationSettingsRecord> {
    this.settings = {
      ...this.settings,
      ...input,
      updatedAt: input.updatedAt
    }
    return this.settings
  }

  async updateAuditEventDelivery(
    input: UpdateHouseholdAuditEventDeliveryInput
  ): Promise<HouseholdAuditEventRecord | null> {
    const event = this.events.get(input.eventId)
    if (!event) {
      return null
    }

    const next: HouseholdAuditEventRecord = {
      ...event,
      deliveryStatus: input.deliveryStatus,
      deliveredTelegramChatId:
        input.deliveredTelegramChatId !== undefined
          ? input.deliveredTelegramChatId
          : event.deliveredTelegramChatId,
      deliveredTelegramThreadId:
        input.deliveredTelegramThreadId !== undefined
          ? input.deliveredTelegramThreadId
          : event.deliveredTelegramThreadId,
      deliveredTelegramMessageId:
        input.deliveredTelegramMessageId !== undefined
          ? input.deliveredTelegramMessageId
          : event.deliveredTelegramMessageId,
      deliveryError: input.deliveryError !== undefined ? input.deliveryError : event.deliveryError
    }
    this.events.set(next.id, next)
    return next
  }

  async listAuditEventsForHousehold(
    householdId: string,
    limit: number
  ): Promise<readonly HouseholdAuditEventRecord[]> {
    return [...this.events.values()]
      .filter((event) => event.householdId === householdId)
      .slice(0, limit)
  }
}

function householdRepository(input?: {
  paymentsThreadId?: string | null
  purchaseThreadId?: string | null
  defaultLocale?: 'en' | 'ru'
}): Pick<
  HouseholdConfigurationRepository,
  'getHouseholdChatByHouseholdId' | 'getHouseholdTopicBinding'
> {
  return {
    async getHouseholdChatByHouseholdId(householdId) {
      return {
        householdId,
        householdName: 'Kojori House',
        telegramChatId: '-100123',
        telegramChatType: 'supergroup',
        title: 'Kojori House',
        defaultLocale: input?.defaultLocale ?? 'en'
      }
    },
    async getHouseholdTopicBinding(householdId, role) {
      const threadId =
        role === 'payments'
          ? input?.paymentsThreadId
          : role === 'purchase'
            ? input?.purchaseThreadId
            : null
      if (!threadId) {
        return null
      }
      return {
        householdId,
        role,
        telegramThreadId: threadId,
        topicName: role
      }
    }
  }
}

const october = {
  kind: 'rent',
  period: '2026-10',
  paidMembers: 3,
  totalMembers: 4,
  totalDueMinor: 182000n,
  currency: 'GEL',
  fullyPaid: false
} as const

describe('renderAuditNotification', () => {
  test('names the payer and the purchase, nothing else', () => {
    const metadata = { description: 'Mr. Proper', amountMinor: '1200', currency: 'GEL' }
    expect(
      renderAuditNotification({
        locale: 'en',
        actorDisplayName: 'Stas',
        eventType: 'purchase.added',
        fallbackSummaryText: 'fallback',
        metadata
      }).compactText
    ).toBe('🛒 Stas: Mr. Proper · 12 ₾')
    expect(
      renderAuditNotification({
        locale: 'ru',
        actorDisplayName: 'Стас',
        eventType: 'purchase.confirmed',
        fallbackSummaryText: 'fallback',
        metadata
      }).compactText
    ).toBe('🛒 Стас: Mr. Proper · 12 ₾')
  })

  test('expands purchase shares only when there is something to add', () => {
    const rendered = renderAuditNotification({
      locale: 'ru',
      actorDisplayName: 'Стас',
      eventType: 'purchase.added',
      fallbackSummaryText: 'fallback',
      metadata: {
        description: 'Pizza',
        amountMinor: '3000',
        currency: 'GEL',
        payerDisplayName: 'Стас',
        splitMode: 'custom_amounts',
        participants: [
          { memberId: 'member-1', displayName: 'Стас', included: true, shareAmountText: '20 ₾' },
          { memberId: 'member-2', displayName: 'Дима', included: false }
        ]
      }
    })

    expect(rendered.compactText).toBe('🛒 Стас: Pizza · 30 ₾')
    expect(rendered.details?.expandedText).toBe(
      [
        '🛒 Стас: Pizza · 30 ₾',
        '',
        'Суммы указаны вручную',
        'Доли: Стас 20 ₾',
        'Не участвуют: Дима'
      ].join('\n')
    )
  })

  test('says whose rent is paid, with progress and no repeated name', () => {
    const rendered = renderAuditNotification({
      locale: 'ru',
      actorDisplayName: 'Ион',
      eventType: 'payment.recorded',
      fallbackSummaryText: 'fallback',
      metadata: {
        kind: 'rent',
        memberDisplayName: 'Ион',
        amountMinor: '45500',
        currency: 'GEL',
        period: '2026-10'
      },
      progress: october
    })

    expect(rendered.compactText).toBe('🏠 Ион: аренда за октябрь оплачена · 455 ₾ · 3 из 4')
    expect(rendered.details).toBeNull()
  })

  test('credits whoever marked someone else as paid', () => {
    const rendered = renderAuditNotification({
      locale: 'en',
      actorDisplayName: 'Stas',
      eventType: 'payment_period.closed',
      fallbackSummaryText: 'fallback',
      metadata: {
        kind: 'rent',
        period: '2026-10',
        closedMembers: [
          { memberId: 'dima', displayName: 'Dima', amountMinor: '45500', currency: 'GEL' }
        ]
      },
      progress: october
    })

    expect(rendered.compactText).toBe('🏠 Dima: rent for October paid · 455 ₾ · 3 of 4 · ✍️ Stas')
  })

  test('lists several members at once and explains who was skipped', () => {
    const rendered = renderAuditNotification({
      locale: 'ru',
      actorDisplayName: 'Стас',
      eventType: 'payment.recorded',
      fallbackSummaryText: 'fallback',
      metadata: {
        kind: 'utilities',
        period: '2026-07',
        closedMembers: [
          { memberId: 'stas', displayName: 'Стас', amountMinor: '2000', currency: 'GEL' },
          { memberId: 'alisa', displayName: 'Алиса', amountMinor: '2000', currency: 'GEL' }
        ],
        skippedMembers: [{ memberId: 'dima', displayName: 'Дима', reason: 'already_settled' }]
      }
    })

    expect(rendered.compactText).toBe(
      '💡 Коммуналка за июль оплачена: Стас, Алиса · 40 ₾ · ✍️ Стас'
    )
    expect(rendered.details?.expandedText).toContain('Уже было оплачено: Дима')
    expect(rendered.details?.expandedText).not.toContain('already_settled')
  })

  test('lists the bills a member paid on the utility plan', () => {
    const rendered = renderAuditNotification({
      locale: 'ru',
      actorDisplayName: 'Стас',
      eventType: 'utility_plan.resolved',
      fallbackSummaryText: 'fallback',
      metadata: {
        period: '2026-06',
        memberId: 'ion',
        resolvedAssignments: [
          {
            memberId: 'ion',
            displayName: 'Ион',
            billName: 'Газ',
            amountMinor: '9306',
            currency: 'GEL'
          }
        ]
      }
    })

    expect(rendered.compactText).toBe('💡 Ион: коммуналка за июнь оплачена · Газ 93.06 ₾ · ✍️ Стас')
    expect(rendered.details).toBeNull()
  })

  test('keeps edits and settings to one plain line', () => {
    expect(
      renderAuditNotification({
        locale: 'en',
        actorDisplayName: 'Stas',
        eventType: 'utility_bill.added',
        fallbackSummaryText: 'fallback',
        metadata: {
          billName: 'Electricity',
          amountMinor: '3584',
          currency: 'GEL',
          period: '2026-07'
        }
      }).compactText
    ).toBe('💡 Stas: new bill for July · Electricity · 35.84 ₾')

    expect(
      renderAuditNotification({
        locale: 'ru',
        actorDisplayName: 'Стас',
        eventType: 'rent.updated',
        fallbackSummaryText: 'fallback',
        metadata: { amountMinor: '241500', currency: 'GEL', period: '2026-07' }
      }).compactText
    ).toBe('🏠 Стас: аренда теперь 2\u202f415 ₾ с июля')

    expect(
      renderAuditNotification({
        locale: 'ru',
        actorDisplayName: 'Стас',
        eventType: 'purchase.deleted',
        fallbackSummaryText: 'fallback',
        metadata: { purchaseId: 'p-1' }
      }).compactText
    ).toBe('🗑 Стас: покупка удалена')
  })

  test('says what was paid, removed or changed, with the amounts', () => {
    const line = (
      eventType: string,
      metadata: Record<string, unknown>,
      actorDisplayName = 'Стас'
    ) =>
      renderAuditNotification({
        locale: 'ru',
        actorDisplayName,
        eventType,
        fallbackSummaryText: 'fallback',
        metadata
      }).compactText

    // A bill paid to its provider: which bill, how much, the gift, what is left.
    expect(
      line(
        'utility_vendor_payment.recorded',
        {
          payerDisplayName: 'Стас',
          billName: 'Газ (Вода)',
          period: '2026-12',
          amountMinor: '8066',
          currency: 'GEL',
          giftMinor: '7830',
          billLeftMinor: '20000'
        },
        'Стас'
      )
    ).toBe(
      '💡 Стас: оплата по счёту «Газ (Вода)» за декабрь · 80.66 ₾ · простава 78.30 ₾ · по счёту осталось 200 ₾'
    )
    expect(
      line(
        'utility_vendor_payment.recorded',
        {
          payerDisplayName: 'Ион',
          billName: 'Интернет',
          period: '2026-12',
          amountMinor: '6300',
          currency: 'GEL',
          giftMinor: '0',
          billLeftMinor: '0'
        },
        'Стас'
      )
    ).toBe(
      '💡 Ион: оплата по счёту «Интернет» за декабрь · 63 ₾ · счёт оплачен полностью · ✍️ Стас'
    )

    expect(
      line('utility_vendor_payment.deleted', {
        payerDisplayName: 'Стас',
        billName: 'Газ (Вода)',
        period: '2026-12',
        amountMinor: '8066',
        currency: 'GEL',
        giftMinor: '7830'
      })
    ).toBe(
      '🗑 Стас: оплата по счёту «Газ (Вода)» за декабрь удалена · 80.66 ₾ · вместе с проставой 78.30 ₾'
    )

    expect(
      line('payment.updated', {
        memberDisplayName: 'Ион',
        kind: 'rent',
        period: '2026-12',
        amountMinor: '40000',
        currency: 'GEL',
        previousAmountMinor: '45500',
        previousCurrency: 'GEL'
      })
    ).toBe('✏️ Ион: оплата аренды за декабрь изменена · 455 ₾ → 400 ₾ · ✍️ Стас')

    expect(
      line('payment.deleted', {
        memberDisplayName: 'Стас',
        kind: 'utilities',
        period: '2026-12',
        amountMinor: '236',
        currency: 'GEL'
      })
    ).toBe('🗑 Стас: оплата коммуналки за декабрь удалена · 2.36 ₾')

    expect(
      line('utility_bill.updated', {
        billName: 'Газ (Вода)',
        previousBillName: 'Газ',
        period: '2026-12',
        amountMinor: '28066',
        currency: 'GEL',
        previousAmountMinor: '25000',
        previousCurrency: 'GEL'
      })
    ).toBe('✏️ Стас: счёт за декабрь изменён · Газ → Газ (Вода) · 250 ₾ → 280.66 ₾')

    expect(
      line('utility_bill.deleted', {
        billName: 'Уборка',
        period: '2026-12',
        amountMinor: '250',
        currency: 'GEL'
      })
    ).toBe('🗑 Стас: счёт за декабрь удалён · Уборка · 2.50 ₾')

    expect(
      line('purchase.updated', {
        description: 'Масло',
        previousDescription: 'Масло',
        amountMinor: '650',
        currency: 'GEL',
        previousAmountMinor: '595',
        previousCurrency: 'GEL'
      })
    ).toBe('✏️ Стас: покупка изменена · Масло · 5.95 ₾ → 6.50 ₾')

    expect(
      line('purchase.bill_changed', {
        billingPeriod: '2027-01',
        description: 'Масло',
        amountMinor: '650',
        currency: 'GEL'
      })
    ).toBe('🛒 Стас: покупка перенесена в счёт за январь · Масло · 6.50 ₾')

    expect(
      line('purchase.review_released', { period: '2026-12', moved: '2', movedTo: '2027-01' })
    ).toBe('🛒 Стас: счёт за декабрь — не ждём остальных · покупок перенесено в счёт за январь: 2')
    expect(line('purchase.review_released', { period: '2026-12', moved: '0' })).toBe(
      '🛒 Стас: счёт за декабрь — не ждём остальных'
    )
  })

  test('celebrates a fully paid month', () => {
    const metadata = {
      kind: 'rent',
      period: '2026-10',
      amountMinor: '182000',
      currency: 'GEL',
      totalMembers: 4
    }
    expect(
      renderAuditNotification({
        locale: 'ru',
        actorDisplayName: 'System',
        eventType: 'payment.fully_paid',
        fallbackSummaryText: 'fallback',
        metadata
      }).compactText
    ).toBe('🎉 Аренда за октябрь закрыта! Все 4 оплатили, 1\u202f820 ₾ — можно выдыхать до ноября')
    expect(
      renderAuditNotification({
        locale: 'en',
        actorDisplayName: 'System',
        eventType: 'payment.fully_paid',
        fallbackSummaryText: 'fallback',
        metadata: { ...metadata, kind: 'utilities' }
      }).compactText
    ).toBe('🎉 October utilities are done! Lights on, water running — everyone paid')
  })

  test('falls back to the caller summary for unknown events', () => {
    expect(
      renderAuditNotification({
        locale: 'ru',
        actorDisplayName: 'Маша',
        eventType: 'plan.settled',
        fallbackSummaryText: 'Masha settled the plan',
        metadata: {}
      }).compactText
    ).toBe('Masha settled the plan')
  })
})

describe('createHouseholdAuditNotificationService', () => {
  test('posts a payment change quietly to the payments topic', async () => {
    const repository = new AuditNotificationRepositoryStub()
    const sentMessages: {
      chatId: string
      threadId: string | null
      silent: boolean | undefined
    }[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({
        paymentsThreadId: '501'
      }),
      sendTopicMessage: async (message) => {
        sentMessages.push({
          chatId: message.chatId,
          threadId: message.threadId,
          silent: message.silent
        })
        return { telegramMessageId: '9001' }
      }
    })

    const event = await service.recordEvent({
      householdId: 'household-1',
      actorMemberId: 'member-1',
      actorDisplayName: 'Alex',
      eventType: 'payment.deleted',
      category: 'payment_events',
      summaryText: 'Alex deleted payment: rent 500 GEL'
    })

    expect(sentMessages).toEqual([{ chatId: '-100123', threadId: '501', silent: true }])
    expect(repository.events.get(event!.id)).toMatchObject({
      deliveryStatus: 'sent',
      deliveredTelegramThreadId: '501',
      deliveredTelegramMessageId: '9001'
    })
  })

  test('what the assistant changed, or a payment for someone else, is posted', async () => {
    const repository = new AuditNotificationRepositoryStub()
    const sent: { threadId: string | null; silent: boolean | undefined }[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({
        paymentsThreadId: '501',
        purchaseThreadId: '502'
      }),
      sendTopicMessage: async (message) => {
        sent.push({ threadId: message.threadId, silent: message.silent })
      }
    })
    const record = (eventType: string, metadata: Record<string, unknown> = {}) =>
      service.recordEvent({
        householdId: 'household-1',
        actorMemberId: 'admin',
        actorDisplayName: 'Admin',
        eventType,
        category: 'payment_events',
        summaryText: eventType,
        metadata
      })

    await record('agent.delete_payment')
    await record('agent.update_purchase')
    await record('payment.recorded', { memberId: 'dima' })
    await record('payment_period.closed', {
      closedMembers: [{ memberId: 'admin' }, { memberId: 'masha' }]
    })
    await record('utility_plan.resolved', { memberId: null, allMembers: true })
    // Paying for oneself shows on the bill card; a confirmed proposal is in the chat.
    await record('payment.recorded', { memberId: 'admin' })
    await record('payment.recorded', { memberId: 'dima', shownInChat: true })
    await record('payment.recorded', {
      shownInChat: true,
      closedMembers: [{ memberId: 'admin' }, { memberId: 'dima' }]
    })
    await record('payment_period.closed', { closedMembers: [{ memberId: 'admin' }] })
    await record('utility_plan.resolved', { memberId: 'admin', allMembers: false })

    expect(sent).toEqual([
      { threadId: '501', silent: true },
      { threadId: '502', silent: true },
      { threadId: '501', silent: true },
      { threadId: '501', silent: true },
      { threadId: '501', silent: true }
    ])
  })

  test('keeps what the chat already shows as history only', async () => {
    const repository = new AuditNotificationRepositoryStub()
    let sendCount = 0
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({ paymentsThreadId: '501' }),
      sendTopicMessage: async () => {
        sendCount += 1
      }
    })

    for (const [eventType, category] of [
      ['purchase.created', 'purchase_events'],
      ['payment.recorded', 'payment_events'],
      ['utility_plan.resolved', 'plan_events'],
      ['cycle.closed', 'period_events']
    ] as const) {
      const event = await service.recordEvent({
        householdId: 'household-1',
        actorDisplayName: 'Alex',
        eventType,
        category,
        summaryText: eventType
      })
      expect(repository.events.get(event!.id)).toMatchObject({
        deliveryStatus: 'skipped',
        deliveryError: 'shown_elsewhere'
      })
    }
    expect(sendCount).toBe(0)
  })

  test('keeps a purchase in the household locale with its details', async () => {
    const repository = new AuditNotificationRepositoryStub()
    const sentMessages: {
      text: string
      replyMarkup: unknown
    }[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({
        paymentsThreadId: '501',
        defaultLocale: 'ru'
      }),
      sendTopicMessage: async (message) => {
        sentMessages.push({
          text: message.text,
          replyMarkup: message.replyMarkup
        })
        return { telegramMessageId: '9001' }
      }
    })

    const event = await service.recordEvent({
      householdId: 'household-1',
      actorDisplayName: 'Стас',
      eventType: 'purchase.added',
      category: 'purchase_events',
      summaryText: 'Stas added purchase: Pizza 30.00 ₾',
      metadata: {
        description: 'Pizza',
        amountMinor: '3000',
        currency: 'GEL',
        payerDisplayName: 'Стас',
        splitMode: 'equal',
        participants: [
          {
            memberId: 'member-1',
            displayName: 'Стас',
            included: true
          },
          {
            memberId: 'member-2',
            displayName: 'Дима',
            included: false
          }
        ]
      }
    })

    // Kept with its details as history; the purchase topic has its own notice.
    expect(sentMessages).toEqual([])
    const stored = repository.events.get(event!.id)
    expect(stored?.summaryText).toBe('🛒 Стас: Pizza · 30 ₾')
    expect(stored ? getAuditNotificationDetails(stored)?.expandedText : null).toContain(
      'Не участвуют: Дима'
    )
  })

  test('without a payments topic the main chat gets it', async () => {
    const repository = new AuditNotificationRepositoryStub()
    const sentThreadIds: (string | null)[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({}),
      sendTopicMessage: async (message) => {
        sentThreadIds.push(message.threadId)
      }
    })

    await service.recordEvent({
      householdId: 'household-1',
      actorDisplayName: 'Masha',
      eventType: 'rent.updated',
      category: 'period_events',
      summaryText: 'Masha changed rent'
    })

    expect(sentThreadIds).toEqual([null])
  })

  test('persists audit and skips delivery when category is disabled', async () => {
    const repository = new AuditNotificationRepositoryStub()
    repository.settings = {
      ...repository.settings,
      paymentEvents: false
    }
    let sendCount = 0
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({ paymentsThreadId: '501' }),
      sendTopicMessage: async () => {
        sendCount += 1
      }
    })

    const event = await service.recordEvent({
      householdId: 'household-1',
      actorDisplayName: 'Alex',
      eventType: 'payment.deleted',
      category: 'payment_events',
      summaryText: 'Alex deleted payment: rent'
    })

    expect(repository.events.get(event!.id)).toMatchObject({
      deliveryStatus: 'skipped',
      deliveryError: 'category_disabled'
    })
    expect(sendCount).toBe(0)
  })

  test('the payments switch does not hide a purchase the assistant changed', async () => {
    const repository = new AuditNotificationRepositoryStub()
    repository.settings = { ...repository.settings, paymentEvents: false }
    const sent: (string | null)[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({ purchaseThreadId: '502' }),
      sendTopicMessage: async (message) => {
        sent.push(message.threadId)
      }
    })

    await service.recordEvent({
      householdId: 'household-1',
      actorMemberId: 'admin',
      actorDisplayName: 'Admin',
      eventType: 'agent.delete_purchase',
      category: 'purchase_events',
      summaryText: 'Admin deleted a purchase'
    })

    expect(sent).toEqual(['502'])
  })

  test('the old plan switch, hidden now, no longer silences a payment note', async () => {
    const repository = new AuditNotificationRepositoryStub()
    repository.settings = { ...repository.settings, planEvents: false, purchaseEvents: false }
    let sendCount = 0
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({ paymentsThreadId: '501' }),
      sendTopicMessage: async () => {
        sendCount += 1
      }
    })

    await service.recordEvent({
      householdId: 'household-1',
      actorMemberId: 'admin',
      actorDisplayName: 'Admin',
      eventType: 'utility_plan.resolved',
      category: 'plan_events',
      summaryText: 'Admin marked utilities paid',
      metadata: { memberId: 'dima', allMembers: false }
    })
    await service.recordEvent({
      householdId: 'household-1',
      actorMemberId: 'admin',
      actorDisplayName: 'Admin',
      eventType: 'utility_vendor_payment.recorded',
      category: 'plan_events',
      summaryText: 'Admin recorded a gas payment for Dima',
      metadata: { payerMemberId: 'dima' }
    })

    expect(sendCount).toBe(2)
  })

  test('keeps the audit event when Telegram delivery fails', async () => {
    const repository = new AuditNotificationRepositoryStub()
    const warnings: object[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({ paymentsThreadId: '501' }),
      sendTopicMessage: async () => {
        throw new Error('Telegram is unavailable')
      },
      logger: {
        warn: (payload) => warnings.push(payload)
      }
    })

    const event = await service.recordEvent({
      householdId: 'household-1',
      actorDisplayName: 'Masha',
      eventType: 'payment.updated',
      category: 'payment_events',
      summaryText: 'Masha changed payment: rent 500 GEL'
    })

    expect(repository.events.get(event!.id)).toMatchObject({
      deliveryStatus: 'failed',
      deliveryError: 'Telegram is unavailable'
    })
    expect(warnings).toHaveLength(1)
  })
})

describe('fully paid milestone', () => {
  function milestoneService(progress: () => Promise<HouseholdPaymentProgress | null>) {
    const repository = new AuditNotificationRepositoryStub()
    const sent: string[] = []
    const service = createHouseholdAuditNotificationService({
      repository,
      householdConfigurationRepository: householdRepository({
        paymentsThreadId: '501',
        defaultLocale: 'ru'
      }),
      sendTopicMessage: async (message) => {
        sent.push(message.text)
        return { telegramMessageId: String(sent.length) }
      },
      paymentProgress: progress
    })
    return { repository, sent, service }
  }

  const payment = (memberDisplayName: string) => ({
    householdId: 'household-1',
    actorDisplayName: memberDisplayName,
    eventType: 'payment_period.closed',
    category: 'payment_events' as const,
    summaryText: 'closed rent',
    metadata: {
      kind: 'rent',
      period: '2026-10',
      closedMembers: [
        {
          memberId: memberDisplayName,
          displayName: memberDisplayName,
          amountMinor: '45500',
          currency: 'GEL'
        }
      ]
    }
  })

  test('follows the payment that completes the month, exactly once', async () => {
    const { sent, service } = milestoneService(async () => ({
      kind: 'rent',
      period: '2026-10',
      paidMembers: 4,
      totalMembers: 4,
      totalDueMinor: 182000n,
      currency: 'GEL',
      fullyPaid: true
    }))

    await service.recordEvent(payment('Алиса'))
    await service.recordEvent(payment('Алиса'))

    // The payment itself shows on the bill card; only the milestone is posted.
    expect(sent).toEqual([
      '🎉 Аренда за октябрь закрыта! Все 4 оплатили, 1\u202f820 ₾ — можно выдыхать до ноября'
    ])
  })

  test('stays quiet while someone still owes', async () => {
    const { sent, service } = milestoneService(async () => ({
      kind: 'rent',
      period: '2026-10',
      paidMembers: 3,
      totalMembers: 4,
      totalDueMinor: 182000n,
      currency: 'GEL',
      fullyPaid: false
    }))

    await service.recordEvent(payment('Дима'))

    expect(sent).toEqual([])
  })

  test('does not ask for progress on edits and deletions', async () => {
    let calls = 0
    const { service } = milestoneService(async () => {
      calls += 1
      return null
    })

    await service.recordEvent({
      ...payment('Стас'),
      eventType: 'payment.deleted',
      metadata: { kind: 'rent', period: '2026-10' }
    })

    expect(calls).toBe(0)
  })
})

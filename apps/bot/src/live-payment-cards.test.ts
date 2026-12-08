import { describe, expect, test } from 'bun:test'

import type { FinanceCommandService, FinanceDashboard } from '@household/application'
import { Money, nowInstant } from '@household/domain'
import type { TelegramPaymentCardRecord, TelegramPaymentCardRepository } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { createLivePaymentCardService } from './live-payment-cards'
import { utilitiesDashboard } from './utilities-dashboard.test-fixture'

function paidRentDashboard(): FinanceDashboard {
  const amount = Money.fromMajor('527.00', 'GEL')
  const zero = Money.zero('GEL')

  return {
    period: '2026-07',
    currency: 'GEL',
    timezone: 'Asia/Tbilisi',
    rentWarningDay: 17,
    rentDueDay: 20,
    utilitiesReminderDay: 3,
    utilitiesDueDay: 5,
    paymentBalanceAdjustmentPolicy: 'utilities',
    rentPaymentDestinations: [
      {
        label: 'Аренда дома',
        recipientName: 'Magda C.',
        bankName: 'BOG',
        account: 'GE98',
        note: null,
        link: null
      }
    ],
    totalDue: amount,
    totalPaid: amount,
    totalRemaining: zero,
    billingStage: 'idle',
    rentSourceAmount: amount,
    rentDisplayAmount: amount,
    rentFxRateMicros: null,
    rentFxEffectiveDate: null,
    utilityBillingPlan: null,
    rentBillingState: {
      dueDate: '2026-07-20',
      paymentDestinations: null,
      memberSummaries: [
        {
          memberId: 'member-1',
          displayName: 'Ион',
          due: amount,
          paid: amount,
          remaining: zero
        }
      ]
    },
    members: [],
    paymentPeriods: [
      {
        period: '2026-07',
        utilityTotal: zero,
        hasOverdueBalance: false,
        isCurrentPeriod: true,
        kinds: [
          {
            kind: 'rent',
            totalDue: amount,
            totalPaid: amount,
            totalRemaining: zero,
            unresolvedMembers: []
          }
        ]
      }
    ],
    ledger: []
  }
}

describe('live payment cards', () => {
  test('re-renders every persisted card after payment state changes', async () => {
    const cards: TelegramPaymentCardRecord[] = []
    const repository: TelegramPaymentCardRepository = {
      findPaymentCard: async () => null,
      async upsertPaymentCard(input) {
        const existing = cards.find(
          (card) =>
            card.telegramChatId === input.telegramChatId &&
            card.telegramMessageId === input.telegramMessageId
        )
        if (existing) {
          Object.assign(existing, input)
          return
        }
        cards.push({
          ...input,
          createdAt: nowInstant()
        })
      },
      async listPaymentCards() {
        return cards
      },
      async deletePaymentCard() {}
    }
    const edits: Array<{ messageId: string; text: string; replyMarkup?: unknown }> = []
    const service = createLivePaymentCardService({
      repository,
      financeServiceForHousehold: () =>
        ({
          generateDashboard: async () => paidRentDashboard()
        }) as FinanceCommandService,
      editMessage: async (input) => {
        edits.push(input)
      }
    })

    await service.register({
      householdId: 'household-1',
      kind: 'rent',
      period: '2026-07',
      surface: 'bill',
      locale: 'ru',
      telegramChatId: '-1001',
      telegramThreadId: '10',
      telegramMessageId: '101'
    })
    await service.register({
      householdId: 'household-1',
      kind: 'rent',
      period: '2026-07',
      surface: 'reminder',
      locale: 'ru',
      telegramChatId: '-1001',
      telegramThreadId: '10',
      telegramMessageId: '102'
    })

    await service.refresh({
      householdId: 'household-1',
      kind: 'rent',
      period: '2026-07'
    })

    expect(edits.map((edit) => edit.messageId)).toEqual(['101', '102'])
    expect(edits.every((edit) => edit.text.startsWith('🏠 <b>Аренда за июль · оплачена'))).toBe(
      true
    )
    expect(edits.every((edit) => edit.text.includes('527 ₾'))).toBe(true)
    // A single member is not "all 1".
    expect(edits[0]?.text).not.toContain('Все 1 ')
    // Nothing is left to pay, so the card no longer offers the paid button.
    expect(edits.every((edit) => !JSON.stringify(edit.replyMarkup).includes('pr:p:'))).toBe(true)
    expect(edits[0]?.text).toBe(edits[1]?.text)
    // The /bill card keeps its switch row under the shared content; the reminder has none.
    const billRows = (edits[0]!.replyMarkup as InlineKeyboardMarkup).inline_keyboard
    const reminderRows = (edits[1]!.replyMarkup as InlineKeyboardMarkup).inline_keyboard
    expect(billRows.slice(0, -1)).toEqual(reminderRows)
    expect(billRows.at(-1)).toEqual([
      { text: 'Мой счёт', callback_data: 'bill:view:mine' },
      { text: 'Подробнее', callback_data: 'bill:view:full' }
    ])
  })
})

describe('replaced plan cards', () => {
  function repositoryOf(cards: TelegramPaymentCardRecord[]): TelegramPaymentCardRepository {
    return {
      findPaymentCard: async () => null,
      async upsertPaymentCard(input) {
        cards.push({ ...input, createdAt: nowInstant() })
      },
      async listPaymentCards(input) {
        return cards.filter(
          (card) =>
            card.householdId === input.householdId &&
            card.kind === input.kind &&
            card.period === input.period
        )
      },
      async deletePaymentCard(input) {
        const index = cards.findIndex(
          (card) =>
            card.telegramChatId === input.telegramChatId &&
            card.telegramMessageId === input.telegramMessageId
        )
        if (index >= 0) cards.splice(index, 1)
      }
    }
  }

  test('any payment redraws the overdue digest too, even with no cards to redraw', async () => {
    const redrawn: string[] = []
    const service = createLivePaymentCardService({
      repository: {
        findPaymentCard: async () => null,
        upsertPaymentCard: async () => {},
        listPaymentCards: async () => [],
        deletePaymentCard: async () => {}
      },
      financeServiceForHousehold: () =>
        ({ generateDashboard: async () => null }) as unknown as FinanceCommandService,
      editMessage: async () => {},
      redrawOverdueDigest: async (householdId) => {
        redrawn.push(householdId)
      }
    })

    expect(
      await service.refresh({ householdId: 'household-1', kind: 'rent', period: '2026-06' })
    ).toEqual([])
    expect(redrawn).toEqual(['household-1'])
  })

  test('a new plan card in a topic shrinks the earlier ones there and stops redrawing them', async () => {
    const dashboard = utilitiesDashboard()
    const card = (
      telegramMessageId: string,
      surface: TelegramPaymentCardRecord['surface'],
      telegramThreadId = '10'
    ): TelegramPaymentCardRecord => ({
      householdId: 'h',
      kind: 'utilities',
      period: dashboard.period,
      surface,
      locale: 'ru',
      telegramChatId: '-1001234567890',
      telegramThreadId,
      telegramMessageId,
      createdAt: nowInstant(),
      updatedAt: nowInstant()
    })
    const cards = [
      card('101', 'bill-photo'),
      card('102', 'bill'),
      card('103', 'bill-photo', '20'),
      card('104', 'instruction')
    ]
    const texts: { messageId: string; text: string; replyMarkup?: InlineKeyboardMarkup }[] = []
    const photos: { messageId: string; caption: string; replyMarkup?: InlineKeyboardMarkup }[] = []
    const service = createLivePaymentCardService({
      repository: repositoryOf(cards),
      financeServiceForHousehold: () => {
        throw new Error('the dashboard was given')
      },
      editMessage: async (input) => {
        texts.push(input)
      },
      editPhoto: async (input) => {
        photos.push(input)
      }
    })

    await service.register({
      householdId: 'h',
      kind: 'utilities',
      period: dashboard.period,
      surface: 'reminder-photo',
      locale: 'ru',
      telegramChatId: '-1001234567890',
      telegramThreadId: '10',
      telegramMessageId: '105',
      dashboard
    })

    // Another topic and the payment instruction stay live.
    expect(cards.map((entry) => entry.telegramMessageId).toSorted()).toEqual(['103', '104', '105'])
    const link = '<a href="https://t.me/c/1234567890/10/105">Актуальный план →</a>'
    expect(photos).toHaveLength(1)
    expect(photos[0]!.messageId).toBe('101')
    expect(photos[0]!.caption).toBe(`<i>Прежний план: с тех пор суммы изменились.</i>\n${link}`)
    expect(photos[0]!.replyMarkup).toEqual({ inline_keyboard: [] })
    expect(texts).toHaveLength(1)
    expect(texts[0]!.messageId).toBe('102')
    expect(texts[0]!.replyMarkup).toEqual({ inline_keyboard: [] })
    const lines = texts[0]!.text.split('\n')
    expect(lines[0]).toBe('<b>Коммуналка за декабрь · прежний план</b>')
    expect(lines.slice(1, 4).map((line) => line.split(' — ')[0])).toEqual([
      'Алиса',
      'Борис',
      'Вера'
    ])
    // Which bill each was to pay: someone may have paid it by the old plan.
    expect(lines[1]).toBe('Алиса — 103 ₾: Gas 223 ₾')
    expect(lines[3]).toEndWith('(оплачено)')
    expect(lines.at(-1)).toBe(link)
  })

  test('a card the bot can no longer edit still stops being redrawn', async () => {
    const dashboard = utilitiesDashboard()
    const cards: TelegramPaymentCardRecord[] = [
      {
        householdId: 'h',
        kind: 'utilities',
        period: dashboard.period,
        surface: 'bill',
        locale: 'en',
        telegramChatId: '-55',
        telegramThreadId: null,
        telegramMessageId: '1',
        createdAt: nowInstant(),
        updatedAt: nowInstant()
      }
    ]
    const texts: string[] = []
    const service = createLivePaymentCardService({
      repository: repositoryOf(cards),
      financeServiceForHousehold: () =>
        ({ generateDashboard: async () => dashboard }) as unknown as FinanceCommandService,
      editMessage: async (input) => {
        texts.push(input.text)
        throw new Error("Bad Request: message can't be edited")
      }
    })

    await service.register({
      householdId: 'h',
      kind: 'utilities',
      period: dashboard.period,
      surface: 'bill',
      locale: 'en',
      telegramChatId: '-55',
      telegramThreadId: null,
      telegramMessageId: '2'
    })

    expect(cards.map((entry) => entry.telegramMessageId)).toEqual(['2'])
    // A basic group has no message links.
    expect(texts[0]).toEndWith('Current plan — /bill')
  })

  test('a rate-limited edit keeps the card live, and an old card never freezes a newer one', async () => {
    const dashboard = utilitiesDashboard()
    const card = (telegramMessageId: string): TelegramPaymentCardRecord => ({
      householdId: 'h',
      kind: 'utilities',
      period: dashboard.period,
      surface: 'bill',
      locale: 'en',
      telegramChatId: '-1001234567890',
      telegramThreadId: '10',
      telegramMessageId,
      createdAt: nowInstant(),
      updatedAt: nowInstant()
    })
    const cards = [card('50'), card('70')]
    const edited: string[] = []
    const service = createLivePaymentCardService({
      repository: repositoryOf(cards),
      financeServiceForHousehold: () =>
        ({ generateDashboard: async () => dashboard }) as unknown as FinanceCommandService,
      editMessage: async (input) => {
        edited.push(input.messageId)
        throw new Error('Too Many Requests: retry after 3')
      }
    })

    // Card 60 is registered again (a view switch): only 50 is older.
    await service.register({ ...card('60'), dashboard })

    expect(edited).toEqual(['50'])
    expect(cards.map((entry) => entry.telegramMessageId).toSorted()).toEqual(['50', '60', '70'])
  })
})

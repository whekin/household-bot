import { describe, expect, test } from 'bun:test'

import type { FinanceCommandService, FinanceDashboard } from '@household/application'
import { Money } from '@household/domain'

import { createTelegramBot } from './bot'
import { openPaymentParts, registerPaymentReceiptPrompts } from './payment-receipt-prompts'

const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')

function kind(kindName: 'rent' | 'utilities', remaining: Record<string, bigint>) {
  return {
    kind: kindName,
    totalDue: gel(0n),
    totalPaid: gel(0n),
    totalRemaining: gel(0n),
    unresolvedMembers: Object.entries(remaining).map(([memberId, minor]) => ({
      memberId,
      displayName: memberId,
      suggestedAmount: gel(minor),
      baseDue: gel(minor),
      paid: gel(0n),
      remaining: gel(minor),
      effectivelySettled: false
    }))
  }
}

// Alisa still owes November utilities (overdue) and December utilities; December
// rent is listed but not due yet, since the household is in the utilities stage.
function dashboard(overrides: Partial<FinanceDashboard> = {}): FinanceDashboard {
  return {
    period: '2026-12',
    currency: 'GEL',
    billingStage: 'utilities',
    utilityBillingPlan: { id: 'plan', categories: [], memberSummaries: [] },
    paymentPeriods: [
      {
        period: '2026-12',
        utilityTotal: gel(0n),
        hasOverdueBalance: false,
        isCurrentPeriod: true,
        kinds: [kind('utilities', { alisa: 12000n }), kind('rent', { alisa: 45400n })]
      },
      {
        period: '2026-11',
        utilityTotal: gel(0n),
        hasOverdueBalance: true,
        isCurrentPeriod: false,
        kinds: [kind('utilities', { alisa: 11621n, dima: 0n })]
      }
    ],
    ...overrides
  } as unknown as FinanceDashboard
}

describe('openPaymentParts', () => {
  test('lists overdue months first, then what is due now', () => {
    expect(openPaymentParts(dashboard(), 'alisa')).toEqual([
      { kind: 'utilities', period: '2026-11', remainingMinor: 11621n },
      { kind: 'utilities', period: '2026-12', remainingMinor: 12000n }
    ])
  })

  test('offers rent once rent is due, and nothing to a member who owes nothing', () => {
    const rentStage = dashboard({ billingStage: 'rent' })
    expect(openPaymentParts(rentStage, 'alisa').map((part) => part.kind)).toContain('rent')
    expect(openPaymentParts(rentStage, 'dima')).toEqual([])
  })

  test('says nothing about this month before its utilities plan exists', () => {
    const noPlan = dashboard({ utilityBillingPlan: null })
    expect(openPaymentParts(noPlan, 'alisa')).toEqual([
      { kind: 'utilities', period: '2026-11', remainingMinor: 11621n }
    ])
  })
})

function setup() {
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
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = []
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> })
    return {
      ok: true,
      result: { message_id: 900, date: 0, chat: { id: -1, type: 'supergroup' } }
    } as never
  })
  const members: Record<string, { id: string; displayName: string }> = {
    '10001': { id: 'alisa', displayName: 'Алиса' },
    '10002': { id: 'dima', displayName: 'Дима' }
  }
  const service = {
    getMemberByTelegramUserId: async (telegramUserId: string) => members[telegramUserId] ?? null,
    generateDashboard: async () => dashboard()
  } as unknown as FinanceCommandService
  registerPaymentReceiptPrompts({
    bot,
    householdConfigurationRepository: {
      findHouseholdTopicByTelegramContext: async (input: { telegramThreadId: string }) =>
        input.telegramThreadId === '136'
          ? { householdId: 'h', role: 'payments', telegramThreadId: '136', topicName: 'Оплаты' }
          : { householdId: 'h', role: 'purchase', telegramThreadId: '1084', topicName: 'Покупки' },
      getTelegramHouseholdChat: async () => null,
      getHouseholdMember: async () => null,
      listHouseholdMembersByTelegramUserId: async () => []
    } as never,
    financeServiceForHousehold: () => service
  })
  let passedOn = 0
  bot.on('message', () => {
    passedOn++
  })
  let updateId = 1
  const photo = (
    input: { from?: number; thread?: number; caption?: string; album?: string } = {}
  ) =>
    bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: 500 + updateId,
        date: Math.floor(Date.now() / 1000),
        message_thread_id: input.thread ?? 136,
        is_topic_message: true,
        chat: { id: -1002636668636, type: 'supergroup', title: 'Кожур' },
        from: { id: input.from ?? 10001, is_bot: false, first_name: 'A', language_code: 'ru' },
        photo: [{ file_id: 'f', file_unique_id: 'u', width: 10, height: 10 }],
        ...(input.caption ? { caption: input.caption } : {}),
        ...(input.album ? { media_group_id: input.album } : {})
      }
    } as never)
  return { calls, photo, passedOn: () => passedOn }
}

describe('registerPaymentReceiptPrompts', () => {
  test('a receipt from someone who owes gets a paid button for each open part', async () => {
    const f = setup()
    await f.photo()
    const sent = f.calls.filter((call) => call.method === 'sendMessage')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.payload.text).toBe('Алиса, похоже на чек. Если это оплата, отметьте её:')
    const markup = JSON.stringify(sent[0]!.payload.reply_markup)
    expect(markup).toContain('pr:p:utilities:2026-11')
    expect(markup).toContain('pr:p:utilities:2026-12')
    expect(markup).toContain('Коммуналка за ноябрь · 116.21 ₾')
    expect(f.passedOn()).toBe(0)
  })

  test('an amount-only caption is still a receipt; an album is answered once', async () => {
    const f = setup()
    await f.photo({ caption: '116.21 лари', album: 'a1' })
    await f.photo({ album: 'a1' })
    expect(f.calls.filter((call) => call.method === 'sendMessage')).toHaveLength(1)
  })

  test('a receipt from someone who owes nothing is left alone', async () => {
    const f = setup()
    await f.photo({ from: 10002 })
    expect(f.calls).toEqual([])
    expect(f.passedOn()).toBe(1)
  })

  test('photos outside the payments topic, or with a real caption, go to the other flows', async () => {
    const f = setup()
    await f.photo({ thread: 1084 })
    await f.photo({ caption: 'оплатила газ за ноябрь' })
    expect(f.calls).toEqual([])
    expect(f.passedOn()).toBe(2)
  })
})

import { describe, expect, test } from 'bun:test'
import type { FinanceCommandService } from '@household/application'

import { instantFromIso } from '@household/domain'
import type {
  FinanceParsedPurchaseRecord,
  FinanceRepository,
  HouseholdConfigurationRepository,
  HouseholdMemberRecord
} from '@household/ports'

import { createTelegramBot } from './bot'
import {
  createPurchaseTopicNoticeService,
  renderPurchaseTopicNotice
} from './purchase-topic-notices'

const members: HouseholdMemberRecord[] = [
  {
    id: 'member-1',
    householdId: 'household-1',
    telegramUserId: '1001',
    displayName: 'Стас',
    status: 'active',
    preferredLocale: null,
    householdDefaultLocale: 'ru',
    rentShareWeight: 1,
    isAdmin: true
  },
  {
    id: 'member-2',
    householdId: 'household-1',
    telegramUserId: '1002',
    displayName: 'Дима',
    status: 'active',
    preferredLocale: null,
    householdDefaultLocale: 'ru',
    rentShareWeight: 1,
    isAdmin: false
  },
  {
    id: 'member-3',
    householdId: 'household-1',
    telegramUserId: '1003',
    displayName: 'Алиса',
    status: 'active',
    preferredLocale: null,
    householdDefaultLocale: 'ru',
    rentShareWeight: 1,
    isAdmin: false
  }
]

const PURCHASE_ID = '0d6f1c1e-6d0a-4c2b-9a51-3c7e5f0a9b11'

function purchase(input: Partial<FinanceParsedPurchaseRecord> = {}): FinanceParsedPurchaseRecord {
  return {
    id: input.id ?? PURCHASE_ID,
    cycleId: input.cycleId ?? 'cycle-1',
    cyclePeriod: input.cyclePeriod ?? '2026-03',
    createdByMemberId: input.createdByMemberId ?? 'member-1',
    payerMemberId: input.payerMemberId ?? 'member-1',
    amountMinor: input.amountMinor ?? 3000n,
    currency: input.currency ?? 'GEL',
    description: input.description ?? 'Pizza',
    occurredAt: input.occurredAt ?? instantFromIso('2026-03-12T12:00:00.000Z'),
    recordedAt: input.recordedAt ?? instantFromIso('2026-03-12T12:00:00.000Z'),
    billingPeriod: input.billingPeriod ?? '2026-03',
    billingPeriodOverride: input.billingPeriodOverride ?? null,
    coreVersion: input.coreVersion ?? 1,
    splitMode: input.splitMode ?? 'equal',
    participants: input.participants ?? [
      {
        id: 'participant-1',
        memberId: 'member-1',
        included: true,
        shareAmountMinor: null
      },
      {
        id: 'participant-2',
        memberId: 'member-2',
        included: false,
        shareAmountMinor: null
      }
    ]
  }
}

function householdRepository(): Pick<
  HouseholdConfigurationRepository,
  | 'findHouseholdTopicByTelegramContext'
  | 'getHouseholdChatByHouseholdId'
  | 'getHouseholdTopicBinding'
  | 'getHouseholdMember'
  | 'listHouseholdMembers'
  | 'getHouseholdBillingSettings'
> {
  return {
    getHouseholdBillingSettings: async () =>
      ({ timezone: 'Asia/Tbilisi', utilitiesReminderDay: 1 }) as never,
    findHouseholdTopicByTelegramContext: async () => ({
      householdId: 'household-1',
      role: 'purchase',
      telegramThreadId: '777',
      topicName: 'Purchases'
    }),
    getHouseholdChatByHouseholdId: async () => ({
      householdId: 'household-1',
      householdName: 'Kojori',
      telegramChatId: '-100123',
      telegramChatType: 'supergroup',
      title: 'Kojori',
      defaultLocale: 'ru'
    }),
    getHouseholdTopicBinding: async () => ({
      householdId: 'household-1',
      role: 'purchase',
      telegramThreadId: '777',
      topicName: 'Purchases'
    }),
    getHouseholdMember: async () => null,
    listHouseholdMembers: async () => members
  }
}

function setBotInfo(bot: ReturnType<typeof createTelegramBot>) {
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
}

function callbackUpdate(data: string) {
  return {
    update_id: 1001,
    callback_query: {
      id: 'callback-1',
      from: {
        id: 1002,
        is_bot: false,
        first_name: 'Dima'
      },
      chat_instance: 'chat-instance',
      data,
      message: {
        message_id: 9001,
        date: Math.floor(Date.now() / 1000),
        chat: {
          id: -100123,
          type: 'supergroup'
        },
        message_thread_id: 777,
        text: 'Purchase: Pizza 30.00 ₾'
      }
    }
  }
}

const leave = { text: '🙅 Я не участвую', callback_data: `purchase_saved:me:out:${PURCHASE_ID}` }
const join = { text: '↩️ Я участвую', callback_data: `purchase_saved:me:in:${PURCHASE_ID}` }

describe('renderPurchaseTopicNotice', () => {
  test('a chip-in card shows the ask, who chipped in and who did not, with a button to the app', () => {
    const link = `https://t.me/household_bot/app?startapp=chipin_${PURCHASE_ID}`
    const rendered = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({
        amountMinor: 25000n,
        description: 'Лопата',
        splitMode: 'custom_amounts'
      }),
      members,
      billingPeriod: '2027-01',
      chipIn: {
        link,
        canStart: true,
        view: {
          purchaseId: PURCHASE_ID,
          description: 'Лопата',
          amountMinor: 25000n,
          currency: 'GEL',
          payerMemberId: 'member-1',
          billingPeriod: '2027-01',
          open: true,
          ask: { kind: 'fraction', denominator: 3 },
          capMinor: 8333n,
          members: [
            { memberId: 'member-1', answer: 'payer', shareMinor: 16667n },
            { memberId: 'member-2', answer: 'equal', shareMinor: 8333n },
            { memberId: 'member-3', answer: 'declined', shareMinor: 0n }
          ],
          collectedMinor: 8333n,
          equalNextMinor: 8333n,
          equalAllMinor: 8333n
        }
      }
    })
    expect(rendered.text.split('\n')).toEqual([
      '🛒 <b>Лопата · 250 ₾</b>',
      '💳 Стас · скидываемся по желанию',
      '🧾 В счёт за январь',
      '',
      'Просьба: не больше ⅓ (83.33 ₾) с человека',
      'Собрано 83.33 ₾ из 250 ₾',
      '',
      'Стас +83.33 ₾',
      'Дима −83.33 ₾',
      'Не участвуют: Алиса'
    ])
    expect(rendered.replyMarkup?.inline_keyboard).toEqual([[{ text: '🤝 Скинуться', url: link }]])
  })

  test('a fresh chip-in does not list the payer at zero', () => {
    const rendered = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({
        amountMinor: 2000n,
        description: 'Освежитель',
        splitMode: 'custom_amounts'
      }),
      members,
      billingPeriod: '2027-01',
      chipIn: {
        link: null,
        canStart: true,
        view: {
          purchaseId: PURCHASE_ID,
          description: 'Освежитель',
          amountMinor: 2000n,
          currency: 'GEL',
          payerMemberId: 'member-1',
          billingPeriod: '2027-01',
          open: true,
          ask: { kind: 'fraction', denominator: 3 },
          capMinor: 666n,
          members: [
            { memberId: 'member-1', answer: 'payer', shareMinor: 2000n },
            { memberId: 'member-2', answer: 'pending', shareMinor: 0n },
            { memberId: 'member-3', answer: 'pending', shareMinor: 0n }
          ],
          collectedMinor: 0n,
          equalNextMinor: 666n,
          equalAllMinor: 666n
        }
      }
    })
    expect(rendered.text).not.toContain('Стас 0')
    expect(rendered.text).toContain('Ещё думают: Дима, Алиса')
  })

  test('the payer can turn an even purchase into a chip-in while its bill is open', () => {
    const open = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase(),
      members,
      chipIn: { view: null, link: null, canStart: true }
    })
    expect(open.replyMarkup?.inline_keyboard.at(-1)).toEqual([
      { text: '🤝 По желанию', callback_data: `purchase_saved:chipin:${PURCHASE_ID}` }
    ])
    const closed = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase(),
      members,
      chipIn: { view: null, link: null, canStart: false }
    })
    expect(closed.replyMarkup?.inline_keyboard).toHaveLength(1)
  })

  test('says which bill the purchase goes into', () => {
    const [, , bill] = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase(),
      members,
      billingPeriod: '2027-01'
    }).text.split('\n')
    expect(bill).toStartWith('🧾 В счёт за январь')
  })

  test('renders saved purchase cards in English and Russian', () => {
    const en = renderPurchaseTopicNotice({
      locale: 'en',
      purchase: purchase(),
      members
    })
    const [enHeadline, enPayer, ...enRest] = en.text.split('\n')
    expect(enHeadline).toBe('🛒 <b>Pizza · 30 ₾</b>')
    expect(enPayer).toStartWith('💳 Стас · ')
    expect(enRest).toEqual(['', 'Стас 0 ₾', 'Not sharing: Дима'])
    expect(en.parseMode).toBe('HTML')
    expect(en.replyMarkup?.inline_keyboard).toEqual([
      [
        { text: '🙅 I’m not in', callback_data: `purchase_saved:me:out:${PURCHASE_ID}` },
        { text: '↩️ I’m in', callback_data: `purchase_saved:me:in:${PURCHASE_ID}` }
      ]
    ])

    const ru = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase(),
      members
    })
    const [ruHeadline, ruPayer, ...ruRest] = ru.text.split('\n')
    expect(ruHeadline).toBe('🛒 <b>Pizza · 30 ₾</b>')
    expect(ruPayer).toStartWith('💳 Стас · ')
    expect(ruRest).toEqual(['', 'Стас 0 ₾', 'Не в доле: Дима'])
    expect(ru.replyMarkup?.inline_keyboard).toEqual([[leave, join]])

    const ruWithFemininePayer = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({ payerMemberId: 'member-3' }),
      members
    })
    expect(ruWithFemininePayer.text).toContain('\n💳 Алиса · ')
    expect(ruWithFemininePayer.text).not.toMatch(/[Оо]платил|[Кк]упил/)

    // Source bug: one included participant renders "split 1 ways" / "поровну на 1".
    expect(enPayer).not.toContain('1 ways')
    expect(ruPayer).not.toBe('💳 Стас · поровну на 1')
  })

  test('omits participation buttons for custom amount purchases', () => {
    const rendered = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({
        splitMode: 'custom_amounts',
        participants: [
          {
            id: 'participant-1',
            memberId: 'member-1',
            included: true,
            shareAmountMinor: 3000n
          }
        ]
      }),
      members
    })

    expect(rendered.text).toBe('🛒 <b>Pizza · 30 ₾</b>\n💳 Стас · свои суммы\n\nСтас 0 ₾')
    expect(rendered.replyMarkup).toBeUndefined()
  })

  test('puts the payer first and everyone who owes the same on one line', () => {
    const rendered = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({
        amountMinor: 2100n,
        participants: [
          { id: 'participant-3', memberId: 'member-3', included: true, shareAmountMinor: null },
          { id: 'participant-2', memberId: 'member-2', included: true, shareAmountMinor: null },
          { id: 'participant-1', memberId: 'member-1', included: true, shareAmountMinor: null }
        ]
      }),
      members
    })

    expect(rendered.text).toBe(
      [
        '🛒 <b>Pizza · 21 ₾</b>',
        '💳 Стас · поровну на 3, по 7 ₾',
        '',
        'Стас +14 ₾',
        'Алиса, Дима — по −7 ₾'
      ].join('\n')
    )
    // Everyone is in: only the way out is offered.
    expect(rendered.replyMarkup?.inline_keyboard).toEqual([[leave]])
  })

  test('assigns uneven split remainders the way settlement does', () => {
    const rendered = renderPurchaseTopicNotice({
      locale: 'en',
      purchase: purchase({
        amountMinor: 1000n,
        currency: 'USD',
        participants: [
          { id: 'participant-1', memberId: 'member-1', included: true, shareAmountMinor: null },
          { id: 'participant-2', memberId: 'member-2', included: true, shareAmountMinor: null },
          { id: 'participant-3', memberId: 'member-3', included: true, shareAmountMinor: null }
        ]
      }),
      members
    })

    // No single per-head figure on the split line when the cents do not divide evenly.
    expect(rendered.text).toContain('💳 Стас · split 3 ways\n')
    expect(rendered.text).toEndWith('\n\nСтас +$6.66\nДима, Алиса — −$3.33 each')
  })

  test('uses custom shares for the balance change', () => {
    const rendered = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({
        splitMode: 'custom_amounts',
        amountMinor: 2100n,
        participants: [
          { id: 'participant-1', memberId: 'member-1', included: true, shareAmountMinor: 800n },
          { id: 'participant-3', memberId: 'member-3', included: true, shareAmountMinor: 1300n }
        ]
      }),
      members
    })

    expect(rendered.text).toEndWith('\n\nСтас +13 ₾\nАлиса −13 ₾')
  })

  test('credits a payer who does not share the purchase', () => {
    const excludedPayer = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase({
        participants: [
          { id: 'participant-1', memberId: 'member-1', included: false, shareAmountMinor: null },
          { id: 'participant-2', memberId: 'member-2', included: true, shareAmountMinor: null }
        ]
      }),
      members
    })
    expect(excludedPayer.text).toEndWith('\n\nСтас +30 ₾ (без доли)\nДима −30 ₾')
    // The payer opting out is not someone to bring back in.
    expect(excludedPayer.replyMarkup?.inline_keyboard).toEqual([[leave]])

    const unlistedPayer = renderPurchaseTopicNotice({
      locale: 'en',
      purchase: purchase({
        participants: [
          { id: 'participant-2', memberId: 'member-2', included: true, shareAmountMinor: null }
        ]
      }),
      members
    })
    expect(unlistedPayer.text).toEndWith('\n\nСтас +30 ₾ (no share)\nДима −30 ₾')
  })

  test('an inactive member left out is not a reason to offer the way back in', () => {
    const rendered = renderPurchaseTopicNotice({
      locale: 'ru',
      purchase: purchase(),
      members: members.map((member) =>
        member.id === 'member-2' ? { ...member, status: 'away' as const } : member
      )
    })

    expect(rendered.text).toEndWith('\n\nСтас 0 ₾\nНе в доле: Дима')
    expect(rendered.replyMarkup?.inline_keyboard).toEqual([[leave]])
  })
})

function noticeBot(input: {
  setPurchaseParticipation: NonNullable<FinanceCommandService['setPurchaseParticipation']>
}) {
  const bot = createTelegramBot('000000:test-token')
  setBotInfo(bot)
  const calls: Array<{ method: string; payload: unknown }> = []
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload })
    return { ok: true, result: true } as never
  })
  const repository = {
    getPurchaseTopicMessage: async () => ({
      purchaseMessageId: PURCHASE_ID,
      householdId: 'household-1',
      telegramChatId: '-100123',
      telegramThreadId: '777',
      telegramMessageId: '9001',
      status: 'sent',
      lastError: null
    })
  } as unknown as FinanceRepository
  createPurchaseTopicNoticeService({
    bot,
    householdConfigurationRepository: householdRepository(),
    financeRepositoryForHousehold: () => repository,
    financeServiceForHousehold: () =>
      ({ setPurchaseParticipation: input.setPurchaseParticipation }) as never
  })
  return { bot, calls }
}

describe('createPurchaseTopicNoticeService', () => {
  test('the presser leaves the split, and the same card is redrawn', async () => {
    const requests: unknown[] = []
    const { bot, calls } = noticeBot({
      setPurchaseParticipation: async (request) => {
        requests.push(request)
        return {
          status: 'updated',
          purchase: purchase({
            participants: [
              { id: 'participant-1', memberId: 'member-1', included: true, shareAmountMinor: null },
              { id: 'participant-2', memberId: 'member-2', included: false, shareAmountMinor: null }
            ]
          })
        }
      }
    })

    await bot.handleUpdate(callbackUpdate(leave.callback_data) as never)

    expect(requests).toEqual([
      { purchaseId: PURCHASE_ID, actorTelegramUserId: '1002', included: false }
    ])
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: { text: 'Готово, вы не в доле' }
    })
    expect(calls[1]).toMatchObject({
      method: 'editMessageText',
      payload: {
        chat_id: -100123,
        message_id: 9001,
        parse_mode: 'HTML',
        text: expect.stringContaining('\n\nСтас 0 ₾\nНе в доле: Дима')
      }
    })
    expect(JSON.stringify(calls[1]?.payload)).toContain('↩️ Я участвую')
  })

  test('pressing again changes nothing and redraws nothing', async () => {
    const { bot, calls } = noticeBot({
      setPurchaseParticipation: async () => ({ status: 'unchanged', purchase: purchase() })
    })

    await bot.handleUpdate(callbackUpdate(join.callback_data) as never)

    expect(calls).toEqual([
      {
        method: 'answerCallbackQuery',
        payload: expect.objectContaining({ text: 'Вы и так в доле' })
      }
    ])
  })

  test('refusals are explained without editing the card', async () => {
    for (const [status, text] of [
      ['forbidden', 'Менять это могут только участники дома'],
      ['at_least_one_required', 'Кто-то должен остаться в доле'],
      ['not_participant', 'Вас нет в этой покупке. Добавить может админ в приложении.']
    ] as const) {
      const { bot, calls } = noticeBot({ setPurchaseParticipation: async () => ({ status }) })

      await bot.handleUpdate(callbackUpdate(leave.callback_data) as never)

      expect(calls).toEqual([
        {
          method: 'answerCallbackQuery',
          payload: expect.objectContaining({ text, show_alert: true })
        }
      ])
    }
  })

  test('a button from an older card says where to change it now', async () => {
    const { bot, calls } = noticeBot({
      setPurchaseParticipation: async () => {
        throw new Error('must not be called')
      }
    })

    await bot.handleUpdate(callbackUpdate('purchase_saved:part:participant-2') as never)

    expect(calls).toEqual([
      {
        method: 'answerCallbackQuery',
        payload: expect.objectContaining({
          text: 'Эта кнопка устарела. Участников покупки меняет админ в приложении.',
          show_alert: true
        })
      }
    ])
  })
})

test('a card already showing the same thing counts as redrawn', async () => {
  const bot = createTelegramBot('000000:test-token')
  setBotInfo(bot)
  bot.api.config.use(async (_prev, method) => {
    if (method === 'editMessageText')
      throw new Error(
        "Call to 'editMessageText' failed! (400: Bad Request: message is not modified: specified new message content and reply markup are exactly the same)"
      )
    return { ok: true, result: true } as never
  })
  const upserts: Array<{ status: string }> = []
  const repository = {
    getParsedPurchase: async () => purchase(),
    upsertPurchaseTopicMessage: async (row: { status: string }) => {
      upserts.push(row)
    }
  } as unknown as FinanceRepository
  const service = createPurchaseTopicNoticeService({
    bot,
    householdConfigurationRepository: householdRepository(),
    financeRepositoryForHousehold: () => repository,
    financeServiceForHousehold: () => ({}) as never
  })

  await expect(
    service.replaceExistingPurchaseMessage({
      householdId: 'household-1',
      purchaseId: PURCHASE_ID,
      telegramChatId: '-100123',
      telegramThreadId: '777',
      telegramMessageId: '9001'
    })
  ).resolves.toBe(true)
  expect(upserts.map((row) => row.status)).toEqual(['sent'])
})

test('uneven purchase card balances do not depend on database participant row order', () => {
  for (const order of [
    ['member-1', 'member-2', 'member-3'],
    ['member-2', 'member-1', 'member-3'],
    ['member-3', 'member-2', 'member-1']
  ]) {
    const rendered = renderPurchaseTopicNotice({
      locale: 'en',
      purchase: purchase({
        amountMinor: 1000n,
        currency: 'USD',
        participants: order.map((memberId) => ({
          memberId,
          included: true,
          shareAmountMinor: null
        }))
      }),
      members
    })
    // Lines follow the row order; the amounts must not.
    const [payerLine, othersLine] = rendered.text.split('\n\n')[1]!.split('\n')
    expect(payerLine).toBe('Стас +$6.66')
    expect(othersLine).toMatch(/^(Дима, Алиса|Алиса, Дима) — −\$3\.33 each$/)
  }
})

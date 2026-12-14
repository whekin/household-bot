import { describe, expect, test } from 'bun:test'

import type { PurchaseReviewSummary } from '@household/application'
import { Temporal } from '@household/domain'
import type { HouseholdMemberRecord, PurchaseReviewBillRow } from '@household/ports'
import { GrammyError } from 'grammy'

import { createPurchaseReviewNotifier } from './purchase-review-notifier'

const HOUSEHOLD = 'house-1'
const PERIOD = '2026-12'

const telegramError = (code: number, description: string) =>
  new GrammyError(
    `Call failed (${code}: ${description})`,
    { ok: false, error_code: code, description },
    'sendMessage',
    {}
  )

function member(id: string, name: string, extra: Partial<HouseholdMemberRecord> = {}) {
  return {
    id,
    householdId: HOUSEHOLD,
    telegramUserId: `tg-${id}`,
    displayName: name,
    status: 'active',
    preferredLocale: null,
    householdDefaultLocale: 'ru',
    isAdmin: false,
    ...extra
  } as HouseholdMemberRecord
}

type Progress = { toReview?: number; signOffOwed?: boolean; objections?: number }

/** The stored state survives `restart()`; the notifier's memory does not. */
function harness(at = '2026-12-01T12:00:00Z') {
  const state = {
    now: at,
    members: [member('sasha', 'Саша', { isAdmin: true }), member('andrey', 'Андрей <b>')],
    progress: { sasha: {}, andrey: { toReview: 3 } } as Record<string, Progress>,
    waiting: true,
    broken: false,
    overviews: 0,
    editAttempts: 0,
    closed: true,
    bill: {
      billingPeriod: PERIOD,
      status: 'pending',
      releasedAt: null,
      publishPending: false,
      card: null
    } as PurchaseReviewBillRow,
    sent: [] as { chatId: string; text: string; button: string | undefined; silent: boolean }[],
    edits: [] as { messageId: string; text: string }[],
    deleted: [] as string[],
    failSend: null as ((chatId: string) => Error | null) | null,
    failEdit: null as Error | null,
    failSetCard: false
  }
  const claims = new Set<string>()
  let nextId = 1

  const summaryFor = (memberId: string): PurchaseReviewSummary => {
    const own = state.progress[memberId] ?? {}
    return {
      billingPeriod: PERIOD,
      kind: 'utilities',
      closedForPurchases: state.closed,
      closesOn: '2026-12-01',
      purchaseCount: 3,
      toReview: own.toReview ?? 0,
      shareRose: 0,
      signedOff: false,
      canSignOff: own.signOffOwed ?? false,
      myObjections: own.objections ?? 0,
      objectionsToMine: 0,
      members: state.members.map(({ id }) => ({
        memberId: id,
        toReview: state.progress[id]?.toReview ?? 0,
        signOffOwed: state.progress[id]?.signOffOwed ?? false,
        objections: state.progress[id]?.objections ?? 0
      })),
      broken: state.broken ? { title: 'Мыло <3', canFix: memberId === 'sasha' } : null
    }
  }

  const build = () =>
    createPurchaseReviewNotifier({
      householdConfigurationRepository: {
        listHouseholdTargets: async () => [
          {
            householdId: HOUSEHOLD,
            householdName: 'Дом',
            telegramChatId: '-100',
            locale: 'ru',
            timezone: 'Asia/Tbilisi'
          } as never
        ],
        getHouseholdTopicBinding: async () => ({ telegramThreadId: '7' }) as never,
        listHouseholdMembers: async () => state.members
      },
      financeServiceForHousehold: () => ({
        purchaseReviews: {
          overview: async (id) => {
            state.overviews++
            return state.waiting ? [summaryFor(id)] : []
          },
          view: async () =>
            ({
              status: 'pending',
              items: [
                {
                  purchaseId: 'p1',
                  coreVersion: 1,
                  description: 'Вино <красное>',
                  payerMemberId: 'sasha',
                  objections: [{ memberId: 'andrey', note: 'Меня не было' }]
                }
              ]
            }) as never
        }
      }),
      reviewsForHousehold: () => ({
        getBill: async () => state.bill,
        listBillsWithCard: async () => (state.bill.card ? [state.bill] : []),
        setCard: async ({ card }) => {
          if (state.failSetCard) throw new Error('database is away')
          state.bill = { ...state.bill, card }
        }
      }),
      processedBotMessageRepository: {
        // A failed send rolls its claim back, like the transaction does.
        async deliverOnce({ sourceMessageKey }, send) {
          if (claims.has(sourceMessageKey)) return { sent: false }
          const result = await send()
          claims.add(sourceMessageKey)
          return { sent: true, result }
        }
      },
      transport: {
        async sendMessage(input) {
          const failure = state.failSend?.(input.chatId)
          if (failure) throw failure
          const button = input.replyMarkup?.inline_keyboard[0]?.[0]
          state.sent.push({
            chatId: input.chatId,
            text: input.text,
            button: button && 'url' in button ? button.url : undefined,
            silent: input.silent ?? false
          })
          return { telegramMessageId: String(nextId++) }
        },
        async editMessage(input) {
          state.editAttempts++
          if (state.failEdit) throw state.failEdit
          state.edits.push({ messageId: input.messageId, text: input.text })
        },
        async deleteMessage({ messageId }) {
          state.deleted.push(messageId)
        }
      },
      botUsername: 'kojori_bot',
      now: () => Temporal.Instant.from(state.now)
    })

  let notifier = build()
  return {
    state,
    tick: () => notifier.tick(),
    sync: () => notifier.sync(HOUSEHOLD),
    objected: () =>
      notifier.objected({
        householdId: HOUSEHOLD,
        billingPeriod: PERIOD,
        purchaseId: 'p1',
        memberId: 'andrey'
      }),
    restart: () => {
      notifier = build()
    },
    group: () => state.sent.filter((message) => message.chatId === '-100'),
    direct: (id: string) => state.sent.filter((message) => message.chatId === `tg-${id}`)
  }
}

describe('the review card', () => {
  test('is posted once and says who is done, without sums or reasons', async () => {
    const h = harness()
    await h.tick()
    await h.tick()
    h.restart()
    await h.tick()
    expect(h.group()).toEqual([
      {
        chatId: '-100',
        text: [
          '🛒 <b>Проверка покупок · счёт за декабрь</b>',
          'Счёт придёт, когда все согласуют покупки.',
          '',
          '✅ Саша',
          '⏳ Андрей &lt;b&gt;',
          '',
          'Проверили 1 из 2'
        ].join('\n'),
        button: 'https://t.me/kojori_bot/app?startapp=review_2026-12',
        silent: false
      }
    ])
    expect(h.state.bill.card).toEqual({ chatId: '-100', threadId: '7', messageId: '1' })
  })

  test('is redrawn in place, only when it has news', async () => {
    const h = harness()
    await h.tick()
    h.state.progress.andrey = { objections: 1 }
    await h.sync()
    await h.sync()
    expect(h.group()).toHaveLength(1)
    expect(h.state.edits).toHaveLength(1)
    expect(h.state.edits[0]!.text).toContain('есть возражение')
    expect(h.state.edits[0]!.text).not.toContain('Вино')
  })

  test('keeps trying after a Telegram failure and accepts "not modified"', async () => {
    const h = harness()
    await h.tick()
    h.state.progress.andrey = {}
    h.state.failEdit = new Error('Bad Gateway')
    await h.tick()
    h.state.failEdit = null
    await h.tick()
    expect(h.state.edits).toHaveLength(1)
    h.restart()
    h.state.failEdit = new Error('Bad Request: message is not modified')
    await h.tick()
    expect(h.group()).toHaveLength(1)
  })

  test('comes back once when someone deletes it', async () => {
    const h = harness()
    await h.tick()
    h.state.progress.andrey = { objections: 1 }
    h.state.failEdit = new Error('Bad Request: message to edit not found')
    await h.tick()
    h.state.failEdit = null
    await h.tick()
    expect(h.group()).toHaveLength(2)
    expect(h.state.bill.card?.messageId).toBe('2')
  })

  test('deleted at night, it is asked about once and replaced in the morning', async () => {
    const h = harness()
    await h.tick()
    h.state.now = '2026-12-01T20:00:00Z'
    h.state.progress.andrey = { objections: 1 }
    h.state.failEdit = new Error('Bad Request: message to edit not found')
    await h.tick()
    await h.tick()
    expect(h.state.editAttempts).toBe(1)
    expect(h.group()).toHaveLength(1)
    h.state.now = '2026-12-02T06:00:00Z'
    await h.tick()
    expect(h.group()).toHaveLength(2)
  })

  test('leaves a group that removed the bot alone for a while', async () => {
    const h = harness()
    let attempts = 0
    h.state.failSend = () => {
      attempts++
      return telegramError(403, 'Forbidden: bot was kicked from the supergroup chat')
    }
    await h.tick()
    await h.tick()
    expect(attempts).toBe(1)
    h.state.failSend = null
    h.state.now = '2026-12-01T12:31:00Z'
    await h.tick()
    expect(h.group()).toHaveLength(1)
  })

  test('is taken back when it could not be recorded, and posted again', async () => {
    const h = harness()
    h.state.failSetCard = true
    await h.tick()
    expect(h.state.deleted).toEqual(['1'])
    h.state.failSetCard = false
    await h.tick()
    expect(h.state.bill.card?.messageId).toBe('2')
  })

  test('waits for the morning and for the list to close', async () => {
    const h = harness('2026-12-01T01:00:00Z')
    await h.tick()
    expect(h.state.sent).toEqual([])
    h.state.now = '2026-12-01T06:00:00Z'
    h.state.closed = false
    await h.tick()
    expect(h.state.sent).toEqual([])
    h.state.closed = true
    await h.tick()
    expect(h.group()).toHaveLength(1)
  })

  test('says the review is over, and again when the bill is out, then rests', async () => {
    const h = harness()
    await h.tick()
    h.state.waiting = false
    h.state.bill = { ...h.state.bill, status: 'released', publishPending: true }
    await h.tick()
    expect(h.state.edits.at(-1)!.text).toBe(
      '✅ <b>Покупки в счёте за декабрь проверены</b>\nСчёт придёт сюда, как только будет готов.'
    )
    expect(h.state.bill.card).not.toBeNull()
    h.state.bill = { ...h.state.bill, publishPending: false }
    await h.tick()
    await h.tick()
    expect(h.state.edits).toHaveLength(2)
    expect(h.state.edits.at(-1)!.text).toBe('✅ <b>Покупки в счёте за декабрь проверены</b>')
    expect(h.state.bill.card).toBeNull()
  })

  test('stays as it is while the list cannot be read', async () => {
    const h = harness()
    await h.tick()
    h.state.waiting = false
    await h.tick()
    expect(h.state.edits).toEqual([])
    expect(h.state.bill.card).not.toBeNull()
  })
})

describe('private reminders', () => {
  test('go from the day after, once a day, only to those the bill waits for', async () => {
    const h = harness()
    await h.tick()
    expect(h.direct('andrey')).toEqual([])
    h.state.now = '2026-12-02T08:00:00Z'
    await h.tick()
    h.restart()
    await h.tick()
    expect(h.direct('andrey').map((message) => message.text)).toEqual([
      '🛒 Счёт за декабрь ждёт вас: осталось проверить 3 покупки.'
    ])
    expect(h.direct('sasha')).toEqual([])

    h.state.now = '2026-12-03T08:00:00Z'
    h.state.progress.andrey = { signOffOwed: true }
    await h.tick()
    expect(h.direct('andrey').at(-1)!.text).toContain('осталось согласовать итог')
  })

  test('thin out after three days and keep quiet at night', async () => {
    const h = harness()
    for (let day = 2; day <= 12; day++) {
      h.state.now = `2026-12-${String(day).padStart(2, '0')}T08:00:00Z`
      await h.tick()
      h.state.now = `2026-12-${String(day).padStart(2, '0')}T20:00:00Z`
      await h.tick()
    }
    // Days 1, 2, 3, 6 and 9 after the close.
    expect(h.direct('andrey')).toHaveLength(5)
  })

  test('one refused by Telegram is tried again; one who blocked the bot is mentioned once', async () => {
    const h = harness('2026-12-02T08:00:00Z')
    h.state.failSend = (chatId) =>
      chatId === 'tg-andrey' ? telegramError(429, 'Too Many Requests') : null
    await h.tick()
    h.state.failSend = null
    await h.tick()
    expect(h.direct('andrey')).toHaveLength(1)

    h.state.failSend = (chatId) =>
      chatId === 'tg-andrey' ? telegramError(403, 'Forbidden: bot was blocked by the user') : null
    for (const day of ['03', '04']) {
      h.state.now = `2026-12-${day}T08:00:00Z`
      await h.tick()
    }
    const mentions = h.group().filter((message) => message.text.includes('tg://user'))
    expect(mentions).toHaveLength(1)
    expect(mentions[0]!.text).toContain('>Андрей &lt;b&gt;</a>, счёт за декабрь ждёт')
  })

  test('admins hear once, on the third day, that they can stop waiting', async () => {
    const h = harness()
    for (const day of ['02', '03', '04', '05', '07']) {
      h.state.now = `2026-12-${day}T08:00:00Z`
      await h.tick()
    }
    expect(h.direct('sasha')).toHaveLength(1)
    expect(h.direct('sasha')[0]!.text).toContain('Не готово: Андрей &lt;b&gt;')
    expect(h.direct('sasha')[0]!.text).toContain('Не ждать остальных')
  })
})

test('a purchase that does not add up is said in the group and asked of who can fix it', async () => {
  const h = harness('2026-12-04T08:00:00Z')
  h.state.broken = true
  await h.tick()
  expect(h.group().map((message) => message.text)).toEqual([
    '🛒 <b>Проверка покупок · счёт за декабрь</b>\nВ одной из покупок не сходятся доли. Счёт подождёт, пока её не исправит админ или тот, кто платил.'
  ])
  expect(h.direct('andrey')).toEqual([])
  // One message: "do not wait for the rest" cannot help here.
  expect(h.direct('sasha').map((message) => message.text)).toEqual([
    '🛒 В покупке «Мыло &lt;3» не сходятся доли, поэтому счёт за декабрь ждёт. Исправьте её, и проверка откроется.'
  ])
})

test('a reminder already sent today does not read the bill again', async () => {
  const h = harness('2026-12-02T08:00:00Z')
  await h.tick()
  const before = h.state.overviews
  await h.tick()
  expect(h.state.overviews - before).toBe(1)
  expect(h.direct('andrey')).toHaveLength(1)
})

test('an objection reaches the payer in private, once, with its note escaped', async () => {
  const h = harness('2026-12-01T20:00:00Z')
  await h.objected()
  await h.objected()
  expect(h.direct('sasha')).toEqual([
    {
      chatId: 'tg-sasha',
      text: '💬 Андрей &lt;b&gt;: возражение к вашей покупке «Вино &lt;красное&gt;».\n<blockquote>Меня не было</blockquote>\nПоправьте покупку или договоритесь: счёт подождёт.',
      button: 'https://t.me/kojori_bot/app?startapp=review_2026-12',
      silent: true
    }
  ])
  expect(h.group()).toEqual([])
})

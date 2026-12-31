import { describe, expect, test } from 'bun:test'
import { Temporal } from '@household/domain'
import type { HouseholdMemberRecord, HouseholdTarget } from '@household/ports'
import { Bot, GrammyError, HttpError } from 'grammy'
import type { Update } from 'grammy/types'

import { wrappedCopy } from './i18n/wrapped'
import {
  buildWrappedGreeting,
  createWrappedService,
  withWrapped,
  registerWrappedPredictions
} from './wrapped'
import { sampleFacts } from './wrapped.test-fixture'

const START = Temporal.Instant.from('2026-12-31T18:00:00+04:00')
const MIDNIGHT = Temporal.Instant.from('2027-01-01T00:00:00+04:00')
const target: HouseholdTarget = {
  householdId: 'house',
  householdName: 'Дом',
  telegramChatId: '-100',
  locale: 'ru',
  timezone: 'Asia/Tbilisi',
  rentDueDay: 20,
  rentWarningDay: 17,
  utilitiesDueDay: 4,
  utilitiesReminderDay: 3
}
const telegramError = (code: number) =>
  new GrammyError('failed', { ok: false, error_code: code, description: 'no' }, 'send', {})
const timeout = () => new HttpError('timed out', new Error('timeout'))

/** Claims outlive a service, as rows outlive a restart. */
function world() {
  const claims = new Map<string, 'blocked' | 'confirmed' | number>()
  const state = {
    at: START,
    reads: 0,
    years: [] as number[],
    sent: [] as string[],
    claims,
    fail: {} as Partial<Record<'album' | 'greeting' | 'facts' | 'render', () => Error>>,
    onClaim: (_part: string) => {},
    onSend: async (_part: string) => {},
    onRender: () => {}
  }
  const send = async (part: 'album' | 'greeting') => {
    state.sent.push(part)
    await state.onSend(part)
    const error = state.fail[part]?.()
    if (error) throw error
  }
  const start = (albumAt = START) =>
    createWrappedService({
      albumAt,
      greetingAt: MIDNIGHT,
      quoteApprovals: [],
      householdConfigurationRepository: { listHouseholdTargets: async () => [target] },
      repository: {
        async claimDelivery({ part, year }) {
          state.years.push(year)
          const value = claims.get(part)
          if (value === 'confirmed') return 'confirmed'
          if (value === 'blocked' || (value && value > state.at.epochMilliseconds)) return 'blocked'
          claims.set(part, 'blocked')
          state.onClaim(part)
          return 'claimed'
        },
        async finishDelivery({ part }, result) {
          claims.set(part, result === 'confirmed' ? result : state.at.epochMilliseconds + 300_000)
        },
        async loadFacts(input) {
          state.reads++
          expect(input).toMatchObject({ householdId: 'house', year: 2026 })
          if (state.fail.facts) throw state.fail.facts()
          return sampleFacts()
        }
      },
      async renderCards() {
        state.onRender()
        if (state.fail.render) throw state.fail.render()
        return [{ name: '1', png: new Uint8Array() }]
      },
      transport: { sendAlbum: () => send('album'), sendGreeting: () => send('greeting') },
      now: () => state.at
    })
  const after = (minutes: number) => {
    state.at = START.add({ minutes })
  }
  return { state, start, after }
}

describe('sending', () => {
  test('separate boundaries, concurrent processes and restarts keep one reporting year', async () => {
    const { state, start } = world()
    const service = start()
    const poll = () => Promise.all([service.tick(), service.tick(), start().tick()])
    state.at = START.subtract({ milliseconds: 1 })
    await poll()
    expect(state.reads).toBe(0)
    state.at = START
    await poll()
    state.at = MIDNIGHT.subtract({ milliseconds: 1 })
    await poll()
    expect(state.sent).toEqual(['album'])
    const reads = state.reads
    state.at = MIDNIGHT
    await poll()
    await poll()
    expect(state.sent).toEqual(['album', 'greeting'])
    expect(state.reads).toBe(reads)
    expect(new Set(state.years)).toEqual(new Set([2026]))
  })

  test('wakes at midnight without waiting for the next scheduler poll', async () => {
    const { state, start } = world()
    state.at = MIDNIGHT.subtract({ milliseconds: 1 })
    const service = start()
    const greeted = Promise.withResolvers<void>()
    const stop = service.scheduleStarts(async () => {
      await service.tick()
      if (state.sent.includes('greeting')) greeted.resolve()
    })
    try {
      state.at = MIDNIGHT
      await greeted.promise
      expect(state.reads).toBe(0)
      expect(state.sent).toEqual(['greeting'])
    } finally {
      stop()
    }
  })

  test('a restart after midnight only greets, until 06:00 exclusive', async () => {
    for (const minutes of [361, 719, 720, 721]) {
      const { state, start, after } = world()
      after(minutes)
      const service = start()
      const attempted = Promise.withResolvers<void>()
      const stop = service.scheduleStarts(async () => {
        await service.tick()
        attempted.resolve()
      })
      if (minutes < 720) await attempted.promise
      stop()
      await start().tick()
      expect(state.reads).toBe(0)
      expect(state.sent).toEqual(minutes < 720 ? ['greeting'] : [])
    }
  })

  test('late cards follow the greeting once, waking on their own and closing on time', async () => {
    const lateAlbum = Temporal.Instant.from('2027-01-01T13:00:00+04:00')
    const { state, start } = world()
    state.at = MIDNIGHT
    await start(lateAlbum).tick()
    for (const at of [MIDNIGHT.add({ hours: 6 }), lateAlbum.subtract({ milliseconds: 1 })]) {
      state.at = at
      await start(lateAlbum).tick()
    }
    expect(state.sent).toEqual(['greeting'])

    const service = start(lateAlbum)
    const posted = Promise.withResolvers<void>()
    const stop = service.scheduleStarts(async () => {
      await service.tick()
      if (state.sent.includes('album')) posted.resolve()
    })
    try {
      state.at = lateAlbum
      await posted.promise
    } finally {
      stop()
    }
    await Promise.all([start(lateAlbum).tick(), start(lateAlbum).tick()])
    expect(state.sent).toEqual(['greeting', 'album'])
    expect(new Set(state.years)).toEqual(new Set([2026]))

    const missed = world()
    missed.state.at = lateAlbum.add({ hours: 6 })
    await missed.start(lateAlbum).tick()
    expect(missed.state.sent).toEqual([])
  })

  test('a pending album blocks neither reminders nor the midnight greeting', async () => {
    const { state, start } = world()
    const service = start()
    const gate = Promise.withResolvers<void>()
    const began = Promise.withResolvers<void>()
    const greeted = Promise.withResolvers<void>()
    state.onSend = async (part) => {
      if (part === 'album') {
        began.resolve()
        await gate.promise
      } else greeted.resolve()
    }
    let jobs = 0
    const tick = withWrapped(async () => {
      jobs++
    }, service.tick)
    try {
      await tick()
      await began.promise
      await tick()
      expect(state.reads).toBe(1)
      state.at = MIDNIGHT
      await tick()
      await greeted.promise
      expect(jobs).toBe(3)
      expect(state.sent).toEqual(['album', 'greeting'])
    } finally {
      gate.resolve()
    }
  })

  test.each(['album', 'greeting'])('checks the deadline after claiming %s', async (part) => {
    const { state, start, after } = world()
    const offset = part === 'album' ? 0 : 360
    after(offset)
    state.onClaim = () => after(offset + 360)
    await start().tick()
    expect(state.sent).toEqual([])
    expect(state.claims.has(part)).toBe(true)
  })

  test.each(['album', 'greeting'] as const)(
    'waits five minutes from refusal of %s across processes',
    async (part) => {
      const { state, start, after } = world()
      const offset = part === 'album' ? 0 : 360
      after(offset)
      state.fail[part] = () => {
        after(offset + 2)
        return telegramError(429)
      }
      await start().tick()
      delete state.fail[part]
      after(offset + 6)
      await Promise.all([start().tick(), start().tick()])
      expect(state.sent.filter((x) => x === part)).toHaveLength(1)
      after(offset + 7)
      await Promise.all([start().tick(), start().tick()])
      expect(state.sent.filter((x) => x === part)).toHaveLength(2)
      expect(state.sent.at(-1)).toBe(part)
    }
  )

  test('nothing goes out when drawing runs past the window', async () => {
    const { state, start, after } = world()
    after(6 * 60 - 1)
    state.onRender = () => after(6 * 60)
    await start().tick()
    expect(state.sent).toEqual([])
    expect(state.claims.size).toBe(0)
  })

  test('a rejected album is retried without sending an early greeting', async () => {
    const { state, start, after } = world()
    const service = start()
    state.fail.album = () => telegramError(429)
    await service.tick()
    after(1)
    await service.tick()
    expect(state.sent).toEqual(['album'])

    delete state.fail.album
    after(5)
    await service.tick()
    expect(state.sent).toEqual(['album', 'album'])
  })

  test.each([
    ['a timeout', timeout],
    ['a server error', () => telegramError(502)]
  ])('after %s the album is never sent again, and the greeting follows', async (_, error) => {
    const { state, start, after } = world()
    state.fail.album = error
    await start().tick()
    after(359)
    await start().tick()
    expect(state.sent).toEqual(['album'])
    after(360)
    await start().tick()
    expect(state.sent).toEqual(['album', 'greeting'])
  })

  test('a late album refusal cannot retry after midnight, even if the greeting is refused', async () => {
    const { state, start, after } = world()
    after(359)
    state.fail.album = state.fail.greeting = () => telegramError(429)
    await start().tick()
    after(360)
    await start().tick()
    delete state.fail.album
    delete state.fail.greeting
    after(364)
    await start().tick()
    after(365)
    await start().tick()
    expect(state.sent).toEqual(['album', 'greeting', 'greeting'])
    expect(state.reads).toBe(1)
  })

  test.each(['facts', 'render'] as const)(
    'without %s the greeting goes alone at midnight',
    async (part) => {
      const { state, start, after } = world()
      const service = start()
      after(359)
      state.fail[part] = () => new Error('broken')
      await service.tick()
      expect(state.sent).toEqual([])
      after(360)
      await service.tick()
      delete state.fail[part]
      after(365)
      await Promise.all([service.tick(), start().tick(), start().tick()])
      expect(state.sent).toEqual(['greeting'])
    }
  )
})

describe('greeting', () => {
  test('leaves the statistics on the cards', () => {
    for (const locale of ['ru', 'en'] as const) {
      const { text } = buildWrappedGreeting(locale)
      expect(text).not.toMatch(/покуп|purchase|коммит|commit|\d/i)
      expect(text).toContain(locale === 'ru' ? 'Спасибо' : 'Thanks')
    }
  })
})

describe('predictions', () => {
  test('fit an alert, and are the same in number in both languages', () => {
    const { ru, en } = wrappedCopy
    // A new catalog needs its own button version. Old slots must keep their texts.
    expect(Bun.hash(JSON.stringify([ru.predictionsV1, en.predictionsV1]))).toBe(835835232850816823n)
    expect(ru.predictionsV1.length).toBeGreaterThanOrEqual(16)
    expect(en.predictionsV1).toHaveLength(ru.predictionsV1.length)
    for (const { predictionsV1: predictions } of [ru, en]) {
      expect(new Set(predictions).size).toBe(predictions.length)
      for (const text of predictions) expect(text.length).toBeLessThanOrEqual(200)
    }
  })

  const member = (id: string, telegramUserId: number, status: HouseholdMemberRecord['status']) => ({
    id,
    householdId: 'house',
    telegramUserId: String(telegramUserId),
    displayName: id,
    status,
    preferredLocale: null,
    householdDefaultLocale: 'ru' as const,
    rentShareWeight: 1,
    isAdmin: false
  })

  async function press(fromId: number, broken = false, year = 2026) {
    const bot = new Bot('1:test', {
      botInfo: {
        id: 1,
        is_bot: true,
        first_name: 'bot',
        username: 'test_bot',
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        allows_users_to_create_topics: false
      }
    })
    const answers: unknown[] = []
    bot.api.config.use(async (_prev, method, payload) => {
      expect(String(method)).toBe('answerCallbackQuery')
      answers.push(payload)
      return { ok: true, result: true } as never
    })
    registerWrappedPredictions({
      bot,
      repository: {
        async assignPrediction(input) {
          expect(input.year).toBe(year)
          const { memberId } = input
          return memberId === 'a' ? 0 : 1
        }
      },
      householdConfigurationRepository: {
        async getTelegramHouseholdChat() {
          if (broken) throw new Error('down')
          return {
            householdId: 'house',
            householdName: 'Дом',
            telegramChatId: '-100',
            telegramChatType: 'supergroup',
            title: null,
            defaultLocale: 'ru'
          }
        },
        listHouseholdMembers: async () => [
          member('a', 11, 'active'),
          member('b', 12, 'away'),
          member('c', 13, 'left')
        ]
      }
    })
    await bot.handleUpdate({
      update_id: 1,
      callback_query: {
        id: '1',
        from: { id: fromId, is_bot: false, first_name: 'x' },
        chat_instance: '1',
        data: `wrapped:prediction:v1:${year}`,
        message: { message_id: 5, date: 0, chat: { id: -100, type: 'supergroup', title: 'x' } }
      }
    } as Update)
    return answers[0] as { text: string; show_alert?: boolean }
  }

  test('the button shows a member their own, every time the same', async () => {
    expect(buildWrappedGreeting('ru').replyMarkup.inline_keyboard[0]![0]).toMatchObject({
      callback_data: 'wrapped:prediction:v1:2026'
    })
    const first = await press(11)
    expect(await press(11, false, 2025)).toEqual(first)
    expect(first.show_alert).toBe(true)
    expect(wrappedCopy.ru.predictionsV1).toContain(first.text)
    expect(await press(11)).toEqual(first)
    const other = await press(12)
    expect(other.show_alert).toBe(true)
    expect(other.text).not.toBe(first.text)
  })

  test('others get a short toast, and a failure says so', async () => {
    for (const stranger of [13, 99]) {
      expect(await press(stranger)).toEqual({
        callback_query_id: '1',
        text: wrappedCopy.ru.toastMembersOnly
      } as never)
    }
    expect((await press(11, true)).text).toBe(wrappedCopy.ru.toastFailed)
  })
})

import { describe, expect, test } from 'bun:test'

import { memoryChoreRepository } from '@household/application/testing/chores'
import { Temporal } from '@household/domain'
import type { HouseholdChore } from '@household/ports'
import { GrammyError } from 'grammy'

import { createTelegramBot } from './bot'
import { createChoreRuntime, type ChoreTransport } from './chores'

const HOUSE = 'house-1'
const CHAT = '-10012345'
const SPONGE = '11111111-1111-4111-8111-111111111111'

const sponge: HouseholdChore = {
  id: SPONGE,
  householdId: HOUSE,
  title: 'Поменять <губку>',
  intervalDays: 14,
  dueDate: '2026-12-08',
  deadline: null,
  version: 3,
  lastDoneAt: '2026-11-24T08:00:00Z',
  lastDoneByMemberId: 'm-1',
  lastDoneByName: 'Алиса',
  taken: null,
  nudged: { open: false, taker: false },
  posted: null
}

const households = {
  async listHouseholdTargets() {
    return [
      {
        householdId: HOUSE,
        householdName: 'Kojori',
        telegramChatId: CHAT,
        locale: 'ru' as const,
        timezone: 'Asia/Tbilisi',
        rentDueDay: 20,
        rentWarningDay: 17,
        utilitiesDueDay: 4,
        utilitiesReminderDay: 3
      }
    ]
  },
  async getHouseholdTopicBinding(householdId: string, role: string) {
    return role === 'chores'
      ? { householdId, role: 'chores' as const, telegramThreadId: '7', topicName: 'Дела по дому' }
      : null
  },
  async getTelegramHouseholdChat(chatId: string) {
    return chatId === CHAT
      ? {
          householdId: HOUSE,
          householdName: 'Kojori',
          telegramChatId: CHAT,
          telegramChatType: 'supergroup',
          title: 'Kojori',
          defaultLocale: 'ru' as const
        }
      : null
  },
  async getHouseholdMember(_householdId: string, telegramUserId: string) {
    const known: Record<string, { id: string; name: string }> = {
      '10002': { id: 'm-2', name: 'Стас' },
      '10003': { id: 'm-1', name: 'Алиса' }
    }
    const member = known[telegramUserId]
    return member
      ? {
          id: member.id,
          householdId: HOUSE,
          telegramUserId,
          displayName: member.name,
          status: 'active' as const,
          preferredLocale: null,
          householdDefaultLocale: 'ru' as const,
          rentShareWeight: 1,
          isAdmin: false
        }
      : null
  },
  async listHouseholdMembers() {
    return [
      { id: 'm-1', telegramUserId: '10003', displayName: 'Алиса' },
      { id: 'm-2', telegramUserId: '10002', displayName: 'Стас' }
    ] as never
  },
  async getHouseholdBillingSettings() {
    return { timezone: 'Asia/Tbilisi' } as never
  }
}

function setup(options: {
  at: string
  chores?: HouseholdChore[]
  send?: ChoreTransport['send']
  /** Runs before an edit is recorded, so a test can hold an edit back. */
  beforeEdit?: () => Promise<void>
  /** A clock the test can move on; `at` is the start. */
  clock?: { at: string }
  /** Runs right after a sent card is stored, before anything else touches the chore. */
  afterStore?: (runtime: ReturnType<typeof createChoreRuntime>) => Promise<void>
}) {
  const { repository, chores } = memoryChoreRepository(
    options.chores ?? [sponge],
    { 'm-1': 'Алиса', 'm-2': 'Стас' },
    () => options.clock?.at ?? options.at
  )
  const store = repository.setPostedMessage.bind(repository)
  repository.setPostedMessage = async (input) => {
    const stored = await store(input)
    if (stored && options.afterStore) await options.afterStore(runtime)
    return stored
  }
  const sent: Parameters<ChoreTransport['send']>[0][] = []
  const edits: Parameters<ChoreTransport['edit']>[0][] = []
  const cleared: Parameters<ChoreTransport['clearButtons']>[0][] = []
  const removed: Parameters<ChoreTransport['remove']>[0][] = []
  const pinned: Parameters<ChoreTransport['pin']>[0][] = []
  const unpinned: Parameters<ChoreTransport['unpin']>[0][] = []
  const runtime = createChoreRuntime({
    repository,
    households,
    transport: {
      send:
        options.send ??
        (async (input) => {
          sent.push(input)
          return { messageId: String(100 + sent.length) }
        }),
      async edit(input) {
        await options.beforeEdit?.()
        edits.push(input)
      },
      async clearButtons(input) {
        cleared.push(input)
      },
      async remove(input) {
        removed.push(input)
      },
      async pin(input) {
        pinned.push(input)
      },
      async unpin(input) {
        unpinned.push(input)
      }
    },
    now: () => Temporal.Instant.from(options.clock?.at ?? options.at)
  })
  return { runtime, chores, sent, edits, cleared, removed, pinned, unpinned }
}

const DONE_DATA = new RegExp(`^chore:done:${SPONGE}:[0-9a-f]{16}$`)
const TAKE_DATA = new RegExp(`^chore:take:${SPONGE}:[0-9a-f]{16}$`)

function buttonData(input: Parameters<ChoreTransport['send']>[0], action: string): string {
  const button = (input.replyMarkup?.inline_keyboard ?? [])
    .flat()
    .find(
      (entry) => 'callback_data' in entry && entry.callback_data?.startsWith(`chore:${action}:`)
    )
  return button && 'callback_data' in button ? (button.callback_data ?? '') : ''
}

const doneData = (input: Parameters<ChoreTransport['send']>[0]) => buttonData(input, 'done')

function doneUpdate(data: string, fromId = 10002, messageId = 101) {
  return {
    update_id: 1,
    callback_query: {
      id: 'cb-1',
      from: { id: fromId, is_bot: false, first_name: 'Стас' },
      chat_instance: 'i',
      data,
      message: {
        message_id: messageId,
        date: 0,
        chat: { id: Number(CHAT), type: 'supergroup' },
        text: 'chore'
      }
    }
  }
}

function botFor(runtime: ReturnType<typeof setup>['runtime']) {
  const bot = createTelegramBot('000000:test-token')
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'Bot',
    username: 'household_test_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: true,
    allows_users_to_create_topics: false
  }
  const calls: { method: string; payload: unknown }[] = []
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload })
    return { ok: true, result: true } as never
  })
  runtime.register(bot)
  return { bot, calls }
}

describe('chores', () => {
  test('a due chore is posted once, in daytime, to the chores topic', async () => {
    const early = setup({ at: '2026-12-08T05:00:00Z' }) // 09:00 in Tbilisi
    await early.runtime.tick()
    expect(early.sent).toEqual([])

    const { runtime, sent } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    await runtime.tick()
    expect(sent).toEqual([
      {
        chatId: CHAT,
        threadId: '7',
        text: '🔔 Пора: <b>Поменять &lt;губку&gt;</b>\nПрошлый раз — Алиса, 24 ноября',
        replyMarkup: {
          inline_keyboard: [
            [
              { text: 'Беру', callback_data: expect.stringMatching(TAKE_DATA) },
              { text: 'Готово', callback_data: expect.stringMatching(DONE_DATA) }
            ]
          ]
        }
      }
    ])
  })

  test('a chore saved for today goes up at once, pinned, and is unpinned once done', async () => {
    const { runtime, chores, sent, pinned, unpinned } = setup({
      at: '2026-12-11T08:00:00Z',
      chores: []
    })
    const saved = await runtime.app.save(HOUSE, {
      title: 'Купить корм',
      intervalDays: null,
      dueDate: '2026-12-11',
      deadline: '2026-12-12'
    })
    await runtime.idle()
    await runtime.tick()

    expect(sent).toEqual([
      {
        chatId: CHAT,
        threadId: '7',
        text: '🔔 Пора: <b>Купить корм</b> · до 12 декабря',
        replyMarkup: expect.anything()
      }
    ])
    expect(pinned).toEqual([{ chatId: CHAT, messageId: '101' }])

    await runtime.app.done({
      householdId: HOUSE,
      id: saved.id,
      version: chores.get(saved.id)!.version,
      memberId: 'm-2'
    })
    expect(unpinned).toEqual([{ chatId: CHAT, messageId: '101' }])
  })

  test('a chore saved for later, or saved at night, waits for its round', async () => {
    const later = setup({ at: '2026-12-11T08:00:00Z', chores: [] })
    await later.runtime.app.save(HOUSE, { title: 'Губка', intervalDays: 14, dueDate: '2026-12-12' })
    await later.runtime.idle()
    expect(later.sent).toEqual([])

    const night = setup({ at: '2026-12-11T19:00:00Z', chores: [] }) // 23:00 in Tbilisi
    await night.runtime.app.save(HOUSE, { title: 'Губка', intervalDays: 14, dueDate: '2026-12-11' })
    await night.runtime.idle()
    expect(night.sent).toEqual([])
  })

  test('a new deadline redraws the card and is asked about on its last day', async () => {
    const clock = { at: '2026-12-08T08:00:00Z' }
    const once = { ...sponge, intervalDays: null, deadline: '2026-12-10' }
    const { runtime, chores, sent, edits } = setup({ at: clock.at, clock, chores: [once] })
    await runtime.tick()

    await runtime.app.save(HOUSE, {
      id: SPONGE,
      version: chores.get(SPONGE)!.version,
      title: once.title,
      intervalDays: null,
      dueDate: once.dueDate,
      deadline: '2026-12-09'
    })
    expect(edits.at(-1)?.text).toContain('· до 9 декабря')

    clock.at = '2026-12-09T08:00:00Z'
    await runtime.tick()
    await runtime.tick()
    expect(sent.slice(1)).toEqual([
      {
        chatId: CHAT,
        threadId: '7',
        text: '🔔 Сегодня последний день: <b>Поменять &lt;губку&gt;</b>. Кто возьмётся?',
        replyToMessageId: '101'
      }
    ])
  })

  test('a deadline already past is refused, but an unchanged one still saves', async () => {
    const clock = { at: '2026-12-12T08:00:00Z' }
    const once = { ...sponge, intervalDays: null, deadline: '2026-12-10' }
    const { runtime, chores } = setup({ at: clock.at, clock, chores: [once] })
    const edit = (deadline: string | null, title = once.title) =>
      runtime.app.save(HOUSE, {
        id: SPONGE,
        version: chores.get(SPONGE)!.version,
        title,
        intervalDays: null,
        dueDate: once.dueDate,
        deadline
      })

    await expect(edit('2026-12-11')).rejects.toMatchObject({ code: 'invalid' })
    await edit('2026-12-10', 'Поменять губку')
    expect(chores.get(SPONGE)!.title).toBe('Поменять губку')
  })

  test('a deadline on the day the card goes up: no last-day nudge after it', async () => {
    const clock = { at: '2026-12-11T08:00:00Z' }
    const once = { ...sponge, intervalDays: null, dueDate: '2026-12-11', deadline: '2026-12-11' }
    const { runtime, sent } = setup({ at: clock.at, clock, chores: [once] })
    await runtime.tick()
    clock.at = '2026-12-11T12:00:00Z'
    await runtime.tick()
    // The day after the deadline is ordinary lateness, asked about by the usual rule.
    clock.at = '2026-12-12T08:00:00Z'
    await runtime.tick()
    expect(sent).toHaveLength(1)
    clock.at = '2026-12-13T08:00:00Z'
    await runtime.tick()
    expect(sent.slice(1).map((entry) => entry.text)).toEqual([
      '🔔 Всё ещё ждёт: <b>Поменять &lt;губку&gt;</b>. Кто возьмётся?'
    ])
  })

  test('whoever takes it on the last day is not asked about it that day', async () => {
    const clock = { at: '2026-12-08T08:00:00Z' }
    const once = { ...sponge, intervalDays: null, deadline: '2026-12-09' }
    const { runtime, chores, sent } = setup({ at: clock.at, clock, chores: [once] })
    await runtime.tick()
    clock.at = '2026-12-09T08:00:00Z'
    await runtime.app.take({
      householdId: HOUSE,
      id: SPONGE,
      version: chores.get(SPONGE)!.version,
      memberId: 'm-2'
    })
    await runtime.tick()
    clock.at = '2026-12-09T15:00:00Z'
    await runtime.tick()
    expect(sent).toHaveLength(1)
  })

  test('a card finished right after it was stored is never pinned', async () => {
    const { runtime, chores, pinned, unpinned } = setup({
      at: '2026-12-08T08:00:00Z',
      afterStore: async (runtime) => {
        await runtime.app.done({
          householdId: HOUSE,
          id: SPONGE,
          version: chores.get(SPONGE)!.version,
          memberId: 'm-2'
        })
      }
    })
    await runtime.tick()
    expect(unpinned).toEqual([{ chatId: CHAT, messageId: '101' }])
    expect(pinned).toEqual([])
  })

  test("Telegram's note of the bot pinning its own card is deleted, nothing else", async () => {
    const { runtime, removed } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const { bot } = botFor(runtime)
    const note = (fromId: number, isBot: boolean, pinnedId: number) => ({
      update_id: 2,
      message: {
        message_id: 102,
        date: 0,
        chat: { id: Number(CHAT), type: 'supergroup' },
        from: { id: fromId, is_bot: isBot, first_name: 'x' },
        pinned_message: {
          message_id: pinnedId,
          date: 0,
          chat: { id: Number(CHAT), type: 'supergroup' },
          text: 'card'
        }
      }
    })

    await bot.handleUpdate(note(10002, false, 101) as never)
    await bot.handleUpdate(note(1, true, 55) as never)
    expect(removed).toEqual([])

    await bot.handleUpdate(note(1, true, 101) as never)
    expect(removed).toEqual([{ chatId: CHAT, messageId: '102' }])
  })

  test('a send Telegram refused is tried again later; a lost one is not', async () => {
    const refused = setup({
      at: '2026-12-08T08:00:00Z',
      send: async () => {
        throw new GrammyError(
          'Bad Request',
          { ok: false, error_code: 400, description: 'x' },
          'sendMessage',
          {}
        )
      }
    })
    await refused.runtime.tick()
    expect(refused.chores.get(SPONGE)?.posted).toBeNull()

    const lost = setup({
      at: '2026-12-08T08:00:00Z',
      send: async () => {
        throw new Error('socket hang up')
      }
    })
    await lost.runtime.tick()
    expect(lost.chores.get(SPONGE)?.posted).toMatchObject({
      dueDate: '2026-12-08',
      chatId: CHAT,
      messageId: null
    })
  })

  test('«Готово» records who did it and turns the message into the done line', async () => {
    const { runtime, chores, sent, edits } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const { bot, calls } = botFor(runtime)

    await bot.handleUpdate(doneUpdate(doneData(sent[0]!)) as never)

    expect(sent).toHaveLength(1)
    expect(chores.get(SPONGE)?.dueDate).toBe('2026-12-22')
    expect(edits).toEqual([
      {
        chatId: CHAT,
        messageId: '101',
        text: '✅ <b>Поменять &lt;губку&gt;</b> — Стас\nСледующий раз — 22 декабря'
      }
    ])
    expect(calls).toEqual([
      {
        method: 'answerCallbackQuery',
        payload: { callback_query_id: 'cb-1', text: 'Записано. Следующий раз — 22 декабря' }
      }
    ])
  })

  test('«Беру» puts the chore on a member; only they give it back', async () => {
    const { runtime, chores, sent, edits } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const { bot, calls } = botFor(runtime)
    const take = buttonData(sent[0]!, 'take')
    const back = take.replace('chore:take:', 'chore:back:')

    await bot.handleUpdate(doneUpdate(take) as never)
    expect(chores.get(SPONGE)?.taken).toMatchObject({ memberId: 'm-2', name: 'Стас' })
    expect(edits.at(-1)).toEqual({
      chatId: CHAT,
      messageId: '101',
      text: '🧽 <b>Поменять &lt;губку&gt;</b>\nВзято: Стас · с 8 декабря',
      replyMarkup: {
        inline_keyboard: [
          [
            { text: 'Готово', callback_data: take.replace('chore:take:', 'chore:done:') },
            { text: 'Вернуть', callback_data: back }
          ]
        ]
      }
    })

    // Someone else can neither take it nor give it back.
    await bot.handleUpdate(doneUpdate(take, 10003) as never)
    await bot.handleUpdate(doneUpdate(back, 10003) as never)
    expect(chores.get(SPONGE)?.taken?.memberId).toBe('m-2')

    await bot.handleUpdate(doneUpdate(back) as never)
    expect(chores.get(SPONGE)?.taken).toBeNull()
    expect(edits.at(-1)?.text).toBe(
      '🔔 Пора: <b>Поменять &lt;губку&gt;</b>\nПрошлый раз — Алиса, 24 ноября'
    )
    expect(
      calls
        .filter((call) => call.method === 'answerCallbackQuery')
        .map((call) => (call.payload as { text: string }).text)
    ).toEqual([
      'Записали на вас. Нажмите «Готово», когда сделаете',
      'Уже взято: Стас',
      'Вернуть может тот, кто взял',
      'Вернули в общий список'
    ])
  })

  test('anyone may finish a taken chore, and it is free again next time', async () => {
    const { runtime, chores, sent } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const { bot } = botFor(runtime)

    await bot.handleUpdate(doneUpdate(buttonData(sent[0]!, 'take')) as never)
    await bot.handleUpdate(doneUpdate(doneData(sent[0]!), 10003) as never)

    expect(chores.get(SPONGE)).toMatchObject({
      dueDate: '2026-12-22',
      lastDoneByName: 'Алиса',
      taken: null
    })
  })

  test('«Беру» and «Готово» pressed together leave the done line on the card', async () => {
    // The take's redraw is held back until the done press has started: without the
    // per-chore queue, the done line would land first and the redraw over it.
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    const { runtime, chores, sent, edits } = setup({
      at: '2026-12-08T08:00:00Z',
      beforeEdit: async () => {
        if (!first) return
        first = false
        await held
      }
    })
    await runtime.tick()
    const { bot } = botFor(runtime)

    const take = bot.handleUpdate(doneUpdate(buttonData(sent[0]!, 'take')) as never)
    const done = bot.handleUpdate(doneUpdate(doneData(sent[0]!), 10003) as never)
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    await Promise.all([take, done])

    expect(chores.get(SPONGE)).toMatchObject({ dueDate: '2026-12-22', taken: null })
    expect(edits.at(-1)?.text).toContain('✅')
  })

  test('the mini app tells a late taker who has it, whatever version it showed', async () => {
    const { runtime, chores } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const shown = chores.get(SPONGE)!.version
    await runtime.app.take({ householdId: HOUSE, id: SPONGE, memberId: 'm-2', version: shown })

    await expect(
      runtime.app.take({ householdId: HOUSE, id: SPONGE, memberId: 'm-1', version: shown })
    ).rejects.toMatchObject({ code: 'taken' })
  })

  test('a chore that is not due yet cannot be taken or skipped', async () => {
    const later = { ...sponge, dueDate: '2026-12-20' }
    const { runtime } = setup({ at: '2026-12-08T08:00:00Z', chores: [later] })
    const input = { householdId: HOUSE, id: SPONGE, memberId: 'm-2', version: later.version }

    await expect(runtime.app.take(input)).rejects.toMatchObject({ code: 'stale' })
    await expect(runtime.app.skip(input)).rejects.toThrow('not due')
  })

  test('a card nobody takes is asked about once, two days late', async () => {
    const clock = { at: '2026-12-08T08:00:00Z' }
    const { runtime, sent } = setup({ at: clock.at, clock })
    await runtime.tick()

    clock.at = '2026-12-09T08:00:00Z'
    await runtime.tick()
    expect(sent).toHaveLength(1)

    clock.at = '2026-12-10T08:00:00Z'
    await runtime.tick()
    await runtime.tick()
    expect(sent.slice(1)).toEqual([
      {
        chatId: CHAT,
        threadId: '7',
        text: '🔔 Всё ещё ждёт: <b>Поменять &lt;губку&gt;</b>. Кто возьмётся?',
        replyToMessageId: '101'
      }
    ])
  })

  test('a take while the card is being sent is drawn once the card is stored', async () => {
    let takeDuringSend = async () => {}
    const f = setup({
      at: '2026-12-08T08:00:00Z',
      send: async () => {
        await takeDuringSend()
        return { messageId: '101' }
      }
    })
    takeDuringSend = async () => {
      await f.runtime.app.take({ householdId: HOUSE, id: SPONGE, memberId: 'm-2', version: 3 })
    }
    await f.runtime.tick()

    expect(f.edits.at(-1)?.text).toContain('Взято: Стас')
  })

  test('taken in the group and given back in the app during the send: the card is open', async () => {
    let duringSend = async (_messageId: string, _data: string) => {}
    const f = setup({
      at: '2026-12-08T08:00:00Z',
      send: async (input) => {
        await duringSend('101', buttonData(input, 'take'))
        return { messageId: '101' }
      }
    })
    const { bot } = botFor(f.runtime)
    duringSend = async (_messageId, take) => {
      await bot.handleUpdate(doneUpdate(take) as never)
      await f.runtime.app.release({
        householdId: HOUSE,
        id: SPONGE,
        memberId: 'm-2',
        version: f.chores.get(SPONGE)!.version
      })
    }
    await f.runtime.tick()

    expect(f.chores.get(SPONGE)?.taken).toBeNull()
    expect(f.edits.at(-1)?.replyMarkup?.inline_keyboard[0]?.[0]).toMatchObject({ text: 'Беру' })
  })

  test('an old card cannot be redrawn by its «Беру» once the chore is taken anew', async () => {
    const { runtime, chores, sent, edits } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const { bot } = botFor(runtime)
    await runtime.app.take({ householdId: HOUSE, id: SPONGE, memberId: 'm-2', version: 3 })
    const editsBefore = edits.length

    // A take from a card whose claim no longer stands (here: a made-up old claim).
    await bot.handleUpdate(doneUpdate(`chore:take:${SPONGE}:0123456789abcdef`, 10003, 55) as never)

    expect(chores.get(SPONGE)?.taken?.memberId).toBe('m-2')
    expect(edits.slice(editsBefore).filter((edit) => edit.messageId === '55')).toEqual([])
    expect(sent).toHaveLength(1)
  })

  test('a chore taken before its card went up is posted as taken', async () => {
    const taken = {
      ...sponge,
      taken: { memberId: 'm-2', name: 'Стас', at: '2026-12-08T07:00:00Z' }
    }
    const { runtime, sent } = setup({ at: '2026-12-08T08:00:00Z', chores: [taken] })
    await runtime.tick()

    expect(sent[0]?.text).toContain('Взято: Стас')
    expect(buttonData(sent[0]!, 'back')).not.toBe('')
  })

  test('a card that went up late is not asked about at once', async () => {
    const clock = { at: '2026-12-08T08:00:00Z' }
    const weekLate = { ...sponge, dueDate: '2026-12-01' }
    const { runtime, sent } = setup({ at: clock.at, clock, chores: [weekLate] })
    await runtime.tick()
    await runtime.tick()
    expect(sent).toHaveLength(1)

    clock.at = '2026-12-10T08:00:00Z'
    await runtime.tick()
    expect(sent.map((entry) => entry.text)).toEqual([
      expect.stringContaining('Пора'),
      expect.stringContaining('Всё ещё ждёт')
    ])
  })

  test('whoever took it is asked once, three days later, and not before', async () => {
    const clock = { at: '2026-12-08T08:00:00Z' }
    const { runtime, sent } = setup({ at: clock.at, clock })
    await runtime.tick()
    await runtime.app.take({ householdId: HOUSE, id: SPONGE, memberId: 'm-2', version: 3 })

    clock.at = '2026-12-10T08:00:00Z'
    await runtime.tick()
    expect(sent).toHaveLength(1)

    clock.at = '2026-12-11T08:00:00Z'
    await runtime.tick()
    await runtime.tick()
    expect(sent.slice(1)).toEqual([
      {
        chatId: CHAT,
        threadId: '7',
        text: '<a href="tg://user?id=10002">Стас</a>, как там «Поменять &lt;губку&gt;»?',
        replyToMessageId: '101'
      }
    ])
  })

  test('the mini app takes, gives back and skips, keeping the card in step', async () => {
    const { runtime, chores, edits } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const input = { householdId: HOUSE, id: SPONGE, memberId: 'm-2' }

    await runtime.app.take({ ...input, version: chores.get(SPONGE)!.version })
    expect(edits.at(-1)?.text).toContain('Взято: Стас')
    await expect(
      runtime.app.release({ ...input, memberId: 'm-1', version: chores.get(SPONGE)!.version })
    ).rejects.toThrow()
    await runtime.app.release({ ...input, version: chores.get(SPONGE)!.version })
    expect(edits.at(-1)?.text).toContain('Пора:')

    await runtime.app.skip({ ...input, version: chores.get(SPONGE)!.version })
    expect(chores.get(SPONGE)).toMatchObject({ dueDate: '2026-12-22', posted: null })
    expect(edits.at(-1)).toEqual({
      chatId: CHAT,
      messageId: '101',
      text: '⏭ <b>Поменять &lt;губку&gt;</b> — в этот раз пропустили\nСледующий раз — 22 декабря'
    })
  })

  test('a second tap, an old message and a stranger are all refused', async () => {
    const { runtime, chores, sent } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    const { bot, calls } = botFor(runtime)

    const data = doneData(sent[0]!)
    await bot.handleUpdate(doneUpdate(data) as never)
    await bot.handleUpdate(doneUpdate(data) as never)
    await bot.handleUpdate(doneUpdate(`chore:done:${SPONGE}:0123456789abcdef`, 10002, 55) as never)
    await bot.handleUpdate(doneUpdate(data, 999) as never)

    expect(chores.get(SPONGE)).toMatchObject({ dueDate: '2026-12-22', version: 4 })
    expect(calls.map((call) => call.method)).toEqual([
      'answerCallbackQuery',
      'answerCallbackQuery',
      'editMessageReplyMarkup',
      'answerCallbackQuery',
      'editMessageReplyMarkup',
      'answerCallbackQuery'
    ])
    expect(calls[1]?.payload).toMatchObject({ text: 'Это уже отмечено' })
    expect(calls[5]?.payload).toMatchObject({
      text: 'Отмечать могут участники дома',
      show_alert: true
    })
  })

  test('a tap before the send was recorded counts, and settles the pressed message', async () => {
    let finishSend: () => void = () => {}
    let pending: Parameters<ChoreTransport['send']>[0] | null = null
    const { runtime, chores, edits, cleared, removed } = setup({
      at: '2026-12-08T08:00:00Z',
      send: (input) =>
        new Promise((resolve) => {
          pending = input
          finishSend = () => resolve({ messageId: '101' })
        })
    })
    const ticking = runtime.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const { bot, calls } = botFor(runtime)
    await bot.handleUpdate(doneUpdate(doneData(pending!)) as never)
    finishSend()
    await ticking

    expect(chores.get(SPONGE)).toMatchObject({ dueDate: '2026-12-22', posted: null })
    expect(edits).toEqual([
      {
        chatId: CHAT,
        messageId: '101',
        text: '✅ <b>Поменять &lt;губку&gt;</b> — Стас\nСледующий раз — 22 декабря'
      }
    ])
    // Edited into the done line, which has no button; nothing is deleted.
    expect(removed).toEqual([])
    expect(cleared).toEqual([])
    expect(calls[0]?.payload).toMatchObject({ text: 'Записано. Следующий раз — 22 декабря' })
  })

  test('stale taps during a pending send neither delete a done message nor keep a due one', async () => {
    let finishSend: () => void = () => {}
    let pending: Parameters<ChoreTransport['send']>[0] | null = null
    const pendingSetup = () =>
      setup({
        at: '2026-12-08T08:00:00Z',
        send: (input) =>
          new Promise((resolve) => {
            pending = input
            finishSend = () => resolve({ messageId: '101' })
          })
      })

    // Two taps: the first completes, the second is stale. The done message stays.
    const twice = pendingSetup()
    const ticking = twice.runtime.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const { bot } = botFor(twice.runtime)
    await bot.handleUpdate(doneUpdate(doneData(pending!)) as never)
    await bot.handleUpdate(doneUpdate(doneData(pending!)) as never)
    finishSend()
    await ticking
    expect(twice.removed).toEqual([])

    // Done in the app, then a stale tap: the reminder still goes away.
    const appFirst = pendingSetup()
    const ticking2 = appFirst.runtime.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await appFirst.runtime.app.done({ householdId: HOUSE, id: SPONGE, version: 3, memberId: 'm-2' })
    const second = botFor(appFirst.runtime)
    await second.bot.handleUpdate(doneUpdate(doneData(pending!)) as never)
    finishSend()
    await ticking2
    expect(appFirst.removed).toEqual([{ chatId: CHAT, messageId: '101' }])
  })

  test('moving or deleting a posted chore takes the button off its message', async () => {
    const { runtime, cleared } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    await runtime.app.save(HOUSE, {
      id: SPONGE,
      version: 3,
      title: 'Губка',
      intervalDays: 14,
      dueDate: '2026-12-08'
    })
    expect(cleared).toEqual([])
    await runtime.app.save(HOUSE, {
      id: SPONGE,
      version: 4,
      title: 'Губка',
      intervalDays: 14,
      dueDate: '2026-12-09'
    })
    expect(cleared).toEqual([{ chatId: CHAT, messageId: '101' }])
    // Not due on its new date yet, so nothing new is posted and nothing is left to clear.
    await runtime.tick()
    await runtime.app.remove(HOUSE, SPONGE, 5)
    expect(cleared).toEqual([{ chatId: CHAT, messageId: '101' }])
  })

  test('done in the app while the reminder is being sent: the reminder is deleted', async () => {
    let finishSend: () => void = () => {}
    const { runtime, chores, cleared, removed } = setup({
      at: '2026-12-08T08:00:00Z',
      send: () =>
        new Promise((resolve) => {
          finishSend = () => resolve({ messageId: '777' })
        })
    })
    const ticking = runtime.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await runtime.app.done({ householdId: HOUSE, id: SPONGE, version: 3, memberId: 'm-2' })
    finishSend()
    await ticking
    expect(chores.get(SPONGE)?.posted).toBeNull()
    // It never stood for the chore, so it goes away rather than saying "due".
    expect(removed).toEqual([{ chatId: CHAT, messageId: '777' }])
    expect(cleared).toEqual([])
  })

  test('done in the app settles the posted message; an old version is refused', async () => {
    const { runtime, edits } = setup({ at: '2026-12-08T08:00:00Z' })
    await runtime.tick()
    await runtime.app.done({ householdId: HOUSE, id: SPONGE, version: 3, memberId: 'm-2' })
    expect(edits).toEqual([
      {
        chatId: CHAT,
        messageId: '101',
        text: '✅ <b>Поменять &lt;губку&gt;</b> — Стас\nСледующий раз — 22 декабря'
      }
    ])
    // Done early again before the next reminder: nothing posted, nothing to edit.
    await runtime.app.done({ householdId: HOUSE, id: SPONGE, version: 4, memberId: 'm-2' })
    expect(edits).toHaveLength(1)
    await expect(
      runtime.app.done({ householdId: HOUSE, id: SPONGE, version: 4, memberId: 'm-2' })
    ).rejects.toMatchObject({ code: 'stale' })
  })

  test('a malformed request answers 400 before authentication', async () => {
    const { runtime } = setup({ at: '2026-12-08T08:00:00Z' })
    const api = runtime.miniAppHandler({
      botToken: '000000:test-token',
      onboardingService: {} as never,
      allowedOrigins: []
    })
    for (const body of ['{', 'null', '[]', '{"initData":42}']) {
      const response = await api.handler(
        new Request('http://bot/api/miniapp/chores', { method: 'POST', body })
      )
      expect(response.status).toBe(400)
    }
  })
})

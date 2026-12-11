import { describe, expect, test } from 'bun:test'

import {
  executeChoreAction,
  listChoresForAgent,
  proposeChoreChange,
  type ChoreAgentAccess
} from './chore-agent-tools'
import type { ChoreView } from './chores'
import { agentToolDefinitions, executeAgentTool, type AgentToolContext } from './agent-tools'

const HOUSE = 'house-1'
const stas = { id: 'm-2', displayName: 'Стас' }

function access(chores: ChoreView[], today = '2026-12-10') {
  const calls: { op: string; input: unknown }[] = []
  const record =
    (op: string) =>
    async (...input: unknown[]) => {
      calls.push({ op, input: input.length === 1 ? input[0] : input })
    }
  const choresAccess: ChoreAgentAccess = {
    list: async () => ({ chores, today }),
    save: record('save'),
    remove: record('remove'),
    done: record('done'),
    take: record('take'),
    release: record('release'),
    skip: record('skip')
  }
  return { chores: choresAccess, calls }
}

const washer: ChoreView = {
  id: 'washer',
  title: 'Почистить стиралку',
  intervalDays: 45,
  dueDate: '2026-12-08',
  deadline: null,
  version: 4,
  lastDoneDate: '2026-10-24',
  lastDoneByName: 'Алиса',
  takenByName: null,
  takenByMe: false
}

const filter: ChoreView = {
  ...washer,
  id: 'filter',
  title: 'Фильтр кондиционера',
  intervalDays: 30,
  dueDate: '2026-12-20'
}

const propose = (
  tool: Parameters<typeof proposeChoreChange>[0]['tool'],
  args: Record<string, unknown>,
  chores = access([washer, filter]).chores
) => proposeChoreChange({ tool, args, chores, householdId: HOUSE, member: stas, locale: 'ru' })

describe('chore tools for the assistant', () => {
  test('lists chores with what is late, who has it and who did it last', async () => {
    const { chores } = access([washer, filter])
    const listed = await listChoresForAgent({ chores, householdId: HOUSE, memberId: 'm-2' })

    expect(listed.today).toBe('2026-12-10')
    expect(listed.chores[0]).toEqual({
      id: 'washer',
      title: 'Почистить стиралку',
      interval_days: 45,
      due_date: '2026-12-08',
      state: 'overdue',
      days_late: 2,
      taken_by: null,
      last_done: { by: 'Алиса', date: '2026-10-24' }
    })
    expect(listed.chores[1]).toMatchObject({ state: 'upcoming', last_done: { by: 'Алиса' } })
  })

  test('a new chore is a card in plain words', async () => {
    expect(
      await propose('propose_chore', {
        title: 'Почистить стиральную машину',
        interval_days: 45,
        first_date: '2026-12-13'
      })
    ).toEqual({
      summary:
        'добавить дело «Почистить стиральную машину» · раз в 45 дней · первый раз 13 декабря',
      resultText:
        'Добавлено дело «Почистить стиральную машину» · раз в 45 дней · первый раз 13 декабря',
      actionType: 'create_chore',
      params: {
        title: 'Почистить стиральную машину',
        intervalDays: 45,
        dueDate: '2026-12-13',
        deadline: null
      }
    })
    expect(
      await propose('propose_chore', { title: '', interval_days: 7, first_date: '2026-12-13' })
    ).toEqual({ error: 'invalid_chore' })
  })

  test('a change names only what changes and keeps the version it was read at', async () => {
    expect(await propose('update_chore', { chore_id: 'washer', interval_days: 60 })).toEqual({
      summary: 'изменить дело «Почистить стиралку»: раз в 60 дней',
      resultText: 'Изменено дело «Почистить стиралку»: раз в 60 дней',
      actionType: 'update_chore',
      params: {
        id: 'washer',
        version: 4,
        title: 'Почистить стиралку',
        intervalDays: 60,
        dueDate: '2026-12-08',
        deadline: null
      }
    })
    expect(await propose('update_chore', { chore_id: 'washer' })).toEqual({
      error: 'nothing_changes'
    })
    expect(await propose('delete_chore', { chore_id: 'nope' })).toMatchObject({
      error: 'unknown_chore',
      known: [
        { id: 'washer', title: 'Почистить стиралку' },
        { id: 'filter', title: 'Фильтр кондиционера' }
      ]
    })
  })

  test('a one-off chore with a last day: «до 12 декабря включительно»', async () => {
    expect(
      await propose('propose_chore', {
        title: 'Купить корм для Маймуна',
        interval_days: null,
        first_date: '2026-12-10',
        deadline: '2026-12-12'
      })
    ).toEqual({
      summary: 'добавить дело «Купить корм для Маймуна» на 10 декабря · до 12 декабря',
      resultText: 'Добавлено дело «Купить корм для Маймуна» на 10 декабря · до 12 декабря',
      actionType: 'create_chore',
      params: {
        title: 'Купить корм для Маймуна',
        intervalDays: null,
        dueDate: '2026-12-10',
        deadline: '2026-12-12'
      }
    })
    // Before its first day, on a repeating chore, or in the past: refused.
    expect(
      await propose('propose_chore', {
        title: 'Корм',
        interval_days: null,
        first_date: '2026-12-11',
        deadline: '2026-12-10'
      })
    ).toEqual({ error: 'invalid_chore' })
    expect(
      await propose('propose_chore', {
        title: 'Корм',
        interval_days: 7,
        first_date: '2026-12-10',
        deadline: '2026-12-12'
      })
    ).toEqual({ error: 'invalid_chore' })

    const once = access([{ ...washer, intervalDays: null, deadline: '2026-12-12' }]).chores
    expect(
      await propose('update_chore', { chore_id: 'washer', deadline: '2026-12-14' }, once)
    ).toMatchObject({
      summary: 'изменить дело «Почистить стиралку»: сделать до 14 декабря',
      params: { deadline: '2026-12-14' }
    })
    expect(
      await propose('update_chore', { chore_id: 'washer', deadline: null }, once)
    ).toMatchObject({ summary: 'изменить дело «Почистить стиралку»: без срока' })
    // Starting to repeat drops the deadline.
    expect(
      await propose('update_chore', { chore_id: 'washer', interval_days: 30 }, once)
    ).toMatchObject({ params: { intervalDays: 30, deadline: null } })
    const listed = await listChoresForAgent({ chores: once, householdId: HOUSE, memberId: 'm-2' })
    expect(listed.chores[0]).toMatchObject({ deadline: '2026-12-12', state: 'due' })
  })

  test('taking, giving back and skipping follow the same rules as the buttons', async () => {
    expect(await propose('chore_action', { chore_id: 'washer', action: 'take' })).toMatchObject({
      summary: 'Стас берёт «Почистить стиралку»',
      params: { id: 'washer', version: 4, action: 'take', memberId: 'm-2' }
    })
    expect(await propose('chore_action', { chore_id: 'filter', action: 'take' })).toEqual({
      error: 'not_due_yet',
      due_date: '2026-12-20'
    })
    expect(await propose('chore_action', { chore_id: 'washer', action: 'release' })).toEqual({
      error: 'not_taken_by_sender'
    })
    const takenByAlice = access([{ ...washer, takenByName: 'Алиса' }]).chores
    expect(
      await propose('chore_action', { chore_id: 'washer', action: 'take' }, takenByAlice)
    ).toEqual({ error: 'already_taken', taken_by: 'Алиса' })
    const once = access([{ ...washer, intervalDays: null }]).chores
    expect(await propose('chore_action', { chore_id: 'washer', action: 'skip' }, once)).toEqual({
      error: 'one_off_cannot_skip'
    })
  })

  test('a confirmed card runs the chores operation for whoever asked', async () => {
    const { chores, calls } = access([washer])
    const run = (
      actionType: Parameters<typeof executeChoreAction>[0]['actionType'],
      params: Record<string, unknown>
    ) => executeChoreAction({ chores, householdId: HOUSE, actionType, params })

    expect(
      await run('create_chore', { title: 'Губка', intervalDays: 14, dueDate: '2026-12-10' })
    ).toBe(true)
    expect(
      await run('chore_action', { id: 'washer', version: 4, action: 'done', memberId: 'm-2' })
    ).toBe(true)
    expect(
      await run('chore_action', { id: 'washer', version: 4, action: 'explode', memberId: 'm-2' })
    ).toBe(false)
    expect(calls).toEqual([
      {
        op: 'save',
        input: [HOUSE, { title: 'Губка', intervalDays: 14, dueDate: '2026-12-10', deadline: null }]
      },
      { op: 'done', input: { householdId: HOUSE, id: 'washer', version: 4, memberId: 'm-2' } }
    ])
  })

  test('dates in the past or a year away, and rhythms that are not numbers, are refused', async () => {
    expect(
      await propose('propose_chore', { title: 'Губка', interval_days: 7, first_date: '2026-01-05' })
    ).toEqual({ error: 'date_in_past', today: '2026-12-10' })
    expect(
      await propose('propose_chore', { title: 'Губка', interval_days: 7, first_date: '2028-01-05' })
    ).toEqual({ error: 'date_too_far', today: '2026-12-10' })
    expect(await propose('update_chore', { chore_id: 'washer', interval_days: '60' })).toEqual({
      error: 'invalid_chore'
    })
    expect(
      await propose('propose_chore', {
        title: 'Двор',
        interval_days: null,
        first_date: '2026-12-12'
      })
    ).toMatchObject({ summary: 'добавить дело «Двор» на 12 декабря' })
    expect(
      await propose('propose_chore', {
        title: 'почистить стиралку',
        interval_days: 30,
        first_date: '2026-12-12'
      })
    ).toEqual({ error: 'duplicate_title', existing: { id: 'washer', title: 'Почистить стиралку' } })
    const mine = access([{ ...washer, takenByName: 'Стас', takenByMe: true }]).chores
    expect(await propose('chore_action', { chore_id: 'washer', action: 'take' }, mine)).toEqual({
      error: 'already_yours'
    })
  })

  test('only one card per turn, so a second cannot replace the first', async () => {
    const cards: string[] = []
    let memberRow: { status: string } = { status: 'active' }
    const context = {
      householdId: HOUSE,
      locale: 'ru',
      senderMember: { id: 'm-2', displayName: 'Стас' },
      record: { chatId: '-100', senderTelegramUserId: '10002' },
      promptRepository: { upsertPendingAction: async () => {} },
      householdConfigurationRepository: { getHouseholdMember: async () => memberRow },
      postCard: async (text: string) => {
        cards.push(text)
      },
      chores: access([washer]).chores
    } as unknown as AgentToolContext
    const call = (title: string) =>
      executeAgentTool(context, {
        name: 'propose_chore',
        arguments: { title, interval_days: 7, first_date: '2026-12-12' }
      })

    expect(await call('Губка')).toMatchObject({ cardPosted: true })
    expect(await call('Фильтр')).toMatchObject({ result: { error: 'one_card_at_a_time' } })
    expect(cards).toHaveLength(1)

    // Someone who moved out gets no card at all.
    memberRow = { status: 'left' }
    context.confirmationCardPosted = false
    expect(await call('Фильтр')).toMatchObject({ result: { error: 'members_only' } })
    expect(cards).toHaveLength(1)
  })

  test('the chore tools are offered only when the bot keeps chores', () => {
    const names = (available: boolean) =>
      agentToolDefinitions({
        purchaseToolsAvailable: false,
        adminToolsAvailable: false,
        factToolsAvailable: false,
        choreToolsAvailable: available
      }).map((tool) => tool.name)
    expect(names(true)).toContain('propose_chore')
    expect(names(false)).not.toContain('list_chores')
  })
})

import { createTelegramBot } from './bot'
import { describe, expect, test } from 'bun:test'

import { Money } from '@household/domain'
import type { FinanceCommandService } from '@household/application'

import {
  registerAgentActionCallbacks,
  executeAgentAction,
  parseAgentActionPayload,
  type AgentActionPayload
} from './agent-confirmations'

function rentPayload(periods: readonly string[]): AgentActionPayload {
  return {
    actionId: 'action-1',
    actionType: 'set_period_rent',
    householdId: 'household-1',
    requesterTelegramUserId: '10004',
    locale: 'en',
    summaryText: 'set rent',
    params: { amountMajor: '800.00', currency: 'USD', periods }
  }
}

describe('executeAgentAction set_period_rent', () => {
  test('applies every validated period after confirmation', async () => {
    const calls: string[] = []
    const financeService = {
      setRent: async (amount: string, currency: 'USD' | 'GEL', period: string) => {
        calls.push(`${period}:${amount}:${currency}`)
        return { amount: Money.fromMajor(amount, currency), currency, period }
      }
    } as unknown as FinanceCommandService

    expect(await executeAgentAction(financeService, rentPayload(['2026-07', '2026-08']))).toBe(true)
    expect(calls).toEqual(['2026-07:800.00:USD', '2026-08:800.00:USD'])
  })

  test('rejects the entire action before writing when a period is malformed', async () => {
    let writes = 0
    const financeService = {
      setRent: async () => {
        writes += 1
        return null
      }
    } as unknown as FinanceCommandService

    expect(await executeAgentAction(financeService, rentPayload(['2026-07', 'July']))).toBe(false)
    expect(writes).toBe(0)
  })
})

describe('executeAgentAction for chores', () => {
  const payload: AgentActionPayload = {
    actionId: 'action-2',
    actionType: 'chore_action',
    householdId: 'household-1',
    requesterTelegramUserId: '10002',
    locale: 'ru',
    summaryText: '«Губка» сделано · Стас',
    params: { id: 'sponge', version: 2, action: 'done', memberId: 'm-2' }
  }

  test('a saved card survives the round trip and runs through the chores', async () => {
    const done: unknown[] = []
    const chores = {
      done: async (input: unknown) => {
        done.push(input)
      }
    } as never
    const stored = parseAgentActionPayload({ ...payload } as Record<string, unknown>)

    expect(stored?.actionType).toBe('chore_action')
    const active = { getHouseholdMember: async () => ({ status: 'active' }) } as never
    expect(await executeAgentAction({} as never, stored!, active, 'admin', chores)).toBe(true)
    // Credited to the member who asked, not to whoever pressed the button.
    expect(done).toEqual([
      { householdId: 'household-1', id: 'sponge', version: 2, memberId: 'm-2' }
    ])
  })

  test('the text a confirmed card shows survives the round trip; older cards have none', () => {
    const withResult = parseAgentActionPayload({
      ...payload,
      resultText: '«Губка» сделано · Стас'
    } as Record<string, unknown>)
    expect(withResult?.resultText).toBe('«Губка» сделано · Стас')
    expect(parseAgentActionPayload({ ...payload } as Record<string, unknown>)).not.toHaveProperty(
      'resultText'
    )
  })

  test('without chores the card does nothing', async () => {
    expect(await executeAgentAction({} as never, payload)).toBe(false)
  })

  test('a card asked for by someone who has moved out since does nothing', async () => {
    let ran = false
    const chores = {
      done: async () => {
        ran = true
      }
    } as never
    const left = { getHouseholdMember: async () => ({ status: 'left' }) } as never

    expect(await executeAgentAction({} as never, payload, left, 'admin', chores)).toBe(false)
    expect(ran).toBe(false)
  })
})

test('requester and admin racing to confirm the same card create one chore', async () => {
  const bot = createTelegramBot('000000:test-token')
  bot.botInfo = { id: 11, is_bot: true, username: 'test_bot', first_name: 'Test' } as never
  const edits: unknown[] = []
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'editMessageText') edits.push(payload)
    return { ok: true, result: true } as never
  })
  const card = {
    action: 'agent_action',
    payload: {
      actionId: 'abcd',
      actionType: 'create_chore',
      requesterTelegramUserId: '12',
      locale: 'ru',
      summaryText: 'Губка',
      resultText: 'Губка & мыло',
      householdId: 'h',
      params: { title: 'Губка & мыло', intervalDays: 14, dueDate: '2026-12-12' }
    }
  }
  let consumed = false
  let created = 0
  registerAgentActionCallbacks(bot, {
    promptRepository: {
      getPendingAction: async () => card,
      consumePendingActionByPayloadValue: async (...args: string[]) => {
        expect(args).toEqual(['-100', '12', 'agent_action', 'actionId', 'abcd'])
        if (consumed) return null
        consumed = true
        return card
      }
    } as never,
    financeServiceForHousehold: () =>
      ({
        getMemberByTelegramUserId: async (id: string) => ({ id, isAdmin: id === '13' })
      }) as never,
    householdConfigurationRepository: {
      getHouseholdMember: async () => ({ status: 'active' })
    } as never,
    chores: {
      save: async () => {
        created++
      }
    } as never
  })
  const press = (id: number) =>
    bot.handleUpdate({
      update_id: id,
      callback_query: {
        id: String(id),
        from: { id, is_bot: false, first_name: 'Test' },
        data: 'agent:confirm:abcd',
        message: { message_id: 7, chat: { id: -100, type: 'supergroup' }, date: 1 }
      }
    } as never)
  await Promise.all([press(12), press(13)])
  expect(created).toBe(1)
  expect(edits).toMatchObject([{ text: '✅ Губка &amp; мыло', parse_mode: 'HTML' }])
})

import { describe, expect, test } from 'bun:test'

import { HOUSEHOLD_FACT_LIMIT, instantFromIso, Money, Temporal } from '@household/domain'
import type { Context } from 'grammy'

import type { FinanceCommandService } from '@household/application'
import type {
  HouseholdConfigurationRepository,
  HouseholdFactRecord,
  TelegramPendingActionRecord,
  TelegramPendingActionRepository
} from '@household/ports'

import {
  executeAgentTool,
  agentToolDefinitions,
  explicitAmountFromMessage,
  leavesChangeUndone,
  mergePurchaseCalls,
  paymentKindDueDate,
  splitMoneyByWeights,
  type AgentMessageRecord,
  type AgentToolContext
} from './agent-tools'
import { ToolSessionAbortedError, type ToolSessionCall } from './openai-tool-session'
import {
  canResolveAgentAction,
  executeAgentAction,
  type AgentActionPayload
} from './agent-confirmations'

describe('explicitAmountFromMessage', () => {
  test('accepts an amount with currency written in the message', () => {
    const amount = explicitAmountFromMessage({
      rawText: 'оплатил коммуналку 100 лари',
      amountMajor: '100',
      currency: 'GEL'
    })

    expect(amount?.amountMinor).toBe(10000n)
  })

  test('accepts a bare number from the message', () => {
    const amount = explicitAmountFromMessage({
      rawText: 'Закинул 465 за аренду',
      amountMajor: '465',
      currency: 'GEL'
    })

    expect(amount?.amountMinor).toBe(46500n)
  })

  test('accepts comma decimal variants', () => {
    const amount = explicitAmountFromMessage({
      rawText: 'перевёл 18,48',
      amountMajor: '18.48',
      currency: 'GEL'
    })

    expect(amount?.amountMinor).toBe(1848n)
  })

  test('rejects amounts that are not present in the message', () => {
    expect(
      explicitAmountFromMessage({
        rawText: 'Так, сегодня надо бы дооплатить',
        amountMajor: '18.48',
        currency: 'GEL'
      })
    ).toBeNull()
  })

  test('rejects partial digit matches', () => {
    expect(
      explicitAmountFromMessage({
        rawText: 'взял 1465 бонусов',
        amountMajor: '465',
        currency: 'GEL'
      })
    ).toBeNull()
  })

  test('rejects non-positive and malformed amounts', () => {
    expect(
      explicitAmountFromMessage({ rawText: '0', amountMajor: '0', currency: 'GEL' })
    ).toBeNull()
    expect(
      explicitAmountFromMessage({ rawText: 'сто', amountMajor: 'сто', currency: 'GEL' })
    ).toBeNull()
  })
})

describe('paymentKindDueDate', () => {
  const settings = { rentDueDay: 20, utilitiesDueDay: 5 }

  test('builds per-kind due dates inside the period', () => {
    expect(paymentKindDueDate('2026-07', 'rent', settings)).toBe('2026-07-20')
    expect(paymentKindDueDate('2026-06', 'utilities', settings)).toBe('2026-06-05')
  })

  test('clamps the due day to the month length', () => {
    expect(paymentKindDueDate('2026-02', 'rent', { rentDueDay: 31, utilitiesDueDay: 5 })).toBe(
      '2026-02-28'
    )
  })

  test('rejects malformed periods', () => {
    expect(paymentKindDueDate('июнь', 'rent', settings)).toBeNull()
  })
})

describe('splitMoneyByWeights', () => {
  test('splits evenly and deterministically distributes the remainder', () => {
    const shares = splitMoneyByWeights(Money.fromMajor('700', 'USD'), [
      { memberId: 'a', weight: 1 },
      { memberId: 'b', weight: 1 },
      { memberId: 'c', weight: 1 },
      { memberId: 'd', weight: 1 }
    ])

    expect(shares.get('a')?.toMajorString()).toBe('175.00')
    expect(shares.get('d')?.toMajorString()).toBe('175.00')
  })

  test('gives leftover minor units to the first members', () => {
    const shares = splitMoneyByWeights(Money.fromMinor(100n, 'GEL'), [
      { memberId: 'a', weight: 1 },
      { memberId: 'b', weight: 1 },
      { memberId: 'c', weight: 1 }
    ])

    const total = [...shares.values()].reduce((sum, amount) => sum + amount.amountMinor, 0n)
    expect(total).toBe(100n)
    expect(shares.get('a')?.amountMinor).toBe(34n)
    expect(shares.get('b')?.amountMinor).toBe(33n)
  })

  test('respects uneven weights and skips zero-weight members', () => {
    const shares = splitMoneyByWeights(Money.fromMajor('300', 'GEL'), [
      { memberId: 'a', weight: 2 },
      { memberId: 'b', weight: 1 },
      { memberId: 'c', weight: 0 }
    ])

    expect(shares.get('a')?.toMajorString()).toBe('200.00')
    expect(shares.get('b')?.toMajorString()).toBe('100.00')
    expect(shares.has('c')).toBe(false)
  })
})

function createAllMembersPaymentFinanceService(): FinanceCommandService {
  const members = [
    {
      id: 'dima',
      telegramUserId: '10001',
      displayName: 'Дима',
      rentShareWeight: 1,
      isAdmin: false
    },
    {
      id: 'alisa',
      telegramUserId: '10002',
      displayName: 'Алиса',
      rentShareWeight: 1,
      isAdmin: false
    },
    {
      id: 'ion',
      telegramUserId: '10003',
      displayName: 'Ион',
      rentShareWeight: 1,
      isAdmin: false
    },
    {
      id: 'stas',
      telegramUserId: '10004',
      displayName: 'Стас',
      rentShareWeight: 1,
      isAdmin: true
    }
  ]
  const unresolvedMemberIds = new Set(['alisa', 'ion', 'stas'])

  return {
    listMembers: async () => members,
    generateDashboard: async () => ({
      period: '2026-07',
      currency: 'GEL',
      timezone: 'Asia/Tbilisi',
      rentWarningDay: 17,
      rentDueDay: 20,
      utilitiesReminderDay: 3,
      utilitiesDueDay: 5,
      paymentBalanceAdjustmentPolicy: 'utilities',
      rentPaymentDestinations: null,
      totalDue: Money.fromMajor('160.00', 'GEL'),
      totalPaid: Money.fromMajor('40.00', 'GEL'),
      totalRemaining: Money.fromMajor('120.00', 'GEL'),
      billingStage: 'utilities',
      rentSourceAmount: Money.fromMajor('700.00', 'USD'),
      rentDisplayAmount: Money.fromMajor('1890.00', 'GEL'),
      rentFxRateMicros: null,
      rentFxEffectiveDate: null,
      utilityBillingPlan: null,
      rentBillingState: {
        dueDate: '2026-07-20',
        memberSummaries: [],
        paymentDestinations: null
      },
      members: members.map((member) => {
        const unpaid = unresolvedMemberIds.has(member.id)
        return {
          memberId: member.id,
          displayName: member.displayName,
          rentShare: Money.zero('GEL'),
          utilityShare: Money.fromMajor('40.00', 'GEL'),
          purchaseOffset: Money.zero('GEL'),
          netDue: Money.fromMajor('40.00', 'GEL'),
          paid: unpaid ? Money.zero('GEL') : Money.fromMajor('40.00', 'GEL'),
          remaining: unpaid ? Money.fromMajor('40.00', 'GEL') : Money.zero('GEL'),
          overduePayments: [],
          explanations: []
        }
      }),
      paymentPeriods: [
        {
          period: '2026-07',
          utilityTotal: Money.fromMajor('160.00', 'GEL'),
          hasOverdueBalance: false,
          isCurrentPeriod: true,
          kinds: [
            {
              kind: 'utilities',
              totalDue: Money.fromMajor('160.00', 'GEL'),
              totalPaid: Money.fromMajor('40.00', 'GEL'),
              totalRemaining: Money.fromMajor('120.00', 'GEL'),
              unresolvedMembers: members
                .filter((member) => unresolvedMemberIds.has(member.id))
                .map((member) => ({
                  memberId: member.id,
                  displayName: member.displayName,
                  suggestedAmount: Money.fromMajor('40.00', 'GEL'),
                  baseDue: Money.fromMajor('40.00', 'GEL'),
                  paid: Money.zero('GEL'),
                  remaining: Money.fromMajor('40.00', 'GEL'),
                  effectivelySettled: false
                }))
            },
            {
              kind: 'rent',
              totalDue: Money.zero('GEL'),
              totalPaid: Money.zero('GEL'),
              totalRemaining: Money.zero('GEL'),
              unresolvedMembers: []
            }
          ]
        }
      ],
      ledger: []
    })
  } as unknown as FinanceCommandService
}

function createAllMembersPaymentToolContext(input: {
  rawText: string
  replies: Array<{ text: string; payload: unknown }>
  pending: TelegramPendingActionRecord[]
}): AgentToolContext {
  const record: AgentMessageRecord = {
    updateId: 1,
    chatId: '-10012345',
    messageId: '55',
    threadId: '888',
    senderTelegramUserId: '10004',
    senderDisplayName: 'Стас',
    rawText: input.rawText,
    attachmentCount: 0,
    messageSentAt: instantFromIso('2026-07-06T19:00:00.000Z')
  }
  const ctx = {
    msg: { message_id: 55 },
    me: { id: 999000 },
    reply: async (text: string, payload: unknown) => {
      input.replies.push({ text, payload })
      return {
        message_id: 101,
        date: 1783364400,
        chat: { id: -10012345, type: 'supergroup' },
        text
      }
    }
  } as unknown as Context
  const promptRepository: TelegramPendingActionRepository = {
    async upsertPendingAction(pendingAction) {
      input.pending.push(pendingAction)
      return pendingAction
    },
    async getPendingAction() {
      return null
    },
    async clearPendingAction() {},
    async clearPendingActionsForChat() {}
  }
  const householdConfigurationRepository = {
    getHouseholdBillingSettings: async () => ({
      householdId: 'household-1',
      settlementCurrency: 'GEL' as const,
      rentAmountMinor: 70000n,
      rentCurrency: 'USD' as const,
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 5,
      utilitiesReminderDay: 3,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi',
      paymentBalanceAdjustmentPolicy: 'utilities' as const,
      rentPaymentDestinations: null
    })
  } as unknown as HouseholdConfigurationRepository

  return {
    householdId: 'household-1',
    locale: 'ru',
    topicRole: 'payments',
    senderMember: {
      id: 'stas',
      telegramUserId: '10004',
      displayName: 'Стас',
      rentShareWeight: 1,
      isAdmin: true
    },
    record,
    ctx,
    financeService: createAllMembersPaymentFinanceService(),
    householdConfigurationRepository,
    promptRepository,
    commandCatalog: null,
    postCard: async () => {}
  }
}

describe('executeAgentTool get_bill_status', () => {
  test('says how many days a bill is overdue, so a nudge can name it', async () => {
    const context = createAllMembersPaymentToolContext({
      rawText: 'желательно сегодня погасить',
      replies: [],
      pending: []
    })

    const { result } = await executeAgentTool(context, { name: 'get_bill_status', arguments: {} })

    const status = result as {
      today: string
      paymentPeriods: {
        kinds: { kind: string; dueDate: string; overdue: boolean; daysOverdue: number }[]
      }[]
    }
    const utilities = status.paymentPeriods[0]!.kinds.find((kind) => kind.kind === 'utilities')!
    expect(utilities).toMatchObject({ dueDate: '2026-07-05', overdue: true })
    // Counted from the day the tool itself reports, in the household's timezone.
    expect(utilities.daysOverdue).toBe(
      Temporal.PlainDate.from(status.today).since('2026-07-05').days
    )
    expect(utilities.daysOverdue).toBeGreaterThan(0)
  })
})

test("get_bill_status explains one member's share on request only", async () => {
  const context = createAllMembersPaymentToolContext({
    rawText: 'почему 40?',
    replies: [],
    pending: []
  })
  const ask = async (args: Record<string, unknown>) =>
    (await executeAgentTool(context, { name: 'get_bill_status', arguments: args })).result
  expect(await ask({})).not.toHaveProperty('explanation')
  expect(await ask({ explain_member_id: 'dima' })).toMatchObject({
    explanation: { who: 'Дима', utilitiesShare: '40.00', remaining: '0.00' }
  })
  expect(await ask({ explain_member_id: 'ghost' })).toEqual({ error: 'unknown_member_id' })
})

describe('executeAgentTool get_payment_instructions', () => {
  test('quotes the remaining assignment and marks a settled bill paid', async () => {
    const context = createAllMembersPaymentToolContext({
      rawText: 'мне ещё нужно оплатить электричество?',
      replies: [],
      pending: []
    })
    const base = (await context.financeService.generateDashboard())!
    context.householdConfigurationRepository.listHouseholdUtilityCategories = async () => []
    for (const remaining of ['15.35', '0.00']) {
      context.financeService.generateDashboard = async () => ({
        ...base,
        utilityBillingPlan: {
          id: 'plan-1',
          version: 1,
          status: 'active',
          dueDate: '2026-07-05',
          updatedFromVersion: null,
          reason: null,
          memberSummaries: [],
          categories: [
            {
              utilityBillId: 'electricity',
              billName: 'Electricity',
              billTotal: Money.fromMajor('44.02', 'GEL'),
              assignedAmount: Money.fromMajor('16.68', 'GEL'),
              remainingAmount: Money.fromMajor(remaining, 'GEL'),
              assignedMemberId: 'ion',
              assignedDisplayName: 'Ион',
              paidAmount: Money.fromMajor('16.68', 'GEL'),
              isFullAssignment: false,
              splitGroupId: 'electricity-split'
            }
          ]
        }
      })
      const result = await executeAgentTool(context, {
        name: 'get_payment_instructions',
        arguments: {}
      })
      expect(result.result).toMatchObject({
        utilities: {
          assignedBills: [
            {
              assignedTo: 'ion',
              amount: `${remaining} GEL`,
              remaining: `${remaining} GEL`,
              paid: remaining === '0.00'
            }
          ]
        }
      })
      expect(result.result).toMatchObject({
        utilities: {
          perMember: expect.arrayContaining([
            {
              memberId: 'dima',
              name: 'Дима',
              payNow: '0.00 GEL',
              remaining: '0.00 GEL',
              paid: true,
              dueDate: '2026-07-05',
              windowOpen: true
            }
          ])
        }
      })
    }
  })
})

test.each([
  ['докинул 4 лари за эл-во', '4', '400'],
  ['докинул 4 тетри за эл-во', '0.04', '4'],
  ['докинул 4 лари 70 тетри за эл-во', '4.70', '470']
])('a named payment retains exact bill and amount: %s', async (rawText, amountMajor, minor) => {
  const pending: TelegramPendingActionRecord[] = []
  const context = createAllMembersPaymentToolContext({
    rawText,
    replies: [],
    pending
  })
  const base = (await context.financeService.generateDashboard())!
  context.financeService.generateDashboard = async () => ({
    ...base,
    utilityBillingPlan: {
      id: 'plan-1',
      version: 1,
      status: 'active',
      dueDate: '2026-07-05',
      updatedFromVersion: null,
      reason: null,
      memberSummaries: [],
      categories: [
        {
          utilityBillId: 'electricity',
          billName: 'Electricity',
          billTotal: Money.fromMajor('40.00', 'GEL'),
          assignedAmount: Money.fromMajor('10.00', 'GEL'),
          remainingAmount: Money.fromMajor('10.00', 'GEL'),
          assignedMemberId: 'stas',
          assignedDisplayName: 'Стас',
          paidAmount: Money.zero('GEL'),
          isFullAssignment: false,
          splitGroupId: 'electricity'
        }
      ]
    }
  })
  const result = await executeAgentTool(context, {
    name: 'propose_payment',
    arguments: { kind: 'utilities', amount_major: amountMajor, currency: 'GEL' }
  })
  expect(result.result).toMatchObject({ status: 'card_posted' })
  expect(pending[0]!.payload).toMatchObject({
    amountMinor: minor,
    utilityBillId: 'electricity',
    utilityBillName: 'Electricity'
  })
})

test('a rounding adjustment cannot be mistaken for a larger reported transfer', async () => {
  const pending: TelegramPendingActionRecord[] = []
  const context = createAllMembersPaymentToolContext({
    rawText: '4 тетри вместо 4 лари',
    replies: [],
    pending
  })
  context.financeService.getPayment = async () => ({
    id: 'rounding',
    cycleId: 'cycle',
    memberId: 'stas',
    kind: 'utilities',
    amountMinor: 4n,
    currency: 'GEL',
    recordedAt: instantFromIso('2026-07-06T09:00:00Z'),
    isRoundingAdjustment: true
  })
  const result = await executeAgentTool(context, {
    name: 'update_payment',
    arguments: { payment_id: 'rounding', amount_major: '4.00' }
  })
  expect(result.result).toMatchObject({ error: 'rounding_adjustment_not_actual_transfer' })
  expect(pending).toEqual([])
})

describe('executeAgentTool propose_payment', () => {
  test('passes an explicit period through billing and the stored confirmation card', async () => {
    const replies: Array<{ text: string; payload: unknown }> = []
    const pending: TelegramPendingActionRecord[] = []
    const context = createAllMembersPaymentToolContext({
      rawText: 'Оплатил коммуналку за июль',
      replies,
      pending
    })
    const base = context.financeService.generateDashboard
    const requested: (string | undefined)[] = []
    context.financeService.generateDashboard = async (period) => {
      requested.push(period)
      const dashboard = await base()
      if (!dashboard) return null
      return {
        ...dashboard,
        period: '2026-07',
        paymentPeriods: (dashboard.paymentPeriods ?? []).map((entry) => ({
          ...entry,
          period: '2026-07'
        }))
      }
    }
    const result = await executeAgentTool(context, {
      name: 'propose_payment',
      arguments: { kind: 'utilities', payer_member_id: 'alisa', period: '2026-07' }
    })
    expect((result.result as { status: string }).status).toBe('card_posted')
    expect(requested).toEqual(['2026-07'])
    expect(pending[0]?.payload.period).toBe('2026-07')
    expect(replies[0]?.text).toContain('за июль')
    expect(replies[0]?.text).not.toContain('2026')
  })
  test('expands "за всех" to every other member even when the model omits covered_member_ids', async () => {
    const replies: Array<{ text: string; payload: unknown }> = []
    const pending: TelegramPendingActionRecord[] = []
    const context = createAllMembersPaymentToolContext({
      rawText: 'Дима оплатил комуналку за всех',
      replies,
      pending
    })

    const result = await executeAgentTool(context, {
      name: 'propose_payment',
      arguments: {
        kind: 'utilities',
        payer_member_id: 'dima'
      }
    })

    expect((result.result as { status?: string }).status).toBe('card_posted')
    const cardLines = replies[0]?.text.split('\n') ?? []
    expect(cardLines).toContain('✅ <s>Дима</s> · уже оплачено')
    expect(cardLines).toContain('☑️ <b>Алиса</b>')
    expect(cardLines).toContain('☑️ <b>Ион</b>')
    expect(cardLines).toContain('☑️ <b>Стас</b>')
    const payload = pending[0]?.payload as
      | {
          members?: Array<{ memberId: string; paymentStatus: string; selected: boolean }>
        }
      | undefined
    expect(payload?.members?.map((member) => member.memberId).sort()).toEqual([
      'alisa',
      'dima',
      'ion',
      'stas'
    ])
  })
})

describe('executeAgentTool propose_payment without a month', () => {
  /** Who still owes each month; the current one, 2026-07, is before its rent reminder day. */
  async function propose(input: {
    owes: Record<string, string[]>
    kind?: 'rent' | 'utilities'
    rawText?: string
    args?: Record<string, unknown>
  }) {
    const kind = input.kind ?? 'rent'
    const pending: TelegramPendingActionRecord[] = []
    const replies: Array<{ text: string; payload: unknown }> = []
    const context = createAllMembersPaymentToolContext({
      rawText: input.rawText ?? 'за аренду',
      replies,
      pending
    })
    const base = (await context.financeService.generateDashboard())!
    const template = base.paymentPeriods![0]!
    const [utilities] = template.kinds
    const owed = utilities!.unresolvedMembers[0]!
    const unresolved = (month: string) =>
      (input.owes[month] ?? []).map((memberId) => ({ ...owed, memberId }))
    context.financeService.generateDashboard = async (period) => {
      const current = period ?? '2026-07'
      return {
        ...base,
        period: current,
        rentBillingState: {
          ...base.rentBillingState,
          memberSummaries: base.members.map(({ memberId, displayName }) => {
            const owes = (input.owes[current] ?? []).includes(memberId)
            const amount = Money.fromMajor('40.00', 'GEL')
            return {
              memberId,
              displayName,
              due: amount,
              paid: owes ? Money.zero('GEL') : amount,
              remaining: owes ? amount : Money.zero('GEL')
            }
          })
        },
        paymentPeriods: ['2026-07', '2026-06', '2026-05']
          .filter((month) => month <= current)
          .map((month) => ({
            ...template,
            period: month,
            isCurrentPeriod: month === current,
            kinds: [
              {
                ...utilities!,
                kind,
                // The real summary hides this month's rent until its reminder day.
                unresolvedMembers: kind === 'rent' && month === current ? [] : unresolved(month)
              }
            ]
          }))
      }
    }
    const result = await executeAgentTool(context, {
      name: 'propose_payment',
      arguments: { kind, ...input.args }
    })
    return { result: result.result, period: pending[0]?.payload.period, pending, replies }
  }

  test('takes the only open month, a past one or the current one before its reminder day', async () => {
    expect(await propose({ owes: { '2026-06': ['stas'], '2026-07': ['alisa'] } })).toMatchObject({
      result: { status: 'card_posted' },
      period: '2026-06'
    })
    expect(await propose({ owes: { '2026-07': ['stas'] } })).toMatchObject({
      result: { status: 'card_posted' },
      period: '2026-07'
    })
  })

  test('asks when arrears and this month are both open, and names them', async () => {
    const { result, pending } = await propose({
      owes: { '2026-06': ['stas'], '2026-07': ['stas'] }
    })
    expect(result).toMatchObject({
      error: 'several_unpaid_months',
      months: ['2026-06', '2026-07']
    })
    expect(pending).toEqual([])
  })

  test('looks at everyone the payment covers', async () => {
    const args = { covered_member_ids: ['alisa'] }
    const together = await propose({ owes: { '2026-06': ['stas'], '2026-07': ['alisa'] }, args })
    expect(together.result).toMatchObject({
      error: 'several_unpaid_months',
      months: ['2026-06', '2026-07']
    })
    expect(together.pending).toEqual([])
    expect((await propose({ owes: { '2026-06': ['stas', 'alisa'] }, args })).period).toBe('2026-06')
    // The payer is settled, but the housemate is not.
    expect((await propose({ owes: { '2026-06': ['alisa'] }, args })).period).toBe('2026-06')
  })

  test('assumes no month when nothing is open', async () => {
    for (const kind of ['rent', 'utilities'] as const) {
      const { result, pending, replies } = await propose({ owes: {}, kind })
      expect(result).toMatchObject({ error: 'no_unpaid_month', kind, currentMonth: '2026-07' })
      expect(pending).toEqual([])
      expect(replies).toEqual([])
    }
  })

  test('still takes an explicit month, and a sum the member wrote', async () => {
    const owes = { '2026-06': ['stas'], '2026-07': ['stas'] }
    expect((await propose({ owes, args: { period: '2026-07' } })).period).toBe('2026-07')
    const withSum = await propose({
      owes: { '2026-06': ['stas'] },
      rawText: 'за аренду 25 лари',
      args: { amount_major: '25', currency: 'GEL' }
    })
    expect(withSum.pending[0]?.payload).toMatchObject({ period: '2026-06', amountMinor: '2500' })
  })

  test('does not book advance rent to a later month while this one is unpaid', async () => {
    const ahead = { period: '2026-08' }
    const early = await propose({
      owes: { '2026-07': ['stas'], '2026-08': ['stas'] },
      rawText: 'заплатил аренду заранее',
      args: ahead
    })
    expect(early.result).toMatchObject({ error: 'current_month_rent_unpaid', month: '2026-07' })
    expect(early.pending).toEqual([])

    const settled = await propose({
      owes: { '2026-08': ['stas'] },
      rawText: 'заплатил аренду заранее',
      args: ahead
    })
    expect(settled.period).toBe('2026-08')
    const named = await propose({
      owes: { '2026-07': ['stas'], '2026-08': ['stas'] },
      rawText: 'заплатил аренду за август заранее',
      args: ahead
    })
    expect(named.period).toBe('2026-08')
  })
})

describe('executeAgentTool propose_purchase', () => {
  function setup(
    options: {
      failOn?: string
      postCard?: () => Promise<void>
      historyRepository?: AgentToolContext['historyRepository']
    } = {}
  ) {
    const notices: string[] = []
    const replies: Array<{ text: string; payload: unknown }> = []
    const context = createAllMembersPaymentToolContext({
      rawText: 'Порошок: 6.99 / Губки 9.95',
      replies,
      pending: []
    })
    if (options.historyRepository) context.historyRepository = options.historyRepository
    context.postCard = async (text) => {
      await options.postCard?.()
      notices.push(text)
    }
    const saved = new Map<number, string | null>()
    context.purchaseRepository = {
      saveWithInterpretation: async (
        record: { messageItem?: number },
        purchase: { itemDescription: string | null; amountMinor: bigint | null }
      ) => {
        const item = record.messageItem ?? 0
        if (purchase.itemDescription === options.failOn) throw new Error('database is down')
        if (saved.has(item)) return { status: 'duplicate' }
        saved.set(item, purchase.itemDescription)
        return {
          status: 'pending_confirmation',
          purchaseMessageId: `purchase-${item}`,
          parsedAmountMinor: purchase.amountMinor,
          parsedCurrency: 'GEL',
          parsedItemDescription: purchase.itemDescription,
          payerMemberId: 'stas',
          payerDisplayName: 'Стас',
          amountSource: 'explicit',
          calculationExplanation: null,
          parserConfidence: 95,
          parserMode: 'llm',
          participants: []
        }
      }
    } as never
    const propose = (items: unknown) =>
      executeAgentTool(context, { name: 'propose_purchase', arguments: { items } })
    return { propose, replies, saved, notices }
  }
  const both = [
    { description: 'Порошок', amount_major: '6.99' },
    { description: 'Губки', amount_major: '9.95' }
  ]

  test('posts a card per item, once per message', async () => {
    const { propose, replies, saved } = setup()
    expect((await propose(both)).cardPosted).toBe(true)
    expect([...saved]).toEqual([
      [0, 'Порошок'],
      [1, 'Губки']
    ])
    expect(replies).toHaveLength(2)
    expect(replies[1]!.text).toContain('Губки')

    expect((await propose(both)).cardPosted).toBe(false)
    expect(replies).toHaveLength(2)
  })

  test('posts nothing when an item is wrong or the list is too long', async () => {
    const { propose, replies } = setup()
    expect((await propose([both[0], { description: 'Губки', amount_major: '0' }])).result).toEqual({
      error: 'invalid_amount',
      item: 2,
      nothingPosted: true
    })
    expect((await propose(Array(6).fill(both[0]))).result).toMatchObject({
      error: 'too_many_purchases'
    })
    expect((await propose([])).result).toEqual({ error: 'items_required' })
    expect(replies).toEqual([])
  })

  test('tells the member itself which card is missing, and ends the turn', async () => {
    const { propose, replies, notices } = setup({ failOn: 'Порошок' })
    expect((await propose(both)).cardPosted).toBe(true)
    expect(replies).toHaveLength(1)
    expect(notices).toEqual([
      '⚠️ Не получилось показать карточку: Порошок. Пришлите это ещё раз новым сообщением.'
    ])

    const alone = setup({ failOn: 'Порошок' })
    expect((await alone.propose([both[0]])).cardPosted).toBe(true)
    expect(alone.notices).toHaveLength(1)
  })

  test('a card that is out counts as posted even if the chat history was not saved', async () => {
    const { propose, replies, notices } = setup({
      historyRepository: {
        saveMessage: () => Promise.reject(new Error('database is down'))
      } as never
    })
    expect((await propose([both[0]])).cardPosted).toBe(true)
    expect(replies).toHaveLength(1)
    expect(notices).toEqual([])
  })

  test('fails the whole turn when even that cannot be said', async () => {
    const { propose } = setup({
      failOn: 'Порошок',
      postCard: () => Promise.reject(new Error('Telegram is down'))
    })
    await expect(propose(both)).rejects.toBeInstanceOf(ToolSessionAbortedError)
  })
})

test('mergePurchaseCalls joins calls only when the same member paid', () => {
  const merge = mergePurchaseCalls('stas')
  const [soap, sponge] = [{ description: 'Порошок' }, { description: 'Губки' }]
  expect(merge('propose_purchase', { items: [soap] }, { items: [sponge] })).toEqual({
    items: [soap, sponge]
  })
  expect(
    merge('propose_purchase', { items: [soap], payer_member_id: 'stas' }, { items: [sponge] })
  ).toEqual({ items: [soap, sponge], payer_member_id: 'stas' })
  expect(
    merge('propose_purchase', { items: [soap] }, { items: [sponge], payer_member_id: 'ion' })
  ).toBeNull()
  expect(merge('propose_payment', { items: [soap] }, { items: [sponge] })).toBeNull()
  expect(merge('propose_purchase', { items: [soap] }, {})).toBeNull()
  expect(merge('propose_purchase', { items: [soap] }, { items: [{ ...soap }] })).toEqual({
    items: [soap]
  })
  expect(merge('propose_purchase', { items: [soap, sponge] }, { items: [soap] })).toEqual({
    items: [soap, sponge, soap]
  })
  expect(merge('propose_purchase', { items: [soap, soap] }, { items: [sponge] })).toEqual({
    items: [soap, soap, sponge]
  })
})

describe('leavesChangeUndone', () => {
  const undone = (
    cardFrom: ToolSessionCall,
    rest: { droppedCalls?: string[]; unansweredCalls?: ToolSessionCall[] }
  ) =>
    leavesChangeUndone(
      { text: null, cardPosted: true, toolCallCount: 1, totalTokens: 0, cardFrom, ...rest },
      'stas'
    )
  const payment = (args: Record<string, unknown> = {}) => ({
    name: 'propose_payment',
    arguments: args
  })
  const purchase = (count: number, args: Record<string, unknown> = {}) => ({
    name: 'propose_purchase',
    arguments: { items: Array(count).fill({ description: 'Мыло' }), ...args }
  })

  test('a change dropped from the same answer counts, a lookup does not', () => {
    expect(undone(purchase(1), { droppedCalls: ['propose_payment'] })).toBe(true)
    expect(undone(purchase(1), { droppedCalls: ['get_bill_status'] })).toBe(false)
  })

  test.each([
    ['a payment before a purchase card', payment({ kind: 'rent' }), purchase(1), true],
    ['a purchase before a payment card', purchase(1), payment({ kind: 'rent' }), true],
    ['rent before utilities', payment({ kind: 'rent' }), payment({ kind: 'utilities' }), true],
    [
      'one utility bill before another',
      payment({ kind: 'utilities', utility_bill_id: 'gas' }),
      payment({ kind: 'utilities', utility_bill_id: 'water' }),
      true
    ],
    [
      'another member’s payment',
      payment({ kind: 'rent', payer_member_id: 'ion' }),
      payment({ kind: 'rent' }),
      true
    ],
    ['a longer purchase list', purchase(2), purchase(1), true],
    [
      'the same payment with the month added',
      payment({ kind: 'rent' }),
      payment({ kind: 'rent', period: '2026-12', payer_member_id: 'stas' }),
      false
    ],
    ['the same payment with the kind added', payment(), payment({ kind: 'rent' }), false],
    ['the same purchases, corrected', purchase(2), purchase(2), false],
    [
      'the right tool found later',
      payment({ kind: 'rent' }),
      { name: 'update_payment', arguments: {} },
      false
    ]
  ] as const)('refused in an earlier answer: %s', (_case, refused, posted, expected) => {
    expect(undone(posted, { unansweredCalls: [refused] })).toBe(expected)
  })
})

describe('admin rent agent tool', () => {
  test('is only exposed to admins', () => {
    const adminTools = agentToolDefinitions({
      purchaseToolsAvailable: false,
      adminToolsAvailable: true,
      factToolsAvailable: false
    })
    const memberTools = agentToolDefinitions({
      purchaseToolsAvailable: false,
      adminToolsAvailable: false,
      factToolsAvailable: false
    })

    expect(adminTools.some((tool) => tool.name === 'propose_period_rent')).toBe(true)
    expect(memberTools.some((tool) => tool.name === 'propose_period_rent')).toBe(false)
    expect(adminTools.some((tool) => tool.name === 'get_rent_settings')).toBe(true)
    expect(memberTools.some((tool) => tool.name === 'get_rent_settings')).toBe(true)
  })

  test('creates one confirmation-gated action for multiple periods', async () => {
    const pending: TelegramPendingActionRecord[] = []
    const context = createAllMembersPaymentToolContext({
      rawText: 'Поставь аренду 800 долларов за июль и август',
      replies: [],
      pending
    })
    const cards: string[] = []
    context.postCard = async (text) => {
      cards.push(text)
    }

    const result = await executeAgentTool(context, {
      name: 'propose_period_rent',
      arguments: {
        amount_major: '800',
        currency: 'USD',
        periods: ['2026-07', '2026-08']
      }
    })

    expect(result.cardPosted).toBe(true)
    expect((result.result as { nothingChangedYet?: boolean }).nothingChangedYet).toBe(true)
    expect(cards[0]).toBe('🤖 Поставить аренду $800 на июль и август?')
    expect(pending[0]?.action).toBe('agent_action')
    expect(pending[0]?.payload).toMatchObject({
      actionType: 'set_period_rent',
      params: {
        amountMajor: '800.00',
        currency: 'USD',
        periods: ['2026-07', '2026-08']
      }
    })
  })

  test('rejects direct invocation for a non-admin', async () => {
    const context = createAllMembersPaymentToolContext({ rawText: '', replies: [], pending: [] })
    context.senderMember = { ...context.senderMember, isAdmin: false }

    const result = await executeAgentTool(context, {
      name: 'propose_period_rent',
      arguments: { amount_major: '800', currency: 'USD', periods: ['2026-07'] }
    })

    expect(result.result).toEqual({ error: 'admin_required' })
  })

  test('requires the confirming actor to still be an admin', () => {
    const payload: AgentActionPayload = {
      actionId: 'action-1',
      actionType: 'set_period_rent',
      householdId: 'household-1',
      requesterTelegramUserId: '10004',
      locale: 'en',
      summaryText: 'set rent',
      params: {}
    }

    expect(
      canResolveAgentAction({
        payload,
        actorTelegramUserId: '10004',
        actorIsAdmin: false
      })
    ).toBe(false)
    expect(
      canResolveAgentAction({
        payload,
        actorTelegramUserId: '10005',
        actorIsAdmin: true
      })
    ).toBe(true)
  })
})

describe('rent settings agent context', () => {
  function contextWithRentSchedule(): AgentToolContext {
    const context = createAllMembersPaymentToolContext({ rawText: '', replies: [], pending: [] })
    const baseFinanceService = context.financeService
    context.financeService = {
      ...baseFinanceService,
      generateDashboard: async () => {
        const dashboard = await baseFinanceService.generateDashboard()
        return dashboard
          ? {
              ...dashboard,
              rentSourceAmount: Money.fromMajor('800', 'USD'),
              rentDisplayAmount: Money.fromMajor('2160', 'GEL')
            }
          : null
      },
      getAdminCycleState: async (period: string) => ({
        cycle: null,
        rentRule:
          period === '2026-07' || period === '2026-08'
            ? { amountMinor: 80000n, currency: 'USD' as const }
            : null,
        utilityBills: []
      })
    } as FinanceCommandService
    return context
  }

  test('separates the household default from current and next period overrides', async () => {
    const result = await executeAgentTool(contextWithRentSchedule(), {
      name: 'get_rent_settings',
      arguments: {}
    })

    expect(result.result).toEqual({
      defaultAmount: '700.00 USD',
      periods: [
        { period: '2026-07', amount: '800.00 USD', source: 'period_override' },
        { period: '2026-08', amount: '800.00 USD', source: 'period_override' }
      ]
    })
  })

  test('uses the default for an unconfigured requested period and rejects malformed periods', async () => {
    const context = contextWithRentSchedule()
    const configured = await executeAgentTool(context, {
      name: 'get_rent_settings',
      arguments: { periods: ['2026-09'] }
    })
    const malformed = await executeAgentTool(context, {
      name: 'get_rent_settings',
      arguments: { periods: ['September'] }
    })
    const wrongShape = await executeAgentTool(context, {
      name: 'get_rent_settings',
      arguments: { periods: '2026-09' }
    })

    expect(configured.result).toEqual({
      defaultAmount: '700.00 USD',
      periods: [{ period: '2026-09', amount: '700.00 USD', source: 'household_default' }]
    })
    expect(malformed.result).toEqual({ error: 'invalid_period_use_yyyy_mm' })
    expect(wrongShape.result).toEqual({ error: 'periods_must_be_an_array' })
  })

  test('labels rent as a default in household info instead of presenting it as current rent', async () => {
    const result = await executeAgentTool(contextWithRentSchedule(), {
      name: 'get_household_info',
      arguments: {}
    })
    const payload = result.result as {
      settings: Record<string, unknown>
      rentSettings: { periods: Array<Record<string, unknown>> }
      botCapabilities: string
    }

    expect(payload.settings.defaultRentAmount).toBe('700.00 USD')
    expect(payload.settings.rentAmount).toBeUndefined()
    expect(payload.botCapabilities).not.toContain('Cannot:')
    expect(payload.rentSettings.periods[0]).toEqual({
      period: '2026-07',
      amount: '800.00 USD',
      source: 'period_override'
    })
  })

  test('reports missing rent as unconfigured instead of a zero-value override', async () => {
    const context = createAllMembersPaymentToolContext({ rawText: '', replies: [], pending: [] })
    const baseRepository = context.householdConfigurationRepository
    const baseFinanceService = context.financeService
    context.householdConfigurationRepository = {
      ...baseRepository,
      getHouseholdBillingSettings: async (householdId: string) => ({
        ...(await baseRepository.getHouseholdBillingSettings(householdId)),
        rentAmountMinor: null
      })
    } as HouseholdConfigurationRepository
    context.financeService = {
      ...baseFinanceService,
      generateDashboard: async () => {
        const dashboard = await baseFinanceService.generateDashboard()
        return dashboard
          ? {
              ...dashboard,
              rentSourceAmount: Money.zero('USD'),
              rentDisplayAmount: Money.zero('GEL')
            }
          : null
      },
      getAdminCycleState: async () => ({ cycle: null, rentRule: null, utilityBills: [] })
    } as FinanceCommandService

    const result = await executeAgentTool(context, {
      name: 'get_rent_settings',
      arguments: {}
    })

    expect(result.result).toEqual({
      defaultAmount: null,
      periods: [
        { period: '2026-07', amount: null, source: 'unconfigured' },
        { period: '2026-08', amount: null, source: 'unconfigured' }
      ]
    })
  })
})

function createFactToolContext(input: {
  facts: HouseholdFactRecord[]
  pending: TelegramPendingActionRecord[]
  cards: string[]
  isAdmin?: boolean
}): AgentToolContext {
  const context = createAllMembersPaymentToolContext({
    rawText: 'бот, запомни пароль от вайфая',
    replies: [],
    pending: input.pending
  })

  context.householdConfigurationRepository = {
    ...context.householdConfigurationRepository,
    listHouseholdFacts: async () => input.facts,
    upsertHouseholdFact: async ({ key, title, body, updatedByMemberId }) => {
      const fact: HouseholdFactRecord = {
        id: `fact-${key}`,
        householdId: 'household-1',
        key,
        title,
        body,
        updatedByMemberId: updatedByMemberId ?? null,
        createdAt: instantFromIso('2026-07-06T19:00:00.000Z'),
        updatedAt: instantFromIso('2026-07-06T19:00:00.000Z')
      }
      const index = input.facts.findIndex((entry) => entry.key === key)
      if (index >= 0) {
        input.facts[index] = fact
      } else {
        input.facts.push(fact)
      }
      return fact
    },
    deleteHouseholdFact: async (_householdId, key) => {
      const index = input.facts.findIndex((entry) => entry.key === key)
      if (index < 0) {
        return false
      }
      input.facts.splice(index, 1)
      return true
    }
  } as HouseholdConfigurationRepository
  context.postCard = async (text) => {
    input.cards.push(text)
  }
  if (input.isAdmin === false) {
    context.senderMember = { ...context.senderMember, isAdmin: false }
  }

  return context
}

function storedFact(key: string, title: string, body: string): HouseholdFactRecord {
  return {
    id: `fact-${key}`,
    householdId: 'household-1',
    key,
    title,
    body,
    updatedByMemberId: null,
    createdAt: instantFromIso('2026-07-01T10:00:00.000Z'),
    updatedAt: instantFromIso('2026-07-01T10:00:00.000Z')
  }
}

describe('household fact agent tools', () => {
  test('are exposed only when the repository supports facts', () => {
    const withFacts = agentToolDefinitions({
      purchaseToolsAvailable: false,
      adminToolsAvailable: false,
      factToolsAvailable: true
    })
    const withoutFacts = agentToolDefinitions({
      purchaseToolsAvailable: false,
      adminToolsAvailable: false,
      factToolsAvailable: false
    })

    expect(withFacts.map((tool) => tool.name)).toContain('get_household_facts')
    expect(withFacts.map((tool) => tool.name)).toContain('set_household_fact')
    expect(withFacts.map((tool) => tool.name)).toContain('delete_household_fact')
    expect(withoutFacts.map((tool) => tool.name)).not.toContain('get_household_facts')
  })

  test('get_household_facts returns every fact when no keys are requested', async () => {
    const context = createFactToolContext({
      facts: [
        storedFact('wifi', 'Wi-Fi', 'Сеть Kojori, пароль hunter2'),
        storedFact('trash-day', 'Мусор', 'Вывозят по вторникам и пятницам')
      ],
      pending: [],
      cards: []
    })

    const result = await executeAgentTool(context, { name: 'get_household_facts', arguments: {} })

    expect(result.result).toEqual({
      facts: [
        { key: 'wifi', title: 'Wi-Fi', body: 'Сеть Kojori, пароль hunter2' },
        { key: 'trash-day', title: 'Мусор', body: 'Вывозят по вторникам и пятницам' }
      ]
    })
  })

  test('get_household_facts reports unknown keys instead of inventing answers', async () => {
    const context = createFactToolContext({
      facts: [storedFact('wifi', 'Wi-Fi', 'пароль hunter2')],
      pending: [],
      cards: []
    })

    const result = await executeAgentTool(context, {
      name: 'get_household_facts',
      arguments: { keys: ['wifi', 'Door Code'] }
    })

    expect(result.result).toEqual({
      facts: [{ key: 'wifi', title: 'Wi-Fi', body: 'пароль hunter2' }],
      missing: ['door-code']
    })
  })

  test('set_household_fact posts a confirmation card and stores nothing yet', async () => {
    const facts: HouseholdFactRecord[] = []
    const pending: TelegramPendingActionRecord[] = []
    const cards: string[] = []
    const context = createFactToolContext({ facts, pending, cards })

    const result = await executeAgentTool(context, {
      name: 'set_household_fact',
      arguments: { key: 'wifi', title: 'Wi-Fi', body: 'Сеть Kojori, пароль hunter2' }
    })

    expect(result.cardPosted).toBe(true)
    expect(facts).toHaveLength(0)
    expect(cards[0]).toContain('Запомнить «Wi-Fi»')

    const payload = pending[0]?.payload as AgentActionPayload | undefined
    expect(payload?.actionType).toBe('set_household_fact')
    expect(payload?.params).toEqual({
      key: 'wifi',
      title: 'Wi-Fi',
      body: 'Сеть Kojori, пароль hunter2',
      actorMemberId: 'stas'
    })
  })

  test('set_household_fact summarizes a replacement with the previous body', async () => {
    const cards: string[] = []
    const context = createFactToolContext({
      facts: [storedFact('wifi', 'Wi-Fi', 'старый пароль')],
      pending: [],
      cards
    })

    await executeAgentTool(context, {
      name: 'set_household_fact',
      arguments: { key: 'wifi', title: 'Wi-Fi', body: 'новый пароль' }
    })

    expect(cards[0]).toContain('было: старый пароль')
    expect(cards[0]).toContain('новый пароль')
  })

  test('set_household_fact rejects a key that cannot be slugged', async () => {
    const context = createFactToolContext({ facts: [], pending: [], cards: [] })

    const result = await executeAgentTool(context, {
      name: 'set_household_fact',
      arguments: { key: 'пароль', title: 'Пароль', body: 'hunter2' }
    })

    expect(result.result).toEqual({ error: 'key_must_be_a_latin_slug' })
  })

  test('set_household_fact refuses to grow the knowledge base past the limit', async () => {
    const facts = Array.from({ length: HOUSEHOLD_FACT_LIMIT }, (_, index) =>
      storedFact(`fact-${index}`, `Fact ${index}`, 'body')
    )
    const context = createFactToolContext({ facts, pending: [], cards: [] })

    const result = await executeAgentTool(context, {
      name: 'set_household_fact',
      arguments: { key: 'wifi', title: 'Wi-Fi', body: 'hunter2' }
    })

    expect(result.result).toEqual({ error: 'fact_limit_reached' })
  })

  test('delete_household_fact requires an existing key', async () => {
    const context = createFactToolContext({
      facts: [storedFact('wifi', 'Wi-Fi', 'hunter2')],
      pending: [],
      cards: []
    })

    const result = await executeAgentTool(context, {
      name: 'delete_household_fact',
      arguments: { key: 'door-code' }
    })

    expect(result.result).toEqual({ error: 'unknown_fact_key', knownKeys: ['wifi'] })
  })

  test('delete_household_fact posts a confirmation card for a known key', async () => {
    const facts = [storedFact('wifi', 'Wi-Fi', 'hunter2')]
    const pending: TelegramPendingActionRecord[] = []
    const cards: string[] = []
    const context = createFactToolContext({ facts, pending, cards })

    const result = await executeAgentTool(context, {
      name: 'delete_household_fact',
      arguments: { key: 'WiFi' }
    })

    expect(result.cardPosted).toBe(true)
    expect(facts).toHaveLength(1)
    expect(cards[0]).toContain('Забыть «Wi-Fi»')
    expect((pending[0]?.payload as AgentActionPayload | undefined)?.params).toEqual({ key: 'wifi' })
  })
})

describe('executeAgentAction household facts', () => {
  test('stores the fact on confirm', async () => {
    const facts: HouseholdFactRecord[] = []
    const context = createFactToolContext({ facts, pending: [], cards: [] })

    const succeeded = await executeAgentAction(
      context.financeService,
      {
        actionId: 'a1',
        actionType: 'set_household_fact',
        householdId: 'household-1',
        requesterTelegramUserId: '10004',
        locale: 'ru',
        summaryText: 'запомнить «Wi-Fi»',
        params: { key: 'wifi', title: 'Wi-Fi', body: 'hunter2', actorMemberId: 'stas' }
      },
      context.householdConfigurationRepository
    )

    expect(succeeded).toBe(true)
    expect(facts).toEqual([
      expect.objectContaining({ key: 'wifi', body: 'hunter2', updatedByMemberId: 'stas' })
    ])
  })

  test('deletes the fact on confirm', async () => {
    const facts = [storedFact('wifi', 'Wi-Fi', 'hunter2')]
    const context = createFactToolContext({ facts, pending: [], cards: [] })

    const succeeded = await executeAgentAction(
      context.financeService,
      {
        actionId: 'a2',
        actionType: 'delete_household_fact',
        householdId: 'household-1',
        requesterTelegramUserId: '10004',
        locale: 'ru',
        summaryText: 'забыть «Wi-Fi»',
        params: { key: 'wifi' }
      },
      context.householdConfigurationRepository
    )

    expect(succeeded).toBe(true)
    expect(facts).toEqual([])
  })

  test('fails when the repository cannot store facts', async () => {
    const context = createFactToolContext({ facts: [], pending: [], cards: [] })

    const succeeded = await executeAgentAction(context.financeService, {
      actionId: 'a3',
      actionType: 'set_household_fact',
      householdId: 'household-1',
      requesterTelegramUserId: '10004',
      locale: 'ru',
      summaryText: 'запомнить «Wi-Fi»',
      params: { key: 'wifi', title: 'Wi-Fi', body: 'hunter2' }
    })

    expect(succeeded).toBe(false)
  })
})

test.each(['paid Electricity and Internet 9 GEL', 'оплатил электричество и интернет 9 лари'])(
  'multiple provider names never assign all money to the first provider: %s',
  async (rawText) => {
    const pending: TelegramPendingActionRecord[] = []
    const context = createAllMembersPaymentToolContext({ rawText, replies: [], pending })
    const result = await executeAgentTool(context, {
      name: 'propose_payment',
      arguments: { kind: 'utilities', amount_major: '9', currency: 'GEL' }
    })
    expect(result.result).toMatchObject({
      status: 'no_action',
      reason: 'multiple_utility_bills_need_separate_amounts'
    })
    expect(pending).toEqual([])
  }
)
test.each(['paid electricity -4 GEL', 'paid electricity 4.001 GEL'])(
  'the assistant cannot replace malformed money with a planned amount: %s',
  async (rawText) => {
    const pending: TelegramPendingActionRecord[] = []
    const context = createAllMembersPaymentToolContext({ rawText, replies: [], pending })
    expect(
      (
        await executeAgentTool(context, {
          name: 'propose_payment',
          arguments: { kind: 'utilities' }
        })
      ).result
    ).toMatchObject({ error: 'invalid_amount' })
    expect(pending).toEqual([])
  }
)

test('a named payment above the supplier remainder asks for clarification before posting a card', async () => {
  const pending: TelegramPendingActionRecord[] = []
  const context = createAllMembersPaymentToolContext({
    rawText: 'докинул 10 лари за электричество',
    replies: [],
    pending
  })
  const base = (await context.financeService.generateDashboard())!
  context.financeService.generateDashboard = async () => ({
    ...base,
    utilityBillingPlan: {
      id: 'plan',
      version: 1,
      status: 'active',
      dueDate: '2026-07-05',
      updatedFromVersion: null,
      reason: null,
      memberSummaries: [],
      categories: [
        {
          utilityBillId: 'electricity',
          billName: 'Electricity',
          billTotal: Money.fromMajor('40', 'GEL'),
          assignedAmount: Money.fromMajor('10', 'GEL'),
          remainingAmount: Money.fromMajor('6', 'GEL'),
          assignedMemberId: 'stas',
          assignedDisplayName: 'Стас',
          paidAmount: Money.fromMajor('34', 'GEL'),
          isFullAssignment: false,
          splitGroupId: 'electricity'
        }
      ],
      vendorPayments: [
        {
          id: 'paid',
          utilityBillId: 'electricity',
          billName: 'Electricity',
          payerMemberId: 'dima',
          payerDisplayName: 'Дима',
          amount: Money.fromMajor('34', 'GEL'),
          gift: Money.zero('GEL'),
          recordedByMemberId: 'dima',
          fromPaymentRecord: false,
          matchedPlan: true,
          recordedAt: instantFromIso('2026-07-06T09:00:00Z')
        }
      ]
    }
  })
  expect(
    (
      await executeAgentTool(context, {
        name: 'propose_payment',
        arguments: { kind: 'utilities', amount_major: '10', currency: 'GEL' }
      })
    ).result
  ).toMatchObject({ status: 'no_action', reason: 'payment_exceeds_remaining_supplier_balance' })
  expect(pending).toEqual([])
})

describe('executeAgentTool get_purchase_review', () => {
  const reviewContext = (chatType: 'private' | 'supergroup') => {
    const context = createAllMembersPaymentToolContext({
      rawText: 'почему нет счёта?',
      replies: [],
      pending: []
    })
    const me = context.senderMember.id
    const progress = { toReview: 0, signOffOwed: false, objections: 0 }
    return {
      ...context,
      ctx: { ...context.ctx, chat: { id: 1, type: chatType } } as never,
      financeService: {
        ...context.financeService,
        listMembers: async () => [
          { ...context.senderMember, displayName: 'Стас' },
          { ...context.senderMember, id: 'ion', displayName: 'Ион' }
        ],
        purchaseReviews: {
          overview: async () => [
            {
              billingPeriod: '2026-12',
              kind: 'utilities',
              closedForPurchases: true,
              closesOn: '2026-12-01',
              purchaseCount: 4,
              toReview: 1,
              shareRose: 0,
              signedOff: false,
              canSignOff: false,
              myObjections: 0,
              objectionsToMine: 0,
              members: [
                { ...progress, memberId: me, toReview: 1 },
                { ...progress, memberId: 'ion' }
              ]
            }
          ],
          view: async () => ({
            status: 'pending',
            items: [
              {
                state: 'to_review',
                description: 'Вино',
                amountMinor: 6400n,
                shareMinor: 3200n,
                currency: 'GEL'
              },
              { state: 'confirmed', description: 'Хлеб' }
            ]
          })
        }
      }
    } as unknown as AgentToolContext
  }
  const run = async (chatType: 'private' | 'supergroup') =>
    (
      await executeAgentTool(reviewContext(chatType), {
        name: 'get_purchase_review',
        arguments: {}
      })
    ).result as { bills: { sender: object; done: string[]; waitingFor: string[] }[] }

  test('says in the group who the bill waits for, and keeps sums out of it', async () => {
    const [bill] = (await run('supergroup')).bills
    expect(bill).toMatchObject({ done: ['Ион'], waitingFor: ['Стас'] })
    expect(bill!.sender).toEqual({
      purchasesToCheck: 1,
      finalApprovalLeft: false
    })
  })

  test('lists in private what the member still has to check, with their share', async () => {
    const [bill] = (await run('private')).bills
    expect(bill!.sender).toMatchObject({
      toCheck: [{ title: 'Вино', price: '64.00 GEL', share: '32.00 GEL' }]
    })
  })
})

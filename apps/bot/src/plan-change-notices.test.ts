import { describe, expect, test } from 'bun:test'

import { Temporal } from '@household/domain'
import type { FinanceUtilityBillingPlanRecord } from '@household/ports'

import { createPlanChangeNoticeService } from './plan-change-notices'

const clock = { now: Temporal.Instant.from('2026-12-07T10:00:00Z') }

function plan(
  version: number,
  toPay: Record<string, bigint>,
  options: {
    purchaseIds?: string[]
    createdAt?: string
    announcedAt?: string
    status?: FinanceUtilityBillingPlanRecord['status']
  } = {}
): FinanceUtilityBillingPlanRecord {
  return {
    id: `plan-${version}`,
    householdId: 'h',
    cycleId: 'dec',
    version,
    status: options.status ?? 'active',
    dueDate: '2026-12-05',
    currency: 'GEL',
    maxCategoriesPerMemberApplied: 3,
    updatedFromPlanId: null,
    reason: null,
    payload: {
      categories: [],
      purchaseIds: options.purchaseIds ?? [],
      memberSummaries: Object.entries(toPay).map(([memberId, minor]) => ({
        memberId,
        fairShareMinor: minor.toString(),
        vendorPaidMinor: '0',
        assignedThisCycleMinor: minor.toString(),
        projectedDeltaAfterPlanMinor: '0'
      })),
      fairShareByMember: [],
      preferredUtilityPayerMemberId: null
    },
    createdAt: Temporal.Instant.from(options.createdAt ?? '2026-12-07T09:00:00Z'),
    announcedAt: options.announcedAt ? Temporal.Instant.from(options.announcedAt) : null
  }
}

function setup(
  plans: FinanceUtilityBillingPlanRecord[],
  options: {
    claimLost?: boolean
    noCards?: boolean
    refreshFails?: boolean
    dashboardFails?: boolean
    failFirstBuilds?: number
    onBuild?: () => void
    /** The transport can post a new plan card. */
    repost?: boolean
    /** A /bill card sent after the newest plan was drawn. */
    freshCard?: boolean
    registerFails?: boolean
    /** The month the fixture's contribution was made in. */
    contributionPeriod?: string
  } = {}
) {
  const sent: { text: string; replyToMessageId: string | null }[] = []
  const refreshed: string[] = []
  const frozen: { messageIds: string[]; amounts: string[]; replacement: string | null }[] = []
  const registered: string[] = []
  let builds = 0
  const service = createPlanChangeNoticeService({
    householdConfigurationRepository: {
      listHouseholdTargets: async () =>
        [{ householdId: 'h', telegramChatId: '-100', locale: 'ru' }] as never,
      getHouseholdTopicBinding: async () =>
        ({
          householdId: 'h',
          role: 'payments',
          telegramThreadId: '136',
          topicName: 'Оплаты'
        }) as never
    },
    financeRepositoryForHousehold: () => ({
      listUtilityBillingPlansForCycle: async () => plans,
      async markUtilityBillingPlanAnnounced(planId, at) {
        if (options.claimLost) return false
        const target = plans.find((entry) => entry.id === planId)!
        if (target.announcedAt) return false
        target.announcedAt = at
        return true
      }
    }),
    financeServiceForHousehold: () => ({
      getOpenCycle: async () => ({ id: 'dec', period: '2026-12', currency: 'GEL' }),
      generateDashboard: async () => {
        builds += 1
        if (options.dashboardFails || builds <= (options.failFirstBuilds ?? 0)) {
          throw new Error('db down')
        }
        options.onBuild?.()
        return {
          paymentBalanceAdjustmentPolicy: 'utilities',
          members: [
            { memberId: 'alisa', displayName: 'Алиса' },
            { memberId: 'dima', displayName: 'Дима' },
            { memberId: 'stas', displayName: 'Стас' }
          ],
          ledger: [
            { id: 'food', kind: 'purchase', title: 'Корм для обезьяны', actorDisplayName: 'Дима' },
            { id: 'cash', kind: 'transfer', title: 'Перевод', actorDisplayName: 'Ион' }
          ],
          balanceMovements: [
            ['stas', 3000n],
            ['alisa', -1500n],
            ['dima', -1500n]
          ].map(([memberId, amountMinor]) => ({
            memberId,
            period: options.contributionPeriod ?? '2026-12',
            kind: 'contribution',
            sourceId: 'gift',
            title: 'газ',
            byMemberId: 'stas',
            sourceAmountMinor: 3000n,
            amountMinor
          }))
        } as never
      }
    }),
    livePaymentCardService: {
      async freeze(input) {
        frozen.push({
          messageIds: input.cards.map((card) => card.telegramMessageId),
          amounts: input.plan.members.map((member) => `${member.name} ${member.amountMinor}`),
          replacement: input.replacement?.messageId ?? null
        })
      },
      async register(input) {
        if (options.registerFails) throw new Error('db down')
        registered.push(input.telegramMessageId)
      },
      refresh: async (input) => {
        refreshed.push(input.period)
        if (options.refreshFails) throw new Error('telegram down')
        return ['777']
      }
    },
    paymentCardRepository: {
      listPaymentCards: async () =>
        options.noCards
          ? []
          : ([
              {
                surface: 'bill-photo',
                telegramChatId: '-100',
                telegramThreadId: '136',
                telegramMessageId: '777',
                createdAt: Temporal.Instant.from('2026-12-06T10:00:00Z'),
                updatedAt: Temporal.Instant.from('2026-12-06T10:00:00Z')
              },
              ...(options.freshCard
                ? [
                    {
                      surface: 'bill-photo',
                      telegramChatId: '-100',
                      telegramThreadId: '136',
                      telegramMessageId: '800',
                      createdAt: Temporal.Instant.from('2026-12-07T09:30:00Z'),
                      updatedAt: Temporal.Instant.from('2026-12-07T09:30:00Z')
                    }
                  ]
                : []),
              {
                surface: 'instruction',
                telegramChatId: '-100',
                telegramThreadId: '136',
                telegramMessageId: '700',
                createdAt: Temporal.Instant.from('2026-12-06T09:00:00Z'),
                updatedAt: Temporal.Instant.from('2026-12-06T09:00:00Z')
              }
            ] as never)
    },
    transport: {
      async sendMessage(input) {
        sent.push({ text: input.text, replyToMessageId: input.replyToMessageId })
      },
      ...(options.repost ? { sendBillCard: async () => ({ messageId: '888' }) } : {})
    },
    now: () => clock.now
  })
  return { service, sent, refreshed, frozen, registered, builds: () => builds }
}

describe('plan change notices', () => {
  test("a month's first plan becomes the baseline without a message", async () => {
    const plans = [plan(3, { alisa: 12296n, dima: 14439n, stas: 236n })]
    const f = setup(plans)
    await f.service.tick()
    expect(f.sent).toEqual([])
    expect(plans[0]!.announcedAt).not.toBeNull()
  })

  test('a redraw is announced once, after it settles, replying to the live card', async () => {
    const plans = [
      plan(3, { alisa: 12296n, dima: 14439n, stas: 236n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(
        4,
        { alisa: 11871n, dima: 13164n, stas: 236n },
        { purchaseIds: ['food', 'cash'], createdAt: '2026-12-07T09:59:45Z' }
      )
    ]
    const f = setup(plans)
    await f.service.tick()
    expect(f.sent).toEqual([]) // still settling

    clock.now = Temporal.Instant.from('2026-12-07T10:00:30Z')
    await f.service.tick()
    await f.service.tick()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.replyToMessageId).toBe('777')
    expect(f.sent[0]!.text).toBe(
      [
        '<b>🔄 Коммуналка за декабрь пересчитана</b>',
        'Новая покупка: «Корм для обезьяны» (Дима)',
        '',
        'За месяц:',
        'Алиса: 122.96 ₾ → 118.71 ₾',
        'Дима: 144.39 ₾ → 131.64 ₾',
        '',
        'Сколько осталось заплатить — в карточке выше.'
      ].join('\n')
    )
    expect(f.refreshed).toEqual(['2026-12'])
  })

  test('when amounts moved, old cards keep the old amounts and a new card takes the notice', async () => {
    const plans = [
      plan(3, { alisa: 12296n, dima: 14439n, stas: 236n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 11871n, dima: 13164n, stas: 236n }, { purchaseIds: ['food'] })
    ]
    const f = setup(plans, { repost: true })
    await f.service.tick()
    expect(f.frozen).toEqual([
      {
        messageIds: ['777'],
        amounts: ['Алиса 12296', 'Дима 14439', 'Стас 236'],
        replacement: '888'
      }
    ])
    expect(f.registered).toEqual(['888'])
    // The payment instruction is no plan card: it is still redrawn.
    expect(f.refreshed).toEqual(['2026-12'])
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.replyToMessageId).toBe('888')
  })

  test('a card sent since the change already shows it: it takes the notice, nothing is posted', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 11871n }, { purchaseIds: ['food'] })
    ]
    const f = setup(plans, { repost: true, freshCard: true })
    await f.service.tick()
    expect(f.frozen).toEqual([])
    expect(f.registered).toEqual([])
    expect(f.refreshed).toEqual(['2026-12'])
    expect(f.sent).toHaveLength(1)
  })

  test('a new card that went out still takes the notice when registering it fails', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 11871n }, { purchaseIds: ['food'] })
    ]
    const f = setup(plans, { repost: true, registerFails: true })
    await f.service.tick()
    expect(f.frozen.map((entry) => entry.messageIds)).toEqual([['777']])
    expect(f.sent.map((entry) => entry.replyToMessageId)).toEqual(['888'])
  })

  test('a redraw that moves nobody keeps the cards live even when it could post one', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 12296n }, { purchaseIds: ['food'] })
    ]
    const f = setup(plans, { repost: true })
    await f.service.tick()
    expect(f.frozen).toEqual([])
    expect(f.registered).toEqual([])
    expect(f.refreshed).toEqual(['2026-12'])
    expect(f.sent).toEqual([])
  })

  test('a contribution is named as one, not counted as a purchase', async () => {
    const plans = [
      plan(3, { alisa: 12296n, dima: 14439n, stas: 236n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(
        4,
        { alisa: 10796n, dima: 12939n, stas: 3236n },
        { purchaseIds: ['contribution:gift'], createdAt: '2026-12-07T09:00:00Z' }
      )
    ]
    clock.now = Temporal.Instant.from('2026-12-07T10:00:00Z')
    const f = setup(plans)
    await f.service.tick()
    // The contributor's own bill stays apart from what they gave the others.
    expect(f.sent[0]!.text).toBe(
      [
        '<b>🔄 Коммуналка за декабрь пересчитана</b>',
        'Стас проставляется: 30 ₾ · «газ»',
        'У остальных доли меньше.',
        '',
        'За месяц:',
        'Алиса: 122.96 ₾ → 107.96 ₾',
        'Дима: 144.39 ₾ → 129.39 ₾',
        'Стас: 2.36 ₾ · простава 30 ₾',
        '',
        'Сколько осталось заплатить — в карточке выше.'
      ].join('\n')
    )
  })

  test('a contribution from an earlier month is not taken out of this month', async () => {
    // November's gift stays in every later plan's list, settled in November.
    const plans = [
      plan(
        4,
        { alisa: 12296n, stas: 2000n },
        { purchaseIds: ['contribution:gift'], announcedAt: '2026-12-06T22:40:00Z' }
      ),
      plan(
        5,
        { alisa: 11796n, stas: 2500n },
        { purchaseIds: ['contribution:gift', 'food'], createdAt: '2026-12-07T09:00:00Z' }
      )
    ]
    clock.now = Temporal.Instant.from('2026-12-07T10:00:00Z')
    const f = setup(plans, { contributionPeriod: '2026-11' })
    await f.service.tick()
    expect(f.sent[0]!.text).toContain('Стас: 20 ₾ → 25 ₾\n')
    expect(f.sent[0]!.text).not.toContain('взнос')
  })

  test('a contribution taken back is said so, not counted as a removed purchase', async () => {
    const plans = [
      plan(
        4,
        { alisa: 10796n, dima: 12939n, stas: 3236n },
        { purchaseIds: ['contribution:old'], announcedAt: '2026-12-06T22:40:00Z' }
      ),
      plan(5, { alisa: 12296n, dima: 14439n, stas: 236n }, { createdAt: '2026-12-07T09:00:00Z' })
    ]
    clock.now = Temporal.Instant.from('2026-12-07T10:00:00Z')
    const f = setup(plans)
    await f.service.tick()
    expect(f.sent[0]!.text.split('\n')[1]).toBe('Простава отменена')
  })

  test('a redraw that moves nobody refreshes the card but says nothing', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 12296n })
    ]
    const f = setup(plans)
    await f.service.tick()
    expect(f.sent).toEqual([])
    expect(f.refreshed).toEqual(['2026-12'])
    expect(plans[1]!.announcedAt).not.toBeNull()
  })

  test('a change another process already claimed is not announced again', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 10000n })
    ]
    const f = setup(plans, { claimLost: true })
    await f.service.tick()
    expect(f.sent).toEqual([])
    expect(f.refreshed).toEqual([])
  })

  test('nothing is announced before the month was shown in a card', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 10000n })
    ]
    const f = setup(plans, { noCards: true })
    await f.service.tick()
    expect(f.sent).toEqual([])
    expect(f.refreshed).toEqual([])
    expect(plans[1]!.announcedAt).not.toBeNull() // the new baseline
  })

  test('a failed build claims nothing, so the next tick tries again', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 10000n })
    ]
    const f = setup(plans, { dashboardFails: true })
    await f.service.tick()
    expect(plans[1]!.announcedAt).toBeNull()
    await f.service.tick()
    expect(f.builds()).toBe(2)
  })

  test('a dropped plan is redrawn by the tick and the redraw is announced', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z', status: 'superseded' })
    ]
    const f = setup(plans, {
      onBuild: () => {
        if (plans.length === 1) {
          plans.push(plan(4, { alisa: 11871n }, { createdAt: clock.now.toString() }))
        }
      }
    })
    clock.now = Temporal.Instant.from('2026-12-07T11:00:00Z')
    await f.service.tick()
    expect(f.builds()).toBe(0) // just noticed the drop: wait for things to go quiet
    clock.now = Temporal.Instant.from('2026-12-07T11:02:00Z')
    await f.service.tick()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.text).toContain('Алиса: 122.96 ₾ → 118.71 ₾')
    expect(plans[1]!.announcedAt).not.toBeNull()
  })

  test('a dropped plan with nothing to redraw is rebuilt once, then left alone', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 12296n }, { status: 'superseded', announcedAt: '2026-12-07T08:00:00Z' })
    ]
    const f = setup(plans)
    clock.now = Temporal.Instant.from('2026-12-07T12:00:00Z')
    await f.service.tick()
    clock.now = Temporal.Instant.from('2026-12-07T12:02:00Z')
    await f.service.tick()
    await f.service.tick()
    expect(f.builds()).toBe(1)
    expect(f.sent).toEqual([])
  })

  test('when the card could not be refreshed, the notice points to /bill instead', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z' }),
      plan(4, { alisa: 10000n })
    ]
    const f = setup(plans, { refreshFails: true })
    await f.service.tick()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.replyToMessageId).toBeNull()
    expect(f.sent[0]!.text).toEndWith('Сколько осталось заплатить — /bill')
    expect(f.sent[0]!.text).toContain('Изменились доли в покупках или пришла оплата')
  })

  test('a dropped plan whose redraw failed is tried again on the next tick', async () => {
    const plans = [
      plan(3, { alisa: 12296n }, { announcedAt: '2026-12-06T22:40:00Z', status: 'superseded' })
    ]
    const f = setup(plans, {
      failFirstBuilds: 1,
      onBuild: () => {
        if (plans.length === 1) {
          plans.push(plan(4, { alisa: 11871n }, { createdAt: clock.now.toString() }))
        }
      }
    })
    clock.now = Temporal.Instant.from('2026-12-07T13:00:00Z')
    await f.service.tick()
    clock.now = Temporal.Instant.from('2026-12-07T13:02:00Z')
    await f.service.tick() // fails
    await f.service.tick() // redraws
    expect(f.builds()).toBe(2)
    expect(f.sent).toHaveLength(1)
  })
})

test('an equal-price swap tells both payers which bill changed, once', async () => {
  const amounts = { dima: 2000n, alisa: 2000n }
  const before = plan(1, amounts, { announcedAt: '2026-12-06T22:40:00Z' })
  const after = plan(2, amounts)
  const bill = (billName: string, assignedMemberId: string) => ({
    utilityBillId: billName,
    billName,
    assignedMemberId,
    billTotalMinor: '2000',
    assignedAmountMinor: '2000',
    paidAmountMinor: '0',
    isFullAssignment: true,
    splitGroupId: null
  })
  before.payload.categories = [bill('Газ', 'alisa'), bill('Свет', 'dima')]
  after.payload.categories = [bill('Свет', 'alisa'), bill('Газ', 'dima')]
  const f = setup([before, after])
  await f.service.tick()
  await f.service.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]!.text).toContain('Алиса: Газ 20 ₾ → Свет 20 ₾')
  expect(f.sent[0]!.text).toContain('Дима: Свет 20 ₾ → Газ 20 ₾')
})

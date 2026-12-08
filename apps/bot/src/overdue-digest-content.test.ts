import { describe, expect, test } from 'bun:test'

import type { FinanceDashboard } from '@household/application'
import { Money, Temporal } from '@household/domain'

import {
  buildOverdueDigest,
  buildOverdueDigestMessage,
  CAPTION_BUDGET,
  MAX_BUTTONS,
  selectOverdueParts
} from './overdue-digest-content'
import { utilitiesDashboard } from './utilities-dashboard.test-fixture'

const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')
const ALISA = '6a318dd6-c150-4c33-b9b4-ca94635c019c'
const DIMA = '4515c2ff-37bb-47cc-81ca-657306e5762c'

function owed(
  memberId: string,
  displayName: string,
  suggestedMinor: bigint,
  extra: { remainingMinor?: bigint; settled?: boolean } = {}
) {
  return {
    memberId,
    displayName,
    suggestedAmount: gel(suggestedMinor),
    baseDue: gel(suggestedMinor),
    paid: gel(0n),
    remaining: gel(extra.remainingMinor ?? suggestedMinor),
    effectivelySettled: extra.settled ?? false
  }
}

function period(
  value: string,
  isCurrentPeriod: boolean,
  kinds: { kind: 'rent' | 'utilities'; members: ReturnType<typeof owed>[] }[]
) {
  return {
    period: value,
    utilityTotal: gel(0n),
    hasOverdueBalance: !isCurrentPeriod,
    isCurrentPeriod,
    kinds: kinds.map((item) => ({
      kind: item.kind,
      totalDue: gel(0n),
      totalPaid: gel(0n),
      totalRemaining: gel(0n),
      unresolvedMembers: item.members
    }))
  }
}

// Utilities are due on the 5th, rent on the 20th. December is the current month.
function dashboard(overrides: Partial<FinanceDashboard> = {}): FinanceDashboard {
  return {
    period: '2026-12',
    currency: 'GEL',
    rentDueDay: 20,
    utilitiesDueDay: 5,
    billingStage: 'utilities',
    utilityBillingPlan: { id: 'plan', memberSummaries: [] },
    paymentPeriods: [
      period('2026-12', true, [
        { kind: 'utilities', members: [owed(ALISA, 'Алиса', 12000n)] },
        { kind: 'rent', members: [owed(ALISA, 'Алиса', 45400n), owed(DIMA, 'Дима', 45400n)] }
      ]),
      period('2026-11', false, [
        {
          kind: 'utilities',
          members: [owed(ALISA, 'Алиса', 11621n), owed(DIMA, 'Дима', 0n, { settled: true })]
        },
        { kind: 'rent', members: [owed(DIMA, 'Дима', 45400n, { remainingMinor: 45360n })] }
      ])
    ],
    ...overrides
  } as unknown as FinanceDashboard
}

const day = (value: string) => Temporal.PlainDate.from(value)

describe('selectOverdueParts', () => {
  test('a due day is not overdue; the day after is', () => {
    const onDueDay = selectOverdueParts(dashboard(), day('2026-12-05'))
    expect(onDueDay.map((part) => `${part.kind}:${part.period}`)).toEqual([
      'rent:2026-11',
      'utilities:2026-11'
    ])
    const after = selectOverdueParts(dashboard(), day('2026-12-06'))
    expect(after.map((part) => `${part.kind}:${part.period}:${part.displayName}`)).toEqual([
      'rent:2026-11:Дима',
      'utilities:2026-11:Алиса',
      'utilities:2026-12:Алиса'
    ])
  })

  test('this month counts once its own due date passes; rent after the 20th', () => {
    const parts = selectOverdueParts(dashboard(), day('2026-12-21'))
    expect(parts.filter((part) => part.period === '2026-12').map((part) => part.kind)).toEqual([
      'rent',
      'rent',
      'utilities'
    ])
  })

  test('uses what the paid button records, and skips settled members', () => {
    const parts = selectOverdueParts(dashboard(), day('2026-12-06'))
    expect(parts.find((part) => part.kind === 'rent')!.amount.amountMinor).toBe(45400n)
    expect(parts.some((part) => part.displayName === 'Дима' && part.kind === 'utilities')).toBe(
      false
    )
  })

  test('this month without a utilities plan is not shown; past months still are', () => {
    const parts = selectOverdueParts(dashboard({ utilityBillingPlan: null }), day('2026-12-06'))
    expect(parts.map((part) => `${part.kind}:${part.period}`)).toEqual([
      'rent:2026-11',
      'utilities:2026-11'
    ])
  })
})

describe('buildOverdueDigestMessage', () => {
  test('explains the open bill the way /bill does, and keeps the list out of the caption', () => {
    const source = { ...utilitiesDashboard(), utilitiesDueDay: 5, rentDueDay: 20 }
    const message = buildOverdueDigestMessage(
      buildOverdueDigest(source as FinanceDashboard, day('2026-12-06')),
      'ru'
    )

    expect(
      message.imageView.members.map((member) => [
        member.name,
        member.detail?.replace(/\u00a0/g, ' ')
      ])
    ).toEqual([
      ['Алиса', 'Доля 100 ₾ + покупки 4 ₾ − перенос 1 ₾'],
      ['Борис', 'Доля 100 ₾ + покупки 20 ₾']
    ])
    expect(message.photoCaption).toBe(
      [
        '<b>Не оплачено на 6 декабря</b>',
        '',
        'Всего 223 ₾',
        'Уже оплатили? Нажмите свою кнопку — платёж запишется.'
      ].join('\n')
    )
    expect(message.caption).toContain('Алиса — Gas за декабрь, 103 ₾')
  })

  test('a partly paid bill says what is already paid', () => {
    const source = utilitiesDashboard()
    const [current] = source.paymentPeriods!
    const [utilities] = current!.kinds
    const [alisa] = utilities!.unresolvedMembers
    const partly = {
      ...source,
      utilitiesDueDay: 5,
      rentDueDay: 20,
      paymentPeriods: [
        {
          ...current!,
          kinds: [
            { ...utilities!, unresolvedMembers: [{ ...alisa!, suggestedAmount: gel(5000n) }] }
          ]
        }
      ]
    }
    const message = buildOverdueDigestMessage(
      buildOverdueDigest(partly as unknown as FinanceDashboard, day('2026-12-06')),
      'ru'
    )

    expect(message.imageView.members[0]!.detail?.replace(/\u00a0/g, ' ')).toBe(
      'Доля 100 ₾ + покупки 4 ₾ − перенос 1 ₾ · оплачено 53 ₾'
    )
  })

  test('writes one block per member, a total, and a button per part naming its payer', () => {
    const digest = buildOverdueDigest(dashboard(), day('2026-12-06'))
    const message = buildOverdueDigestMessage(digest, 'ru')

    expect(message.caption).toBe(
      [
        '<b>Не оплачено на 6 декабря</b>',
        '',
        'Дима — аренда за ноябрь, 454 ₾',
        '',
        'Алиса — 236.21 ₾',
        '· коммуналка за ноябрь — 116.21 ₾',
        '· коммуналка за декабрь — 120 ₾',
        '',
        'Всего 690.21 ₾',
        'Уже оплатили? Нажмите свою кнопку — платёж запишется.'
      ].join('\n')
    )
    expect(message.replyMarkup.inline_keyboard.flat()).toEqual([
      { text: '💳 Отметить: Дима · 454 ₾', callback_data: `pr:p:rent:2026-11:${DIMA}` },
      {
        text: '💳 Отметить: Алиса · 116.21 ₾ · коммуналка за ноябрь',
        callback_data: `pr:p:utilities:2026-11:${ALISA}`
      },
      {
        text: '💳 Отметить: Алиса · 120 ₾ · коммуналка за декабрь',
        callback_data: `pr:p:utilities:2026-12:${ALISA}`
      }
    ])
    for (const button of message.replyMarkup.inline_keyboard.flat()) {
      expect(
        new TextEncoder().encode((button as { callback_data: string }).callback_data).length
      ).toBeLessThanOrEqual(64)
    }
    expect(message.imageView.total).toBe('690.21 ₾')
    expect(message.imageView.members.map((member) => member.name)).toEqual(['Дима', 'Алиса'])
  })

  test("names the bills from this month's plan a member still pays", () => {
    const category = (billName: string, memberId: string, remainingMinor: bigint) => ({
      billName,
      assignedMemberId: memberId,
      remainingAmount: gel(remainingMinor)
    })
    const digest = buildOverdueDigest(
      dashboard({
        utilityBillingPlan: {
          id: 'plan',
          memberSummaries: [],
          categories: [
            category('Газ', ALISA, 9000n),
            category('Вода', ALISA, 0n),
            category(' Свет ', ALISA, 3000n),
            category('Газ', ALISA, 1000n),
            category('Интернет', DIMA, 5000n)
          ]
        }
      } as never),
      day('2026-12-06')
    )
    const message = buildOverdueDigestMessage(digest, 'ru')

    // A paid bill is left out; a past month, which the plan no longer covers, stays general.
    expect(message.caption).toContain('· Газ, Свет за декабрь — 120 ₾')
    expect(message.caption).toContain('· коммуналка за ноябрь — 116.21 ₾')
    expect(message.imageView.members[1]!.chips.map((chip) => chip.label)).toEqual([
      'коммуналка · ноябрь',
      'Газ, Свет · декабрь'
    ])
    // A long list is cut in the picture, never in the words.
    const long = buildOverdueDigest(
      dashboard({
        utilityBillingPlan: {
          id: 'plan',
          memberSummaries: [],
          categories: ['Электричество', 'Вода', 'Интернет', 'Уборка подъезда'].map((name) =>
            category(name, ALISA, 1000n)
          )
        }
      } as never),
      day('2026-12-06')
    )
    const longMessage = buildOverdueDigestMessage(long, 'ru')
    expect(longMessage.imageView.members[1]!.chips[1]!.label).toBe(
      'Электричество, Вода +2 · декабрь'
    )
    expect(longMessage.caption).toContain(
      '· Электричество, Вода, Интернет, Уборка подъезда за декабрь'
    )
    // Rent never names a utility bill.
    expect(message.imageView.members[0]!.chips.map((chip) => chip.label)).toEqual([
      'аренда · ноябрь'
    ])
  })

  test('escapes names and states months from another year', () => {
    const digest = buildOverdueDigest(
      dashboard({
        paymentPeriods: [
          period('2025-12', false, [
            { kind: 'utilities', members: [owed(ALISA, 'Tom & <i>', 5000n)] }
          ])
        ]
      } as never),
      day('2026-01-10')
    )
    const message = buildOverdueDigestMessage(digest, 'en')
    expect(message.caption).toContain('Tom &amp; &lt;i&gt; — December 2025 utilities, 50 ₾')
    expect(message.caption.startsWith('<b>Unpaid as of January 10</b>')).toBe(true)
  })

  test('a large household still fits the caption, with buttons capped', () => {
    const members = Array.from({ length: 30 }, (_, index) =>
      owed(
        `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
        `Участник номер ${index}`,
        10000n
      )
    )
    const digest = buildOverdueDigest(
      dashboard({
        paymentPeriods: [
          period('2026-10', false, [{ kind: 'utilities', members }]),
          period('2026-11', false, [{ kind: 'utilities', members }])
        ]
      } as never),
      day('2026-12-06')
    )
    const message = buildOverdueDigestMessage(digest, 'ru')

    expect(message.caption.length).toBeLessThanOrEqual(CAPTION_BUDGET)
    expect(message.caption).toContain('…и ещё')
    expect(message.caption).toContain('Ещё 52 платежа можно отметить в приложении.')
    expect(message.replyMarkup.inline_keyboard).toHaveLength(MAX_BUTTONS)
    expect(message.imageView.moreMembers).toBe(22)
  })
})

import { describe, expect, test } from 'bun:test'

import type { FinanceCommandService, FinanceDashboard } from '@household/application'
import { Money, nowInstant } from '@household/domain'
import type { TelegramPaymentCardRecord } from '@household/ports'

import { renderBillImage } from './bill-image'
import { buildBillImageView } from './bill-image-content'
import { buildBillPhotoContent } from './bill-photo'
import { createLivePaymentCardService } from './live-payment-cards'

const gel = (major: string) => Money.fromMajor(major, 'GEL')
const zero = Money.zero('GEL')

type LedgerEntry = FinanceDashboard['ledger'][number]

function purchase(input: {
  id: string
  title: string
  amount: string
  payer: string
  // The other members' shares; the payer keeps the rest.
  others: Record<string, string>
  billingPeriod?: string
  occurredAt: string
}): LedgerEntry {
  return {
    id: input.id,
    kind: 'purchase',
    title: input.title,
    memberId: input.payer,
    payerMemberId: input.payer,
    amount: gel(input.amount),
    currency: 'GEL',
    displayAmount: gel(input.amount),
    displayCurrency: 'GEL',
    fxRateMicros: null,
    fxEffectiveDate: null,
    actorDisplayName: null,
    occurredAt: input.occurredAt,
    paymentKind: null,
    billingPeriod: input.billingPeriod ?? '2026-12',
    originalShareByMember: Object.entries(input.others).map(([memberId, amount]) => ({
      memberId,
      amount: gel(amount)
    }))
  }
}

/**
 * Three members, 100 ₾ utilities share each. This bill's purchases: soap 30 ₾ by C
 * split three ways, a shower head 14 ₾ by C with B, Georgian-titled soap 9 ₾ by A split
 * three ways. A carries −1 from before and C +1. C has paid already.
 */
function dashboard(
  overrides: { policy?: FinanceDashboard['paymentBalanceAdjustmentPolicy'] } = {}
) {
  const summary = (memberId: string, displayName: string, fair: string, paid = false) => ({
    memberId,
    displayName,
    fairShare: gel(fair),
    vendorPaid: paid ? gel(fair) : zero,
    assignedThisCycle: paid ? zero : gel(fair),
    projectedDeltaAfterPlan: zero
  })
  const member = (memberId: string, displayName: string, offset: string) =>
    ({
      memberId,
      displayName,
      utilityShare: gel('100'),
      purchaseOffset: gel(offset)
    }) as FinanceDashboard['members'][number]

  return {
    period: '2026-12',
    currency: 'GEL',
    paymentBalanceAdjustmentPolicy: overrides.policy ?? 'utilities',
    billingStage: 'utilities',
    utilityBillingPlan: {
      id: 'plan-1',
      version: 1,
      status: 'active',
      dueDate: '2026-12-05',
      updatedFromVersion: null,
      reason: null,
      categories: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          billTotal: gel('300'),
          assignedAmount: gel('223'),
          remainingAmount: gel('223'),
          assignedMemberId: 'a',
          assignedDisplayName: 'Алиса',
          paidAmount: zero,
          isFullAssignment: false,
          splitGroupId: null
        }
      ],
      memberSummaries: [
        summary('a', 'Алиса', '103'),
        summary('b', 'Борис', '120'),
        summary('c', 'Вера', '77', true)
      ]
    },
    members: [member('a', 'Алиса', '3'), member('b', 'Борис', '20'), member('c', 'Вера', '-23')],
    paymentPeriods: [
      {
        period: '2026-12',
        utilityTotal: gel('300'),
        hasOverdueBalance: false,
        isCurrentPeriod: true,
        kinds: [
          {
            kind: 'utilities',
            totalDue: gel('300'),
            totalPaid: gel('77'),
            totalRemaining: gel('223'),
            unresolvedMembers: [
              {
                memberId: 'a',
                displayName: 'Алиса',
                suggestedAmount: gel('103'),
                baseDue: gel('103'),
                paid: zero,
                remaining: gel('103'),
                effectivelySettled: false
              },
              {
                memberId: 'b',
                displayName: 'Борис',
                suggestedAmount: gel('120'),
                baseDue: gel('120'),
                paid: zero,
                remaining: gel('120'),
                effectivelySettled: false
              }
            ]
          }
        ]
      }
    ],
    ledger: [
      purchase({
        id: 'p1',
        title: 'Мыло',
        amount: '30',
        payer: 'c',
        others: { a: '10', b: '10' },
        occurredAt: '2026-11-03T10:00:00Z'
      }),
      purchase({
        id: 'p2',
        title: 'Насадка на душ',
        amount: '14',
        payer: 'c',
        others: { b: '7' },
        occurredAt: '2026-11-04T10:00:00Z'
      }),
      purchase({
        id: 'p3',
        title: 'საპონი',
        amount: '9',
        payer: 'a',
        others: { b: '3', c: '3' },
        occurredAt: '2026-11-05T10:00:00Z'
      }),
      // Recorded after the bill closed: it waits for January.
      purchase({
        id: 'p4',
        title: 'Лампочка',
        amount: '8',
        payer: 'b',
        others: { a: '2.67', c: '2.66' },
        billingPeriod: '2027-01',
        occurredAt: '2026-12-02T10:00:00Z'
      })
    ]
  } as unknown as FinanceDashboard
}

describe('bill picture', () => {
  test('adds every member up: share, this bill’s purchases and the carry give the amount', () => {
    const view = buildBillImageView({ dashboard: dashboard(), locale: 'ru' })!

    expect(view.columns).toEqual({ purchases: true, carry: true })
    expect(
      view.members.map((member) => [member.name, member.purchasesMinor, member.carryMinor])
    ).toEqual([
      ['Алиса', 400n, -100n],
      ['Борис', 2000n, 0n],
      ['Вера', -2400n, 100n]
    ])
    for (const member of view.members) {
      expect(member.shareMinor + member.purchasesMinor! + member.carryMinor!).toBe(
        member.amountMinor
      )
      expect(member.note).toBeNull()
    }
    expect(view.members.map((member) => member.status)).toEqual([null, null, 'paid'])
    expect(view.subtitle).toBe('Всего 300 ₾ · до 5 декабря')
  })

  test('lists only this bill’s purchases, equal splits apart from the rest', () => {
    const purchases = buildBillImageView({ dashboard: dashboard(), locale: 'ru' })!.purchases!

    expect(purchases.count).toBe(3)
    expect(purchases.totalMinor).toBe(5300n)
    expect(purchases.equal.map((entry) => [entry.title, entry.payerName, entry.eachMinor])).toEqual(
      [
        ['Мыло', 'Вера', 1000n],
        ['საპონი', 'Алиса', 300n]
      ]
    )
    expect(purchases.other).toEqual([
      {
        title: 'Насадка на душ',
        payerName: 'Вера',
        amountMinor: 1400n,
        eachMinor: null,
        parts: [
          { name: 'Борис', amountMinor: 700n },
          { name: 'Вера', amountMinor: 700n }
        ]
      }
    ])
  })

  test('explains a row whose columns do not add up to the amount', () => {
    const source = dashboard()
    // The plan handed Алиса a whole bill: 2 ₾ more than her target.
    const plan = source.utilityBillingPlan!
    const summaries = plan.memberSummaries.map((summary) =>
      summary.memberId === 'a' ? { ...summary, assignedThisCycle: gel('105') } : summary
    )
    const view = buildBillImageView({
      dashboard: { ...source, utilityBillingPlan: { ...plan, memberSummaries: summaries } },
      locale: 'ru'
    })!

    expect(view.members[0]!.note).toBe(
      'Доля 100 ₾ + 3 ₾ за покупки = 103 ₾. Сейчас 105 ₾, лишнее вернётся в следующем месяце'
    )
    expect(view.members[1]!.note).toBeNull()
  })

  test('leaves purchases out when they settle outside utilities', () => {
    const view = buildBillImageView({ dashboard: dashboard({ policy: 'separate' }), locale: 'ru' })!

    expect(view.columns).toEqual({ purchases: false, carry: false })
    expect(view.purchases).toBeNull()
  })

  test('draws Cyrillic, Georgian titles and the lari sign without missing glyphs', async () => {
    const missing: string[] = []
    const png = await renderBillImage(
      buildBillImageView({ dashboard: dashboard(), locale: 'ru' })!,
      {
        onMissingGlyphs: (segments) => missing.push(...segments)
      }
    )

    expect(new DataView(png.buffer, png.byteOffset).getUint32(16)).toBe(1440)
    expect(missing).toEqual([])
  }, 30_000)
})

describe('bill photo caption', () => {
  test('keeps who pays which bill and drops the purchase lines the picture shows', async () => {
    const photo = (await buildBillPhotoContent({
      locale: 'ru',
      period: '2026-12',
      dashboard: dashboard(),
      botUsername: 'household_bot'
    }))!

    expect(photo.caption).toContain('⏳ <b>Алиса</b> · 103 ₾\n   • Gas · 223 ₾')
    expect(photo.caption).not.toContain('🛒')
    expect(photo.caption).not.toContain('кто покупал больше')
    expect(photo.replyMarkup?.inline_keyboard[0]).toEqual([
      { text: '✅ Отметить оплату', callback_data: 'pr:p:utilities:2026-12' }
    ])
  }, 30_000)

  test('drops the per-bill lines when the caption would not fit', async () => {
    const source = dashboard()
    const plan = source.utilityBillingPlan!
    const categories = Array.from({ length: 40 }, (_, index) => ({
      ...plan.categories[0]!,
      utilityBillId: `bill-${index}`,
      billName: `Очень длинное название счёта номер ${index}`
    }))
    const photo = (await buildBillPhotoContent({
      locale: 'ru',
      period: '2026-12',
      dashboard: { ...source, utilityBillingPlan: { ...plan, categories } }
    }))!

    expect(photo.caption).toContain('⏳ <b>Алиса</b> · 103 ₾')
    expect(photo.caption).not.toContain('Очень длинное название')
  }, 30_000)
})

describe('live /bill photo card', () => {
  test('is redrawn as a picture, not edited as text', async () => {
    const card: TelegramPaymentCardRecord = {
      householdId: 'household-1',
      kind: 'utilities',
      period: '2026-12',
      surface: 'bill-photo',
      locale: 'ru',
      telegramChatId: '-1001',
      telegramThreadId: '10',
      telegramMessageId: '55',
      createdAt: nowInstant(),
      updatedAt: nowInstant()
    }
    const photos: Array<{ messageId: string; caption: string; photo: Uint8Array }> = []
    const texts: string[] = []
    const service = createLivePaymentCardService({
      repository: {
        findPaymentCard: async () => card,
        upsertPaymentCard: async () => {},
        listPaymentCards: async () => [card],
        deletePaymentCard: async () => {}
      },
      financeServiceForHousehold: () =>
        ({ generateDashboard: async () => dashboard() }) as unknown as FinanceCommandService,
      editMessage: async (input) => {
        texts.push(input.text)
      },
      editPhoto: async (input) => {
        photos.push(input)
      }
    })

    const current = await service.refresh({
      householdId: 'household-1',
      kind: 'utilities',
      period: '2026-12'
    })

    expect(current).toEqual(['55'])
    expect(texts).toEqual([])
    expect(photos).toHaveLength(1)
    expect(photos[0]!.messageId).toBe('55')
    expect(photos[0]!.caption).toContain('Коммуналка за декабрь')
    expect(photos[0]!.photo.byteLength).toBeGreaterThan(1000)
  }, 30_000)
})

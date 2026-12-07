import { describe, expect, test } from 'bun:test'

import type { FinanceCommandService } from '@household/application'
import { Money, nowInstant } from '@household/domain'
import type { TelegramPaymentCardRecord } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { formatAmountBreakdown } from './amount-breakdown'
import { renderBillImage } from './bill-image'
import { buildBillImageView } from './bill-image-content'
import { buildBillPhotoContent } from './bill-photo'
import { createLivePaymentCardService } from './live-payment-cards'
import { gel, utilitiesDashboard } from './utilities-dashboard.test-fixture'

describe('bill picture', () => {
  test('adds every member up: share, this bill’s purchases and the carry give the amount', () => {
    const view = buildBillImageView({ dashboard: utilitiesDashboard(), locale: 'ru' })!

    expect(view.columns).toEqual({
      purchases: true,
      carry: true,
      rounding: false
    })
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
    const purchases = buildBillImageView({
      dashboard: utilitiesDashboard(),
      locale: 'ru'
    })!.purchases!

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
    const source = utilitiesDashboard()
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

  test('names the rounding to whole lari as its own term', () => {
    const source = utilitiesDashboard()
    const plan = source.utilityBillingPlan!
    const rounded = (memberId: string, minor: bigint) => {
      const summary = plan.memberSummaries.find((entry) => entry.memberId === memberId)!
      return {
        ...summary,
        assignedThisCycle: summary.assignedThisCycle.add(Money.fromMinor(minor, 'GEL')),
        rounding: Money.fromMinor(minor, 'GEL')
      }
    }
    const view = buildBillImageView({
      dashboard: {
        ...source,
        utilityBillingPlan: {
          ...plan,
          memberSummaries: [rounded('a', 36n), rounded('b', -36n), rounded('c', 0n)]
        }
      },
      locale: 'ru'
    })!

    expect(view.columns.rounding).toBe(true)
    expect(view.members.map((member) => [member.roundingMinor, member.note])).toEqual([
      [36n, null],
      [-36n, null],
      [0n, null]
    ])
    expect(
      formatAmountBreakdown({
        locale: 'ru',
        currency: 'GEL',
        shareMinor: view.members[0]!.shareMinor,
        purchasesMinor: view.members[0]!.purchasesMinor!,
        carryMinor: view.members[0]!.carryMinor!,
        roundingMinor: view.members[0]!.roundingMinor
      }).replaceAll('\u00a0', ' ')
    ).toBe('Доля 100 ₾ + покупки 4 ₾ − перенос 1 ₾ + округление 0.36 ₾')
  })

  test('tells a contribution apart, and takes each other part off a share', () => {
    const source = utilitiesDashboard()
    const plain = buildBillImageView({ dashboard: source, locale: 'ru' })!
    const contribution = (memberId: string, amountMinor: bigint) => ({
      memberId,
      period: '2026-12',
      kind: 'contribution' as const,
      sourceId: 'gas-gift',
      title: 'газ',
      byMemberId: 'b',
      sourceAmountMinor: 600n,
      amountMinor
    })
    const view = buildBillImageView({
      dashboard: {
        ...source,
        balanceMovements: [
          contribution('b', 600n),
          contribution('a', -300n),
          contribution('c', -300n)
        ]
      },
      locale: 'ru'
    })!

    expect(view.contributors).toEqual([{ name: 'Борис', amountMinor: 600n, eachMinor: 300n }])
    expect(
      view.members.map(
        (member) =>
          member.shareMinor - plain.members.find((m) => m.memberId === member.memberId)!.shareMinor
      )
    ).toEqual([-300n, 0n, -300n])
    expect(view.members.map((member) => member.ownContributionMinor)).toEqual([0n, 600n, 0n])
    for (const member of view.members) {
      // The rows still add up: what the member gave is outside their own amount.
      expect(
        member.shareMinor + member.purchasesMinor! + member.carryMinor! + member.roundingMinor
      ).toBe(member.amountMinor - member.ownContributionMinor)
    }
  })

  test('leaves purchases out when they settle outside utilities', () => {
    const view = buildBillImageView({
      dashboard: utilitiesDashboard({ policy: 'separate' }),
      locale: 'ru'
    })!

    expect(view.columns).toEqual({
      purchases: false,
      carry: false,
      rounding: false
    })
    expect(view.purchases).toBeNull()
  })

  test('draws Cyrillic, Georgian titles and the lari sign without missing glyphs', async () => {
    const missing: string[] = []
    const png = await renderBillImage(
      buildBillImageView({ dashboard: utilitiesDashboard(), locale: 'ru' })!,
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
      dashboard: utilitiesDashboard(),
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
    const source = utilitiesDashboard()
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

describe('live photo cards', () => {
  function photoCard(
    surface: TelegramPaymentCardRecord['surface'],
    telegramMessageId: string
  ): TelegramPaymentCardRecord {
    return {
      householdId: 'household-1',
      kind: 'utilities',
      period: '2026-12',
      surface,
      locale: 'ru',
      telegramChatId: '-1001',
      telegramThreadId: '10',
      telegramMessageId,
      createdAt: nowInstant(),
      updatedAt: nowInstant()
    }
  }

  test('are redrawn as pictures, not edited as text', async () => {
    const cards = [photoCard('bill-photo', '55'), photoCard('reminder-photo', '56')]
    const photos: Array<{
      messageId: string
      caption: string
      photo: Uint8Array
      replyMarkup?: InlineKeyboardMarkup
    }> = []
    const texts: string[] = []
    const service = createLivePaymentCardService({
      repository: {
        findPaymentCard: async () => null,
        upsertPaymentCard: async () => {},
        listPaymentCards: async () => cards,
        deletePaymentCard: async () => {}
      },
      financeServiceForHousehold: () =>
        ({
          generateDashboard: async () => utilitiesDashboard()
        }) as unknown as FinanceCommandService,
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

    expect(current).toEqual(['55', '56'])
    expect(texts).toEqual([])
    expect(photos.map((photo) => photo.messageId)).toEqual(['55', '56'])
    expect(photos[0]!.caption).toContain('Коммуналка за декабрь')
    expect(photos[0]!.photo.byteLength).toBeGreaterThan(1000)
    // The reminder keeps the hint that brings bill screenshots in as replies.
    expect(photos[1]!.caption).toBe(photos[0]!.caption)
    expect(photos[1]!.caption).toContain('Счета можно внести ответом на это сообщение')

    // The picture is the detailed view: neither card gets the text views' switch row.
    expect(photos[0]!.replyMarkup).toEqual(photos[1]!.replyMarkup)
    expect(JSON.stringify(photos[0]!.replyMarkup)).not.toContain('bill:view:')
  }, 30_000)
})

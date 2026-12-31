import { expect, test } from 'bun:test'

import { renderWrappedCards, wrappedCardTrees } from './wrapped-image'
import { summarizeYear } from './wrapped-summary'
import { charge, emptyFacts, gel, message, sampleFacts, usd } from './wrapped.test-fixture'

test('draws four cards without missing glyphs, in both languages', async () => {
  const missing: string[] = []
  const onMissingGlyphs = (segments: string[]) => missing.push(...segments)
  const summary = summarizeYear(sampleFacts())
  for (const locale of ['ru', 'en'] as const) {
    const cards = await renderWrappedCards(summary, locale, { onMissingGlyphs })
    expect(cards.map(({ name }) => name)).toEqual(['1-home', '2-bot', '3-nominations', '4-repairs'])
    for (const { png } of cards) {
      expect(new DataView(png.buffer, png.byteOffset).getUint32(16)).toBe(1440)
    }
  }
  expect(missing).toEqual([])
}, 60_000)

test('a house without data gets no empty cards', async () => {
  const cards = await renderWrappedCards(summarizeYear(emptyFacts), 'ru')
  expect(cards.map(({ name }) => name)).toEqual(['4-repairs'])
}, 30_000)

test('invited replies keep quotes, awards name the year, and currency changes have no direction', () => {
  const summary = summarizeYear({
    ...emptyFacts,
    members: [{ id: 'a', displayName: 'А' }],
    choresDone: [{ memberId: 'a', count: 10 }],
    messages: [message('a', 0, { names: true }), message('bot', 1)],
    quotes: ['Ответ из группы'],
    months: [
      { period: '2026-04', rent: charge(usd(100), gel(270)), utilities: [] },
      { period: '2026-05', rent: charge(gel(270)), utilities: [] }
    ]
  })
  const cards = new Map(wrappedCardTrees(summary, 'ru'))
  const bot = JSON.stringify(cards.get('2-bot'))
  expect(bot).toContain('Год в чате')
  expect(bot).toContain('Ответ из группы')
  expect(bot).not.toMatch(/Меня не звали|Считал на глаз|≈/)
  const awards = JSON.stringify(cards.get('3-nominations'))
  expect(awards).toContain('2026')
  expect(awards).not.toContain('считаем с')
  const home = JSON.stringify(cards.get('1-home'))
  expect(home).toContain('новая валюта')
  expect(home).not.toMatch(/подорожала|подешевела/)
})

test('a selected quote alone renders without yearly figures', async () => {
  const summary = summarizeYear({
    ...emptyFacts,
    quotes: ['Избранный ответ'],
    anonymousMessages: 10
  })
  const tree = JSON.stringify(new Map(wrappedCardTrees(summary, 'ru')).get('2-bot'))
  expect(tree).toContain('Избранный ответ')
  expect(tree).not.toMatch(/моих ответов|аноним|считаем с|≈/)
  expect((await renderWrappedCards(summary, 'ru')).map((card) => card.name)).toEqual([
    '2-bot',
    '4-repairs'
  ])
}, 30_000)

test('rounds signed half units away from zero and renders zero rent', () => {
  const summary = summarizeYear({
    ...emptyFacts,
    months: [
      {
        period: '2026-01',
        rent: charge(gel(0)),
        utilities: [charge({ currency: 'GEL', amountMinor: -2050n })]
      }
    ]
  })
  const tree = JSON.stringify(new Map(wrappedCardTrees(summary, 'ru')).get('1-home'))
  expect(tree).toContain('−21 ₾')
  expect(tree).toContain('"0 ₾"')
})

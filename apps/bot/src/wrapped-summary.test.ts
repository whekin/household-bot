import { describe, expect, test } from 'bun:test'

import {
  countUninvited,
  drawableText,
  favouritePurchase,
  nominate,
  summarizeYear
} from './wrapped-summary'
import {
  charge,
  emptyFacts,
  gel,
  message,
  purchase,
  sampleFacts,
  usd
} from './wrapped.test-fixture'

const month = (period: string, rent: ReturnType<typeof charge> | null, utilities = [gel(100)]) => ({
  period,
  rent,
  utilities: utilities.map((money) => charge(money))
})

describe('the year in money', () => {
  test('settles rent at each month’s rate and says where the data starts', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [
        month('2026-03', charge(usd(100), gel(270))),
        month('2026-04', charge(usd(100), gel(280)), [gel(500)])
      ],
      purchases: [purchase('Хлеб', 'a', { period: '2026-04' })]
    })

    expect(home).toMatchObject({
      since: '2026-03',
      rent: { totals: [gel(550)], since: '2026-03' },
      utilities: { totals: [gel(600)] },
      purchases: { totals: [gel(20)], count: 1, since: '2026-04' },
      // Only the exchange rate moved.
      rentSteps: [{ period: '2026-03', money: usd(100) }],
      dearestMonth: { period: '2026-04', money: gel(800) },
      favourite: null
    })
  })

  test('never adds currencies up: one missing rate shows amounts as entered', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [
        month('2026-03', charge(usd(100), gel(270))),
        month('2026-04', charge(usd(100), null))
      ],
      purchases: [
        purchase('Лампа', 'a', { amount: charge(gel(90)) }),
        purchase('Стул', 'a', { amount: charge(gel(40)) }),
        purchase('Подписка', 'a', { amount: charge(usd(12), null) })
      ]
    })

    expect(home?.rent?.totals).toEqual([usd(200)])
    expect(home?.rentSteps).toEqual([{ period: '2026-03', money: usd(100) }])
    expect(home?.purchases?.totals).toEqual([gel(130), usd(12)])
    expect(home?.biggestPurchases).toEqual([
      { description: 'Лампа', money: gel(90) },
      { description: 'Подписка', money: usd(12) }
    ])
    expect(home?.dearestMonth).toBeNull()
  })

  test('a single entered currency cannot replace a missing settlement rate', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [
        month('2026-03', charge(usd(100), gel(270)), []),
        month('2026-04', charge(usd(120), null), [])
      ]
    })
    expect(home?.dearestMonth).toBeNull()
    expect(home?.rent?.totals).toEqual([usd(220)])
  })

  test('an unsettled December purchase alone suppresses the ranking', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [month('2026-11', null), month('2026-12', null)],
      purchases: [purchase('Хлеб', 'a', { period: '2026-12', amount: charge(gel(40), null) })]
    })
    expect(home?.dearestMonth).toBeNull()
    expect(home?.purchases?.totals).toEqual([gel(40)])
  })

  test('shows agreed rent even when its currency changes', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [month('2026-03', charge(usd(100), gel(270))), month('2026-04', charge(gel(270)))]
    })
    expect(home?.rentSteps).toEqual([
      { period: '2026-03', money: usd(100) },
      { period: '2026-04', money: gel(270) }
    ])
  })

  test('keeps zero rent steps and nets utility adjustments', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [
        month('2026-01', charge(gel(100)), [gel(100)]),
        month('2026-02', charge(gel(0)), [gel(-20)]),
        month('2026-03', charge(gel(100)), [])
      ]
    })
    expect(home?.rentSteps?.map((step) => step.money)).toEqual([gel(100), gel(0), gel(100)])
    expect(home?.utilities?.totals).toEqual([gel(80)])
    expect(home?.dearestMonth?.money).toEqual(gel(200))
  })

  test('follows the agreed rent up and back down', () => {
    const { home } = summarizeYear({
      ...emptyFacts,
      months: [650, 650, 750, 650].map((rent, index) =>
        month(`2026-0${index + 3}`, charge(usd(rent), gel(1800 + index)))
      )
    })
    expect(home?.rentSteps).toEqual([
      { period: '2026-03', money: usd(650) },
      { period: '2026-05', money: usd(750) },
      { period: '2026-06', money: usd(650) }
    ])
  })

  test('has nothing to show for an empty year', () => {
    expect(summarizeYear(emptyFacts)).toEqual({ home: null, bot: null, nominations: [] })
  })

  test('one month has no change of rent and no dearest month', () => {
    const { home } = summarizeYear({ ...emptyFacts, months: [month('2026-12', charge(gel(900)))] })
    expect(home).toMatchObject({ rentSteps: null, dearestMonth: null, purchases: null })
    expect(home?.biggestPurchases).toEqual([])
  })
})

test('the favourite purchase ignores case, «ё», amounts and punctuation, from three on', () => {
  expect(favouritePurchase(['Мёд 2 шт', 'мед!', 'Сыр'])).toBeNull()
  expect(favouritePurchase(['Мёд 2 шт', 'мед!', 'МЕД 500г', 'Сыр'])).toEqual({
    description: 'мед',
    count: 3
  })
  expect(favouritePurchase(['5', '6', '7'])).toBeNull()
  expect(
    favouritePurchase(['Сыр', 'Сыр', 'Сыр', 'Корм для кота', 'Корм', 'корм', 'Корм сухой, 2 кг'])
  ).toEqual({ description: 'корм', count: 4 })
})

test('text for the cards loses emoji and is cut between words', () => {
  expect(drawableText('  Том 🐈‍⬛  и 2 кота ', 40)).toBe('Том и 2 кота')
  expect(drawableText('Складная сушилка, с крыльями', 20)).toBe('Складная сушилка…')
  expect(drawableText('ა'.repeat(30), 10)).toBe(`${'ა'.repeat(9)}…`)
})

describe('uninvited replies', () => {
  test('count only out of the blue, in talk topics', () => {
    expect(countUninvited([message('a', 0), message('bot', 1)])).toBe(1)
    expect(countUninvited([{ ...message('a', 0), memberId: null }, message('bot', 1)])).toBe(0)
    // A second message in a row is the same visit.
    expect(countUninvited([message('a', 0), message('bot', 1), message('bot', 1)])).toBe(1)
    expect(countUninvited([message('a', 0, { names: true }), message('bot', 1)])).toBe(0)
    // Called in the message before.
    expect(
      countUninvited([message('a', 0, { names: true }), message('a', 1), message('bot', 2)])
    ).toBe(0)
    // A conversation with the bot goes on.
    expect(countUninvited([message('bot', 0), message('a', 2), message('bot', 3)])).toBe(0)
    // Not a reply to anything recent.
    expect(countUninvited([message('a', 0), message('bot', 60)])).toBe(0)
    expect(
      countUninvited([
        message('a', 0, { thread: '7', job: true }),
        message('bot', 1, { thread: '7', job: true })
      ])
    ).toBe(0)
    // Another topic's talk is not this one's.
    expect(countUninvited([message('a', 0, { thread: '9' }), message('bot', 1)])).toBe(0)
  })

  test('keeps replies and quotes even when everyone invited the bot', () => {
    const { bot } = summarizeYear({
      ...emptyFacts,
      messages: [message('a', 0, { names: true }), message('bot', 1)],
      quotes: ['Ответ']
    })
    expect(bot).toMatchObject({ uninvited: 0, replies: 1, quotes: ['Ответ'] })
  })

  test('mentions few anonymous messages to nobody', () => {
    const facts = sampleFacts()
    expect(summarizeYear(facts).bot).toMatchObject({ uninvited: 37, named: 58, anonymous: 12 })
    expect(summarizeYear({ ...facts, anonymousMessages: 4 }).bot?.anonymous).toBeNull()
  })
})

describe('nominations', () => {
  test('give every member exactly one title, and no title twice', () => {
    const facts = sampleFacts()
    const nominations = nominate(facts)
    expect(nominations.map(({ award }) => award)).toEqual([
      'purchases',
      'coffee',
      'night',
      'chores',
      'warm'
    ])
    expect(nominations).toHaveLength(facts.members.length)
    expect(nominate(sampleFacts())).toEqual(nominations)
  })

  test('nobody is left out of a house with no data, and warm titles differ', () => {
    const members = ['a', 'b', 'c'].map((id) => ({ id, displayName: id }))
    const nominations = nominate({ ...emptyFacts, members })
    expect(nominations.every(({ award }) => award === 'warm')).toBe(true)
    expect(new Set(nominations.map(({ count }) => count)).size).toBe(3)
  })

  test('night belongs to who wrote it down, the coffee to who paid', () => {
    const facts = {
      ...emptyFacts,
      members: [
        { id: 'a', displayName: 'Алиса' },
        { id: 'b', displayName: 'Дима' }
      ],
      purchases: Array.from({ length: 3 }, () =>
        purchase('кофе', 'a', { recordedBy: 'b', hour: 3 })
      )
    }
    expect(nominate(facts)).toEqual([
      { name: 'Алиса', award: 'coffee', count: 3 },
      { name: 'Дима', award: 'night', count: 3 }
    ])
  })

  test('someone who left takes no title from those who stay', () => {
    const facts = {
      ...emptyFacts,
      members: [{ id: 'a', displayName: 'Алиса' }],
      purchases: [
        ...Array.from({ length: 9 }, () => purchase('хлеб', 'gone')),
        ...Array.from({ length: 3 }, () => purchase('хлеб', 'a'))
      ]
    }
    expect(nominate(facts)).toEqual([{ name: 'Алиса', award: 'bread', count: 3 }])
  })

  test('specialties are whole words', () => {
    const award = (description: string) =>
      nominate({
        ...emptyFacts,
        members: [{ id: 'a', displayName: 'a' }],
        purchases: Array.from({ length: 3 }, () => purchase(description, 'a'))
      })[0]?.award
    for (const description of [
      'батончик мюсли',
      'тортилья',
      'кофемолка',
      'кормушка',
      'breadboard',
      'soapstone',
      'пирожки'
    ]) {
      expect(award(description)).toBe('warm')
    }
    expect(award('два батона, хлеб')).toBe('bread')
    expect(award('торты')).toBe('sweets')
    expect(award('Вода 5л')).toBe('water')
    expect(award('Водка')).toBe('warm')
    expect(award('Печень говяжья')).toBe('warm')
    expect(award('ყავა')).toBe('coffee')
  })
})

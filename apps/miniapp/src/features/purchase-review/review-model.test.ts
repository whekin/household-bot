import { describe, expect, test } from 'bun:test'

import {
  advance,
  balanceFlow,
  countPurchases,
  currentId,
  goBack,
  nextStep,
  openOne,
  postpone,
  reconcile,
  startDeck,
  waitsForViewer,
  withPendingDecisions
} from './review-model'

type State = 'to_review' | 'share_rose' | 'confirmed' | 'disputed'
const list = (states: Record<string, State>) =>
  Object.entries(states).map(([purchaseId, state]) => ({ purchaseId, state }))

describe('the stack of purchases', () => {
  test('starts with what waits for the member, or with the list', () => {
    expect(startDeck(list({ a: 'confirmed', b: 'to_review', c: 'share_rose' }))).toMatchObject({
      mode: 'cards',
      order: ['b', 'c'],
      index: 0
    })
    expect(startDeck(list({ a: 'confirmed', b: 'disputed' })).mode).toBe('list')
    expect(startDeck([]).mode).toBe('list')
  })

  test('goes card by card to the list, and back again', () => {
    const items = list({ a: 'to_review', b: 'to_review' })
    const first = startDeck(items)
    expect(goBack(first)).toBeNull()
    const second = advance(first, list({ a: 'confirmed', b: 'to_review' }))
    expect(currentId(second)).toBe('b')
    expect(currentId(goBack(second)!)).toBe('a')
    expect(advance(second, list({ a: 'confirmed', b: 'confirmed' })).mode).toBe('list')
  })

  test('puts a purchase off once, then leaves it for the list', () => {
    const items = list({ a: 'to_review', b: 'to_review' })
    const later = postpone(startDeck(items), items)
    expect(later.order).toEqual(['b', 'a'])
    const again = advance(later, list({ a: 'to_review', b: 'confirmed' }))
    expect(currentId(again)).toBe('a')
    expect(postpone(again, list({ a: 'to_review', b: 'confirmed' })).mode).toBe('list')
  })

  test('putting everything off ends at the list instead of going round', () => {
    const items = list({ a: 'to_review', b: 'to_review', c: 'to_review' })
    let deck = startDeck(items)
    let presses = 0
    while (deck.mode === 'cards' && presses < 20) {
      deck = postpone(deck, items)
      presses += 1
    }
    expect(deck.mode).toBe('list')
    expect(presses).toBeLessThanOrEqual(6)
  })

  test('a refused confirmation comes back after the last card', () => {
    const deck = { ...startDeck(list({ a: 'to_review', b: 'to_review' })), index: 1 }
    const next = advance(deck, list({ a: 'share_rose', b: 'confirmed' }))
    expect(next.order).toEqual(['b', 'a'])
    expect(currentId(next)).toBe('a')
  })

  test('follows purchases that leave the bill or join it', () => {
    const deck = {
      ...startDeck(list({ a: 'to_review', b: 'to_review', c: 'to_review' })),
      index: 1
    }
    const moved = reconcile(deck, list({ b: 'to_review', c: 'to_review', d: 'to_review' }))
    expect(moved.order).toEqual(['b', 'c', 'd'])
    expect(currentId(moved)).toBe('b')
    expect(currentId(reconcile(deck, list({ a: 'confirmed', c: 'to_review' })))).toBe('c')
    expect(reconcile(deck, []).mode).toBe('list')
    const same = list({ a: 'confirmed', b: 'to_review', c: 'to_review' })
    expect(reconcile(deck, same)).toBe(deck)
  })

  test('one purchase opened from the list returns to it', () => {
    const items = list({ a: 'confirmed', b: 'to_review' })
    const solo = openOne(startDeck([]), 'a')
    expect(currentId(solo)).toBe('a')
    expect(advance(solo, items).mode).toBe('list')
    expect(goBack(solo)?.mode).toBe('list')
    // A new purchase does not join a card opened to be looked at.
    expect(reconcile(solo, items)).toBe(solo)
  })

  test('decisions on their way show at once', () => {
    const items = list({ a: 'to_review', b: 'to_review' })
    expect(withPendingDecisions(items, new Map([['a', 'disputed']]))).toEqual(
      list({ a: 'disputed', b: 'to_review' })
    )
    expect(withPendingDecisions(items, new Map())).toBe(items)
  })
})

describe('the list', () => {
  const member = { memberId: 'x', displayName: 'X', toReview: 0, signOffOwed: false, objections: 0 }
  const review = { totalShareMajor: '1.00', signedOff: false, closed: true, members: [member] }

  test('asks for one thing at a time, in order', () => {
    const step = (states: Record<string, State>, over = {}) =>
      nextStep({ ...review, ...over }, list(states))
    expect(step({ a: 'to_review', b: 'disputed' })).toEqual({ kind: 'review', count: 1 })
    expect(step({ a: 'confirmed', b: 'disputed' })).toEqual({ kind: 'objections', count: 1 })
    expect(step({ a: 'confirmed' }, { totalShareMajor: null })).toEqual({ kind: 'rate' })
    expect(step({ a: 'confirmed' })).toEqual({ kind: 'approve' })
    expect(step({ a: 'confirmed' }, { signedOff: true, closed: false })).toEqual({ kind: 'wait' })
    expect(
      step({ a: 'confirmed' }, { signedOff: true, members: [{ ...member, objections: 1 }] })
    ).toEqual({ kind: 'wait' })
    expect(step({ a: 'confirmed' }, { signedOff: true })).toEqual({ kind: 'done' })
  })

  test('waits for the viewer only when they can do something', () => {
    const summary = {
      period: '2026-12',
      kind: 'utilities' as const,
      closed: true,
      closesOn: '2026-12-01',
      purchases: 3,
      toReview: 0,
      shareRose: 0,
      signedOff: false,
      canSignOff: true,
      myObjections: 0,
      objectionsToMine: 0,
      broken: null,
      members: []
    }
    expect(waitsForViewer(summary)).toBe(true)
    expect(waitsForViewer({ ...summary, broken: { title: null, canFix: true } })).toBe(true)
    expect(waitsForViewer({ ...summary, broken: { title: null, canFix: false } })).toBe(false)
    expect(waitsForViewer({ ...summary, closed: false })).toBe(false)
    expect(waitsForViewer({ ...summary, closed: false, toReview: 1 })).toBe(true)
    expect(waitsForViewer({ ...summary, signedOff: true, canSignOff: false })).toBe(false)
  })

  test('says which way the money goes, and counts in both languages', () => {
    expect([balanceFlow('0.01'), balanceFlow('-3.00'), balanceFlow('0.00')]).toEqual([
      'adds',
      'returns',
      'even'
    ])
    expect(countPurchases(1, 'ru', 'object')).toBe('1 покупку')
    expect(countPurchases(1, 'ru')).toBe('1 покупка')
    expect(countPurchases(3, 'ru')).toBe('3 покупки')
    expect(countPurchases(11, 'ru')).toBe('11 покупок')
    expect(countPurchases(1, 'en')).toBe('1 purchase')
  })
})

import { describe, expect, test } from 'bun:test'

import { Money } from './money'
import {
  changeOwnPurchasePosition,
  percentOfMinor,
  purchaseReviewFingerprint,
  purchaseReviewGate,
  purchaseReviewState,
  purchaseSplitShares,
  signOffIsCurrent,
  type PurchasePosition,
  type PurchaseReviewState,
  type PurchaseSplitState
} from './purchase-review'

const price = Money.fromMinor(3000n, 'GEL')
const equalAll: PurchaseSplitState = { mode: 'equal', includedIds: ['stas', 'sasha', 'dima'] }

function change(split: PurchaseSplitState, memberId: string, position: PurchasePosition) {
  const next = changeOwnPurchasePosition({
    total: price,
    payerId: 'stas',
    split,
    memberId,
    position
  })
  return { next, shares: Object.fromEntries(purchaseSplitShares({ total: price, split: next })) }
}

describe('changeOwnPurchasePosition', () => {
  test('dropping out of an equal purchase splits it between the rest', () => {
    const { next, shares } = change(equalAll, 'dima', { kind: 'out' })
    expect(next).toEqual({ mode: 'equal', includedIds: ['stas', 'sasha'] })
    expect(shares).toEqual({ stas: 1500n, sasha: 1500n })
  })

  test('joining an equal purchase one was left off', () => {
    const { shares } = change({ mode: 'equal', includedIds: ['stas', 'sasha'] }, 'dima', {
      kind: 'equal'
    })
    expect(shares).toEqual({ stas: 1000n, sasha: 1000n, dima: 1000n })
  })

  test('the last one out leaves the payer with it all', () => {
    const { shares } = change({ mode: 'equal', includedIds: ['sasha'] }, 'sasha', { kind: 'out' })
    expect(shares).toEqual({ stas: 3000n })
  })

  test('an amount on an equal purchase: the rest splits evenly, the payer keeps the odd units', () => {
    const { next, shares } = change(equalAll, 'dima', { kind: 'amount', amountMinor: 401n })
    expect(next.mode).toBe('custom_amounts')
    expect(shares).toEqual({ stas: 1300n, sasha: 1299n, dima: 401n })
  })

  test('an amount when the payer bought for the others: the even rule decides the odd units', () => {
    const { shares } = change({ mode: 'equal', includedIds: ['sasha', 'dima', 'olya'] }, 'olya', {
      kind: 'amount',
      amountMinor: 1001n
    })
    expect(shares).toEqual({ dima: 1000n, sasha: 999n, olya: 1001n })
  })

  test('on fixed amounts the payer covers the difference, the others stay', () => {
    const fixed: PurchaseSplitState = {
      mode: 'custom_amounts',
      shares: new Map([
        ['stas', 1000n],
        ['sasha', 1500n],
        ['dima', 500n]
      ])
    }
    expect(change(fixed, 'sasha', { kind: 'amount', amountMinor: 500n }).shares).toEqual({
      stas: 2000n,
      sasha: 500n,
      dima: 500n
    })
    expect(change(fixed, 'dima', { kind: 'out' }).shares).toEqual({ stas: 1500n, sasha: 1500n })
    expect(() => change(fixed, 'dima', { kind: 'amount', amountMinor: 2600n })).toThrow()
    expect(() => change(fixed, 'dima', { kind: 'equal' })).toThrow()
  })

  test('a payer who bought for the others stays out when someone drops out', () => {
    const { shares } = change({ mode: 'equal', includedIds: ['sasha', 'dima', 'olya'] }, 'olya', {
      kind: 'out'
    })
    expect(shares).toEqual({ dima: 1500n, sasha: 1500n })
  })

  test('joining a purchase with fixed amounts: the payer gives up the difference', () => {
    const fixed: PurchaseSplitState = {
      mode: 'custom_amounts',
      shares: new Map([
        ['stas', 2000n],
        ['sasha', 1000n]
      ])
    }
    expect(change(fixed, 'dima', { kind: 'amount', amountMinor: 500n }).shares).toEqual({
      stas: 1500n,
      sasha: 1000n,
      dima: 500n
    })
  })

  test('shares always add up to the price', () => {
    for (const amountMinor of [1n, 999n, 1000n, 2999n, 3000n]) {
      const { shares } = change(equalAll, 'sasha', { kind: 'amount', amountMinor })
      const sum = Object.values(shares).reduce((total, share) => total + share, 0n)
      expect(sum).toBe(3000n)
    }
  })

  test('the payer cannot change their share here, and amounts must make sense', () => {
    expect(() => change(equalAll, 'stas', { kind: 'out' })).toThrow()
    expect(() => change(equalAll, 'dima', { kind: 'amount', amountMinor: 0n })).toThrow()
    expect(() => change(equalAll, 'dima', { kind: 'amount', amountMinor: 3001n })).toThrow()
  })
})

test('shares saved short of the price read as stored, the rest on nobody', () => {
  const split: PurchaseSplitState = {
    mode: 'custom_amounts',
    shares: new Map([
      ['stas', 200n],
      ['sasha', 300n]
    ])
  }
  expect(Object.fromEntries(purchaseSplitShares({ total: price, split }))).toEqual({
    stas: 200n,
    sasha: 300n
  })
  // A change writes a whole split again: the payer covers the rest.
  expect(change(split, 'sasha', { kind: 'amount', amountMinor: 1000n }).shares).toEqual({
    stas: 2000n,
    sasha: 1000n
  })
})

test('a negative stored share is refused', () => {
  const split: PurchaseSplitState = { mode: 'custom_amounts', shares: new Map([['stas', -1n]]) }
  expect(() => purchaseSplitShares({ total: price, split })).toThrow()
})

test('percentOfMinor rounds down to a whole unit', () => {
  expect(percentOfMinor(3000n, 3333)).toBe(999n)
  expect(percentOfMinor(3000n, 10_000)).toBe(3000n)
  expect(() => percentOfMinor(3000n, 10_001)).toThrow()
  expect(() => percentOfMinor(3000n, 12.5)).toThrow()
})

describe('purchaseReviewState', () => {
  const review = { coreVersion: 2, seenShareMinor: 1000n, status: 'confirmed' as const }

  test('a confirmation holds while the purchase is the same and the share does not rise', () => {
    expect(purchaseReviewState(review, { coreVersion: 2, shareMinor: 1000n })).toBe('confirmed')
    expect(purchaseReviewState(review, { coreVersion: 2, shareMinor: 500n })).toBe('confirmed')
    expect(purchaseReviewState(review, { coreVersion: 2, shareMinor: 1001n })).toBe('share_rose')
    expect(purchaseReviewState(review, { coreVersion: 3, shareMinor: 500n })).toBe('to_review')
    expect(purchaseReviewState(null, { coreVersion: 1, shareMinor: 0n })).toBe('to_review')
  })

  test('an objection stands until the purchase changes', () => {
    const disputed = { ...review, status: 'disputed' as const }
    expect(purchaseReviewState(disputed, { coreVersion: 2, shareMinor: 2000n })).toBe('disputed')
    expect(purchaseReviewState(disputed, { coreVersion: 3, shareMinor: 2000n })).toBe('to_review')
  })
})

test('a sign-off holds for the same list while the total does not rise', () => {
  const fingerprint = purchaseReviewFingerprint([
    { purchaseId: 'b', coreVersion: 1 },
    { purchaseId: 'a', coreVersion: 2 }
  ])
  expect(fingerprint).toBe('a:2,b:1')
  const signOff = { fingerprint, totalShareMinor: 5000n }
  expect(signOffIsCurrent(signOff, { fingerprint, totalShareMinor: 4000n })).toBe(true)
  expect(signOffIsCurrent(signOff, { fingerprint, totalShareMinor: 5001n })).toBe(false)
  expect(signOffIsCurrent(signOff, { fingerprint: 'a:3,b:1', totalShareMinor: 5000n })).toBe(false)
  expect(signOffIsCurrent(null, { fingerprint, totalShareMinor: 0n })).toBe(false)
})

describe('purchaseReviewGate', () => {
  const states = (entries: [string, PurchaseReviewState][]) => new Map(entries)
  const allConfirmed = states([
    ['stas', 'confirmed'],
    ['sasha', 'confirmed']
  ])

  test('waits for every purchase, every reviewer and the close day', () => {
    const input = {
      reviewerIds: ['stas', 'sasha'],
      items: [{ purchaseId: 'p1', states: allConfirmed }],
      signOffOpen: true,
      signedOffIds: new Set(['stas', 'sasha'])
    }
    expect(purchaseReviewGate(input).ready).toBe(true)
    expect(purchaseReviewGate({ ...input, signOffOpen: false }).ready).toBe(false)

    const missing = purchaseReviewGate({ ...input, signedOffIds: new Set(['stas']) })
    expect(missing.ready).toBe(false)
    expect([...missing.pending]).toEqual([['sasha', { toReview: 0, signOffOwed: true }]])
  })

  test('an objection holds the bill and is named', () => {
    const gate = purchaseReviewGate({
      reviewerIds: ['stas', 'sasha'],
      items: [
        { purchaseId: 'p1', states: allConfirmed },
        {
          purchaseId: 'p2',
          states: states([
            ['stas', 'confirmed'],
            ['sasha', 'disputed']
          ])
        }
      ],
      signOffOpen: true,
      signedOffIds: new Set(['stas', 'sasha'])
    })
    expect(gate.ready).toBe(false)
    expect(gate.disputes).toEqual([{ purchaseId: 'p2', memberId: 'sasha' }])
  })

  test('an objection from someone who went away still holds the bill', () => {
    const gate = purchaseReviewGate({
      reviewerIds: ['stas'],
      items: [
        {
          purchaseId: 'p1',
          states: states([
            ['stas', 'confirmed'],
            ['sasha', 'disputed']
          ])
        }
      ],
      signOffOpen: true,
      signedOffIds: new Set(['stas'])
    })
    expect(gate.ready).toBe(false)
    expect(gate.disputes).toEqual([{ purchaseId: 'p1', memberId: 'sasha' }])
  })

  test('counts what each reviewer still has to check', () => {
    const gate = purchaseReviewGate({
      reviewerIds: ['stas', 'sasha', 'dima'],
      items: [
        { purchaseId: 'p1', states: allConfirmed },
        { purchaseId: 'p2', states: states([['sasha', 'share_rose']]) }
      ],
      signOffOpen: false,
      signedOffIds: new Set()
    })
    // Before the close day nobody owes a sign-off yet.
    expect(Object.fromEntries(gate.pending)).toEqual({
      stas: { toReview: 1, signOffOwed: false },
      sasha: { toReview: 1, signOffOwed: false },
      dima: { toReview: 2, signOffOwed: false }
    })
  })

  test('a bill without purchases goes out on the close day without a sign-off', () => {
    const empty = { reviewerIds: ['stas'], items: [], signedOffIds: new Set<string>() }
    expect(purchaseReviewGate({ ...empty, signOffOpen: false }).ready).toBe(false)
    expect(purchaseReviewGate({ ...empty, signOffOpen: true }).ready).toBe(true)
  })
})

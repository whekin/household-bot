import { describe, expect, test } from 'bun:test'

import type { MiniAppChipIn } from '@/api'
import { askOptions, collectedRatio, currentAskKey, viewerState } from './chip-in-model'

function shovel(overrides: Partial<MiniAppChipIn> = {}): MiniAppChipIn {
  return {
    purchaseId: 'shovel',
    description: 'Shovel',
    amountMajor: '250.00',
    currency: 'GEL',
    payerMemberId: 'stas',
    payerDisplayName: 'Stas',
    billingPeriod: '2027-01',
    open: true,
    ask: { kind: 'fraction', denominator: 3 },
    capMajor: '83.33',
    members: [
      { memberId: 'stas', displayName: 'Stas', answer: 'payer', shareMajor: '91.67' },
      { memberId: 'sasha', displayName: 'Sasha', answer: 'amount', shareMajor: '100.00' },
      { memberId: 'dima', displayName: 'Dima', answer: 'equal', shareMajor: '58.33' },
      { memberId: 'olya', displayName: 'Olya', answer: 'declined', shareMajor: '0.00' }
    ],
    collectedMajor: '158.33',
    equalNextMajor: '50.00',
    equalAllMajor: '50.00',
    ...overrides
  }
}

describe('chip-in model', () => {
  test('the ask offers only lower options', () => {
    expect(askOptions(shovel()).map((option) => [option.key, option.allowed])).toEqual([
      ['none', false],
      ['third', true],
      ['quarter', true],
      ['amount', true]
    ])
    expect(currentAskKey(shovel())).toBe('third')
    expect(
      askOptions(shovel({ ask: { kind: 'none' }, capMajor: null })).every((o) => o.allowed)
    ).toBe(true)
  })

  test('a viewer on "equal" sees their share; others see what joining costs now', () => {
    expect(viewerState(shovel(), 'dima')).toMatchObject({ answer: 'equal', equalMajor: '58.33' })
    expect(viewerState(shovel(), 'olya')).toMatchObject({
      answer: 'declined',
      equalMajor: '50.00',
      maxOwnMajor: '150.00'
    })
    expect(viewerState(shovel(), 'sasha').equalMajor).toBe('83.33')
    expect(viewerState(shovel(), 'sasha').maxOwnMajor).toBe('250.00')
    expect(viewerState(shovel(), 'stas').isPayer).toBe(true)
  })

  test('collected is a share of the price', () => {
    expect(collectedRatio(shovel())).toBeCloseTo(0.633, 3)
  })
})

test('a replacement quote accounts for shares hidden by the current cap', () => {
  const replacement = { equalMajor: '20.00', maxOwnMajor: '40.00' }
  expect(viewerState(shovel({ replacement }), 'sasha')).toMatchObject(replacement)
})

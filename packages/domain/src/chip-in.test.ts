import { describe, expect, test } from 'bun:test'

import { chipInAskIsLower, chipInCapMinor, chipInShares, type ChipInChoice } from './chip-in'

const third = { kind: 'fraction', denominator: 3 } as const
const equal: ChipInChoice = { kind: 'equal' }
const shares = (choices: [string, ChipInChoice][], ask: Parameters<typeof chipInCapMinor>[1]) =>
  Object.fromEntries(
    chipInShares({ totalMinor: 25000n, payerId: 'stas', ask, choices: new Map(choices) })
  )

describe('chipInShares', () => {
  test('a 250 shovel asking a third: the payer keeps what nobody takes and the odd tetri', () => {
    expect(shares([], third)).toEqual({ stas: 25000n })
    expect(shares([['sasha', equal]], third)).toEqual({ stas: 16667n, sasha: 8333n })
    expect(
      shares(
        [
          ['sasha', equal],
          ['dima', equal]
        ],
        third
      )
    ).toEqual({ stas: 8334n, sasha: 8333n, dima: 8333n })
    expect(
      shares(
        [
          ['sasha', equal],
          ['dima', equal],
          ['olya', equal]
        ],
        third
      )
    ).toEqual({ stas: 6250n, sasha: 6250n, dima: 6250n, olya: 6250n })
  })

  test('started from the proposal: the payer covers it all, then everyone on equal rounds down', () => {
    const tenOhOne = (choices: [string, ChipInChoice][]) =>
      Object.fromEntries(
        chipInShares({ totalMinor: 1001n, payerId: 'stas', ask: third, choices: new Map(choices) })
      )
    expect(tenOhOne([])).toEqual({ stas: 1001n })
    expect(
      tenOhOne([
        ['ion', equal],
        ['dima', equal],
        ['alisa', equal]
      ])
    ).toEqual({ stas: 251n, ion: 250n, dima: 250n, alisa: 250n })
  })

  test('the ask caps "equal"; without one, equal is a plain split', () => {
    const quarter = { kind: 'fraction', denominator: 4 } as const
    expect(shares([['sasha', equal]], quarter)).toEqual({ stas: 18750n, sasha: 6250n })
    expect(shares([['sasha', equal]], { kind: 'amount', amountMinor: 4000n })).toEqual({
      stas: 21000n,
      sasha: 4000n
    })
    expect(shares([['sasha', equal]], { kind: 'none' })).toEqual({ stas: 12500n, sasha: 12500n })
  })

  test('a fixed amount comes off first, may exceed the ask, and lowers the even part', () => {
    expect(
      shares(
        [
          ['sasha', { kind: 'amount', amountMinor: 10000n }],
          ['dima', equal],
          ['olya', { kind: 'declined' }]
        ],
        third
      )
    ).toEqual({ stas: 7500n, sasha: 10000n, dima: 7500n })
  })

  test('refuses chip-ins that add up to more than the purchase', () => {
    expect(() =>
      shares(
        [
          ['sasha', { kind: 'amount', amountMinor: 20000n }],
          ['dima', { kind: 'amount', amountMinor: 6000n }]
        ],
        third
      )
    ).toThrow()
  })

  test('always adds up to the purchase', () => {
    for (const total of [1n, 99n, 25000n, 25001n, 33333n]) {
      for (const ask of [
        { kind: 'none' } as const,
        third,
        { kind: 'fraction', denominator: 6 } as const
      ]) {
        const result = chipInShares({
          totalMinor: total,
          payerId: 'p',
          ask,
          choices: new Map<string, ChipInChoice>([
            ['a', equal],
            ['b', equal],
            ['c', { kind: 'amount', amountMinor: total / 7n || 1n }],
            ['d', { kind: 'declined' }]
          ])
        })
        expect([...result.values()].reduce((sum, value) => sum + value, 0n)).toBe(total)
        expect([...result.values()].every((value) => value >= 0n)).toBe(true)
      }
    }
  })
})

describe('chipInAskIsLower', () => {
  test('lets the ask only go down', () => {
    expect(chipInAskIsLower(25000n, third, { kind: 'fraction', denominator: 4 })).toBe(true)
    expect(chipInAskIsLower(25000n, third, { kind: 'amount', amountMinor: 9000n })).toBe(false)
    expect(chipInAskIsLower(25000n, third, { kind: 'none' })).toBe(false)
    expect(chipInAskIsLower(25000n, { kind: 'none' }, third)).toBe(true)
  })
})

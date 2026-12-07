import { describe, expect, test } from 'bun:test'

import { chipInHash, parseChipInRoute } from './chip-in-route'

const ID = '0d6f1c1e-6d0a-4c2b-9a51-3c7e5f0a9b11'

describe('parseChipInRoute', () => {
  test('reads the start param and the hash, and nothing else', () => {
    expect(parseChipInRoute(`chipin_${ID}`)).toBe(ID)
    expect(parseChipInRoute(chipInHash(ID))).toBe(ID)
    expect(parseChipInRoute('chipin_nope')).toBeNull()
    expect(parseChipInRoute(`statement_${ID}`)).toBeNull()
    expect(parseChipInRoute(`chipin_${ID}_x`)).toBeNull()
    expect(parseChipInRoute(null)).toBeNull()
  })
})

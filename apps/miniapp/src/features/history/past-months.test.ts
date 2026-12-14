import { describe, expect, test } from 'bun:test'

import { cycleHistoryStatus } from './past-months'

describe('cycle history helpers', () => {
  test('classifies settled, outstanding, and credit archives', () => {
    expect(cycleHistoryStatus({ totalRemainingMajor: '0.00' })).toBe('settled')
    expect(cycleHistoryStatus({ totalRemainingMajor: '12.40' })).toBe('outstanding')
    expect(cycleHistoryStatus({ totalRemainingMajor: '-2.00' })).toBe('credit')
  })
})

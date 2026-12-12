import { expect, test } from 'bun:test'
import { parseHomeLaunch } from './launch-route'

test('opens only a specific valid bill or the chores list', () => {
  expect(parseHomeLaunch('pay_utilities_2026-12')).toBe('2026-12:utilities')
  expect(parseHomeLaunch('pay_rent_2027-01')).toBe('2027-01:rent')
  expect(parseHomeLaunch('chores')).toBe('chores')
  for (const value of [
    null,
    'pay_rent_2026-13',
    'pay_utilities_2026-12_more',
    'statement',
    'chipin_abc'
  ])
    expect(parseHomeLaunch(value)).toBeNull()
})

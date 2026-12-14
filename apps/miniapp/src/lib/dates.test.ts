import { expect, test } from 'bun:test'

import { formatCyclePeriod, formatFriendlyDate, formatPeriodWithYear } from './dates'

test('a month and a day of another year read cleanly inside a sentence', () => {
  expect(formatCyclePeriod('2001-01', 'ru')).toBe('январь 2001')
  expect(formatFriendlyDate('2001-01-01', 'ru')).toBe('1 января 2001')
  expect(formatCyclePeriod('2001-01', 'en')).toBe('January 2001')
})

test('a past month always names its year', () => {
  expect(formatPeriodWithYear('2026-03', 'ru')).toBe('март 2026')
  expect(formatPeriodWithYear('2026-03', 'en')).toBe('March 2026')
  expect(formatPeriodWithYear('not-a-period', 'en')).toBe('not-a-period')
})

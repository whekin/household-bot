import { describe, expect, test } from 'bun:test'

import { choreState, nextChoreDueDate, normalizeChore } from './chores'

describe('chores', () => {
  test('a repeating chore is due again one interval after it was done', () => {
    expect(nextChoreDueDate('2026-12-08', 14)).toBe('2026-12-22')
    expect(nextChoreDueDate('2026-12-25', 7)).toBe('2027-01-01')
  })

  test('a one-off chore has no next date once done', () => {
    expect(nextChoreDueDate('2026-12-08', null)).toBeNull()
  })

  test('a chore is upcoming, due or overdue by its date', () => {
    expect(choreState('2026-12-13', '2026-12-08')).toEqual({ state: 'upcoming', days: 5 })
    expect(choreState('2026-12-08', '2026-12-08')).toEqual({ state: 'due', days: 0 })
    expect(choreState('2026-12-05', '2026-12-08')).toEqual({ state: 'overdue', days: -3 })
  })

  test('a chore keeps a trimmed one-line title and a sane interval', () => {
    expect(
      normalizeChore({ title: '  Поменять губку ', intervalDays: 14, dueDate: '2026-12-22' })
    ).toEqual({ title: 'Поменять губку', intervalDays: 14, dueDate: '2026-12-22' })
    expect(() => normalizeChore({ title: ' ', intervalDays: 14, dueDate: '2026-12-22' })).toThrow()
    expect(() =>
      normalizeChore({ title: 'Две\nстроки', intervalDays: 14, dueDate: '2026-12-22' })
    ).toThrow()
    expect(() =>
      normalizeChore({ title: 'Губка', intervalDays: 0, dueDate: '2026-12-22' })
    ).toThrow()
    expect(() =>
      normalizeChore({ title: 'Губка', intervalDays: 1.5, dueDate: '2026-12-22' })
    ).toThrow()
    expect(() =>
      normalizeChore({ title: 'Губка', intervalDays: 14, dueDate: '2026-02-30' })
    ).toThrow()
    expect(normalizeChore({ title: 'Снег', intervalDays: null, dueDate: '2026-12-09' })).toEqual({
      title: 'Снег',
      intervalDays: null,
      dueDate: '2026-12-09'
    })
  })
})

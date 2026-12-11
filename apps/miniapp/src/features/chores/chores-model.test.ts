import { describe, expect, test } from 'bun:test'

import { dictionary } from '@/i18n'
import {
  addDays,
  choreDaysLeft,
  choreDueLabel,
  daysUntil,
  dueLabel,
  everyLabel,
  intervalOption,
  type Chore
} from './chores-model'

const ru = dictionary.ru
const en = dictionary.en

describe('chores model', () => {
  test('a chore with a deadline reads «До …» through its last day, then late from it', () => {
    const corm: Chore = {
      id: 'corm',
      title: 'Купить корм',
      intervalDays: null,
      dueDate: '2026-12-11',
      deadline: '2026-12-12',
      version: 0,
      lastDoneDate: null,
      lastDoneByName: null,
      takenByName: null,
      takenByMe: false
    }
    const label = (today: string) => choreDueLabel(corm, today, ru, 'ru')
    expect(label('2026-12-10')).toBe('Завтра')
    expect(label('2026-12-11')).toMatch(/^До 12 дек/)
    expect(label('2026-12-12')).toMatch(/^До 12 дек/)
    expect(label('2026-12-13')).toBe('Со вчера')
    expect(label('2026-12-15')).toBe('Просрочено на 3 дня')
    expect(choreDueLabel({ ...corm, deadline: null }, '2026-12-13', ru, 'ru')).toBe(
      'Просрочено на 2 дня'
    )

    expect(choreDaysLeft(corm, '2026-12-10')).toBe(1)
    expect(choreDaysLeft(corm, '2026-12-11')).toBe(0)
    expect(choreDaysLeft(corm, '2026-12-12')).toBe(0)
    expect(choreDaysLeft(corm, '2026-12-14')).toBe(-2)
    expect(choreDaysLeft({ ...corm, deadline: null }, '2026-12-14')).toBe(-3)
  })

  test('counts days across months and years', () => {
    expect(addDays('2026-12-25', 14)).toBe('2027-01-08')
    expect(daysUntil('2027-01-08', '2026-12-25')).toBe(14)
    expect(daysUntil('2026-12-05', '2026-12-08')).toBe(-3)
  })

  test('says when a chore is due in words', () => {
    expect(dueLabel('2026-12-08', '2026-12-08', ru, 'ru')).toBe('Сегодня')
    expect(dueLabel('2026-12-09', '2026-12-08', ru, 'ru')).toBe('Завтра')
    expect(dueLabel('2026-12-07', '2026-12-08', ru, 'ru')).toBe('Со вчера')
    expect(dueLabel('2026-12-11', '2026-12-08', ru, 'ru')).toBe('Через 3 дня')
    expect(dueLabel('2026-12-22', '2026-12-08', ru, 'ru')).toBe('Через 14 дней')
    expect(dueLabel('2026-12-29', '2026-12-08', ru, 'ru')).toBe('Через 21 день')
    expect(dueLabel('2026-12-03', '2026-12-08', ru, 'ru')).toBe('Просрочено на 5 дней')
    expect(dueLabel('2026-12-03', '2026-12-08', en, 'en')).toBe('5 days late')
  })

  test('names how often, and picks the matching option back', () => {
    expect(everyLabel(14, ru, 'ru')).toBe('Каждые 2 недели')
    expect(everyLabel(null, ru, 'ru')).toBe('Один раз')
    expect(everyLabel(10, ru, 'ru')).toBe('Каждые 10 дней')
    expect(intervalOption(14)).toBe('twoWeeks')
    expect(intervalOption(null)).toBe('once')
    expect(intervalOption(10)).toBe('other')
  })
})

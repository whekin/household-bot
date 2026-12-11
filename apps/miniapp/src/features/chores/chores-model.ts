import type { Copy, Locale } from '@/i18n'
import { formatFriendlyDate } from '@/lib/dates'

export interface Chore {
  id: string
  title: string
  /** Every N days; null for a one-off chore. */
  intervalDays: number | null
  dueDate: string
  /** The last day a one-off chore may be done on, inclusive; null without one. */
  deadline: string | null
  /** What the server checks a «Готово» against, so a stale row is not done twice. */
  version: number
  /** The household's local date of the last completion. */
  lastDoneDate: string | null
  lastDoneByName: string | null
  /** Who took it on for this time, and whether that is the viewer. */
  takenByName: string | null
  takenByMe: boolean
}

export interface ChoresResponse {
  chores: Chore[]
  /** The household's local date. */
  today: string
}

export type ChoreInterval = 'once' | 'week' | 'twoWeeks' | 'month' | 'other'

export const INTERVAL_DAYS: Record<Exclude<ChoreInterval, 'other'>, number | null> = {
  once: null,
  week: 7,
  twoWeeks: 14,
  month: 30
}

export function intervalOption(intervalDays: number | null): ChoreInterval {
  const found = (Object.keys(INTERVAL_DAYS) as (keyof typeof INTERVAL_DAYS)[]).find(
    (key) => INTERVAL_DAYS[key] === intervalDays
  )
  return found ?? 'other'
}

function utc(date: string): number {
  const [year, month, day] = date.split('-').map(Number)
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1)
}

export function addDays(date: string, days: number): string {
  return new Date(utc(date) + days * 86_400_000).toISOString().slice(0, 10)
}

/** Days from `today` to `date`: negative once it has passed. */
export function daysUntil(date: string, today: string): number {
  return Math.round((utc(date) - utc(today)) / 86_400_000)
}

/** Due today or earlier: worth a tap now. */
export function isChoreDue(chore: Chore, today: string): boolean {
  return daysUntil(chore.dueDate, today) <= 0
}

function days(count: number, locale: Locale): string {
  if (locale === 'en') return String(count)
  const mod10 = count % 10
  const mod100 = count % 100
  const word =
    mod10 === 1 && mod100 !== 11
      ? 'день'
      : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
        ? 'дня'
        : 'дней'
  return `${count} ${word}`
}

export function dueLabel(dueDate: string, today: string, copy: Copy, locale: Locale): string {
  const left = daysUntil(dueDate, today)
  if (left === 0) return copy.choresToday
  if (left === 1) return copy.choresTomorrow
  if (left === -1) return copy.choresYesterday
  return left > 0
    ? copy.choresInDays.replace('{count}', days(left, locale))
    : copy.choresOverdueDays.replace('{count}', days(-left, locale))
}

/**
 * When a chore is due, as the list says it: a chore with a deadline reads «До 12 дек.»
 * from its day through the deadline, and is late counted from the deadline.
 */
export function choreDueLabel(chore: Chore, today: string, copy: Copy, locale: Locale): string {
  if (chore.deadline && daysUntil(chore.dueDate, today) <= 0) {
    return daysUntil(chore.deadline, today) >= 0
      ? copy.choresUntil.replace('{date}', formatFriendlyDate(chore.deadline, locale))
      : dueLabel(chore.deadline, today, copy, locale)
  }
  return dueLabel(chore.dueDate, today, copy, locale)
}

/** Days until it is late: from the deadline when there is one. Negative once late. */
export function choreDaysLeft(chore: Chore, today: string): number {
  const left = daysUntil(chore.dueDate, today)
  if (!chore.deadline || left > 0) return left
  return Math.min(0, daysUntil(chore.deadline, today))
}

export function everyLabel(intervalDays: number | null, copy: Copy, locale: Locale): string {
  if (intervalDays === null) return copy.choresOnce
  if (intervalDays === 1) return copy.choresDaily
  if (intervalDays === 7) return copy.choresWeekly
  if (intervalDays === 14) return copy.choresBiweekly
  if (intervalDays === 30) return copy.choresMonthly
  return copy.choresEveryDays.replace('{count}', days(intervalDays, locale))
}

export function lastDoneLabel(chore: Chore, copy: Copy, locale: Locale): string {
  if (!chore.lastDoneDate || !chore.lastDoneByName) return copy.choresNever
  return copy.choresLast
    .replace('{name}', chore.lastDoneByName)
    .replace('{date}', formatFriendlyDate(chore.lastDoneDate, locale))
}

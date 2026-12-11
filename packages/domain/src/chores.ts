import { DomainError } from './errors'
import { Temporal } from './time'

export const CHORE_TITLE_LIMIT = 60
export const CHORE_INTERVAL_LIMIT = 365
export const CHORES_PER_HOUSEHOLD = 30
/** How far after its first day a one-off chore's deadline may fall. */
export const CHORE_DEADLINE_LIMIT_DAYS = 366

export interface ChoreInput {
  readonly title: string
  /** Every N days; null for a one-off chore. */
  readonly intervalDays: number | null
  /** Local date in the household timezone, YYYY-MM-DD. */
  readonly dueDate: string
  /**
   * The last day a one-off chore may be done on, inclusive (YYYY-MM-DD); null without
   * one. The card goes up on `dueDate`; the chore is late only after the deadline.
   */
  readonly deadline?: string | null
}

export type ChoreState = 'upcoming' | 'due' | 'overdue'

function invalid(message: string): never {
  throw new DomainError('INVALID_CHORE', message)
}

function plainDate(value: string): Temporal.PlainDate {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid('Date must match YYYY-MM-DD')
  try {
    return Temporal.PlainDate.from(value, { overflow: 'reject' })
  } catch {
    return invalid('Invalid date')
  }
}

export function normalizeChore(input: ChoreInput): ChoreInput {
  const title = input.title.trim()
  if (
    !title ||
    Array.from(title).length > CHORE_TITLE_LIMIT ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)
  ) {
    invalid(`Title must contain 1–${CHORE_TITLE_LIMIT} characters on one line`)
  }
  if (
    input.intervalDays !== null &&
    (!Number.isInteger(input.intervalDays) ||
      input.intervalDays < 1 ||
      input.intervalDays > CHORE_INTERVAL_LIMIT)
  ) {
    invalid(`Repeat must be every 1–${CHORE_INTERVAL_LIMIT} days`)
  }
  const dueDate = plainDate(input.dueDate)
  const deadline = input.deadline ?? null
  if (deadline !== null) {
    if (input.intervalDays !== null) invalid('Only a one-off chore can have a deadline')
    const last = plainDate(deadline)
    if (Temporal.PlainDate.compare(last, dueDate) < 0) invalid('A deadline cannot come first')
    if (Temporal.PlainDate.compare(last, dueDate.add({ days: CHORE_DEADLINE_LIMIT_DAYS })) > 0)
      invalid(`A deadline must be within ${CHORE_DEADLINE_LIMIT_DAYS} days`)
  }
  return {
    title,
    intervalDays: input.intervalDays,
    dueDate: dueDate.toString(),
    deadline: deadline === null ? null : plainDate(deadline).toString()
  }
}

/** The next due date of a chore done on `doneDate`; null once a one-off chore is done. */
export function nextChoreDueDate(doneDate: string, intervalDays: number | null): string | null {
  if (intervalDays === null) return null
  return plainDate(doneDate).add({ days: intervalDays }).toString()
}

/**
 * Where a chore stands today, and how many days away its due date is (negative when late).
 * With a deadline it stays due through the deadline day; once late, `days` counts from
 * the deadline.
 */
export function choreState(
  dueDate: string,
  today: string,
  deadline: string | null = null
): { state: ChoreState; days: number } {
  const days = plainDate(today).until(plainDate(dueDate), { largestUnit: 'days' }).days
  if (deadline === null || days > 0) {
    return { state: days > 0 ? 'upcoming' : days === 0 ? 'due' : 'overdue', days }
  }
  const left = plainDate(today).until(plainDate(deadline), { largestUnit: 'days' }).days
  return left >= 0 ? { state: 'due', days: 0 } : { state: 'overdue', days: left }
}

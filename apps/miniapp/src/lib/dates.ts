import type { Locale } from '../i18n'

export type CalendarDateParts = { year: number; month: number; day: number }

function localeTag(locale: Locale): string {
  return locale === 'ru' ? 'ru-RU' : 'en-US'
}

/** «январь 2027», not «январь 2027 г.»: dates go inside sentences, next to full stops. */
function formatDate(date: Date, locale: Locale, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(localeTag(locale), options).format(date).replace(/\s*г\.$/, '')
}

function formatCalendarDate(
  year: number,
  month: number,
  day: number,
  locale: Locale
): string | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null
  }

  const includeYear = year !== new Date().getUTCFullYear()

  return formatDate(new Date(Date.UTC(year, month - 1, day)), locale, {
    month: 'long',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC'
  })
}

export function parsePeriod(period: string): { year: number; month: number } | null {
  const [yearValue, monthValue] = period.split('-')
  const year = Number.parseInt(yearValue ?? '', 10)
  const month = Number.parseInt(monthValue ?? '', 10)

  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null
  }

  return {
    year,
    month
  }
}

export function normalizePeriodOverride(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) {
    return null
  }

  const parsed = parsePeriod(trimmed)
  if (!parsed) {
    return null
  }

  return `${parsed.year}-${String(parsed.month).padStart(2, '0')}`
}

export function parseCalendarDate(value: string): CalendarDateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = Number.parseInt(match[1] ?? '', 10)
  const month = Number.parseInt(match[2] ?? '', 10)
  const day = Number.parseInt(match[3] ?? '', 10)

  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null
  }

  return { year, month, day }
}

export function calendarDateInputValue(value: string | null | undefined): string | null {
  if (!value) {
    return null
  }

  const direct = parseCalendarDate(value)
  if (direct) {
    return `${String(direct.year).padStart(4, '0')}-${String(direct.month).padStart(2, '0')}-${String(direct.day).padStart(2, '0')}`
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return null
  }

  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

export function todayCalendarInputValue(): string {
  const now = new Date()

  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

export function nextCyclePeriod(period: string): string | null {
  const parsed = parsePeriod(period)
  if (!parsed) return null

  const month = parsed.month === 12 ? 1 : parsed.month + 1
  const year = parsed.month === 12 ? parsed.year + 1 : parsed.year
  const monthLabel = String(month).padStart(2, '0')

  return `${year}-${monthLabel}`
}

export function formatTodayParts(timezone: string): CalendarDateParts | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date())

    const year = Number.parseInt(parts.find((part) => part.type === 'year')?.value ?? '', 10)
    const month = Number.parseInt(parts.find((part) => part.type === 'month')?.value ?? '', 10)
    const day = Number.parseInt(parts.find((part) => part.type === 'day')?.value ?? '', 10)

    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
      return null
    }

    return { year, month, day }
  } catch {
    return null
  }
}

export function formatFriendlyDate(value: string, locale: Locale): string {
  const calendarDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (calendarDateMatch) {
    const formatted = formatCalendarDate(
      Number.parseInt(calendarDateMatch[1] ?? '', 10),
      Number.parseInt(calendarDateMatch[2] ?? '', 10),
      Number.parseInt(calendarDateMatch[3] ?? '', 10),
      locale
    )
    if (formatted) {
      return formatted
    }
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }

  const includeYear = date.getFullYear() !== new Date().getFullYear()

  return formatDate(date, locale, {
    month: 'long',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' } : {})
  })
}

export function formatCyclePeriod(period: string, locale: Locale): string {
  const parsed = parsePeriod(period)
  if (!parsed) {
    return period
  }

  const date = new Date(Date.UTC(parsed.year, parsed.month - 1, 1))
  const includeYear = parsed.year !== new Date().getUTCFullYear()

  return formatDate(date, locale, {
    month: 'long',
    ...(includeYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC'
  })
}

/** The same with the year always shown, for lists of past months. */
export function formatPeriodWithYear(period: string, locale: Locale): string {
  const parsed = parsePeriod(period)
  if (!parsed) return period
  return formatDate(new Date(Date.UTC(parsed.year, parsed.month - 1, 1)), locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  })
}

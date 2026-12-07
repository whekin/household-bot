import { getTelegramWebApp } from '@/telegram/webapp'

/** Which statement to show: a member (else the viewer) and a month to scroll to. */
export type StatementRoute = {
  memberId: string | null
  period: string | null
}

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/
// Telegram start params allow only A–Z, a–z, 0–9, _ and -, so ids never carry a separator.
const MEMBER_ID = /^[A-Za-z0-9-]{1,64}$/

/**
 * Reads `statement`, `statement_<memberId>` or `statement_<memberId>_<YYYY-MM>` — the
 * shape of a bot start param — and the same with `/` from the app's own hash.
 * Anything else is not a statement link.
 */
export function parseStatementRoute(value: string | null | undefined): StatementRoute | null {
  const raw = value?.trim().replace(/^#/, '') ?? ''
  const [head, memberId, period, ...rest] = raw.split(/[_/]/)
  if (head !== 'statement' || rest.length > 0) return null
  if (memberId !== undefined && !MEMBER_ID.test(memberId)) return null
  if (period !== undefined && !PERIOD.test(period)) return null
  return { memberId: memberId ?? null, period: period ?? null }
}

/** The hash that reopens a statement on reload. */
export function statementHash(route: StatementRoute): string {
  return `#${['statement', route.memberId, route.memberId ? route.period : null]
    .filter(Boolean)
    .join('/')}`
}

/** A statement the app was opened on: its own hash first, then the bot's start param. */
export function launchStatementRoute(): StatementRoute | null {
  if (typeof window === 'undefined') return null
  const fromHash = parseStatementRoute(window.location.hash)
  if (fromHash) return fromHash
  const startParam =
    getTelegramWebApp()?.initDataUnsafe?.start_param ??
    new URLSearchParams(window.location.search).get('tgWebAppStartParam')
  return parseStatementRoute(startParam)
}

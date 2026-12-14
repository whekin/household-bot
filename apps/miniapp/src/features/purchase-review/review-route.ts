import { getTelegramWebApp } from '@/telegram/webapp'

const PERIOD = /^\d{4}-(?:0[1-9]|1[0-2])$/

/**
 * The bill named by `review_2026-12` — the bot's start param — or `#review/2026-12`, the
 * app's own hash. Anything else is not a review link.
 */
export function parseReviewRoute(value: string | null | undefined): string | null {
  const raw = value?.trim().replace(/^#/, '') ?? ''
  const match = /^review[_/](.+)$/.exec(raw)
  return match?.[1] && PERIOD.test(match[1]) ? match[1] : null
}

export function reviewHash(period: string): string {
  return `#review/${period}`
}

/** The review the app was opened on: its own hash first, then the bot's start param. */
export function launchReviewRoute(): string | null {
  if (typeof window === 'undefined') return null
  const fromHash = parseReviewRoute(window.location.hash)
  if (fromHash) return fromHash
  return parseReviewRoute(
    getTelegramWebApp()?.initDataUnsafe?.start_param ??
      new URLSearchParams(window.location.search).get('tgWebAppStartParam')
  )
}

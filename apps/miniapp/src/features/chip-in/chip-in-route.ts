import { getTelegramWebApp } from '@/telegram/webapp'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Reads `chipin_<purchaseId>` — the bot's start param from a purchase card — or
 * `#chipin/<purchaseId>`, the app's own hash. Anything else is not a chip-in link.
 */
export function parseChipInRoute(value: string | null | undefined): string | null {
  const raw = value?.trim().replace(/^#/, '') ?? ''
  const [head, purchaseId, ...rest] = raw.split(/[_/]/)
  if (head !== 'chipin' || rest.length > 0 || !purchaseId || !UUID.test(purchaseId)) return null
  return purchaseId.toLowerCase()
}

export function chipInHash(purchaseId: string): string {
  return `#chipin/${purchaseId}`
}

/** The chip-in the app was opened on: its own hash first, then the bot's start param. */
export function launchChipInRoute(): string | null {
  if (typeof window === 'undefined') return null
  const fromHash = parseChipInRoute(window.location.hash)
  if (fromHash) return fromHash
  const startParam =
    getTelegramWebApp()?.initDataUnsafe?.start_param ??
    new URLSearchParams(window.location.search).get('tgWebAppStartParam')
  return parseChipInRoute(startParam)
}

import { getTelegramWebApp } from './webapp'

export type ThemeMode = 'light' | 'dark'
export type ThemePreference = 'auto' | ThemeMode

const STORAGE_KEY = 'household:theme'

let currentPreference: ThemePreference = 'auto'
const subscribers = new Set<(mode: ThemeMode) => void>()

function readStoredPreference(): ThemePreference {
  if (typeof localStorage === 'undefined') return 'auto'
  const value = localStorage.getItem(STORAGE_KEY)
  return value === 'light' || value === 'dark' ? value : 'auto'
}

function autoMode(): ThemeMode {
  const webApp = getTelegramWebApp()
  if (webApp?.initData && (webApp.colorScheme === 'dark' || webApp.colorScheme === 'light')) {
    return webApp.colorScheme
  }
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

function resolveMode(): ThemeMode {
  return currentPreference === 'auto' ? autoMode() : currentPreference
}

/** Canvas colors from index.css, mirrored so Telegram's own chrome matches the page. */
const CANVAS: Record<ThemeMode, string> = { light: '#f3f1ec', dark: '#0f0f12' }
/** The dark backdrop of full-screen cards (`--color-stage`). */
const STAGE: Record<ThemeMode, string> = { light: '#17171b', dark: '#08080a' }

let onStage = false

function apply() {
  if (typeof document === 'undefined') return
  const mode = resolveMode()
  const color = (onStage ? STAGE : CANVAS)[mode]
  document.documentElement.setAttribute('data-theme', mode)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color)
  const webApp = getTelegramWebApp()
  try {
    webApp?.setHeaderColor?.(color)
    webApp?.setBackgroundColor?.(color)
    webApp?.setBottomBarColor?.(color)
  } catch {
    // Older clients reject custom colors; their default chrome is fine.
  }
  subscribers.forEach((cb) => cb(mode))
}

/** Matches Telegram's own chrome to the dark stage while full-screen cards are open. */
export function setStageChrome(active: boolean) {
  if (onStage === active) return
  onStage = active
  document.documentElement.toggleAttribute('data-stage', active)
  apply()
}

/**
 * Apply theme mode from user preference (auto/light/dark) to <html data-theme>.
 * When preference is 'auto', follows Telegram colorScheme (inside Telegram) or
 * prefers-color-scheme (browser). Listens to both so mid-session flips work.
 *
 * Call once at app boot; returns a cleanup that detaches listeners.
 */
export function bindThemeToTelegram(): () => void {
  currentPreference = readStoredPreference()
  apply()

  const webApp = getTelegramWebApp()
  webApp?.onEvent?.('themeChanged', apply)

  const mql =
    typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
  mql?.addEventListener?.('change', apply)

  return () => {
    webApp?.offEvent?.('themeChanged', apply)
    mql?.removeEventListener?.('change', apply)
  }
}

export function getThemePreference(): ThemePreference {
  return currentPreference
}

export function setThemePreference(preference: ThemePreference) {
  currentPreference = preference
  if (typeof localStorage !== 'undefined') {
    if (preference === 'auto') {
      localStorage.removeItem(STORAGE_KEY)
    } else {
      localStorage.setItem(STORAGE_KEY, preference)
    }
  }
  apply()
}

/** Subscribe to resolved theme mode changes (auto flips + explicit picks). */
export function subscribeThemeMode(callback: (mode: ThemeMode) => void): () => void {
  subscribers.add(callback)
  return () => {
    subscribers.delete(callback)
  }
}

export function getResolvedThemeMode(): ThemeMode {
  return resolveMode()
}

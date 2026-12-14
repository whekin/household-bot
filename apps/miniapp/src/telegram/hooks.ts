import { useEffect, useRef } from 'react'

import { getTelegramWebApp } from './webapp'

// Screens open on top of each other; one tap must close only the topmost, while
// Telegram would call every handler registered on its single button.
const handlers: { current: (() => void) | null }[] = []

function pressBack() {
  handlers.at(-1)?.current?.()
}

/** Show the Telegram BackButton while mounted; `onBack` fires on tap, topmost screen first. */
export function useBackButton(onBack: (() => void) | null) {
  // The latest handler is read at tap time, so a new closure each render does not
  // re-register the button.
  const handler = useRef(onBack)
  handler.current = onBack
  const enabled = onBack !== null

  useEffect(() => {
    const button = getTelegramWebApp()?.BackButton
    if (!button || !enabled) {
      return
    }

    if (handlers.length === 0) {
      button.onClick(pressBack)
      button.show()
    }
    handlers.push(handler)

    return () => {
      handlers.splice(handlers.indexOf(handler), 1)
      if (handlers.length === 0) {
        button.offClick(pressBack)
        button.hide()
      }
    }
  }, [enabled])
}

/** Keeps a vertical drag from closing the app while a screen of its own gestures is open. */
export function useNoVerticalSwipes() {
  useEffect(() => {
    const webApp = getTelegramWebApp()
    try {
      webApp?.disableVerticalSwipes?.()
    } catch {
      // Older clients have no such switch.
    }
    return () => {
      try {
        webApp?.enableVerticalSwipes?.()
      } catch {
        // Nothing was turned off.
      }
    }
  }, [])
}

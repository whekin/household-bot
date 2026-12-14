import { useEffect, useRef, type PointerEvent, type RefObject } from 'react'

import { haptics } from '@/telegram/webapp'

const DECIDE_PX = 96
const FLICK_PX_PER_MS = 0.55

export function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

type Swipe = { id: number; x: number; y: number; at: number; dx: number; locked: boolean }

/**
 * A card moved sideways with a finger. The card follows through its own style, not
 * state, so a drag never re-renders; `--swipe` runs from -1 to 1 for whatever the card
 * shows on the way. Up and down stays a scroll.
 */
export function useSwipe(
  card: RefObject<HTMLElement | null>,
  input: {
    enabled: boolean
    onRight: () => void
    /** Null when there is nothing to change: the card gives a little and returns. */
    onLeft: (() => void) | null
  }
) {
  const swipe = useRef<Swipe | null>(null)
  const armed = useRef(false)
  const latest = useRef(input)
  latest.current = input

  function place(dx: number, settle: boolean) {
    const element = card.current
    if (!element) return
    element.style.transition = settle ? 'transform 240ms cubic-bezier(0.2, 0.9, 0.3, 1.2)' : 'none'
    const tilt = prefersReducedMotion() ? 0 : dx / 26
    element.style.transform = dx === 0 ? '' : `translateX(${dx}px) rotate(${tilt}deg)`
    element.style.setProperty('--swipe', String(Math.max(-1, Math.min(1, dx / DECIDE_PX))))
  }

  function finish(decide: boolean) {
    const current = swipe.current
    swipe.current = null
    if (!current?.locked) return
    const speed = current.dx / Math.max(1, performance.now() - current.at)
    const far = Math.abs(current.dx) >= DECIDE_PX
    const flick =
      Math.abs(current.dx) > 36 &&
      Math.abs(speed) >= FLICK_PX_PER_MS &&
      Math.sign(speed) === Math.sign(current.dx)
    const { onRight, onLeft } = latest.current
    if (decide && (far || flick) && current.dx > 0) {
      // The card stays where the finger left it; the caller sends it off from there.
      onRight()
      return
    }
    place(0, true)
    if (decide && (far || flick) && current.dx < 0) onLeft?.()
  }

  // A click at the end of a drag is the drag, not a press on whatever is under it.
  const dragged = useRef(false)
  useEffect(() => {
    const element = card.current
    const swallow = (event: MouseEvent) => {
      if (!dragged.current) return
      dragged.current = false
      event.stopPropagation()
      event.preventDefault()
    }
    element?.addEventListener('click', swallow, true)
    return () => element?.removeEventListener('click', swallow, true)
  }, [card])

  return {
    onPointerDown(event: PointerEvent) {
      dragged.current = false
      if (!input.enabled || !event.isPrimary || event.button !== 0) return
      swipe.current = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        at: performance.now(),
        dx: 0,
        locked: false
      }
      armed.current = false
    },
    onPointerMove(event: PointerEvent) {
      const current = swipe.current
      if (!current || current.id !== event.pointerId) return
      const dx = event.clientX - current.x
      const dy = event.clientY - current.y
      if (!current.locked) {
        if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
          swipe.current = null
          return
        }
        if (Math.abs(dx) < 10) return
        current.locked = true
        dragged.current = true
        card.current?.setPointerCapture?.(event.pointerId)
      }
      current.dx = dx < 0 && !latest.current.onLeft ? dx / 5 : dx
      place(current.dx, false)
      const past = Math.abs(current.dx) >= DECIDE_PX
      if (past !== armed.current) {
        armed.current = past
        if (past) haptics.impact('light')
      }
    },
    onPointerUp: () => finish(true),
    onPointerCancel: () => finish(false)
  }
}

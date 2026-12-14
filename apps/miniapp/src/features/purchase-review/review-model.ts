import { pluralRu } from '@household/domain'

import type {
  MiniAppPendingPurchaseReview,
  MiniAppPurchaseReviewItem,
  MiniAppPurchaseReviewMember,
  MiniAppPurchaseReviewSummary
} from '@/api'
import type { Locale } from '@/i18n'
import { majorStringToMinor } from '@/lib/money'

type Item = Pick<MiniAppPurchaseReviewItem, 'purchaseId' | 'state'>
export type Decision = 'confirmed' | 'disputed'

/**
 * The stack of purchases being checked. What was decided lives on the server; this only
 * remembers the order, the place in it, and what was put off for later.
 */
export type Deck = {
  mode: 'cards' | 'list'
  order: readonly string[]
  index: number
  postponed: ReadonlySet<string>
  /** One purchase opened from the list: any decision returns there. */
  solo: boolean
}

export function needsDecision(item: Pick<Item, 'state'>): boolean {
  return item.state === 'to_review' || item.state === 'share_rose'
}

const LIST: Deck = { mode: 'list', order: [], index: 0, postponed: new Set(), solo: false }

const undecided = (items: readonly Item[]) => items.filter(needsDecision).map((i) => i.purchaseId)

/** Cards while something waits for the member, else straight to the list. */
export function startDeck(items: readonly Item[]): Deck {
  const order = undecided(items)
  return order.length === 0 ? LIST : { ...LIST, mode: 'cards', order }
}

export function currentId(deck: Deck): string | null {
  return deck.mode === 'cards' ? (deck.order[deck.index] ?? null) : null
}

/**
 * The next card. Past the last one, whatever still needs a decision and was not put off
 * comes back: a purchase that changed behind the member's back, or a new one.
 */
export function advance(deck: Deck, items: readonly Item[]): Deck {
  if (deck.solo) return { ...LIST, postponed: deck.postponed }
  if (deck.index + 1 < deck.order.length) return { ...deck, index: deck.index + 1 }
  const left = undecided(items).filter((id) => !deck.postponed.has(id))
  if (left.length === 0) return { ...LIST, postponed: deck.postponed }
  const seen = deck.order.filter((id) => !left.includes(id))
  return { ...deck, order: [...seen, ...left], index: seen.length }
}

/** «Позже»: to the end of the stack once, then out of it until the list. */
export function postpone(deck: Deck, items: readonly Item[]): Deck {
  const id = currentId(deck)
  if (!id || deck.solo) return advance(deck, items)
  const postponed = new Set(deck.postponed).add(id)
  if (deck.postponed.has(id) || deck.index === deck.order.length - 1)
    return advance({ ...deck, postponed }, items)
  return { ...deck, postponed, order: [...deck.order.filter((other) => other !== id), id] }
}

/** The previous card, or the list a single card was opened from; null when there is none. */
export function goBack(deck: Deck): Deck | null {
  if (deck.mode === 'list') return null
  if (deck.solo) return { ...LIST, postponed: deck.postponed }
  return deck.index === 0 ? null : { ...deck, index: deck.index - 1 }
}

export function openOne(deck: Deck, purchaseId: string): Deck {
  return { ...deck, mode: 'cards', order: [purchaseId], index: 0, solo: true }
}

/** Follows the server's list: purchases that left the bill go, new ones join the end. */
export function reconcile(deck: Deck, items: readonly Item[]): Deck {
  if (deck.mode === 'list') return deck
  const present = new Set(items.map((item) => item.purchaseId))
  const kept = deck.order.filter((id) => present.has(id))
  const added = deck.solo ? [] : undecided(items).filter((id) => !deck.order.includes(id))
  if (kept.length === deck.order.length && added.length === 0) return deck
  const order = [...kept, ...added]
  const index = deck.order.slice(0, deck.index).filter((id) => present.has(id)).length
  return index >= order.length ? { ...LIST, postponed: deck.postponed } : { ...deck, order, index }
}

/** Decisions on their way to the server show at once; its answer replaces them. */
export function withPendingDecisions<T extends Item>(
  items: readonly T[],
  pending: ReadonlyMap<string, Decision>
): readonly T[] {
  if (pending.size === 0) return items
  return items.map((item) => {
    const state = pending.get(item.purchaseId)
    return state ? { ...item, state } : item
  })
}

/** What the list screen asks for next. */
export type NextStep =
  | { kind: 'review'; count: number }
  | { kind: 'objections'; count: number }
  | { kind: 'rate' }
  | { kind: 'approve' }
  | { kind: 'wait' }
  | { kind: 'done' }

export function nextStep(
  review: Pick<
    MiniAppPendingPurchaseReview,
    'totalShareMajor' | 'signedOff' | 'members' | 'closed'
  >,
  items: readonly Item[]
): NextStep {
  const toReview = items.filter(needsDecision).length
  if (toReview > 0) return { kind: 'review', count: toReview }
  const disputed = items.filter((item) => item.state === 'disputed').length
  if (disputed > 0) return { kind: 'objections', count: disputed }
  if (review.totalShareMajor === null) return { kind: 'rate' }
  if (!review.signedOff) return { kind: 'approve' }
  return waitingMembers(review.members).length > 0 || !review.closed
    ? { kind: 'wait' }
    : { kind: 'done' }
}

/** Who the bill is still waiting for; an objection holds it like a missing check does. */
export function waitingMembers<T extends Omit<MiniAppPurchaseReviewMember, 'displayName'>>(
  members: readonly T[]
): readonly T[] {
  return members.filter(
    (member) => member.toReview > 0 || member.signOffOwed || member.objections > 0
  )
}

/** Whether the bill waits for this viewer, rather than for the others. */
export function waitsForViewer(summary: MiniAppPurchaseReviewSummary): boolean {
  if (summary.broken) return summary.broken.canFix
  return (
    summary.toReview > 0 ||
    summary.objectionsToMine > 0 ||
    (summary.closed && (summary.canSignOff || summary.myObjections > 0))
  )
}

export type Flow = 'adds' | 'returns' | 'even'

/** What the purchases do to the viewer's bill; the words carry the sign. */
export function balanceFlow(balanceMajor: string): Flow {
  const minor = majorStringToMinor(balanceMajor)
  return minor > 0n ? 'adds' : minor < 0n ? 'returns' : 'even'
}

/** «5 покупок» / "5 purchases". Russian also needs the object form: «проверить 1 покупку». */
export function countPurchases(
  count: number,
  locale: Locale,
  form: 'subject' | 'object' = 'subject'
): string {
  if (locale === 'en') return `${count} ${count === 1 ? 'purchase' : 'purchases'}`
  const one = form === 'object' ? 'покупку' : 'покупка'
  return `${count} ${pluralRu(count, [one, 'покупки', 'покупок'])}`
}

export const joinNames = (names: readonly string[]) => names.join(', ')

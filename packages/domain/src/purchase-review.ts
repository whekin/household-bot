import { DOMAIN_ERROR_CODE, DomainError } from './errors'
import { splitEvenlyByMember } from './member-split'
import { Money } from './money'

/**
 * Purchase review before the bill (HOUSEBOT-101).
 *
 * Each member checks every purchase of a bill: confirms it, changes their own share,
 * or objects. A confirmation holds while the purchase is the same (its core version)
 * and the member's share is no higher than the one they saw. After the close day each
 * member signs off the whole list once more; the bill goes out when everyone has.
 */

/** A purchase's split as it is stored: equal between the ticked, or fixed amounts. */
export type PurchaseSplitState =
  | { mode: 'equal'; includedIds: readonly string[] }
  | { mode: 'custom_amounts'; shares: ReadonlyMap<string, bigint> }

/** What a member asks for as their own share: an even part, a fixed amount, or nothing. */
export type PurchasePosition =
  | { kind: 'equal' }
  | { kind: 'amount'; amountMinor: bigint }
  | { kind: 'out' }

function invalid(message: string): never {
  throw new DomainError(DOMAIN_ERROR_CODE.INVALID_SETTLEMENT_INPUT, message)
}

/** What each member pays, in the purchase's currency. Members who pay nothing are left out. */
export function purchaseSplitShares(input: {
  total: Money
  split: PurchaseSplitState
}): Map<string, bigint> {
  if (input.split.mode === 'equal') {
    if (input.split.includedIds.length === 0) invalid('An equal purchase needs someone in it')
    return new Map(
      [...splitEvenlyByMember(input.total, input.split.includedIds)].map(([memberId, share]) => [
        memberId,
        share.amountMinor
      ])
    )
  }

  // Read as stored, like the settlement: shares saved before amounts were checked may
  // fall short of the price, and the rest then stays on nobody. Changes write whole splits.
  const shares = new Map<string, bigint>()
  for (const [memberId, share] of input.split.shares) {
    if (share < 0n) invalid('A share cannot be negative')
    if (share > 0n) shares.set(memberId, share)
  }
  return shares
}

/**
 * The split after `memberId` changes their own share. The payer changes theirs by
 * editing the purchase, never here.
 *
 * - An equal purchase stays equal when the member drops out or joins: the rest is
 *   split evenly between whoever is still ticked, the payer only if ticked (a payer who
 *   bought for the others stays out). If nobody is left, the payer keeps it all.
 * - A fixed amount on an equal purchase turns it into fixed amounts: what is left is
 *   split evenly between the others who were in. The payer, when in, takes the units
 *   that do not divide; otherwise they go by ascending member id. With nobody else in,
 *   the payer takes it all.
 * - The split must list its members: a purchase saved without participant rows (split
 *   between whoever is active when read) is written out explicitly first.
 * - A chip-in purchase changes through its chip-in answer, not here.
 * - On a purchase with fixed amounts, the payer covers the difference: the others'
 *   amounts stay as they were.
 */
export function changeOwnPurchasePosition(input: {
  total: Money
  payerId: string
  split: PurchaseSplitState
  memberId: string
  position: PurchasePosition
}): PurchaseSplitState {
  const { total, payerId, split, memberId, position } = input
  if (memberId === payerId) invalid('The payer changes their share by editing the purchase')
  if (total.amountMinor <= 0n) invalid('A purchase must have a positive amount')
  if (position.kind === 'amount') {
    if (position.amountMinor <= 0n) invalid('A share must be positive; choose «out» instead')
    if (position.amountMinor > total.amountMinor) invalid('A share cannot exceed the price')
  }

  if (split.mode === 'equal') {
    const others = split.includedIds.filter((id) => id !== memberId)
    if (position.kind === 'equal') return { mode: 'equal', includedIds: [...others, memberId] }
    if (position.kind === 'out') {
      return { mode: 'equal', includedIds: others.length > 0 ? others : [payerId] }
    }

    const rest = total.amountMinor - position.amountMinor
    const shares = new Map<string, bigint>([[payerId, 0n]])
    if (others.length === 0) {
      shares.set(payerId, rest)
    } else if (others.includes(payerId)) {
      // The payer keeps the units that do not divide, so the others see a round share.
      const each = rest / BigInt(others.length)
      for (const id of others) shares.set(id, each)
      shares.set(payerId, rest - each * BigInt(others.length - 1))
    } else {
      const parts = splitEvenlyByMember(Money.fromMinor(rest, total.currency), others)
      for (const [id, share] of parts) shares.set(id, share.amountMinor)
    }
    shares.set(memberId, position.amountMinor)
    return { mode: 'custom_amounts', shares }
  }

  if (position.kind === 'equal') {
    invalid('A purchase with fixed amounts takes an amount, not an even part')
  }
  const shares = new Map(split.shares)
  shares.set(memberId, position.kind === 'amount' ? position.amountMinor : 0n)
  let othersSum = 0n
  for (const [id, share] of shares) if (id !== payerId) othersSum += share
  const payerShare = total.amountMinor - othersSum
  if (payerShare < 0n) invalid('The shares would add up to more than the price')
  shares.set(payerId, payerShare)
  return { mode: 'custom_amounts', shares }
}

/** A percentage, in basis points (1 % = 100), as an amount: rounded down to a whole unit. */
export function percentOfMinor(totalMinor: bigint, basisPoints: number): bigint {
  if (!Number.isInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) {
    invalid('A percentage must be between 0 and 100')
  }
  return (totalMinor * BigInt(basisPoints)) / 10_000n
}

export type PurchaseReviewStatus = 'confirmed' | 'disputed'

export interface PurchaseReviewRecord {
  coreVersion: number
  seenShareMinor: bigint
  status: PurchaseReviewStatus
}

/** Where one member stands on one purchase now. */
export type PurchaseReviewState = 'confirmed' | 'disputed' | 'to_review' | 'share_rose'

export function purchaseReviewState(
  review: PurchaseReviewRecord | null,
  current: { coreVersion: number; shareMinor: bigint }
): PurchaseReviewState {
  if (!review || review.coreVersion !== current.coreVersion) return 'to_review'
  if (review.status === 'disputed') return 'disputed'
  return current.shareMinor > review.seenShareMinor ? 'share_rose' : 'confirmed'
}

/** Names the exact list of purchases (and their versions) a sign-off covers. */
export function purchaseReviewFingerprint(
  items: readonly { purchaseId: string; coreVersion: number }[]
): string {
  return items
    .map((item) => `${item.purchaseId}:${item.coreVersion}`)
    .toSorted()
    .join(',')
}

export interface PurchaseReviewSignOff {
  fingerprint: string
  totalShareMinor: bigint
}

/** A sign-off holds for the same list while the member's total does not rise. */
export function signOffIsCurrent(
  signOff: PurchaseReviewSignOff | null,
  current: PurchaseReviewSignOff
): boolean {
  return (
    signOff !== null &&
    signOff.fingerprint === current.fingerprint &&
    current.totalShareMinor <= signOff.totalShareMinor
  )
}

export interface PurchaseReviewGateInput {
  /** Members who must review: the active ones. */
  reviewerIds: readonly string[]
  items: readonly {
    purchaseId: string
    states: ReadonlyMap<string, PurchaseReviewState>
  }[]
  /** Whether the close day has passed: the list is final, and a missing approval is owed. */
  signOffOpen: boolean
  /** Members whose sign-off holds for the list as it is now. */
  signedOffIds: ReadonlySet<string>
}

export interface PurchaseReviewGate {
  ready: boolean
  /** Per reviewer: purchases left to check, and whether their sign-off is still owed. */
  pending: ReadonlyMap<string, { toReview: number; signOffOwed: boolean }>
  disputes: readonly { purchaseId: string; memberId: string }[]
}

/**
 * Whether the bill can go out: every reviewer has confirmed every purchase, nobody
 * objects, the close day has passed, and every reviewer signed off the final list.
 * A bill without purchases needs no sign-off.
 */
export function purchaseReviewGate(input: PurchaseReviewGateInput): PurchaseReviewGate {
  // An objection stands whoever made it, even someone no longer asked to review.
  const disputes = input.items.flatMap((item) =>
    [...item.states]
      .filter(([, state]) => state === 'disputed')
      .map(([memberId]) => ({ purchaseId: item.purchaseId, memberId }))
  )
  const pending = new Map<string, { toReview: number; signOffOwed: boolean }>()
  for (const reviewerId of input.reviewerIds) {
    let toReview = 0
    for (const item of input.items) {
      const state = item.states.get(reviewerId) ?? 'to_review'
      if (state !== 'confirmed' && state !== 'disputed') toReview += 1
    }
    const signOffOwed =
      input.signOffOpen && input.items.length > 0 && !input.signedOffIds.has(reviewerId)
    if (toReview > 0 || signOffOwed) pending.set(reviewerId, { toReview, signOffOwed })
  }

  return {
    ready: input.signOffOpen && disputes.length === 0 && pending.size === 0,
    pending,
    disputes
  }
}

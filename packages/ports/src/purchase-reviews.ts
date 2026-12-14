import type { Instant } from '@household/domain'

/**
 * Purchase review before the bill (HOUSEBOT-101): each member's check of each purchase,
 * their approval of the bill's whole list, and the bill's own wait.
 */

export type PurchaseReviewRowStatus = 'confirmed' | 'disputed'

/** One member's check of one purchase, for the purchase as it was and the share they saw. */
export interface PurchaseReviewRow {
  purchaseId: string
  memberId: string
  coreVersion: number
  seenShareMinor: bigint
  status: PurchaseReviewRowStatus
  note: string | null
  updatedAt: Instant
}

/** A member's approval of a bill's whole purchase list, as it stood. */
export interface PurchaseReviewSignOffRow {
  billingPeriod: string
  memberId: string
  fingerprint: string
  totalShareMinor: bigint
  signedAt: Instant
}

export interface PurchaseReviewCard {
  chatId: string
  threadId: string | null
  messageId: string
}

/** A bill waiting for its purchase review, released once. */
export interface PurchaseReviewBillRow {
  purchaseRate?: { source: string; target: string; micros: string; effectiveDate: string }
  billingPeriod: string
  status: 'pending' | 'released'
  releasedAt: Instant | null
  /** The plan still has to be posted: kept so a reminder that ran while it waited cannot swallow it. */
  publishPending: boolean
  card: PurchaseReviewCard | null
}

/** Why a review or sign-off write was refused because of its bill. */
export type PurchaseReviewBillRefusal =
  /** The bill already went out: later changes take the correction path. */
  | { status: 'released' }
  /** The bill's month is closed. */
  | { status: 'closed' }

export type SavePurchaseReviewResult =
  | { status: 'saved'; review: PurchaseReviewRow }
  /**
   * The purchase is not as the member saw it: its core version, the member's share or
   * its bill changed. Carries what they are now, so the client can reload.
   */
  | { status: 'stale'; coreVersion: number; shareMinor: bigint; billingPeriod: string }
  /** No confirmed purchase, or no such member, in this household. */
  | { status: 'not_found' }
  /**
   * A stored share of the purchase is negative. The settlement reads past it, but the
   * purchase cannot be checked until someone fixes its split.
   */
  | { status: 'invalid' }
  | PurchaseReviewBillRefusal

export interface SavePurchaseReviewInput {
  /** Member-facing checks require an active reviewer and the household feature. */
  memberDecision?: boolean
  purchaseId: string
  memberId: string
  /** The bill the member reviewed the purchase in. */
  billingPeriod: string
  /**
   * What the client showed the member: the purchase's core version and the member's
   * share in the purchase's currency. Both are checked against the stored purchase
   * under its lock, never trusted; the share stored is the one computed there.
   */
  expectedCoreVersion: number
  expectedShareMinor: bigint
  status: PurchaseReviewRowStatus
  note: string | null
}

export type SavePurchaseReviewSignOffResult =
  | { status: 'saved'; signOff: PurchaseReviewSignOffRow }
  | { status: 'not_found' }
  | PurchaseReviewBillRefusal

/** A confirmed purchase of a bill, as read inside `withBillReview`. */
export interface PurchaseReviewBillItem {
  description: string | null
  occurredAt: Instant
  purchaseId: string
  coreVersion: number
  payerMemberId: string | null
  amountMinor: bigint
  currency: string
  splitMode: 'equal' | 'custom_amounts'
  participants: readonly { memberId: string; included: boolean; shareAmountMinor: bigint | null }[]
  /**
   * Each member's share now, in the purchase's currency, computed as a check verifies
   * it; members with no share are left out. Null when a stored share is negative.
   */
  shares: ReadonlyMap<string, bigint> | null
  /** Members answer for their own part of it (chip-in); changes go through the answer. */
  chipIn: boolean
  /** The bill it was confirmed into, when an admin has since moved it here. */
  movedFrom: string | null
}

/**
 * A bill's review state read under the bill's review row, held exclusively
 * (`withBillReview`). While it is held:
 * - checks and sign-offs of the bill, and taking them back, wait;
 * - purchase writes that change the bill's items wait: an edit of amount, currency,
 *   payer, split, description or date, a move into or out of the bill, a delete, a new
 *   or newly confirmed purchase, a chip-in split. Each share-locks the row after its
 *   purchase row.
 * Every read here runs after the lock, so a write that committed before is seen, and one
 * that waits commits after the release as a change to a released bill. Only a bill whose
 * row did not exist when such a write ran can miss the wait; that write either committed
 * before these reads or commits after them, the same two outcomes.
 */
export interface PurchaseReviewBillScope {
  bill: PurchaseReviewBillRow
  context(): Promise<{
    enabled: boolean
    kind: 'rent' | 'utilities'
    issued: boolean
    reviewerIds: readonly string[]
    currency: string
    rates: ReadonlyMap<string, bigint>
    closed: boolean
    timezone: string
    closeDay: number
  }>
  saveSignOff(input: {
    memberId: string
    fingerprint: string
    totalShareMinor: bigint
  }): Promise<SavePurchaseReviewSignOffResult>
  /** The bill's confirmed purchases, by their effective bill (override, stored, assigned). */
  listPurchases(): Promise<readonly PurchaseReviewBillItem[]>
  listReviews(purchaseIds: readonly string[]): Promise<readonly PurchaseReviewRow[]>
  listSignOffs(): Promise<readonly PurchaseReviewSignOffRow[]>
  /** Releases the bill; true only when it was still pending. */
  releaseBill(input: { at: Instant; publishPending: boolean }): Promise<boolean>
}

/**
 * Scoped to one household.
 *
 * Lock order, shared with the finance writes (HOUSEBOT-100 §Consistency): the purchase
 * row, then the bill's review row, then `billing_cycles`.
 */
export interface PurchaseReviewRepository {
  listReviews(purchaseIds: readonly string[]): Promise<readonly PurchaseReviewRow[]>
  /**
   * Saves a member's check of a confirmed purchase, only while the purchase, the
   * member's share and its bill are what the client showed (`stale` otherwise), and
   * while the bill is pending and its month open (`released`, `closed`). The purchase
   * row is share-locked, so a core edit or a re-split waits for this write or makes it
   * stale. A write that changes the share itself goes through the finance write instead.
   */
  saveReview(input: SavePurchaseReviewInput): Promise<SavePurchaseReviewResult>
  /** Takes a member's check back; refused once the bill is released or its month closed. */
  deleteReview(input: {
    purchaseId: string
    memberId: string
  }): Promise<{ status: 'deleted' | 'not_found' } | PurchaseReviewBillRefusal>

  listSignOffs(billingPeriod: string): Promise<readonly PurchaseReviewSignOffRow[]>
  getSignOff(input: {
    billingPeriod: string
    memberId: string
  }): Promise<PurchaseReviewSignOffRow | null>
  /** Saves a member's approval while the bill is pending and its month open. */
  saveSignOff(input: {
    billingPeriod: string
    memberId: string
    fingerprint: string
    totalShareMinor: bigint
  }): Promise<SavePurchaseReviewSignOffResult>
  /** Takes an approval back; refused once the bill is released or its month closed. */
  deleteSignOff(input: {
    billingPeriod: string
    memberId: string
  }): Promise<{ status: 'deleted' | 'not_found' } | PurchaseReviewBillRefusal>

  savePurchaseRate(
    billingPeriod: string,
    rate: NonNullable<PurchaseReviewBillRow['purchaseRate']>
  ): Promise<NonNullable<PurchaseReviewBillRow['purchaseRate']>>
  listPurchaseRates(): Promise<
    ReadonlyMap<string, NonNullable<PurchaseReviewBillRow['purchaseRate']>>
  >
  listOutstandingBills(): Promise<readonly PurchaseReviewBillRow[]>
  /** Bills whose live card in the group is not finished yet, released ones included. */
  listBillsWithCard(): Promise<readonly PurchaseReviewBillRow[]>
  getBill(billingPeriod: string): Promise<PurchaseReviewBillRow | null>
  /** The bill's row, created pending when there is none yet. */
  ensureBill(billingPeriod: string): Promise<PurchaseReviewBillRow>
  /**
   * Runs `work` in one transaction holding the bill's review row exclusively (created
   * pending when missing); what waits meanwhile is listed on `PurchaseReviewBillScope`.
   * The caller evaluates the gate (`purchaseReviewGate`) on the scope's reads and
   * releases there. `work` must not lock purchase rows: they come before the bill in
   * the lock order.
   */
  withBillReview<T>(
    billingPeriod: string,
    work: (scope: PurchaseReviewBillScope) => Promise<T>
  ): Promise<T>
  setPublishPending(input: { billingPeriod: string; publishPending: boolean }): Promise<void>
  setCard(input: { billingPeriod: string; card: PurchaseReviewCard | null }): Promise<void>
}

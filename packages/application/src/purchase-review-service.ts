import {
  BillingPeriod,
  CURRENCIES,
  Money,
  convertMoney,
  nowInstant,
  purchaseBillingPeriod,
  purchaseReviewFingerprint,
  purchaseReviewGate,
  purchaseReviewState,
  signOffIsCurrent,
  type Instant,
  type PurchaseReviewState
} from '@household/domain'
import type {
  PurchaseReviewBillItem,
  PurchaseReviewBillScope,
  PurchaseReviewRepository,
  SavePurchaseReviewInput
} from '@household/ports'
import { billingPeriodLockDate } from './cycle-exchange-rate'
import { buildPurchaseShareMap } from './purchase-share-map'

type Viewer = { billingPeriod: string; memberId: string }
export type PurchaseReviewDecision = Pick<
  SavePurchaseReviewInput,
  'billingPeriod' | 'memberId' | 'purchaseId' | 'expectedCoreVersion' | 'expectedShareMinor'
>
export type PurchaseReviewApproval = Viewer & {
  fingerprint: string
  totalShareMinor: bigint
  currency: string
}

/**
 * Whether a purchase can be charged without waiting for anyone else: nobody objects, and
 * everyone who pays a part of it has confirmed that part. A member with no share has
 * nothing to agree to; only an admin who stops waiting relies on this.
 */
function agreedByPayingMembers(
  purchase: Pick<PurchaseReviewBillItem, 'shares'>,
  states: ReadonlyMap<string, PurchaseReviewState>,
  reviewerIds: readonly string[]
) {
  if ([...states.values()].includes('disputed')) return false
  return reviewerIds.every(
    (id) => (purchase.shares?.get(id) ?? 0n) === 0n || states.get(id) === 'confirmed'
  )
}

/** Called under the bill lock. No network requests or second database connection. */
async function readList(
  scope: PurchaseReviewBillScope,
  viewer: Viewer,
  at: Instant,
  snapshot?: Awaited<ReturnType<PurchaseReviewBillScope['context']>>
) {
  const context = snapshot ?? (await scope.context())
  const { reviewerIds } = context
  if (!context.enabled) return { status: 'disabled' } as const
  if (!reviewerIds.includes(viewer.memberId)) return { status: 'not_found' } as const
  if (scope.bill.status === 'released' || context.issued) return { status: 'released' } as const
  if (context.closed) return { status: 'closed' } as const

  const currency = CURRENCIES.find((c) => c === context.currency)
  if (!currency) return { status: 'invalid', purchase: null } as const
  // The day later purchases start going into the next bill.
  const closesOn = billingPeriodLockDate(
    BillingPeriod.fromString(viewer.billingPeriod),
    context.closeDay
  ).toString()
  const closedForPurchases =
    purchaseBillingPeriod({
      recordedAt: at,
      timezone: context.timezone,
      closeDay: context.closeDay
    }).compare(BillingPeriod.fromString(viewer.billingPeriod)) > 0
  const purchases = await scope.listPurchases()
  const fingerprint = purchaseReviewFingerprint(purchases)
  const reviews = await scope.listReviews(purchases.map((p) => p.purchaseId))
  const byItem = new Map<string, (typeof reviews)[number][]>()
  for (const review of reviews) {
    const rows = byItem.get(review.purchaseId) ?? []
    rows.push(review)
    byItem.set(review.purchaseId, rows)
  }
  const totals = new Map(reviewerIds.map((id) => [id, 0n]))
  let paidMinor = 0n
  let awaitingRate = false
  const items = []
  for (const purchase of purchases) {
    const source = CURRENCIES.find((c) => c === purchase.currency)
    if (!purchase.shares || !source || !purchase.payerMemberId)
      return {
        status: 'invalid',
        kind: context.kind,
        reviewerIds,
        closedForPurchases,
        closesOn,
        purchase: {
          purchaseId: purchase.purchaseId,
          description: purchase.description,
          payerMemberId: purchase.payerMemberId
        }
      } as const
    const states = new Map<string, PurchaseReviewState>()
    const objections = []
    const own = byItem
      .get(purchase.purchaseId)
      ?.find((review) => review.memberId === viewer.memberId)
    for (const review of byItem.get(purchase.purchaseId) ?? []) {
      const state = purchaseReviewState(review, {
        coreVersion: purchase.coreVersion,
        shareMinor: purchase.shares.get(review.memberId) ?? 0n
      })
      states.set(review.memberId, state)
      if (state === 'disputed') objections.push({ memberId: review.memberId, note: review.note })
    }
    const price = Money.fromMinor(purchase.amountMinor, source)
    const rate = context.rates.get(source)
    const converted =
      source === currency ? price : rate ? convertMoney(price, currency, rate) : null
    const billShares = converted
      ? buildPurchaseShareMap({
          purchase,
          amount: converted,
          activePurchaseParticipantIds: reviewerIds
        })
      : null
    if (converted && billShares) {
      for (const id of reviewerIds)
        totals.set(id, totals.get(id)! + (billShares.get(id)?.amountMinor ?? 0n))
      if (purchase.payerMemberId === viewer.memberId) paidMinor += converted.amountMinor
    } else awaitingRate = true
    items.push({
      ...purchase,
      states,
      objections,
      agreed: agreedByPayingMembers(purchase, states, reviewerIds),
      state: states.get(viewer.memberId) ?? ('to_review' as const),
      // Why it is back in front of the member: the purchase itself changed, or only
      // their share rose from the one they agreed to.
      changedSinceReview: own !== undefined && own.coreVersion !== purchase.coreVersion,
      agreedShareMinor:
        own?.coreVersion === purchase.coreVersion && own.status === 'confirmed'
          ? own.seenShareMinor
          : null,
      shareMinor: purchase.shares.get(viewer.memberId) ?? 0n,
      billShareMinor: billShares ? (billShares.get(viewer.memberId)?.amountMinor ?? 0n) : null
    })
  }
  const signedOffIds = new Set<string>()
  if (!awaitingRate) {
    for (const row of await scope.listSignOffs()) {
      const totalShareMinor = totals.get(row.memberId)
      if (totalShareMinor !== undefined && signOffIsCurrent(row, { fingerprint, totalShareMinor }))
        signedOffIds.add(row.memberId)
    }
  }
  const gate = purchaseReviewGate({
    reviewerIds,
    items,
    signOffOpen: closedForPurchases,
    signedOffIds
  })
  const totalShareMinor = awaitingRate ? null : totals.get(viewer.memberId)!
  return {
    status: 'pending' as const,
    kind: context.kind,
    billingPeriod: viewer.billingPeriod,
    currency,
    fingerprint,
    items,
    totalShareMinor,
    paidMinor: awaitingRate ? null : paidMinor,
    balanceMinor: totalShareMinor === null ? null : totalShareMinor - paidMinor,
    signedOffIds,
    reviewerIds,
    closedForPurchases,
    closesOn,
    gate,
    canSignOff:
      items.length > 0 && !awaitingRate && items.every((item) => item.state === 'confirmed')
  }
}

export function createPurchaseReviewService(
  repository: PurchaseReviewRepository,
  now: () => Instant = nowInstant
) {
  function locked<T>(viewer: Viewer, work: (scope: PurchaseReviewBillScope) => Promise<T>) {
    const period = BillingPeriod.fromString(viewer.billingPeriod).toString()
    return repository.withBillReview(period, work)
  }
  function decide(
    input: PurchaseReviewDecision,
    status: 'confirmed' | 'disputed',
    note: string | null
  ) {
    BillingPeriod.fromString(input.billingPeriod)
    return repository.saveReview({ ...input, memberDecision: true, status, note })
  }
  return {
    list: (viewer: Viewer) => locked(viewer, (scope) => readList(scope, viewer, now())),
    confirm: (input: PurchaseReviewDecision) => decide(input, 'confirmed', null),
    object: (input: PurchaseReviewDecision, note?: string) =>
      decide(input, 'disputed', note?.trim() || null),
    signOff: (input: PurchaseReviewApproval) =>
      locked(input, async (scope) => {
        const list = await readList(scope, input, now())
        if (list.status !== 'pending') return list
        if (list.totalShareMinor === null) return { status: 'rate_pending' } as const
        if (
          list.fingerprint !== input.fingerprint ||
          list.currency !== input.currency ||
          list.totalShareMinor !== input.totalShareMinor
        )
          return { status: 'stale' } as const
        if (!list.canSignOff) return { status: 'incomplete' } as const
        const saved = await scope.saveSignOff({
          memberId: input.memberId,
          fingerprint: list.fingerprint,
          totalShareMinor: list.totalShareMinor
        })
        // Approval and release share the lock, so a competing edit is either
        // visible to the approval check or follows a permanently issued bill.
        if (saved.status === 'saved' && list.closedForPurchases) {
          const signedOffIds = new Set(list.signedOffIds).add(input.memberId)
          if (
            purchaseReviewGate({
              reviewerIds: list.reviewerIds,
              items: list.items,
              signOffOpen: true,
              signedOffIds
            }).ready
          )
            await scope.releaseBill({ at: now(), publishPending: true })
        }
        return saved
      }),
    /**
     * Sends the bill out without waiting for the missing approvals, once every purchase
     * left in it is agreed by the members who pay for it. The caller has already moved
     * the others to the next bill; anything that changed meanwhile refuses here.
     */
    releaseAgreed: (viewer: Viewer) =>
      locked(viewer, async (scope) => {
        const list = await readList(scope, viewer, now())
        if (list.status !== 'pending') return list
        if (!list.closedForPurchases) return { status: 'too_early' } as const
        if (list.totalShareMinor === null) return { status: 'rate_pending' } as const
        if (!list.items.every((item) => item.agreed)) return { status: 'stale' } as const
        await scope.releaseBill({ at: now(), publishPending: true })
        return { status: 'saved' } as const
      })
  }
}

export type PurchaseReviewList = Awaited<
  ReturnType<ReturnType<typeof createPurchaseReviewService>['list']>
>
export type PendingPurchaseReviewList = Extract<PurchaseReviewList, { status: 'pending' }>

/** Where one person the bill waits for stands on it. */
export interface PurchaseReviewerProgress {
  memberId: string
  toReview: number
  signOffOwed: boolean
  objections: number
}

/**
 * Everyone's progress, in the reviewers' order. An objection stands after its author went
 * away and still holds the bill, so whoever made one is listed too.
 */
export function reviewersProgress(
  list: Pick<PendingPurchaseReviewList, 'reviewerIds' | 'gate'>
): readonly PurchaseReviewerProgress[] {
  const { pending, disputes } = list.gate
  const ids = new Set([...list.reviewerIds, ...disputes.map((dispute) => dispute.memberId)])
  return [...ids].map((memberId) => ({
    memberId,
    toReview: pending.get(memberId)?.toReview ?? 0,
    signOffOwed: pending.get(memberId)?.signOffOwed ?? false,
    objections: disputes.filter((dispute) => dispute.memberId === memberId).length
  }))
}

export interface PendingPurchaseReview {
  kind: 'utilities' | 'rent'
  billingPeriod: string
  reviewerIds: readonly string[]
  pendingIds: readonly string[]
  signedOffCount?: number
  objectionCount: number
}

/** Decide under the exclusive review row. Only the winner queues publication. */
export async function pendingPurchaseReview(
  repository: PurchaseReviewRepository,
  billingPeriod: string,
  at: Instant
): Promise<PendingPurchaseReview | undefined> {
  return repository.withBillReview(billingPeriod, async (scope) => {
    if (scope.bill.status === 'released') return
    const context = await scope.context()
    if (context.closed) return
    const { kind, reviewerIds } = context
    if (context.issued || !context.enabled) {
      await scope.releaseBill({ at, publishPending: !context.issued })
      return
    }
    const memberId = reviewerIds[0]
    const list = memberId ? await readList(scope, { billingPeriod, memberId }, at, context) : null
    if (list?.status === 'pending' && list.gate.ready) {
      await scope.releaseBill({ at, publishPending: true })
      return
    }
    const gate = list?.status === 'pending' ? list.gate : null
    return {
      kind,
      billingPeriod,
      reviewerIds,
      pendingIds: gate
        ? [...new Set([...gate.pending.keys(), ...gate.disputes.map((d) => d.memberId)])]
        : reviewerIds,
      signedOffCount: list?.status === 'pending' ? list.signedOffIds.size : 0,
      objectionCount: gate?.disputes.length ?? 0
    }
  })
}

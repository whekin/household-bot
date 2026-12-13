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
  PurchaseReviewBillScope,
  PurchaseReviewRepository,
  SavePurchaseReviewInput
} from '@household/ports'
import { buildPurchaseShareMap } from './purchase-share-map'

type Viewer = { billingPeriod: string; memberId: string }
type Decision = Pick<
  SavePurchaseReviewInput,
  'billingPeriod' | 'memberId' | 'purchaseId' | 'expectedCoreVersion' | 'expectedShareMinor'
>
type Approval = Viewer & { fingerprint: string; totalShareMinor: bigint; currency: string }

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
  if (!currency) return { status: 'invalid' } as const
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
      return { status: 'invalid' } as const
    const states = new Map<string, PurchaseReviewState>()
    const objections = []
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
      state: states.get(viewer.memberId) ?? ('to_review' as const),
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
  const closedForPurchases =
    purchaseBillingPeriod({
      recordedAt: at,
      timezone: context.timezone,
      closeDay: context.closeDay
    }).compare(BillingPeriod.fromString(viewer.billingPeriod)) > 0
  const gate = purchaseReviewGate({
    reviewerIds,
    items,
    signOffOpen: closedForPurchases,
    signedOffIds
  })
  const totalShareMinor = awaitingRate ? null : totals.get(viewer.memberId)!
  return {
    status: 'pending' as const,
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
  function decide(input: Decision, status: 'confirmed' | 'disputed', note: string | null) {
    BillingPeriod.fromString(input.billingPeriod)
    return repository.saveReview({ ...input, memberDecision: true, status, note })
  }
  return {
    list: (viewer: Viewer) => locked(viewer, (scope) => readList(scope, viewer, now())),
    confirm: (input: Decision) => decide(input, 'confirmed', null),
    object: (input: Decision, note?: string) => decide(input, 'disputed', note?.trim() || null),
    signOff: (input: Approval) =>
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
      })
  }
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

import { BillingPeriod, DomainError, nowInstant, type Instant } from '@household/domain'
import {
  FinanceWriteRefusedError,
  type HouseholdMemberRecord,
  type PurchaseReviewRepository
} from '@household/ports'

import {
  PurchasePositionError,
  type PurchasePositionOptions,
  type PurchasePositionPreview,
  type PurchasePositionRequest
} from './purchase-position'
import {
  createPurchaseReviewService,
  reviewersProgress,
  type PurchaseReviewApproval,
  type PurchaseReviewDecision,
  type PurchaseReviewList,
  type PurchaseReviewerProgress
} from './purchase-review-service'

/**
 * Everything a member or an admin does in the purchase review (HOUSEBOT-101), in one
 * place: which bills can be reviewed now, the list, decisions, share changes, and the
 * admin's way out when someone does not answer.
 *
 * Every entry point takes the member from the caller's session and checks here that the
 * household still reviews, that the member lives here, and that the bill is one being
 * reviewed. A period nobody can review creates no rows.
 */
export interface PurchaseReviewDeskContext {
  /** The setting is on and some bill carries the purchase balance. */
  enabled: boolean
  openPeriod: string | null
  /** The bill a purchase saved right now goes into. */
  acceptingPeriod: string
  members: readonly Pick<HouseholdMemberRecord, 'id' | 'status' | 'isAdmin'>[]
}

export interface PurchaseReviewDeskDependencies {
  reviews: PurchaseReviewRepository | undefined
  now?: () => Instant
  context(): Promise<PurchaseReviewDeskContext>
  /** Fixes the bill's exchange rate, and releases it when nothing is left to wait for. */
  refreshBill(billingPeriod: string): Promise<void>
  positionOptions(
    input: Omit<PurchasePositionRequest, 'position'>
  ): Promise<PurchasePositionOptions>
  previewPosition(input: PurchasePositionRequest): Promise<PurchasePositionPreview>
  changePosition(
    input: PurchasePositionRequest & { revision: string }
  ): Promise<PurchasePositionPreview>
  /** Purchases someone has already paid back in part: they cannot change bills. */
  settledPurchaseIds(): Promise<ReadonlySet<string>>
  postpone(input: {
    purchaseId: string
    coreVersion: number
    from: string
    to: string
  }): Promise<boolean>
}

type Viewer = { billingPeriod: string; memberId: string }

/** A bill as one member sees it on the way in: enough for a banner, no purchases. */
export interface PurchaseReviewSummary {
  billingPeriod: string
  kind: 'utilities' | 'rent'
  closedForPurchases: boolean
  /** The household's close day for this bill, YYYY-MM-DD. */
  closesOn: string
  purchaseCount: number
  toReview: number
  /** Purchases already checked whose share has gone up since. */
  shareRose: number
  signedOff: boolean
  /** The list is checked through and the final approval is still missing. */
  canSignOff: boolean
  myObjections: number
  /** Objections others made to purchases this member paid for. */
  objectionsToMine: number
  members: readonly PurchaseReviewerProgress[]
  /**
   * A purchase whose split does not add up: nobody can check anything until it is fixed,
   * which takes whoever paid for it or an admin.
   */
  broken: { title: string | null; canFix: boolean } | null
}

/** Refusals shared by every action; the caller reloads the review and shows what it is now. */
export type PurchaseReviewRefusal =
  | 'disabled'
  | 'not_found'
  | 'released'
  | 'closed'
  | 'stale'
  | 'invalid'

export type PurchaseReviewOutcome =
  | 'saved'
  | PurchaseReviewRefusal
  | 'rate_pending'
  | 'incomplete'
  | 'too_early'
  | 'settled'
  | 'forbidden'

type PositionResult<T> =
  | ({ status: 'ready' } & T)
  | { status: PurchaseReviewRefusal | 'out_of_range' | 'not_allowed' }

export function createPurchaseReviewDesk(dependencies: PurchaseReviewDeskDependencies) {
  const { reviews } = dependencies
  const now = dependencies.now ?? nowInstant
  const service = reviews ? createPurchaseReviewService(reviews, now) : null

  /** The bills open for review now, oldest first: held ones, the open one, the next one. */
  async function reviewablePeriods(context: PurchaseReviewDeskContext) {
    const held = (await reviews!.listOutstandingBills())
      .filter((bill) => bill.status === 'pending')
      .map((bill) => bill.billingPeriod)
    const candidates = [...held, context.openPeriod, context.acceptingPeriod]
    return [...new Set(candidates.filter((period): period is string => period !== null))]
      .filter((period) => period <= context.acceptingPeriod)
      .sort()
  }

  /** Why this member cannot act on this bill; null when they can. */
  async function refusal(
    context: PurchaseReviewDeskContext,
    viewer: Viewer
  ): Promise<PurchaseReviewRefusal | null> {
    if (!service || !reviews || !context.enabled) return 'disabled'
    const member = context.members.find((entry) => entry.id === viewer.memberId)
    if (member?.status !== 'active') return 'not_found'
    if ((await reviewablePeriods(context)).includes(viewer.billingPeriod)) return null
    const bill = await reviews.getBill(viewer.billingPeriod)
    if (!bill) return 'not_found'
    return bill.status === 'released' ? 'released' : 'closed'
  }

  async function read(viewer: Viewer): Promise<PurchaseReviewList> {
    const list = await service!.list(viewer)
    // The first look after the close day fixes the bill's exchange rate, like the bill
    // itself would; without it the total in the bill's currency is not known.
    if (list.status !== 'pending' || list.totalShareMinor !== null || !list.closedForPurchases)
      return list
    await dependencies.refreshBill(viewer.billingPeriod)
    return service!.list(viewer)
  }

  async function guarded<T>(
    viewer: Viewer,
    work: () => Promise<T>
  ): Promise<T | { status: PurchaseReviewRefusal }> {
    const refused = await refusal(await dependencies.context(), viewer)
    return refused ? { status: refused } : work()
  }

  /** A refused share change says only that something moved; the bill says what. */
  async function positionFailure(error: unknown, viewer: Viewer) {
    if (error instanceof DomainError) return { status: 'out_of_range' } as const
    if (error instanceof PurchasePositionError)
      return { status: error.code === 'disabled' ? 'disabled' : 'not_allowed' } as const
    if (!(error instanceof FinanceWriteRefusedError)) throw error
    const bill = await reviews!.getBill(viewer.billingPeriod)
    return { status: bill?.status === 'released' ? 'released' : 'stale' } as const
  }

  /** The admin's actions run only after the close day, on the list they were looking at. */
  async function adminList(viewer: Viewer) {
    const context = await dependencies.context()
    const refused = await refusal(context, viewer)
    if (refused) return { status: refused } as const
    if (!context.members.some((member) => member.id === viewer.memberId && member.isAdmin))
      return { status: 'forbidden' } as const
    const list = await read(viewer)
    if (list.status !== 'pending') return { status: list.status } as const
    if (!list.closedForPurchases) return { status: 'too_early' } as const
    return { status: 'pending', list, nextPeriod: context.acceptingPeriod } as const
  }

  return {
    /** The bills this member can review, with what each still needs. Empty when off. */
    async overview(memberId: string): Promise<readonly PurchaseReviewSummary[]> {
      const context = await dependencies.context()
      const viewer = context.members.find((member) => member.id === memberId)
      if (!service || !context.enabled || viewer?.status !== 'active') return []
      const summaries: PurchaseReviewSummary[] = []
      for (const billingPeriod of await reviewablePeriods(context)) {
        const list = await service.list({ billingPeriod, memberId })
        if (list.status === 'invalid' && list.purchase) {
          const { description, payerMemberId } = list.purchase
          summaries.push({
            billingPeriod,
            kind: list.kind,
            closedForPurchases: list.closedForPurchases,
            closesOn: list.closesOn,
            purchaseCount: 0,
            toReview: 0,
            shareRose: 0,
            signedOff: false,
            canSignOff: false,
            myObjections: 0,
            objectionsToMine: 0,
            members: list.reviewerIds.map((id) => ({
              memberId: id,
              toReview: 0,
              signOffOwed: true,
              objections: 0
            })),
            broken: { title: description, canFix: viewer.isAdmin || payerMemberId === memberId }
          })
        }
        if (list.status !== 'pending' || list.items.length === 0) continue
        const own = list.gate.pending.get(memberId)
        const signedOff = list.signedOffIds.has(memberId)
        summaries.push({
          billingPeriod,
          kind: list.kind,
          closedForPurchases: list.closedForPurchases,
          closesOn: list.closesOn,
          purchaseCount: list.items.length,
          toReview: own?.toReview ?? 0,
          shareRose: list.items.filter((item) => item.state === 'share_rose').length,
          signedOff,
          canSignOff: list.canSignOff && !signedOff,
          myObjections: list.items.filter((item) => item.state === 'disputed').length,
          objectionsToMine: list.items
            .filter((item) => item.payerMemberId === memberId)
            .reduce((count, item) => count + item.objections.length, 0),
          members: reviewersProgress(list),
          broken: null
        })
      }
      return summaries
    },

    async view(viewer: Viewer): Promise<PurchaseReviewList> {
      const refused = await refusal(await dependencies.context(), viewer)
      if (refused === 'invalid') return { status: 'invalid', purchase: null }
      if (refused && refused !== 'stale') return { status: refused }
      return read(viewer)
    },

    /** The bill purchases move to when postponed. */
    async nextPeriod(): Promise<string> {
      return (await dependencies.context()).acceptingPeriod
    },

    confirm: (input: PurchaseReviewDecision) => guarded(input, () => service!.confirm(input)),

    object: (input: PurchaseReviewDecision, note?: string) =>
      guarded(input, () => service!.object(input, note)),

    approve: (input: PurchaseReviewApproval) => guarded(input, () => service!.signOff(input)),

    options(
      input: Omit<PurchasePositionRequest, 'position'>
    ): Promise<PositionResult<{ options: PurchasePositionOptions }>> {
      return guarded(input, async () => {
        try {
          return { status: 'ready', options: await dependencies.positionOptions(input) } as const
        } catch (error) {
          return positionFailure(error, input)
        }
      })
    },

    preview(
      input: PurchasePositionRequest
    ): Promise<PositionResult<{ preview: PurchasePositionPreview }>> {
      return guarded(input, async () => {
        try {
          return { status: 'ready', preview: await dependencies.previewPosition(input) } as const
        } catch (error) {
          return positionFailure(error, input)
        }
      })
    },

    change(
      input: PurchasePositionRequest & { revision: string }
    ): Promise<PositionResult<{ preview: PurchasePositionPreview }>> {
      return guarded(input, async () => {
        try {
          return { status: 'ready', preview: await dependencies.changePosition(input) } as const
        } catch (error) {
          return positionFailure(error, input)
        }
      })
    },

    /** An admin moves one purchase to the next bill, where everyone reviews it again. */
    async postpone(
      input: Viewer & { purchaseId: string; expectedCoreVersion: number }
    ): Promise<{ status: PurchaseReviewOutcome; movedTo?: string; blocked?: string | null }> {
      const admin = await adminList(input)
      if (admin.status !== 'pending') return admin
      const item = admin.list.items.find((entry) => entry.purchaseId === input.purchaseId)
      if (item?.coreVersion !== input.expectedCoreVersion) return { status: 'stale' }
      if ((await dependencies.settledPurchaseIds()).has(item.purchaseId))
        return { status: 'settled', blocked: item.description }
      const moved = await dependencies.postpone({
        purchaseId: item.purchaseId,
        coreVersion: item.coreVersion,
        from: input.billingPeriod,
        to: admin.nextPeriod
      })
      return moved ? { status: 'saved', movedTo: admin.nextPeriod } : { status: 'stale' }
    },

    /**
     * An admin stops waiting. Nothing is accepted on anyone's behalf: purchases someone
     * objects to, or whose payers have not all confirmed their share, move to the next
     * bill; the bill goes out with the rest. The fingerprint and the purchases to move are
     * what the admin saw.
     */
    async releaseWithoutWaiting(
      input: Viewer & { fingerprint: string; moves: readonly string[] }
    ): Promise<{
      status: PurchaseReviewOutcome
      moved?: number
      movedTo?: string
      /** The purchase that cannot move, when one holds the rest back. */
      blocked?: string | null
    }> {
      const admin = await adminList(input)
      if (admin.status !== 'pending') return admin
      const { list, nextPeriod } = admin
      if (list.fingerprint !== input.fingerprint) return { status: 'stale' }
      if (list.totalShareMinor === null) return { status: 'rate_pending' }
      const unsettled = list.items.filter((item) => !item.agreed)
      const seen = new Set(input.moves)
      if (seen.size !== unsettled.length || !unsettled.every((item) => seen.has(item.purchaseId)))
        return { status: 'stale' }
      // Asked before anything moves: one that never can would stop every try halfway.
      if (unsettled.length > 0) {
        const settled = await dependencies.settledPurchaseIds()
        const stuck = unsettled.find((item) => settled.has(item.purchaseId))
        if (stuck) return { status: 'settled', blocked: stuck.description }
      }
      for (const item of unsettled) {
        const moved = await dependencies.postpone({
          purchaseId: item.purchaseId,
          coreVersion: item.coreVersion,
          from: input.billingPeriod,
          to: nextPeriod
        })
        if (!moved) return { status: 'stale' }
      }
      const released = await service!.releaseAgreed(input)
      // Moving the last open purchase can complete the bill on its own.
      const done = released.status === 'saved' || released.status === 'released'
      if (!done) return { status: released.status }
      return { status: 'saved', moved: unsettled.length, movedTo: nextPeriod }
    },

    /** Whether the string names a bill at all; anything else never reaches the service. */
    isPeriod(value: string): boolean {
      try {
        return BillingPeriod.fromString(value).toString() === value
      } catch {
        return false
      }
    }
  }
}

export type PurchaseReviewDesk = ReturnType<typeof createPurchaseReviewDesk>

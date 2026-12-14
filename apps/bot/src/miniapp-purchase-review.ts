import { reviewersProgress } from '@household/application'
import type {
  FinanceCommandService,
  HouseholdAuditNotificationService,
  HouseholdOnboardingService,
  PendingPurchaseReviewList,
  PurchasePositionPreview,
  PurchasePositionRequest,
  PurchaseReviewList,
  PurchaseReviewSummary
} from '@household/application'
import {
  CURRENCIES,
  DomainError,
  Money,
  type CurrencyCode,
  type PurchasePosition
} from '@household/domain'
import type { Logger } from '@household/observability'

import {
  allowedMiniAppOrigin,
  authenticateMemberSession,
  createMiniAppSessionService,
  miniAppErrorResponse,
  miniAppJsonResponse,
  type MiniAppSessionResult
} from './miniapp-auth'
import {
  moneyMetadata,
  recordMiniAppAuditEvent,
  recordMiniAppPurchaseTopicNotice,
  UUID
} from './miniapp-events'
import type { PurchaseTopicNoticeService } from './purchase-topic-notices'

/** A request no version of the mini app sends; a stale one is an outcome, not an error. */
class BadReviewRequest extends Error {}

const MAX_NOTE_LENGTH = 300

type Names = (memberId: string) => string
type Payload = Record<string, unknown>

const major = (minor: bigint, currency: CurrencyCode) =>
  Money.fromMinor(minor, currency).toMajorString()

/** A signed amount: `Money` covers sums of money, not differences. */
const signedMajor = (minor: bigint, currency: CurrencyCode) =>
  minor < 0n ? `-${major(-minor, currency)}` : major(minor, currency)

const currencyOf = (value: unknown) => CURRENCIES.find((currency) => currency === value)

export function serializePurchaseReviewSummary(summary: PurchaseReviewSummary, nameOf: Names) {
  return {
    period: summary.billingPeriod,
    kind: summary.kind,
    closed: summary.closedForPurchases,
    closesOn: summary.closesOn,
    purchases: summary.purchaseCount,
    toReview: summary.toReview,
    shareRose: summary.shareRose,
    signedOff: summary.signedOff,
    canSignOff: summary.canSignOff,
    myObjections: summary.myObjections,
    objectionsToMine: summary.objectionsToMine,
    members: summary.members.map((member) => ({
      ...member,
      displayName: nameOf(member.memberId)
    })),
    broken: summary.broken
  }
}

function serializeItem(
  item: PendingPurchaseReviewList['items'][number],
  list: PendingPurchaseReviewList,
  viewerId: string,
  nameOf: Names
) {
  // The list is not readable with a currency it does not know, so this only narrows.
  const currency = currencyOf(item.currency) ?? list.currency
  return {
    purchaseId: item.purchaseId,
    version: item.coreVersion,
    title: item.description,
    occurredAt: item.occurredAt.toString(),
    payerMemberId: item.payerMemberId,
    payerDisplayName: item.payerMemberId ? nameOf(item.payerMemberId) : '—',
    paidByViewer: item.payerMemberId === viewerId,
    payerActive: item.payerMemberId !== null && list.reviewerIds.includes(item.payerMemberId),
    amountMajor: major(item.amountMinor, currency),
    currency,
    state: item.state,
    changedSinceReview: item.changedSinceReview,
    agreedShareMajor:
      item.agreedShareMinor === null ? null : major(item.agreedShareMinor, currency),
    shareMajor: major(item.shareMinor, currency),
    billShareMajor: item.billShareMinor === null ? null : major(item.billShareMinor, list.currency),
    split: item.splitMode === 'equal' ? 'equal' : 'amounts',
    chipIn: item.chipIn,
    movedFrom: item.movedFrom,
    agreed: item.agreed,
    shares: [...(item.shares ?? [])].map(([memberId, shareMinor]) => ({
      memberId,
      displayName: nameOf(memberId),
      shareMajor: major(shareMinor, currency)
    })),
    objections: item.objections.map((objection) => ({
      memberId: objection.memberId,
      displayName: nameOf(objection.memberId),
      note: objection.note
    }))
  }
}

export function serializePurchaseReview(input: {
  period: string
  nextPeriod: string
  viewerId: string
  list: PurchaseReviewList
  nameOf: Names
}) {
  const { list, nameOf, viewerId } = input
  if (list.status !== 'pending')
    return {
      period: input.period,
      status: list.status,
      ...(list.status === 'invalid' && list.purchase
        ? {
            broken: {
              purchaseId: list.purchase.purchaseId,
              title: list.purchase.description,
              paidByViewer: list.purchase.payerMemberId === viewerId
            }
          }
        : {})
    }
  const total = (minor: bigint | null) => (minor === null ? null : major(minor, list.currency))
  return {
    period: input.period,
    nextPeriod: input.nextPeriod,
    status: list.status,
    kind: list.kind,
    currency: list.currency,
    fingerprint: list.fingerprint,
    closed: list.closedForPurchases,
    closesOn: list.closesOn,
    signedOff: list.signedOffIds.has(viewerId),
    canSignOff: list.canSignOff,
    totalShareMajor: total(list.totalShareMinor),
    paidMajor: total(list.paidMinor),
    balanceMajor: list.balanceMinor === null ? null : signedMajor(list.balanceMinor, list.currency),
    members: reviewersProgress(list).map((member) => ({
      ...member,
      displayName: nameOf(member.memberId)
    })),
    items: list.items
      .toSorted(
        (a, b) =>
          a.occurredAt.epochMilliseconds - b.occurredAt.epochMilliseconds ||
          a.purchaseId.localeCompare(b.purchaseId)
      )
      .map((item) => serializeItem(item, list, viewerId, nameOf))
  }
}

function serializePreview(preview: PurchasePositionPreview, nameOf: Names) {
  return {
    revision: preview.revision,
    shareMajor: major(preview.shareMinor, preview.currency),
    changes: [...preview.deltas].map(([memberId, deltaMinor]) => ({
      memberId,
      displayName: nameOf(memberId),
      shareMajor: major(preview.shares.get(memberId) ?? 0n, preview.currency),
      deltaMajor: signedMajor(deltaMinor, preview.currency)
    }))
  }
}

function text(payload: Payload, key: string): string {
  const value = payload[key]
  if (typeof value !== 'string' || value.length === 0) throw new BadReviewRequest(`Missing ${key}`)
  return value
}

/** An amount the member saw or typed; a wrong one makes the request stale, never the share. */
function amount(
  value: unknown,
  currency: unknown
): { amountMinor: bigint; currency: CurrencyCode } {
  const code = currencyOf(currency)
  if (typeof value !== 'string' || !code) throw new BadReviewRequest('Invalid amount')
  return { amountMinor: Money.fromMajor(value, code).amountMinor, currency: code }
}

function readPurchaseId(payload: Payload): string {
  const purchaseId = text(payload, 'purchaseId')
  if (!UUID.test(purchaseId)) throw new BadReviewRequest('Invalid purchase')
  return purchaseId
}

function readPurchaseIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && UUID.test(id)))
    throw new BadReviewRequest('Invalid purchases')
  return value
}

function readVersion(payload: Payload): number {
  const { version } = payload
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
    throw new BadReviewRequest('Invalid version')
  return version
}

function readPosition(payload: Payload): PurchasePositionRequest['position'] {
  const position = payload.position as Payload | null | undefined
  if (position?.kind === 'equal' || position?.kind === 'out')
    return { kind: position.kind } satisfies PurchasePosition
  if (position?.kind === 'amount')
    return {
      kind: 'amount',
      amountMinor: amount(position.amountMajor, payload.currency).amountMinor
    }
  if (position?.kind === 'percent' && Number.isInteger(position.basisPoints))
    return { kind: 'percent', basisPoints: position.basisPoints as number }
  throw new BadReviewRequest('Invalid share')
}

/** What the rest of the bot does after a review changes; none of it delays the answer. */
export interface PurchaseReviewFollowUp {
  /** Redraws the group's live card and sends the bill out when it was released. */
  changed(input: { householdId: string; billingPeriod: string }): void
  /** Someone objected: whoever paid should hear about it. */
  objected(input: {
    householdId: string
    billingPeriod: string
    purchaseId: string
    memberId: string
  }): void
}

/**
 * Purchase review before the bill (HOUSEBOT-101). Every answer carries the review as it
 * is now, so the client never has to work out what its action led to: an `outcome` of
 * `stale` with the fresh list is an ordinary answer, not an error.
 */
export function createMiniAppPurchaseReviewHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  auditNotificationService?: HouseholdAuditNotificationService
  purchaseTopicNoticeService?: PurchaseTopicNoticeService
  followUp?: PurchaseReviewFollowUp
  logger?: Logger
}): { handler: (request: Request) => Promise<Response> } {
  const sessionService = createMiniAppSessionService(options)

  async function act(
    service: FinanceCommandService,
    member: NonNullable<MiniAppSessionResult['member']>,
    payload: Payload,
    nameOf: Names
  ): Promise<{ outcome: string; extra?: object; blocked?: string | null | undefined }> {
    const desk = service.purchaseReviews
    const billingPeriod = text(payload, 'period')
    if (!desk.isPeriod(billingPeriod)) throw new BadReviewRequest('Invalid period')
    const viewer = { memberId: member.id, billingPeriod }
    const { householdId } = member
    const changed = () => options.followUp?.changed({ householdId, billingPeriod })
    const audit = (eventType: string, summaryText: string, metadata: Record<string, unknown>) =>
      recordMiniAppAuditEvent({
        service: options.auditNotificationService,
        logger: options.logger,
        authMember: member,
        category: 'purchase_events',
        eventType,
        summaryText,
        metadata
      })
    const syncPurchaseCard = (purchaseId: string) =>
      recordMiniAppPurchaseTopicNotice({
        service: options.purchaseTopicNoticeService,
        logger: options.logger,
        action: 'sync',
        householdId,
        purchaseId
      })

    switch (payload.action) {
      case 'get':
        return { outcome: 'ready' }

      case 'confirm':
      case 'object': {
        const purchaseId = readPurchaseId(payload)
        const decision = {
          ...viewer,
          purchaseId,
          expectedCoreVersion: readVersion(payload),
          expectedShareMinor: amount(payload.shareMajor, payload.currency).amountMinor
        }
        if (payload.action === 'confirm') {
          const result = await desk.confirm(decision)
          if (result.status === 'saved') changed()
          return { outcome: result.status }
        }
        const note = typeof payload.note === 'string' ? payload.note.trim() : ''
        const result = await desk.object(decision, note.slice(0, MAX_NOTE_LENGTH))
        if (result.status === 'saved') {
          changed()
          options.followUp?.objected({
            householdId,
            billingPeriod,
            purchaseId,
            memberId: member.id
          })
        }
        return { outcome: result.status }
      }

      case 'options': {
        const result = await desk.options({ ...viewer, purchaseId: readPurchaseId(payload) })
        if (result.status !== 'ready') return { outcome: result.status }
        const { equal, out, ...rest } = result.options
        return {
          outcome: 'ready',
          extra: {
            options: {
              currency: rest.currency,
              priceMajor: major(rest.priceMinor, rest.currency),
              shareMajor: major(rest.shareMinor, rest.currency),
              maxMajor: major(rest.maxMinor, rest.currency),
              equal: equal ? serializePreview(equal, nameOf) : null,
              out: serializePreview(out, nameOf)
            }
          }
        }
      }

      case 'preview':
      case 'change': {
        const purchaseId = readPurchaseId(payload)
        const request = { ...viewer, purchaseId, position: readPosition(payload) }
        if (payload.action === 'preview') {
          const result = await desk.preview(request)
          return result.status === 'ready'
            ? { outcome: 'ready', extra: { preview: serializePreview(result.preview, nameOf) } }
            : { outcome: result.status }
        }
        const result = await desk.change({ ...request, revision: text(payload, 'revision') })
        if (result.status !== 'ready') return { outcome: result.status }
        await syncPurchaseCard(purchaseId)
        changed()
        return { outcome: 'saved' }
      }

      case 'approve': {
        const total = amount(payload.totalShareMajor, payload.currency)
        const result = await desk.approve({
          ...viewer,
          // An empty list has an empty fingerprint, and nothing to approve.
          fingerprint: text(payload, 'fingerprint'),
          totalShareMinor: total.amountMinor,
          currency: total.currency
        })
        if (result.status === 'saved') changed()
        return { outcome: result.status }
      }

      case 'postpone': {
        const purchaseId = readPurchaseId(payload)
        const result = await desk.postpone({
          ...viewer,
          purchaseId,
          expectedCoreVersion: readVersion(payload)
        })
        if (result.status !== 'saved') return { outcome: result.status, blocked: result.blocked }
        const purchase = await service.getPurchase(purchaseId).catch(() => null)
        await audit(
          'purchase.bill_changed',
          `${member.displayName} moved a purchase to the ${result.movedTo} bill`,
          {
            purchaseId,
            billingPeriod: result.movedTo,
            ...(purchase ? { description: purchase.description, ...moneyMetadata(purchase) } : {})
          }
        )
        await syncPurchaseCard(purchaseId)
        changed()
        return { outcome: 'saved' }
      }

      case 'release': {
        const result = await desk.releaseWithoutWaiting({
          ...viewer,
          fingerprint: text(payload, 'fingerprint'),
          moves: readPurchaseIds(payload.moves)
        })
        if (result.status === 'saved')
          await audit(
            'purchase.review_released',
            `${member.displayName} sent the ${billingPeriod} bill without waiting for everyone`,
            {
              period: billingPeriod,
              moved: String(result.moved ?? 0),
              ...(result.movedTo ? { movedTo: result.movedTo } : {})
            }
          )
        // Some purchases may have moved before the list turned out to be stale.
        changed()
        return { outcome: result.status, blocked: result.blocked }
      }

      default:
        throw new BadReviewRequest('Unknown action')
    }
  }

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') return miniAppJsonResponse({ ok: true }, 204, origin)
      if (request.method !== 'POST')
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) return auth
        const body: unknown = await request.json()
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new BadReviewRequest('Invalid review request')
        const payload = body as Payload
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const members = await service.listMembers()
        const nameOf = (memberId: string) =>
          members.find((member) => member.id === memberId)?.displayName ?? '—'

        const { outcome, extra, blocked } = await act(service, auth.member, payload, nameOf)
        const response = (review: object | null) =>
          miniAppJsonResponse(
            {
              ok: true,
              authorized: true,
              outcome,
              ...(blocked === undefined ? {} : { blocked }),
              ...extra,
              ...(review ? { review } : {})
            },
            200,
            origin
          )
        // Typing an amount asks for a preview many times; the list behind it is the same.
        if (extra) return response(null)

        const period = text(payload, 'period')
        const [list, nextPeriod] = await Promise.all([
          service.purchaseReviews.view({ memberId: auth.member.id, billingPeriod: period }),
          service.purchaseReviews.nextPeriod()
        ])
        return response(
          serializePurchaseReview({ period, nextPeriod, viewerId: auth.member.id, list, nameOf })
        )
      } catch (error) {
        if (
          error instanceof BadReviewRequest ||
          error instanceof DomainError ||
          error instanceof RangeError ||
          error instanceof SyntaxError
        )
          return miniAppJsonResponse({ ok: false, error: error.message }, 400, origin)
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

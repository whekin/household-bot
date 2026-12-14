import { miniAppApiError, postMiniApp } from './client'
import type { MiniAppPurchaseReview, MiniAppShareOptions, MiniAppSharePreview } from './types'

type Currency = 'USD' | 'GEL'

export type SharePosition =
  | { kind: 'equal' }
  | { kind: 'out' }
  | { kind: 'amount'; amountMajor: string }
  | { kind: 'percent'; basisPoints: number }

/** The purchase as the member saw it; the server refuses a decision on any other. */
export type SeenPurchase = {
  purchaseId: string
  version: number
  shareMajor: string
  currency: Currency
}

export type PurchaseReviewCommand =
  | { action: 'get' }
  | ({ action: 'confirm' } & SeenPurchase)
  | ({ action: 'object'; note: string } & SeenPurchase)
  | { action: 'approve'; fingerprint: string; totalShareMajor: string; currency: Currency }
  | {
      action: 'change'
      purchaseId: string
      position: SharePosition
      currency: Currency
      revision: string
    }
  | { action: 'postpone'; purchaseId: string; version: number }
  | { action: 'release'; fingerprint: string; moves: readonly string[] }

export type PurchaseReviewOutcome =
  | 'ready'
  | 'saved'
  | 'stale'
  | 'released'
  | 'closed'
  | 'disabled'
  | 'not_found'
  | 'invalid'
  | 'rate_pending'
  | 'incomplete'
  | 'too_early'
  | 'forbidden'
  | 'settled'
  | 'out_of_range'
  | 'not_allowed'

async function send<T extends object>(
  initData: string,
  body: Record<string, unknown>
): Promise<{ outcome: PurchaseReviewOutcome } & T> {
  const { response, payload } = await postMiniApp<
    { authorized?: boolean; outcome?: PurchaseReviewOutcome; error?: string } & T
  >('/api/miniapp/purchase-review', { initData, ...body })
  if (!response.ok || !payload.authorized || !payload.outcome)
    throw miniAppApiError(response, payload, 'Unable to load the purchase review')
  return payload as { outcome: PurchaseReviewOutcome } & T
}

/** Every command answers with the review as it is now, whatever became of the command. */
export function executePurchaseReview(
  initData: string,
  period: string,
  command: PurchaseReviewCommand
): Promise<{
  outcome: PurchaseReviewOutcome
  review: MiniAppPurchaseReview
  /** The purchase that cannot move to the next bill, with the outcome `settled`. */
  blocked?: string | null
}> {
  return send(initData, { period, ...command })
}

export function fetchShareOptions(initData: string, period: string, purchaseId: string) {
  return send<{ options?: MiniAppShareOptions }>(initData, {
    action: 'options',
    period,
    purchaseId
  })
}

export function previewShare(
  initData: string,
  period: string,
  input: { purchaseId: string; position: SharePosition; currency: Currency }
) {
  return send<{ preview?: MiniAppSharePreview }>(initData, { action: 'preview', period, ...input })
}

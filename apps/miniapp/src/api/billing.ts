import { MiniAppApiError, miniAppApiError, postMiniApp, readMiniApp } from './client'
import type { MiniAppAdminCycleState, MiniAppDashboard } from './types'

export async function fetchMiniAppBillingCycle(
  initData: string,
  period?: string
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await readMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/billing-cycle', {
    initData,
    ...(period ? { period } : {})
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to load billing cycle')
  }

  return payload.cycleState
}

export async function openMiniAppBillingCycle(
  initData: string,
  input: {
    period: string
    currency: 'USD' | 'GEL'
  }
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/billing-cycle/open', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to open billing cycle')
  }

  return payload.cycleState
}

export async function closeMiniAppBillingCycle(
  initData: string,
  period?: string
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/billing-cycle/close', {
    initData,
    ...(period
      ? {
          period
        }
      : {})
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to close billing cycle')
  }

  return payload.cycleState
}

export async function updateMiniAppCycleRent(
  initData: string,
  input: {
    amountMajor: string
    currency: 'USD' | 'GEL'
    period?: string
    fxRateMicros?: string
  }
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/rent/update', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to update rent')
  }

  return payload.cycleState
}

export async function addMiniAppUtilityBill(
  initData: string,
  input: {
    billName: string
    amountMajor: string
    currency: 'USD' | 'GEL'
  }
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/utility-bills/add', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to add utility bill')
  }

  return payload.cycleState
}

export async function submitMiniAppUtilityBill(
  initData: string,
  input: {
    billName: string
    amountMajor: string
    currency: 'USD' | 'GEL'
  }
): Promise<void> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    error?: string
  }>('/api/miniapp/utility-bills/add', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized) {
    throw miniAppApiError(response, payload, 'Failed to submit utility bill')
  }
}

export async function updateMiniAppUtilityBill(
  initData: string,
  input: {
    billId: string
    billName: string
    amountMajor: string
    currency: 'USD' | 'GEL'
  }
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/utility-bills/update', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to update utility bill')
  }

  return payload.cycleState
}

export async function deleteMiniAppUtilityBill(
  initData: string,
  billId: string
): Promise<MiniAppAdminCycleState> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    cycleState?: MiniAppAdminCycleState
    error?: string
  }>('/api/miniapp/admin/utility-bills/delete', {
    initData,
    billId
  })

  if (!response.ok || !payload.authorized || !payload.cycleState) {
    throw miniAppApiError(response, payload, 'Failed to delete utility bill')
  }

  return payload.cycleState
}

export async function addMiniAppPurchase(
  initData: string,
  input: {
    description: string
    amountMajor: string
    currency: 'USD' | 'GEL'
    occurredOn?: string
    payerMemberId?: string
    split?: {
      mode: 'equal' | 'custom_amounts'
      participants: readonly {
        memberId: string
        included?: boolean
        shareAmountMajor?: string
      }[]
    }
  }
): Promise<MiniAppDashboard> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    dashboard?: MiniAppDashboard
    error?: string
  }>('/api/miniapp/admin/purchases/add', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.dashboard) {
    throw miniAppApiError(response, payload, 'Failed to add purchase')
  }

  return payload.dashboard
}

export async function updateMiniAppPurchase(
  initData: string,
  input: {
    purchaseId: string
    description: string
    amountMajor: string
    currency: 'USD' | 'GEL'
    occurredOn?: string
    payerMemberId?: string
    split?: {
      mode: 'equal' | 'custom_amounts'
      participants: readonly {
        memberId: string
        included?: boolean
        shareAmountMajor?: string
      }[]
    }
  }
): Promise<MiniAppDashboard> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    dashboard?: MiniAppDashboard
    error?: string
  }>('/api/miniapp/admin/purchases/update', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.dashboard) {
    throw miniAppApiError(response, payload, 'Failed to update purchase')
  }

  return payload.dashboard
}

export async function deleteMiniAppPurchase(
  initData: string,
  purchaseId: string
): Promise<MiniAppDashboard> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    dashboard?: MiniAppDashboard
    error?: string
  }>('/api/miniapp/admin/purchases/delete', {
    initData,
    purchaseId
  })

  if (!response.ok || !payload.authorized || !payload.dashboard) {
    throw miniAppApiError(response, payload, 'Failed to delete purchase')
  }

  return payload.dashboard
}

/** Admin: count a purchase in the open bill, or take it back out, redrawing the bill. */
export async function setMiniAppPurchaseBill(
  initData: string,
  input: { purchaseId: string; intoOpenBill: boolean }
): Promise<MiniAppDashboard> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    dashboard?: MiniAppDashboard
    error?: string
  }>('/api/miniapp/admin/purchases/bill', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.dashboard) {
    throw miniAppApiError(response, payload, 'Failed to move purchase')
  }

  return payload.dashboard
}

export async function addMiniAppPayment(
  initData: string,
  input: {
    memberId: string
    kind: 'rent' | 'utilities'
    amountMajor: string
    currency: 'USD' | 'GEL'
    period?: string
  }
  // The response carries the rebuilt dashboard, so callers can apply it instead of
  // asking the server to build the same thing again. Null when the server could not
  // produce one, and the caller falls back to a full refresh.
): Promise<MiniAppDashboard | null> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    dashboard?: MiniAppDashboard
    error?: string
  }>('/api/miniapp/admin/payments/add', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized) {
    throw miniAppApiError(response, payload, 'Failed to add payment')
  }

  return payload.dashboard ?? null
}

export async function closeMiniAppPaymentPeriod(
  initData: string,
  input: {
    expectedRevision: string
    period: string
    kind: 'rent' | 'utilities'
    memberIds?: readonly string[]
    allMembers?: boolean
  }
): Promise<{
  dashboard: MiniAppDashboard
  closeSummary: {
    period: string
    kind: 'rent' | 'utilities'
    closedMembers: readonly {
      memberId: string
      displayName: string
      amountMajor: string
      currency: 'USD' | 'GEL'
    }[]
    skippedMembers: readonly {
      memberId: string
      displayName: string
      reason: 'already_settled' | 'not_found'
    }[]
  }
}> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    dashboard?: MiniAppDashboard
    closeSummary?: {
      period: string
      kind: 'rent' | 'utilities'
      closedMembers: {
        memberId: string
        displayName: string
        amountMajor: string
        currency: 'USD' | 'GEL'
      }[]
      skippedMembers: {
        memberId: string
        displayName: string
        reason: 'already_settled' | 'not_found'
      }[]
    }
    error?: string
  }>('/api/miniapp/billing/periods/close', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized || !payload.dashboard || !payload.closeSummary) {
    throw miniAppApiError(response, payload, 'Failed to close payment period')
  }

  return {
    dashboard: payload.dashboard,
    closeSummary: payload.closeSummary
  }
}

export async function deleteMiniAppUtilityVendorPayment(
  initData: string,
  vendorPaymentId: string
): Promise<void> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    error?: string
  }>('/api/miniapp/billing/utilities/vendor-payment/delete', {
    initData,
    vendorPaymentId
  })

  if (!response.ok || !payload.authorized) {
    throw billPaymentError(response, payload, 'Failed to remove utility payment mark')
  }
}

export type BillPaymentRefusal =
  | 'invalid'
  | 'too_much'
  | 'plan_changed'
  | 'choose_beyond'
  | 'gift_too_big'
  | 'gift_unavailable'
  | 'forbidden'
  | 'closed'

/** A bill payment the server refused for a reason the screen can explain. */
export class BillPaymentRefusedError extends MiniAppApiError {
  constructor(
    message: string,
    status: number,
    readonly reason: BillPaymentRefusal
  ) {
    super(message, { status, code: 'request_failed' })
  }
}

function billPaymentError(
  response: Response,
  payload: { error?: string; reason?: BillPaymentRefusal },
  fallback: string
) {
  return payload.reason
    ? new BillPaymentRefusedError(payload.error ?? fallback, response.status, payload.reason)
    : miniAppApiError(response, payload, fallback)
}

export async function recordMiniAppUtilityVendorPayment(
  initData: string,
  input: {
    utilityBillId: string
    payerMemberId?: string
    amountMajor?: string
    currency?: 'USD' | 'GEL'
    period?: string
    /** Stable per attempt: a retry finds the payment saved. */
    requestId?: string
    /** What to do with the part beyond what the payer still owes for the month. */
    beyondShare?: 'gift' | 'refund'
    /** That part as the payer was shown it, in minor units. */
    expectedBeyondMinor?: bigint
  }
): Promise<{ giftMinor: bigint }> {
  const { expectedBeyondMinor, ...rest } = input
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    error?: string
    reason?: BillPaymentRefusal
    giftMinor?: string
  }>('/api/miniapp/billing/utilities/vendor-payment', {
    initData,
    ...rest,
    ...(expectedBeyondMinor !== undefined
      ? { expectedBeyondMinor: expectedBeyondMinor.toString() }
      : {})
  })

  if (!response.ok || !payload.authorized) {
    throw billPaymentError(response, payload, 'Failed to record utility vendor payment')
  }
  return { giftMinor: BigInt(payload.giftMinor ?? '0') }
}

export async function updateMiniAppPayment(
  initData: string,
  input: {
    paymentId: string
    memberId: string
    kind: 'rent' | 'utilities'
    amountMajor: string
    currency: 'USD' | 'GEL'
  }
): Promise<void> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    error?: string
  }>('/api/miniapp/admin/payments/update', {
    initData,
    ...input
  })

  if (!response.ok || !payload.authorized) {
    throw miniAppApiError(response, payload, 'Failed to update payment')
  }
}

export async function deleteMiniAppPayment(initData: string, paymentId: string): Promise<void> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    error?: string
  }>('/api/miniapp/admin/payments/delete', {
    initData,
    paymentId
  })

  if (!response.ok || !payload.authorized) {
    throw miniAppApiError(response, payload, 'Failed to delete payment')
  }
}

export type MiniAppUtilityPlanShape = {
  version: number
  categories: {
    billName: string
    assignedMemberId: string
    displayName: string
    amountMajor: string
    isPaid: boolean
  }[]
  members: { memberId: string; displayName: string; toPayNowMajor: string }[]
}

/**
 * Two calls on purpose: without `apply` the server computes the redraw and
 * saves nothing, so the split can be compared before members are told it moved.
 */
export async function refreshMiniAppUtilityPlan(
  initData: string,
  input: { period: string; apply?: boolean }
): Promise<{
  applied: boolean
  current: MiniAppUtilityPlanShape | null
  proposed: MiniAppUtilityPlanShape | null
}> {
  const { response, payload } = await postMiniApp<{
    ok: boolean
    authorized?: boolean
    applied?: boolean
    current?: MiniAppUtilityPlanShape | null
    proposed?: MiniAppUtilityPlanShape | null
    error?: string
  }>('/api/miniapp/billing/utilities/refresh-plan', {
    initData,
    period: input.period,
    ...(input.apply ? { apply: true } : {})
  })

  if (!response.ok || !payload.authorized) {
    throw miniAppApiError(response, payload, 'Failed to refresh the utility plan')
  }

  return {
    applied: payload.applied === true,
    current: payload.current ?? null,
    proposed: payload.proposed ?? null
  }
}

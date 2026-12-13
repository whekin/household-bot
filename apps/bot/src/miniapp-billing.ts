import { FinanceWriteRefusedError } from '@household/ports'
import {
  BillPaymentError,
  ChipInError,
  ContributionError,
  RepaymentError,
  type ChipInCommand,
  type ChipInView,
  type ContributionCommand,
  type RepaymentCommand
} from '@household/application'
import type {
  AdHocNotificationService,
  FinanceCommandService,
  HouseholdAuditNotificationService,
  HouseholdOnboardingService
} from '@household/application'
import {
  BillingPeriod,
  DomainError,
  Money,
  type ChipInAsk,
  type ChipInChoice
} from '@household/domain'
import type { Logger } from '@household/observability'
import { serializeUtilityResolutionAssignments } from './audit-metadata'
import type { LivePaymentCardService } from './live-payment-cards'
import type {
  FinanceParsedPurchaseRecord,
  HouseholdConfigurationRepository
} from '@household/ports'
import type { MiniAppSessionResult } from './miniapp-auth'
import { formatUserFacingMoney } from './i18n/money'
import { loadMiniAppDashboardPayload } from './miniapp-dashboard'
import type { HouseholdAuditNotificationCategory } from '@household/ports'
import type { PurchaseTopicNoticeService } from './purchase-topic-notices'

import {
  allowedMiniAppOrigin,
  createMiniAppSessionService,
  miniAppErrorResponse,
  miniAppJsonResponse,
  readMiniAppRequestPayload,
  toMiniAppClientValidationError
} from './miniapp-auth'

function serializeCycleState(
  state: Awaited<ReturnType<FinanceCommandService['getAdminCycleState']>>
) {
  return {
    cycle: state.cycle,
    rentRule: state.rentRule
      ? {
          amountMinor: state.rentRule.amountMinor.toString(),
          currency: state.rentRule.currency
        }
      : null,
    utilityBills: state.utilityBills.map((bill) => ({
      id: bill.id,
      billName: bill.billName,
      amountMinor: bill.amount.amountMinor.toString(),
      currency: bill.currency,
      createdByMemberId: bill.createdByMemberId,
      createdAt: bill.createdAt.toString()
    }))
  }
}

async function recordMiniAppAuditEvent(input: {
  service: HouseholdAuditNotificationService | undefined
  logger: Logger | undefined
  authMember: NonNullable<MiniAppSessionResult['member']>
  category: HouseholdAuditNotificationCategory
  eventType: string
  summaryText: string
  metadata?: Record<string, unknown>
}) {
  if (!input.service) {
    return
  }

  try {
    await input.service.recordEvent({
      householdId: input.authMember.householdId,
      actorMemberId: input.authMember.id,
      actorDisplayName: input.authMember.displayName,
      eventType: input.eventType,
      category: input.category,
      summaryText: input.summaryText,
      metadata: input.metadata ?? {}
    })
  } catch (error) {
    input.logger?.warn(
      {
        event: 'miniapp.audit_event_failed',
        householdId: input.authMember.householdId,
        eventType: input.eventType,
        error: error instanceof Error ? error.message : String(error)
      },
      'Failed to record mini app audit event'
    )
  }
}

async function recordMiniAppPurchaseTopicNotice(input: {
  service: PurchaseTopicNoticeService | undefined
  logger: Logger | undefined
  action: 'publish' | 'sync' | 'delete'
  householdId: string
  purchaseId: string
}) {
  if (!input.service) {
    return
  }

  try {
    if (input.action === 'publish') {
      await input.service.publishPurchase({
        householdId: input.householdId,
        purchaseId: input.purchaseId
      })
      return
    }

    if (input.action === 'sync') {
      await input.service.syncPurchase({
        householdId: input.householdId,
        purchaseId: input.purchaseId
      })
      return
    }

    await input.service.markPurchaseDeleted({
      householdId: input.householdId,
      purchaseId: input.purchaseId
    })
  } catch (error) {
    input.logger?.warn(
      {
        event: 'miniapp.purchase_topic_notice_failed',
        householdId: input.householdId,
        purchaseId: input.purchaseId,
        action: input.action,
        error: error instanceof Error ? error.message : String(error)
      },
      'Failed to update purchase topic notice'
    )
  }
}

async function buildPurchaseAuditMetadata(input: {
  householdConfigurationRepository:
    | Pick<HouseholdConfigurationRepository, 'listHouseholdMembers'>
    | undefined
  householdId: string
  authMember: NonNullable<MiniAppSessionResult['member']>
  purchaseId: string
  description: string
  amountMinor: bigint
  currency: 'USD' | 'GEL'
  payerMemberId: string | null | undefined
  split:
    | {
        mode: 'equal' | 'custom_amounts'
        participants: readonly {
          memberId: string
          included?: boolean
          shareAmountMajor?: string | null | undefined
        }[]
      }
    | null
    | undefined
}) {
  const members =
    (await input.householdConfigurationRepository
      ?.listHouseholdMembers(input.householdId)
      .catch(() => [])) ?? []
  const memberNameById = new Map(members.map((member) => [member.id, member.displayName]))
  const payerMemberId = input.payerMemberId ?? input.authMember.id
  const payerDisplayName =
    memberNameById.get(payerMemberId) ??
    (payerMemberId === input.authMember.id ? input.authMember.displayName : null)

  return {
    purchaseId: input.purchaseId,
    description: input.description,
    amountMinor: input.amountMinor.toString(),
    currency: input.currency,
    payerMemberId,
    payerDisplayName,
    splitMode: input.split?.mode ?? null,
    participants:
      input.split?.participants.map((participant) => {
        const shareAmountText = participant.shareAmountMajor
          ? formatUserFacingMoney(participant.shareAmountMajor, input.currency)
          : null
        return {
          memberId: participant.memberId,
          displayName: memberNameById.get(participant.memberId) ?? participant.memberId,
          included: participant.included !== false,
          shareAmountMajor: participant.shareAmountMajor ?? null,
          shareAmountText
        }
      }) ?? []
  }
}

async function authenticateAdminSession(
  request: Request,
  sessionService: ReturnType<typeof createMiniAppSessionService>,
  origin: string | undefined
): Promise<
  | Response
  | {
      member: NonNullable<MiniAppSessionResult['member']>
    }
> {
  const payload = await readMiniAppRequestPayload(request.clone())
  if (!payload.initData) {
    return miniAppJsonResponse({ ok: false, error: 'Missing initData' }, 400, origin)
  }

  const session = await sessionService.authenticate(payload)
  if (!session) {
    return miniAppJsonResponse({ ok: false, error: 'Invalid Telegram init data' }, 401, origin)
  }

  if (!session.authorized || !session.member || session.member.status !== 'active') {
    return miniAppJsonResponse(
      { ok: false, error: 'Access limited to active household members' },
      403,
      origin
    )
  }

  if (!session.member.isAdmin) {
    return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
  }

  return {
    member: session.member
  }
}

async function authenticateMemberSession(
  request: Request,
  sessionService: ReturnType<typeof createMiniAppSessionService>,
  origin: string | undefined
): Promise<
  | Response
  | {
      member: NonNullable<MiniAppSessionResult['member']>
    }
> {
  const payload = await readMiniAppRequestPayload(request.clone())
  if (!payload.initData) {
    return miniAppJsonResponse({ ok: false, error: 'Missing initData' }, 400, origin)
  }

  const session = await sessionService.authenticate(payload)
  if (!session) {
    return miniAppJsonResponse({ ok: false, error: 'Invalid Telegram init data' }, 401, origin)
  }

  if (!session.authorized || !session.member || session.member.status !== 'active') {
    return miniAppJsonResponse(
      { ok: false, error: 'Access limited to active household members' },
      403,
      origin
    )
  }

  return {
    member: session.member
  }
}

/**
 * The month as the household sees it, for audit metadata only: computed without
 * saving anything (a plain build may store a redrawn plan), and never failing the write.
 */
async function readDashboardForAudit(service: FinanceCommandService) {
  try {
    return await service.previewUtilityBillingPlanRefresh()
  } catch {
    return null
  }
}

/** A bill of the current month as the household sees it, read before it changes. */
async function currentUtilityBill(service: FinanceCommandService, billId: string) {
  const dashboard = await readDashboardForAudit(service)
  const entry = dashboard?.ledger.find((item) => item.kind === 'utility' && item.id === billId)
  return dashboard && entry
    ? { billName: entry.title, amount: entry.amount, period: dashboard.period }
    : null
}

/** A payment to a bill's provider in the current month, read before it is taken back. */
async function currentVendorPayment(service: FinanceCommandService, vendorPaymentId: string) {
  const dashboard = await readDashboardForAudit(service)
  const payment = dashboard?.utilityBillingPlan?.vendorPayments?.find(
    (item) => item.id === vendorPaymentId
  )
  return dashboard && payment ? { ...payment, period: dashboard.period } : null
}

/** Money for audit metadata, so the notice can format it. */
const moneyMetadata = (amount: { amountMinor: bigint; currency: string }) => ({
  amountMinor: amount.amountMinor.toString(),
  currency: amount.currency
})
const previousMoneyMetadata = (amount: { amountMinor: bigint; currency: string }) => ({
  previousAmountMinor: amount.amountMinor.toString(),
  previousCurrency: amount.currency
})

async function memberName(service: FinanceCommandService, memberId: string) {
  return (
    (await service.listMembers().catch(() => [])).find((member) => member.id === memberId)
      ?.displayName ?? null
  )
}

async function authorizePurchaseMutation(input: {
  service: FinanceCommandService
  member: NonNullable<MiniAppSessionResult['member']>
  purchaseId: string
  origin: string | undefined
}): Promise<Response | { purchase: FinanceParsedPurchaseRecord }> {
  const purchase = await input.service.getPurchase(input.purchaseId)
  if (!purchase) {
    return miniAppJsonResponse({ ok: false, error: 'Purchase not found' }, 404, input.origin)
  }

  if (input.member.isAdmin) {
    return { purchase }
  }

  if (purchase.createdByMemberId !== input.member.id) {
    return miniAppJsonResponse(
      { ok: false, error: 'You can only change purchases you added' },
      403,
      input.origin
    )
  }

  const openCycle = await input.service.getOpenCycle()
  if (!openCycle) {
    return miniAppJsonResponse(
      { ok: false, error: 'This purchase can no longer be changed' },
      409,
      input.origin
    )
  }

  const dashboard = await input.service.generateDashboard(openCycle.period)
  const ledgerEntry = dashboard?.ledger.find(
    (entry) => entry.kind === 'purchase' && entry.id === input.purchaseId
  )
  // A purchase in a bill people may already have paid stays as it is.
  if (
    !ledgerEntry?.billingPeriod ||
    ledgerEntry.billingPeriod < openCycle.period ||
    ledgerEntry.hasRecordedAllocations === true
  ) {
    return miniAppJsonResponse(
      { ok: false, error: 'This purchase can no longer be changed' },
      409,
      input.origin
    )
  }

  return { purchase }
}

async function parseJsonBody<T>(request: Request): Promise<T> {
  const text = await request.clone().text()
  if (text.trim().length === 0) {
    return {} as T
  }

  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error('Invalid JSON body')
  }
}

async function readCycleQueryPayload(request: Request): Promise<{
  initData: string
  period?: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    period?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const period = parsed.period?.trim()

  return {
    initData,
    ...(period
      ? {
          period: BillingPeriod.fromString(period).toString()
        }
      : {})
  }
}

async function readOpenCyclePayload(request: Request): Promise<{
  initData: string
  period: string
  currency?: string
}> {
  const parsed = await parseJsonBody<{ initData?: string; period?: string; currency?: string }>(
    request
  )
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  if (typeof parsed.period !== 'string' || parsed.period.trim().length === 0) {
    throw new Error('Missing billing cycle period')
  }

  const currency = parsed.currency?.trim()

  return {
    initData,
    period: BillingPeriod.fromString(parsed.period.trim()).toString(),
    ...(currency
      ? {
          currency
        }
      : {})
  }
}

async function readRentUpdatePayload(request: Request): Promise<{
  initData: string
  amountMajor: string
  currency?: string
  period?: string
  fxRateMicros?: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    amountMajor?: string
    currency?: string
    period?: string
    fxRateMicros?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const amountMajor = parsed.amountMajor?.trim()
  if (!amountMajor) {
    throw new Error('Missing rent amount')
  }

  const currency = parsed.currency?.trim()
  const period = parsed.period?.trim()
  const fxRateMicros = parsed.fxRateMicros?.trim()

  return {
    initData,
    amountMajor,
    ...(currency
      ? {
          currency
        }
      : {}),
    ...(period
      ? {
          period: BillingPeriod.fromString(period).toString()
        }
      : {}),
    ...(fxRateMicros
      ? {
          fxRateMicros
        }
      : {})
  }
}

async function readUtilityBillPayload(request: Request): Promise<{
  initData: string
  billName: string
  amountMajor: string
  currency?: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    billName?: string
    amountMajor?: string
    currency?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const billName = parsed.billName?.trim()
  const amountMajor = parsed.amountMajor?.trim()

  if (!billName) {
    throw new Error('Missing utility bill name')
  }

  if (!amountMajor) {
    throw new Error('Missing utility bill amount')
  }

  const currency = parsed.currency?.trim()

  return {
    initData,
    billName,
    amountMajor,
    ...(currency
      ? {
          currency
        }
      : {})
  }
}

async function readUtilityBillUpdatePayload(request: Request): Promise<{
  initData: string
  billId: string
  billName: string
  amountMajor: string
  currency?: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    billId?: string
    billName?: string
    amountMajor?: string
    currency?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const billId = parsed.billId?.trim()
  const billName = parsed.billName?.trim()
  const amountMajor = parsed.amountMajor?.trim()

  if (!billId) {
    throw new Error('Missing utility bill id')
  }
  if (!billName) {
    throw new Error('Missing utility bill name')
  }
  if (!amountMajor) {
    throw new Error('Missing utility bill amount')
  }

  const currency = parsed.currency?.trim()

  return {
    initData,
    billId,
    billName,
    amountMajor,
    ...(currency ? { currency } : {})
  }
}

async function readUtilityBillDeletePayload(request: Request): Promise<{
  initData: string
  billId: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    billId?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const billId = parsed.billId?.trim()
  if (!billId) {
    throw new Error('Missing utility bill id')
  }

  return {
    initData,
    billId
  }
}

async function readUtilityVendorPaymentDeletePayload(request: Request): Promise<{
  initData: string
  vendorPaymentId: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    vendorPaymentId?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const vendorPaymentId = parsed.vendorPaymentId?.trim()
  if (!vendorPaymentId) {
    throw new Error('Missing vendor payment id')
  }

  return {
    initData,
    vendorPaymentId
  }
}

async function readAddPurchasePayload(request: Request): Promise<{
  initData: string
  description: string
  amountMajor: string
  currency?: string
  occurredOn?: string
  payerMemberId?: string
  split?: {
    mode: 'equal' | 'custom_amounts'
    participants: {
      memberId: string
      included?: boolean
      shareAmountMajor?: string
    }[]
  }
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    description?: string
    amountMajor?: string
    currency?: string
    occurredOn?: string
    payerMemberId?: string
    split?: {
      mode?: string
      participants?: {
        memberId?: string
        included?: boolean
        shareAmountMajor?: string
      }[]
    }
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const description = parsed.description?.trim()
  if (!description) {
    throw new Error('Missing description')
  }
  const amountMajor = parsed.amountMajor?.trim()
  if (!amountMajor) {
    throw new Error('Missing amountMajor')
  }

  return {
    initData,
    description,
    amountMajor,
    ...(parsed.currency !== undefined
      ? {
          currency: parsed.currency
        }
      : {}),
    ...(parsed.occurredOn?.trim()
      ? {
          occurredOn: parsed.occurredOn.trim()
        }
      : {}),
    ...(parsed.payerMemberId !== undefined
      ? {
          payerMemberId: parsed.payerMemberId
        }
      : {}),
    ...(parsed.split !== undefined
      ? {
          split: {
            mode: (parsed.split.mode ?? 'equal') as 'equal' | 'custom_amounts',
            participants: (parsed.split.participants ?? []).filter(
              (p): p is { memberId: string; included?: boolean; shareAmountMajor?: string } =>
                p.memberId !== undefined
            )
          }
        }
      : {})
  }
}

async function readPurchaseMutationPayload(request: Request): Promise<{
  initData: string
  purchaseId: string
  description?: string
  amountMajor?: string
  currency?: string
  occurredOn?: string
  payerMemberId?: string
  split?: {
    mode: 'equal' | 'custom_amounts'
    participants: {
      memberId: string
      included?: boolean
      shareAmountMajor?: string
    }[]
  }
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    purchaseId?: string
    description?: string
    amountMajor?: string
    currency?: string
    occurredOn?: string
    payerMemberId?: string
    split?: {
      mode?: string
      participants?: {
        memberId?: string
        included?: boolean
        shareAmountMajor?: string
      }[]
    }
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  const purchaseId = parsed.purchaseId?.trim()
  if (!purchaseId) {
    throw new Error('Missing purchase id')
  }

  return {
    initData,
    purchaseId,
    ...(parsed.description !== undefined
      ? {
          description: parsed.description.trim()
        }
      : {}),
    ...(parsed.amountMajor !== undefined
      ? {
          amountMajor: parsed.amountMajor.trim()
        }
      : {}),
    ...(parsed.currency?.trim()
      ? {
          currency: parsed.currency.trim()
        }
      : {}),
    ...(parsed.occurredOn?.trim()
      ? {
          occurredOn: parsed.occurredOn.trim()
        }
      : {}),
    ...(parsed.payerMemberId !== undefined
      ? {
          payerMemberId: parsed.payerMemberId
        }
      : {}),
    ...(parsed.split &&
    (parsed.split.mode === 'equal' || parsed.split.mode === 'custom_amounts') &&
    Array.isArray(parsed.split.participants)
      ? {
          split: {
            mode: parsed.split.mode,
            participants: parsed.split.participants
              .map((participant) => {
                const memberId = participant.memberId?.trim()
                if (!memberId) {
                  return null
                }

                return {
                  memberId,
                  ...(participant.included !== undefined
                    ? {
                        included: participant.included
                      }
                    : {}),
                  ...(participant.shareAmountMajor?.trim()
                    ? {
                        shareAmountMajor: participant.shareAmountMajor.trim()
                      }
                    : {})
                }
              })
              .filter((participant) => participant !== null)
          }
        }
      : {})
  }
}

async function readPaymentMutationPayload(request: Request): Promise<{
  initData: string
  paymentId?: string
  memberId?: string
  kind?: 'rent' | 'utilities'
  amountMajor?: string
  currency?: string
  period?: string
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    paymentId?: string
    memberId?: string
    kind?: 'rent' | 'utilities'
    amountMajor?: string
    currency?: string
    period?: string
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }

  return {
    initData,
    ...(parsed.paymentId?.trim()
      ? {
          paymentId: parsed.paymentId.trim()
        }
      : {}),
    ...(parsed.memberId?.trim()
      ? {
          memberId: parsed.memberId.trim()
        }
      : {}),
    ...(parsed.kind
      ? {
          kind: parsed.kind
        }
      : {}),
    ...(parsed.amountMajor?.trim()
      ? {
          amountMajor: parsed.amountMajor.trim()
        }
      : {}),
    ...(parsed.currency?.trim()
      ? {
          currency: parsed.currency.trim()
        }
      : {}),
    ...(parsed.period?.trim()
      ? {
          period: BillingPeriod.fromString(parsed.period.trim()).toString()
        }
      : {})
  }
}

async function readClosePaymentPeriodPayload(request: Request): Promise<{
  expectedRevision: string
  initData: string
  period: string
  kind: 'rent' | 'utilities'
  memberIds?: readonly string[]
  allMembers?: boolean
}> {
  const parsed = await parseJsonBody<{
    expectedRevision?: unknown
    initData?: string
    period?: string
    kind?: 'rent' | 'utilities'
    memberIds?: string[]
    allMembers?: boolean
  }>(request)
  const initData = parsed.initData?.trim()
  const period = parsed.period?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  if (!period) {
    throw new Error('Missing payment period')
  }
  if (parsed.kind !== 'rent' && parsed.kind !== 'utilities') {
    throw new Error('Missing payment kind')
  }

  const memberIds = Array.isArray(parsed.memberIds)
    ? [...new Set(parsed.memberIds.map((memberId) => memberId.trim()).filter(Boolean))]
    : undefined

  return {
    expectedRevision: typeof parsed.expectedRevision === 'string' ? parsed.expectedRevision : '',
    initData,
    period: BillingPeriod.fromString(period).toString(),
    kind: parsed.kind,
    ...(memberIds && memberIds.length > 0 ? { memberIds } : {}),
    ...(parsed.allMembers ? { allMembers: true } : {})
  }
}

async function readResolveUtilityPlanPayload(request: Request): Promise<{
  initData: string
  memberId?: string
  period?: string
  allMembers?: boolean
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    memberId?: string
    period?: string
    allMembers?: boolean
  }>(request)
  const initData = parsed.initData?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }

  return {
    initData,
    ...(parsed.memberId?.trim() ? { memberId: parsed.memberId.trim() } : {}),
    ...(parsed.allMembers ? { allMembers: true } : {}),
    ...(parsed.period?.trim()
      ? { period: BillingPeriod.fromString(parsed.period.trim()).toString() }
      : {})
  }
}

async function readUtilityVendorPaymentPayload(request: Request): Promise<{
  initData: string
  utilityBillId: string
  payerMemberId?: string
  amountMajor?: string
  currency?: string
  period?: string
  requestId: string
  beyondShare?: 'gift' | 'refund'
  expectedBeyondMinor: bigint
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    utilityBillId?: string
    payerMemberId?: string
    amountMajor?: string
    currency?: string
    period?: string
    requestId?: string
    beyondShare?: string
    expectedBeyondMinor?: string
  }>(request)
  // The mini app always says which attempt this is and what it showed as beyond the
  // payer's share: without them a change of plan, or the rest, would pass unasked.
  const requestId = parsed.requestId?.trim()
  if (!requestId || !UUID.test(requestId)) throw new BillPaymentError('Invalid request', 'invalid')
  const beyondShare = parsed.beyondShare?.trim()
  if (beyondShare && beyondShare !== 'gift' && beyondShare !== 'refund')
    throw new BillPaymentError('Invalid choice', 'invalid')
  const expectedBeyond = parsed.expectedBeyondMinor?.trim()
  if (!expectedBeyond || !/^\d{1,18}$/.test(expectedBeyond))
    throw new BillPaymentError('Invalid amount', 'invalid')
  const initData = parsed.initData?.trim()
  const utilityBillId = parsed.utilityBillId?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  if (!utilityBillId) {
    throw new Error('Missing utility bill id')
  }

  return {
    initData,
    utilityBillId,
    ...(parsed.payerMemberId?.trim() ? { payerMemberId: parsed.payerMemberId.trim() } : {}),
    ...(parsed.amountMajor?.trim() ? { amountMajor: parsed.amountMajor.trim() } : {}),
    ...(parsed.currency?.trim() ? { currency: parsed.currency.trim() } : {}),
    ...(parsed.period?.trim()
      ? { period: BillingPeriod.fromString(parsed.period.trim()).toString() }
      : {}),
    requestId,
    ...(beyondShare ? { beyondShare: beyondShare as 'gift' | 'refund' } : {}),
    expectedBeyondMinor: BigInt(expectedBeyond)
  }
}

/** A bill payment refused for a reason the screen explains: its code goes back with it. */
function billPaymentErrorResponse(error: unknown, origin: string | undefined): Response | null {
  if (!(error instanceof BillPaymentError)) return null
  const status = error.code === 'forbidden' ? 403 : error.code === 'closed' ? 409 : 400
  return miniAppJsonResponse(
    { ok: false, error: error.message, reason: error.code },
    status,
    origin
  )
}

export function createMiniAppBillingCycleHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readCycleQueryPayload(request)
        const cycleState = await options
          .financeServiceForHousehold(auth.member.householdId)
          .getAdminCycleState(payload.period)

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppOpenCycleHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readOpenCyclePayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        await service.openCycle(payload.period, payload.currency)
        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'period_events',
          eventType: 'cycle.opened',
          summaryText: `${auth.member.displayName} opened period ${payload.period}`,
          metadata: {
            period: payload.period,
            currency: payload.currency
          }
        })
        const cycleState = await service.getAdminCycleState(payload.period)

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppCloseCycleHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readCycleQueryPayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        await service.closeCycle(payload.period)
        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'period_events',
          eventType: 'cycle.closed',
          summaryText: `${auth.member.displayName} closed period ${payload.period}`,
          metadata: {
            period: payload.period
          }
        })
        const cycleState = await service.getAdminCycleState()

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppRentUpdateHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readRentUpdatePayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const result = await service.setRent(
          payload.amountMajor,
          payload.currency,
          payload.period,
          payload.fxRateMicros
        )
        if (!result) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'period_events',
          eventType: 'rent.updated',
          summaryText: `${auth.member.displayName} updated rent: ${formatUserFacingMoney(result.amount.toMajorString(), result.currency)} (${result.period})`,
          metadata: {
            amountMinor: result.amount.amountMinor.toString(),
            currency: result.currency,
            period: result.period,
            fxRateMicros: result.fxRateMicros?.toString() ?? null
          }
        })
        const cycleState = await service.getAdminCycleState(result.period)

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppAddUtilityBillHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readUtilityBillPayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const result = await service.addUtilityBill(
          payload.billName,
          payload.amountMajor,
          auth.member.id,
          payload.currency
        )

        if (!result) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'plan_events',
          eventType: 'utility_bill.added',
          summaryText: `${auth.member.displayName} added utility bill: ${payload.billName} ${formatUserFacingMoney(result.amount.toMajorString(), result.currency)} (${result.period})`,
          metadata: {
            billName: payload.billName,
            amountMinor: result.amount.amountMinor.toString(),
            currency: result.currency,
            period: result.period
          }
        })
        const cycleState = await service.getAdminCycleState(result.period)

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppSubmitUtilityBillHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readUtilityBillPayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const result = await service.addUtilityBill(
          payload.billName,
          payload.amountMajor,
          auth.member.id,
          payload.currency
        )

        if (!result) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'plan_events',
          eventType: 'utility_bill.added',
          summaryText: `${auth.member.displayName} added utility bill: ${payload.billName} ${formatUserFacingMoney(result.amount.toMajorString(), result.currency)} (${result.period})`,
          metadata: {
            billName: payload.billName,
            amountMinor: result.amount.amountMinor.toString(),
            currency: result.currency,
            period: result.period
          }
        })
        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateUtilityBillHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readUtilityBillUpdatePayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const before = await currentUtilityBill(service, payload.billId)
        const result = await service.updateUtilityBill(
          payload.billId,
          payload.billName,
          payload.amountMajor,
          payload.currency
        )

        if (!result) {
          return miniAppJsonResponse({ ok: false, error: 'Utility bill not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'plan_events',
          eventType: 'utility_bill.updated',
          summaryText: `${auth.member.displayName} updated utility bill: ${payload.billName} ${formatUserFacingMoney(result.amount.toMajorString(), result.currency)}`,
          metadata: {
            billId: result.billId,
            billName: payload.billName,
            amountMinor: result.amount.amountMinor.toString(),
            currency: result.currency,
            ...(before
              ? {
                  period: before.period,
                  previousBillName: before.billName,
                  ...previousMoneyMetadata(before.amount)
                }
              : {})
          }
        })
        const cycleState = await service.getAdminCycleState()

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppDeleteUtilityBillHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readUtilityBillDeletePayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const before = await currentUtilityBill(service, payload.billId)
        const deleted = await service.deleteUtilityBill(payload.billId)

        if (!deleted) {
          return miniAppJsonResponse({ ok: false, error: 'Utility bill not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'plan_events',
          eventType: 'utility_bill.deleted',
          summaryText: `${auth.member.displayName} deleted utility bill`,
          metadata: {
            billId: payload.billId,
            ...(before
              ? {
                  billName: before.billName,
                  period: before.period,
                  ...moneyMetadata(before.amount)
                }
              : {})
          }
        })
        const cycleState = await service.getAdminCycleState()

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            cycleState: serializeCycleState(cycleState)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppAddPurchaseHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  adHocNotificationService: AdHocNotificationService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  purchaseTopicNoticeService?: PurchaseTopicNoticeService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories' | 'listHouseholdMembers'
  >
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readAddPurchasePayload(request)
        if (!payload.description || !payload.amountMajor) {
          return miniAppJsonResponse({ ok: false, error: 'Missing purchase fields' }, 400, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const payerMemberId = payload.payerMemberId ?? auth.member.id
        if (!auth.member.isAdmin && payerMemberId !== auth.member.id) {
          return miniAppJsonResponse(
            { ok: false, error: 'Members can only record purchases they paid for' },
            403,
            origin
          )
        }
        const purchase = await service
          .addPurchase(
            payload.description,
            payload.amountMajor,
            payerMemberId,
            payload.currency,
            payload.split,
            payload.occurredOn,
            auth.member.id
          )
          .catch((error) => {
            throw toMiniAppClientValidationError(error)
          })
        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'purchase_events',
          eventType: 'purchase.added',
          summaryText: `${auth.member.displayName} added purchase: ${payload.description} ${formatUserFacingMoney(purchase.amount.toMajorString(), purchase.currency)}`,
          metadata: await buildPurchaseAuditMetadata({
            householdConfigurationRepository: options.householdConfigurationRepository,
            householdId: auth.member.householdId,
            authMember: auth.member,
            purchaseId: purchase.purchaseId,
            description: payload.description,
            amountMinor: purchase.amount.amountMinor,
            currency: purchase.currency,
            payerMemberId,
            split: payload.split
          })
        })
        await recordMiniAppPurchaseTopicNotice({
          service: options.purchaseTopicNoticeService,
          logger: options.logger,
          action: 'publish',
          householdId: auth.member.householdId,
          purchaseId: purchase.purchaseId
        })

        const dashboard = await loadMiniAppDashboardPayload({
          householdId: auth.member.householdId,
          viewerMemberId: auth.member.id,
          financeService: service,
          adHocNotificationService: options.adHocNotificationService,
          ...(options.householdConfigurationRepository
            ? {
                householdConfigurationRepository: options.householdConfigurationRepository
              }
            : {})
        })
        if (!dashboard) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        return miniAppJsonResponse({ ok: true, authorized: true, dashboard }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdatePurchaseHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  adHocNotificationService: AdHocNotificationService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  purchaseTopicNoticeService?: PurchaseTopicNoticeService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories' | 'listHouseholdMembers'
  >
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readPurchaseMutationPayload(request)
        if (!payload.description || !payload.amountMajor) {
          return miniAppJsonResponse({ ok: false, error: 'Missing purchase fields' }, 400, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const authorization = await authorizePurchaseMutation({
          service,
          member: auth.member,
          purchaseId: payload.purchaseId,
          origin
        })
        if (authorization instanceof Response) {
          return authorization
        }

        const payerMemberId = payload.payerMemberId
        if (
          !auth.member.isAdmin &&
          payerMemberId !== undefined &&
          payerMemberId !== authorization.purchase.payerMemberId
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Members cannot change the purchase payer' },
            403,
            origin
          )
        }
        const updated = await service
          .updatePurchase(
            payload.purchaseId,
            payload.description,
            payload.amountMajor,
            payload.currency,
            payload.split,
            payerMemberId,
            payload.occurredOn
          )
          .catch((error) => {
            throw toMiniAppClientValidationError(error)
          })

        if (!updated) {
          return miniAppJsonResponse({ ok: false, error: 'Purchase not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'purchase_events',
          eventType: 'purchase.updated',
          summaryText: `${auth.member.displayName} updated purchase: ${payload.description} ${formatUserFacingMoney(updated.amount.toMajorString(), updated.currency)}`,
          metadata: {
            ...(await buildPurchaseAuditMetadata({
              householdConfigurationRepository: options.householdConfigurationRepository,
              householdId: auth.member.householdId,
              authMember: auth.member,
              purchaseId: updated.purchaseId,
              description: payload.description,
              amountMinor: updated.amount.amountMinor,
              currency: updated.currency,
              payerMemberId,
              split: payload.split
            })),
            previousDescription: authorization.purchase.description,
            ...previousMoneyMetadata(authorization.purchase)
          }
        })
        await recordMiniAppPurchaseTopicNotice({
          service: options.purchaseTopicNoticeService,
          logger: options.logger,
          action: 'sync',
          householdId: auth.member.householdId,
          purchaseId: updated.purchaseId
        })
        const dashboard = await loadMiniAppDashboardPayload({
          householdId: auth.member.householdId,
          viewerMemberId: auth.member.id,
          financeService: service,
          adHocNotificationService: options.adHocNotificationService,
          ...(options.householdConfigurationRepository
            ? {
                householdConfigurationRepository: options.householdConfigurationRepository
              }
            : {})
        })
        if (!dashboard) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        return miniAppJsonResponse({ ok: true, authorized: true, dashboard }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppDeletePurchaseHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  adHocNotificationService: AdHocNotificationService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  purchaseTopicNoticeService?: PurchaseTopicNoticeService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories' | 'listHouseholdMembers'
  >
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readPurchaseMutationPayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const authorization = await authorizePurchaseMutation({
          service,
          member: auth.member,
          purchaseId: payload.purchaseId,
          origin
        })
        if (authorization instanceof Response) {
          return authorization
        }

        const before = authorization.purchase
        const deleted = await service.deletePurchase(payload.purchaseId)

        if (!deleted) {
          return miniAppJsonResponse({ ok: false, error: 'Purchase not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'purchase_events',
          eventType: 'purchase.deleted',
          summaryText: `${auth.member.displayName} deleted purchase`,
          metadata: {
            purchaseId: payload.purchaseId,
            description: before.description,
            ...moneyMetadata(before)
          }
        })
        await recordMiniAppPurchaseTopicNotice({
          service: options.purchaseTopicNoticeService,
          logger: options.logger,
          action: 'delete',
          householdId: auth.member.householdId,
          purchaseId: payload.purchaseId
        })
        const dashboard = await loadMiniAppDashboardPayload({
          householdId: auth.member.householdId,
          viewerMemberId: auth.member.id,
          financeService: service,
          adHocNotificationService: options.adHocNotificationService,
          ...(options.householdConfigurationRepository
            ? {
                householdConfigurationRepository: options.householdConfigurationRepository
              }
            : {})
        })
        if (!dashboard) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        return miniAppJsonResponse({ ok: true, authorized: true, dashboard }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

/**
 * Admin only: a purchase recorded after the open bill closed waits for the next one;
 * this counts it in the open bill anyway (or sends it back) and redraws that bill.
 * The household hears about the redraw from the plan change notice.
 */
export function createMiniAppPurchaseBillHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  adHocNotificationService: AdHocNotificationService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  purchaseTopicNoticeService?: PurchaseTopicNoticeService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories' | 'listHouseholdMembers'
  >
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }
        if (!auth.member.isAdmin) {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        const payload = await parseJsonBody<{ purchaseId?: string; intoOpenBill?: boolean }>(
          request
        )
        const purchaseId = payload.purchaseId?.trim()
        if (!purchaseId || typeof payload.intoOpenBill !== 'boolean') {
          throw new Error('Missing purchase bill fields')
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const purchase = await service.getPurchase(purchaseId).catch(() => null)
        const result = await service.setPurchaseBill({
          purchaseId,
          intoOpenBill: payload.intoOpenBill
        })
        if (result.status !== 'moved') {
          if (result.status === 'not_found') {
            return miniAppJsonResponse({ ok: false, error: 'Purchase not found' }, 404, origin)
          }
          return miniAppJsonResponse(
            { ok: false, error: 'This purchase cannot move to that bill' },
            409,
            origin
          )
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'purchase_events',
          eventType: 'purchase.bill_changed',
          summaryText: `${auth.member.displayName} moved a purchase to the ${result.billingPeriod} bill`,
          metadata: {
            purchaseId,
            billingPeriod: result.billingPeriod,
            ...(purchase ? { description: purchase.description, ...moneyMetadata(purchase) } : {})
          }
        })
        await recordMiniAppPurchaseTopicNotice({
          service: options.purchaseTopicNoticeService,
          logger: options.logger,
          action: 'sync',
          householdId: auth.member.householdId,
          purchaseId
        })
        const dashboard = await loadMiniAppDashboardPayload({
          householdId: auth.member.householdId,
          viewerMemberId: auth.member.id,
          financeService: service,
          adHocNotificationService: options.adHocNotificationService,
          ...(options.householdConfigurationRepository
            ? { householdConfigurationRepository: options.householdConfigurationRepository }
            : {})
        })
        if (!dashboard) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        return miniAppJsonResponse({ ok: true, authorized: true, dashboard }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppAddPaymentHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  adHocNotificationService: AdHocNotificationService
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories'
  >
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readPaymentMutationPayload(request)
        if (!payload.memberId || !payload.kind || !payload.amountMajor) {
          return miniAppJsonResponse({ ok: false, error: 'Missing payment fields' }, 400, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        options.logger?.info(
          {
            event: 'miniapp.payment.record_requested',
            householdId: auth.member.householdId,
            actorMemberId: auth.member.id,
            memberId: payload.memberId,
            kind: payload.kind,
            amountMajor: payload.amountMajor,
            currency: payload.currency ?? null,
            period: payload.period ?? null,
            route: 'admin'
          },
          'Mini app payment record requested'
        )
        const members = await service.listMembers()
        const targetMember = members.find((member) => member.id === payload.memberId)
        const payment = await service.addPayment(
          payload.memberId,
          payload.kind,
          payload.amountMajor,
          payload.currency,
          payload.period
        )

        if (!payment) {
          return miniAppJsonResponse({ ok: false, error: 'No open billing cycle' }, 409, origin)
        }

        // Build the post-payment dashboard once and use it three ways: to refresh the
        // Telegram cards, to answer this request, and — because the client caches what
        // comes back — to spare the follow-up GET a fourth build of the same thing.
        const financeDashboard = await service.generateDashboard(payment.period)
        const dashboard = financeDashboard
          ? await loadMiniAppDashboardPayload({
              householdId: auth.member.householdId,
              viewerMemberId: auth.member.id,
              financeService: service,
              adHocNotificationService: options.adHocNotificationService,
              ...(options.householdConfigurationRepository
                ? {
                    householdConfigurationRepository: options.householdConfigurationRepository
                  }
                : {}),
              periodOverride: payment.period,
              prebuiltDashboard: financeDashboard
            })
          : null

        // Independent side effects: the notification does not depend on the refreshed
        // cards, so running them together keeps one Telegram round trip off the total.
        await Promise.all([
          recordMiniAppAuditEvent({
            service: options.auditNotificationService,
            logger: options.logger,
            authMember: auth.member,
            category: 'payment_events',
            eventType: 'payment.recorded',
            summaryText: `${auth.member.displayName} recorded ${payload.kind} payment: ${formatUserFacingMoney(payment.amount.toMajorString(), payment.currency)} (${payment.period})`,
            metadata: {
              paymentId: payment.paymentId,
              memberId: payload.memberId,
              memberDisplayName: targetMember?.displayName ?? payload.memberId,
              kind: payload.kind,
              amountMinor: payment.amount.amountMinor.toString(),
              currency: payment.currency,
              period: payment.period
            }
          }),
          options.livePaymentCardService?.refresh({
            householdId: auth.member.householdId,
            kind: payload.kind,
            period: payment.period,
            ...(financeDashboard ? { dashboard: financeDashboard } : {})
          }) ?? Promise.resolve()
        ])
        options.logger?.info(
          {
            event: 'miniapp.payment.record_completed',
            householdId: auth.member.householdId,
            actorMemberId: auth.member.id,
            memberId: payload.memberId,
            kind: payload.kind,
            amountMinor: payment.amount.amountMinor.toString(),
            currency: payment.currency,
            period: payment.period,
            route: 'admin'
          },
          'Mini app payment record completed'
        )

        return miniAppJsonResponse(
          { ok: true, authorized: true, ...(dashboard ? { dashboard } : {}) },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppClosePaymentPeriodHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  adHocNotificationService: AdHocNotificationService
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories'
  >
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readClosePaymentPeriodPayload(request)
        const memberIds = payload.allMembers
          ? []
          : payload.memberIds && payload.memberIds.length > 0
            ? payload.memberIds
            : [auth.member.id]

        if (
          !auth.member.isAdmin &&
          (payload.allMembers || memberIds.some((memberId) => memberId !== auth.member.id))
        ) {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        options.logger?.info(
          {
            event: 'miniapp.payment_period.close_requested',
            householdId: auth.member.householdId,
            actorMemberId: auth.member.id,
            kind: payload.kind,
            period: payload.period,
            allMembers: payload.allMembers === true,
            memberIds
          },
          'Mini app payment period close requested'
        )
        const result = await service.closePaymentPeriod({
          expectedRevision: payload.expectedRevision,
          periodArg: payload.period,
          kind: payload.kind,
          actorMemberId: auth.member.id,
          ...(payload.allMembers ? { allMembers: true } : { memberIds })
        })

        if (!result) {
          return miniAppJsonResponse(
            { ok: false, authorized: true, error: 'No open payment period is available' },
            409,
            origin
          )
        }

        const dashboard = await loadMiniAppDashboardPayload({
          householdId: auth.member.householdId,
          viewerMemberId: auth.member.id,
          financeService: service,
          adHocNotificationService: options.adHocNotificationService,
          ...(options.householdConfigurationRepository
            ? {
                householdConfigurationRepository: options.householdConfigurationRepository
              }
            : {}),
          periodOverride: result.period,
          prebuiltDashboard: result.dashboard
        })

        if (!dashboard) {
          return miniAppJsonResponse(
            { ok: false, authorized: true, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        if (result.closedMembers.length > 0) {
          // The audit notification and the payment cards touch different systems, so
          // neither has to wait for the other before the caller gets its response.
          await Promise.all([
            recordMiniAppAuditEvent({
              service: options.auditNotificationService,
              logger: options.logger,
              authMember: auth.member,
              category: 'payment_events',
              eventType: 'payment_period.closed',
              summaryText: `${auth.member.displayName} closed ${payload.kind} for ${result.period}`,
              metadata: {
                period: result.period,
                kind: result.kind,
                closedMembers: result.closedMembers.map((member) => ({
                  memberId: member.memberId,
                  displayName: member.displayName,
                  amountMinor: member.amount.amountMinor.toString(),
                  currency: member.amount.currency
                })),
                skippedMembers: result.skippedMembers
              }
            }),
            options.livePaymentCardService?.refresh({
              householdId: auth.member.householdId,
              kind: result.kind,
              period: result.period,
              dashboard: result.dashboard
            }) ?? Promise.resolve(),
            result.redrawnOpenPeriod
              ? (options.livePaymentCardService?.refresh({
                  householdId: auth.member.householdId,
                  kind: 'utilities',
                  period: result.redrawnOpenPeriod
                }) ?? Promise.resolve())
              : Promise.resolve()
          ])
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            dashboard,
            closeSummary: {
              period: result.period,
              kind: result.kind,
              closedMembers: result.closedMembers.map((member) => ({
                memberId: member.memberId,
                displayName: member.displayName,
                amountMajor: member.amount.toMajorString(),
                currency: member.amount.currency
              })),
              skippedMembers: result.skippedMembers
            }
          },
          200,
          origin
        )
      } catch (error) {
        if (error instanceof FinanceWriteRefusedError && error.reason === 'state_changed')
          return miniAppJsonResponse({ ok: false, error: 'payment_changed' }, 409, origin)
        return miniAppErrorResponse(error, origin, options.logger, {
          route: 'miniapp.billing.payment_period.close'
        })
      }
    }
  }
}

async function readRefreshUtilityPlanPayload(request: Request): Promise<{
  initData: string
  period: string
  apply: boolean
}> {
  const parsed = await parseJsonBody<{
    initData?: string
    period?: string
    apply?: boolean
  }>(request)
  const initData = parsed.initData?.trim()
  const period = parsed.period?.trim()
  if (!initData) {
    throw new Error('Missing initData')
  }
  if (!period) {
    throw new Error('Missing payment period')
  }

  return { initData, period, apply: parsed.apply === true }
}

function utilityPlanShape(
  dashboard: Awaited<ReturnType<FinanceCommandService['generateDashboard']>>
): {
  version: number
  categories: {
    billName: string
    assignedMemberId: string
    displayName: string
    amountMajor: string
    isPaid: boolean
  }[]
  members: { memberId: string; displayName: string; toPayNowMajor: string }[]
} | null {
  const plan = dashboard?.utilityBillingPlan
  if (!plan) {
    return null
  }

  return {
    version: plan.version,
    categories: plan.categories.map((category) => ({
      billName: category.billName,
      assignedMemberId: category.assignedMemberId,
      displayName: category.assignedDisplayName,
      amountMajor: category.assignedAmount.toMajorString(),
      isPaid: category.remainingAmount.amountMinor <= 0n
    })),
    members: plan.memberSummaries.map((summary) => ({
      memberId: summary.memberId,
      displayName: summary.displayName,
      toPayNowMajor: summary.assignedThisCycle.toMajorString()
    }))
  }
}

/**
 * Redrawing a published split changes what members were already told to pay, so
 * the endpoint answers in two steps: without `apply` it computes the redraw and
 * returns it beside the current one for the admin to compare, persisting
 * nothing. Only a second call with `apply` writes.
 */
export function createMiniAppRefreshUtilityPlanHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  livePaymentCardService?: LivePaymentCardService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }
        if (!auth.member.isAdmin) {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        const payload = await readRefreshUtilityPlanPayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const dashboard = await service.generateDashboard(payload.period)
        if (dashboard?.purchaseReview?.kind === 'utilities')
          return miniAppJsonResponse({ ok: false, error: 'purchase_review_pending' }, 409, origin)
        const current = utilityPlanShape(dashboard)

        if (!payload.apply) {
          const proposed = utilityPlanShape(
            await service.previewUtilityBillingPlanRefresh(payload.period)
          )

          return miniAppJsonResponse(
            { ok: true, authorized: true, applied: false, current, proposed },
            200,
            origin
          )
        }

        options.logger?.info(
          {
            event: 'miniapp.utility_plan.refresh_requested',
            householdId: auth.member.householdId,
            actorMemberId: auth.member.id,
            period: payload.period,
            fromVersion: current?.version ?? null
          },
          'Mini app utility plan refresh requested'
        )

        const refreshed = utilityPlanShape(await service.refreshUtilityBillingPlan(payload.period))
        await options.livePaymentCardService?.refresh({
          householdId: auth.member.householdId,
          kind: 'utilities',
          period: payload.period
        })

        return miniAppJsonResponse(
          { ok: true, authorized: true, applied: true, current, proposed: refreshed },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger, {
          route: 'miniapp.billing.utilities.refresh_plan'
        })
      }
    }
  }
}

export function createMiniAppUpdatePaymentHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readPaymentMutationPayload(request)
        if (!payload.paymentId || !payload.memberId || !payload.kind || !payload.amountMajor) {
          return miniAppJsonResponse({ ok: false, error: 'Missing payment fields' }, 400, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const before = await service.getPayment(payload.paymentId).catch(() => null)
        const payment = await service.updatePayment(
          payload.paymentId,
          payload.memberId,
          payload.kind,
          payload.amountMajor,
          payload.currency,
          auth.member.id
        )

        if (!payment) {
          return miniAppJsonResponse({ ok: false, error: 'Payment not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'payment_events',
          eventType: 'payment.updated',
          summaryText: `${auth.member.displayName} updated ${payload.kind} payment: ${formatUserFacingMoney(payment.amount.toMajorString(), payment.currency)}`,
          metadata: {
            paymentId: payment.paymentId,
            memberId: payload.memberId,
            memberDisplayName: await memberName(service, payload.memberId),
            kind: payload.kind,
            amountMinor: payment.amount.amountMinor.toString(),
            currency: payment.currency,
            ...(before
              ? {
                  period: before.cyclePeriod ?? null,
                  ...previousMoneyMetadata(before),
                  ...(before.memberId !== payload.memberId
                    ? { previousMemberDisplayName: await memberName(service, before.memberId) }
                    : {})
                }
              : {})
          }
        })
        return miniAppJsonResponse({ ok: true, authorized: true }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppDeletePaymentHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readPaymentMutationPayload(request)
        if (!payload.paymentId) {
          return miniAppJsonResponse({ ok: false, error: 'Missing payment id' }, 400, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const before = await service.getPayment(payload.paymentId).catch(() => null)
        const deleted = await service.deletePayment(payload.paymentId)

        if (!deleted) {
          return miniAppJsonResponse({ ok: false, error: 'Payment not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'payment_events',
          eventType: 'payment.deleted',
          summaryText: `${auth.member.displayName} deleted payment`,
          metadata: {
            paymentId: payload.paymentId,
            ...(before
              ? {
                  memberId: before.memberId,
                  memberDisplayName: await memberName(service, before.memberId),
                  kind: before.kind,
                  period: before.cyclePeriod ?? null,
                  ...moneyMetadata(before)
                }
              : {})
          }
        })
        return miniAppJsonResponse({ ok: true, authorized: true }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppResolveUtilityPlanHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readResolveUtilityPlanPayload(request)
        const memberId = payload.allMembers ? undefined : (payload.memberId ?? auth.member.id)
        if (!auth.member.isAdmin && (payload.allMembers || memberId !== auth.member.id)) {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        options.logger?.info(
          {
            event: 'miniapp.utility_plan.resolve_requested',
            householdId: auth.member.householdId,
            memberId: memberId ?? null,
            allMembers: payload.allMembers === true,
            actorMemberId: auth.member.id,
            period: payload.period ?? null
          },
          'Mini app utility plan resolve requested'
        )
        const result = await service.resolveUtilityBillAsPlanned({
          ...(memberId ? { memberId } : {}),
          ...(payload.allMembers ? { allMembers: true } : {}),
          actorMemberId: auth.member.id,
          ...(payload.period ? { periodArg: payload.period } : {})
        })
        if (!result) {
          options.logger?.warn(
            {
              event: 'miniapp.utility_plan.resolve_unavailable',
              householdId: auth.member.householdId,
              memberId: memberId ?? null,
              allMembers: payload.allMembers === true,
              actorMemberId: auth.member.id,
              period: payload.period ?? null
            },
            'Mini app utility plan resolve requested without an active plan'
          )
          return miniAppJsonResponse(
            {
              ok: false,
              authorized: true,
              error: 'No active utility plan is available for this member'
            },
            409,
            origin
          )
        }
        // Started before the notifications so the card edits overlap them; the two audit
        // events stay sequential because they are two messages in one conversation.
        const cardRefresh =
          options.livePaymentCardService?.refresh({
            householdId: auth.member.householdId,
            kind: 'utilities',
            period: result.period
          }) ?? Promise.resolve()

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'plan_events',
          eventType:
            result.plan?.status === 'settled' ? 'utility_plan.settled' : 'utility_plan.resolved',
          summaryText: `${auth.member.displayName} marked planned utilities paid (${result.period})`,
          metadata: {
            period: result.period,
            memberId: memberId ?? null,
            allMembers: payload.allMembers === true,
            resolvedAssignments: serializeUtilityResolutionAssignments(result.resolvedAssignments),
            resolvedBillIds: result.resolvedBillIds,
            planVersion: result.plan?.version ?? null,
            planStatus: result.plan?.status ?? null
          }
        })

        await cardRefresh
        options.logger?.info(
          {
            event: 'miniapp.utility_plan.resolve_completed',
            householdId: auth.member.householdId,
            memberId: memberId ?? null,
            allMembers: payload.allMembers === true,
            actorMemberId: auth.member.id,
            period: payload.period ?? null
          },
          'Mini app utility plan resolve completed'
        )

        return miniAppJsonResponse({ ok: true, authorized: true }, 200, origin)
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppDeleteUtilityVendorPaymentHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readUtilityVendorPaymentDeletePayload(request)
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const before = await currentVendorPayment(service, payload.vendorPaymentId)
        // Admins remove any mark; anyone else their own, while the month is open.
        const deleted = await service.deleteUtilityVendorPaymentFact(payload.vendorPaymentId, {
          memberId: auth.member.id,
          isAdmin: auth.member.isAdmin
        })

        if (!deleted) {
          return miniAppJsonResponse({ ok: false, error: 'Payment mark not found' }, 404, origin)
        }

        await recordMiniAppAuditEvent({
          service: options.auditNotificationService,
          logger: options.logger,
          authMember: auth.member,
          category: 'plan_events',
          eventType: 'utility_vendor_payment.deleted',
          summaryText: `${auth.member.displayName} removed a utility payment mark`,
          metadata: {
            vendorPaymentId: payload.vendorPaymentId,
            ...(before
              ? {
                  billName: before.billName,
                  payerMemberId: before.payerMemberId,
                  payerDisplayName: before.payerDisplayName,
                  period: before.period,
                  giftMinor: before.gift.amountMinor.toString(),
                  ...moneyMetadata(before.amount)
                }
              : {})
          }
        })

        return miniAppJsonResponse({ ok: true, authorized: true }, 200, origin)
      } catch (error) {
        return (
          billPaymentErrorResponse(error, origin) ??
          miniAppErrorResponse(error, origin, options.logger)
        )
      }
    }
  }
}

export function createMiniAppRecordUtilityVendorPaymentHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  onboardingService: HouseholdOnboardingService
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)
      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }
      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateMemberSession(
          request.clone() as Request,
          sessionService,
          origin
        )
        if (auth instanceof Response) {
          return auth
        }

        const payload = await readUtilityVendorPaymentPayload(request)
        const payerMemberId = payload.payerMemberId ?? auth.member.id
        if (!auth.member.isAdmin && payerMemberId !== auth.member.id) {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const result = await service.recordUtilityVendorPayment({
          utilityBillId: payload.utilityBillId,
          payerMemberId,
          actorMemberId: auth.member.id,
          ...(payload.amountMajor ? { amountArg: payload.amountMajor } : {}),
          ...(payload.currency ? { currencyArg: payload.currency } : {}),
          ...(payload.period ? { periodArg: payload.period } : {}),
          requestId: payload.requestId,
          ...(payload.beyondShare ? { beyondShare: payload.beyondShare } : {}),
          expectedBeyondMinor: payload.expectedBeyondMinor
        })

        // A retry of a saved request wrote nothing new.
        if (result && !result.replayed) {
          const cardRefresh =
            options.livePaymentCardService?.refresh({
              householdId: auth.member.householdId,
              kind: 'utilities',
              period: result.period
            }) ?? Promise.resolve()

          await recordMiniAppAuditEvent({
            service: options.auditNotificationService,
            logger: options.logger,
            authMember: auth.member,
            category: 'plan_events',
            eventType: 'utility_vendor_payment.recorded',
            summaryText: `${auth.member.displayName} recorded utility bill payment (${result.period})`,
            metadata: {
              utilityBillId: payload.utilityBillId,
              payerMemberId,
              payerDisplayName:
                payerMemberId === auth.member.id
                  ? auth.member.displayName
                  : await memberName(service, payerMemberId),
              period: result.period,
              planVersion: result.plan?.version ?? null,
              planStatus: result.plan?.status ?? null,
              giftMinor: result.giftMinor.toString(),
              ...(result.saved
                ? {
                    billName: result.saved.billName,
                    ...moneyMetadata(result.saved.amount),
                    billLeftMinor: result.saved.billLeft.amountMinor.toString()
                  }
                : {})
            }
          })

          await cardRefresh
        }
        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            ...(result
              ? {
                  beyondMinor: result.beyondMinor.toString(),
                  giftMinor: result.giftMinor.toString()
                }
              : {})
          },
          200,
          origin
        )
      } catch (error) {
        return (
          billPaymentErrorResponse(error, origin) ??
          miniAppErrorResponse(error, origin, options.logger)
        )
      }
    }
  }
}

export function createMiniAppRepaymentsHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
}): { handler: (request: Request) => Promise<Response> } {
  const sessionService = createMiniAppSessionService(options)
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
          throw new RepaymentError('Invalid repayment command')
        const payload = body as Record<string, unknown>
        const action = payload.action
        const id = payload.id
        let command: RepaymentCommand
        if (action === 'list') command = { action }
        else if (typeof id !== 'string') throw new RepaymentError('Missing repayment identifier')
        else if (action === 'confirm' || action === 'cancel' || action === 'close')
          command = { action, id }
        else if (action === 'request' && typeof payload.amountMajor === 'string')
          command = { action, id, amountMajor: payload.amountMajor }
        else if (
          action === 'transfer' &&
          typeof payload.amountMajor === 'string' &&
          typeof payload.toMemberId === 'string' &&
          typeof payload.occurredOn === 'string' &&
          (payload.requestId === undefined || typeof payload.requestId === 'string')
        )
          command = {
            action,
            id,
            amountMajor: payload.amountMajor,
            toMemberId: payload.toMemberId,
            occurredOn: payload.occurredOn,
            ...(typeof payload.requestId === 'string' ? { requestId: payload.requestId } : {})
          }
        else throw new RepaymentError('Invalid repayment command')
        const service = options.financeServiceForHousehold(auth.member.householdId)
        const records = await service.repayments.execute(auth.member.id, command)
        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            repayments: records.map((record) => ({
              ...record,
              amountMinor: record.amountMinor.toString()
            }))
          },
          200,
          origin
        )
      } catch (error) {
        if (
          error instanceof RepaymentError ||
          error instanceof RangeError ||
          error instanceof SyntaxError
        )
          return miniAppJsonResponse({ ok: false, error: error.message }, 400, origin)
        const validation = toMiniAppClientValidationError(error)
        if (validation) return miniAppJsonResponse({ ok: false, error: validation }, 400, origin)
        return miniAppErrorResponse(error, origin)
      }
    }
  }
}

/**
 * Contributions: paying more of a bill by choice. Any active member lists them and
 * adds their own; only the maker takes one back while its bill is open.
 */
export function createMiniAppContributionsHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
}): { handler: (request: Request) => Promise<Response> } {
  const sessionService = createMiniAppSessionService(options)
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
          throw new ContributionError('Invalid contribution command')
        const payload = body as Record<string, unknown>
        let command: ContributionCommand
        if (payload.action === 'list') command = { action: 'list' }
        else if (payload.action === 'delete' && typeof payload.id === 'string')
          command = { action: 'delete', id: payload.id }
        else if (
          payload.action === 'add' &&
          typeof payload.id === 'string' &&
          typeof payload.amountMajor === 'string' &&
          typeof payload.period === 'string' &&
          (payload.note === undefined || payload.note === null || typeof payload.note === 'string')
        )
          command = {
            action: 'add',
            id: payload.id,
            amountMajor: payload.amountMajor,
            period: payload.period,
            note: typeof payload.note === 'string' ? payload.note : null
          }
        else throw new ContributionError('Invalid contribution command')

        const service = options.financeServiceForHousehold(auth.member.householdId)
        const list = await service.contributions.execute(auth.member.id, command)
        const members = await service.listMembers()
        const nameOf = (memberId: string) =>
          members.find((member) => member.id === memberId)?.displayName ?? '—'
        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            periods: list.periods,
            contributions: list.contributions.map((record) => ({
              id: record.id,
              memberId: record.memberId,
              displayName: nameOf(record.memberId),
              amountMinor: record.amountMinor.toString(),
              currency: record.currency,
              period: record.period,
              note: record.note,
              createdAt: record.createdAt,
              canDelete: record.canDelete,
              shares: record.shares.map((share) => ({
                memberId: share.memberId,
                displayName: nameOf(share.memberId),
                amountMinor: share.amountMinor.toString()
              }))
            }))
          },
          200,
          origin
        )
      } catch (error) {
        if (
          error instanceof ContributionError ||
          error instanceof RangeError ||
          error instanceof SyntaxError
        )
          return miniAppJsonResponse({ ok: false, error: error.message }, 400, origin)
        const validation = toMiniAppClientValidationError(error)
        if (validation) return miniAppJsonResponse({ ok: false, error: validation }, 400, origin)
        return miniAppErrorResponse(error, origin)
      }
    }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readChipInAsk(value: unknown, currency: ChipInView['currency']): ChipInAsk {
  const ask = value as Record<string, unknown> | null
  if (ask?.kind === 'none') return { kind: 'none' }
  if (ask?.kind === 'fraction' && typeof ask.denominator === 'number')
    return { kind: 'fraction', denominator: ask.denominator }
  if (ask?.kind === 'amount' && typeof ask.amountMajor === 'string')
    return { kind: 'amount', amountMinor: Money.fromMajor(ask.amountMajor, currency).amountMinor }
  throw new ChipInError('Invalid chip-in ask')
}

function readChipInChoice(value: unknown, currency: ChipInView['currency']): ChipInChoice | null {
  if (value === null) return null
  const choice = value as Record<string, unknown> | undefined
  if (choice?.kind === 'equal' || choice?.kind === 'declined') return { kind: choice.kind }
  if (choice?.kind === 'amount' && typeof choice.amountMajor === 'string')
    return {
      kind: 'amount',
      amountMinor: Money.fromMajor(choice.amountMajor, currency).amountMinor
    }
  throw new ChipInError('Invalid chip-in answer')
}

function serializeChipIn(
  view: ChipInView,
  displayNameOf: (memberId: string) => string
): Record<string, unknown> {
  const major = (minor: bigint) => Money.fromMinor(minor, view.currency).toMajorString()
  return {
    purchaseId: view.purchaseId,
    description: view.description,
    amountMajor: major(view.amountMinor),
    currency: view.currency,
    payerMemberId: view.payerMemberId,
    payerDisplayName: displayNameOf(view.payerMemberId),
    billingPeriod: view.billingPeriod,
    open: view.open,
    ask:
      view.ask.kind === 'amount'
        ? { kind: 'amount', amountMajor: major(view.ask.amountMinor) }
        : view.ask,
    capMajor: view.capMinor === null ? null : major(view.capMinor),
    members: view.members.map((member) => ({
      memberId: member.memberId,
      displayName: displayNameOf(member.memberId),
      answer: member.answer,
      shareMajor: major(member.shareMinor)
    })),
    collectedMajor: major(view.collectedMinor),
    ...(view.replacement
      ? {
          replacement: {
            equalMajor: major(view.replacement.equalMinor),
            maxOwnMajor: major(view.replacement.maxOwnMinor)
          }
        }
      : {}),
    equalNextMajor: major(view.equalNextMinor),
    equalAllMajor: major(view.equalAllMinor)
  }
}

/**
 * Chipping in on a purchase the payer bought without asking. Anyone living here
 * looks and answers for themselves; the payer starts, stops and lowers the ask.
 * Every change redraws the purchase card in the chat.
 */
export function createMiniAppChipInHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  purchaseTopicNoticeService?: PurchaseTopicNoticeService
  logger?: Logger
}): { handler: (request: Request) => Promise<Response> } {
  const sessionService = createMiniAppSessionService(options)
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
          throw new ChipInError('Invalid chip-in command')
        const payload = body as Record<string, unknown>
        const purchaseId = typeof payload.purchaseId === 'string' ? payload.purchaseId : ''
        if (!UUID.test(purchaseId)) throw new ChipInError('Invalid purchase')

        const householdId = auth.member.householdId
        const service = options.financeServiceForHousehold(householdId)
        let command: ChipInCommand
        if (payload.action === 'get') command = { action: 'get', purchaseId }
        else if (payload.action === 'start') command = { action: 'start', purchaseId }
        else if (payload.action === 'stop') command = { action: 'stop', purchaseId }
        else if (payload.action === 'ask') {
          const current = await service.chipIns.view(purchaseId)
          if (!current) throw new ChipInError('Not a chip-in purchase', 'not_found')
          command = { action: 'ask', purchaseId, ask: readChipInAsk(payload.ask, current.currency) }
        } else if (payload.action === 'choose' && 'choice' in payload) {
          const currency = payload.currency
          if (
            (currency !== 'GEL' && currency !== 'USD') ||
            typeof payload.expectedShareMajor !== 'string'
          )
            throw new ChipInError('Chip-in changed', 'stale')
          command = {
            action: 'choose',
            purchaseId,
            choice: readChipInChoice(payload.choice, currency),
            expected: {
              currency,
              shareMinor: Money.fromMajor(payload.expectedShareMajor, currency).amountMinor
            }
          }
        } else throw new ChipInError('Invalid chip-in command')

        const view = await service.chipIns.execute(auth.member.id, command)
        if (command.action !== 'get')
          await recordMiniAppPurchaseTopicNotice({
            service: options.purchaseTopicNoticeService,
            logger: options.logger,
            action: 'sync',
            householdId,
            purchaseId
          })
        const members = await service.listMembers()
        const displayNameOf = (memberId: string) =>
          members.find((member) => member.id === memberId)?.displayName ?? '—'
        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            chipIn: view ? serializeChipIn(view, displayNameOf) : null
          },
          200,
          origin
        )
      } catch (error) {
        if (error instanceof ChipInError && error.code === 'stale')
          return miniAppJsonResponse({ ok: false, error: 'chip_in_changed' }, 409, origin)
        if (
          error instanceof ChipInError ||
          error instanceof DomainError ||
          error instanceof RangeError ||
          error instanceof SyntaxError
        )
          return miniAppJsonResponse({ ok: false, error: error.message }, 400, origin)
        const validation = toMiniAppClientValidationError(error)
        if (validation) return miniAppJsonResponse({ ok: false, error: validation }, 400, origin)
        return miniAppErrorResponse(error, origin)
      }
    }
  }
}

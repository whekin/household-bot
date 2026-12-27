import { pendingPurchaseReview, type PendingPurchaseReview } from './purchase-review-service'
import { createPurchaseReviewDesk, type PurchaseReviewDesk } from './purchase-review-desk'
import {
  calculatePurchasePosition,
  PurchasePositionError,
  purchasePositionOptions,
  type PurchasePositionRequest,
  type PurchasePositionPreview
} from './purchase-position'
import { buildPurchaseShareMap } from './purchase-share-map'
import {
  billingPeriodLockDate,
  localDateInTimezone,
  resolveCycleExchangeRate
} from './cycle-exchange-rate'
import { ChipInError, createChipInService } from './chip-in-service'
import {
  CONTRIBUTION_PLAN_ID,
  ContributionError,
  createContributionService
} from './contribution-service'
import { createRepaymentService } from './repayment-service'
import { netRepaymentObligations } from '@household/domain'
import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

import type {
  ExchangeRateProvider,
  FinanceCycleRecord,
  FinanceMemberRecord,
  FinanceMemberOverduePaymentRecord,
  FinancePaymentKind,
  FinancePaymentRecord,
  FinanceSettlementSnapshotLineRecord,
  FinanceParsedPurchaseRecord,
  FinanceRentRuleRangeRecord,
  FinanceRentRuleRecord,
  FinanceRepository,
  FinanceSavedPurchaseParticipationResult,
  SettlementSnapshotRecord,
  FinanceUtilityBillingPlanPayload,
  FinanceUtilityBillingPlanStatus,
  FinanceUtilityVendorPaymentFactRecord,
  HouseholdBillingSettingsRecord,
  HouseholdConfigurationRepository,
  HouseholdMemberPresenceDaysRecord,
  HouseholdMemberRecord,
  HouseholdRentPaymentDestination,
  HouseholdUtilityCategoryRecord
} from '@household/ports'
import { FinanceWriteRefusedError } from '@household/ports'
import {
  BillingCycleId,
  BillingPeriod,
  DomainError,
  DOMAIN_ERROR_CODE,
  MemberId,
  Money,
  Temporal,
  convertMoney,
  nowInstant,
  paymentFundingRevision,
  purchaseBillingPeriod,
  replayPaymentPurchaseFunding,
  splitEvenlyByMember,
  type PaymentFundingContext,
  type SettlementMemberLine,
  type CurrencyCode,
  type Instant
} from '@household/domain'

import { listLedgerHistory, type LedgerHistory } from './ledger-history'
import { calculateMonthlySettlement } from './settlement-engine'
import {
  computeUtilityBillingPlan,
  materializeUtilityBillingPlanRecord,
  serializeUtilityBillingPlanPayload,
  type UtilityBillingPlanComputed
} from './utilities-billing-plan'

function parseCurrency(raw: string | undefined, fallback: CurrencyCode): CurrencyCode {
  if (!raw || raw.trim().length === 0) {
    return fallback
  }

  const normalized = raw.trim().toUpperCase()
  if (normalized !== 'USD' && normalized !== 'GEL') {
    throw new Error(`Unsupported currency: ${raw}`)
  }

  return normalized
}

function monthRange(period: BillingPeriod): {
  start: Temporal.Instant
  end: Temporal.Instant
} {
  return {
    start: Temporal.Instant.from(`${period.toString()}-01T00:00:00Z`),
    end: Temporal.Instant.from(`${period.next().toString()}-01T00:00:00Z`)
  }
}

function computeInputHash(payload: object): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

async function getCycleByPeriodOrLatest(
  dependencies: FinanceCommandServiceDependencies,
  periodArg?: string
): Promise<FinanceCycleRecord | null> {
  const { repository } = dependencies
  if (periodArg) {
    return repository.getCycleByPeriod(BillingPeriod.fromString(periodArg).toString())
  }

  return (await getDefaultOpenCycle(dependencies)) ?? repository.getLatestCycle()
}

async function getDefaultOpenCycle(
  dependencies: FinanceCommandServiceDependencies
): Promise<FinanceCycleRecord | null> {
  const openCycle = await dependencies.repository.getOpenCycle()
  if (!openCycle) return null
  const settings = await dependencies.householdConfigurationRepository.getHouseholdBillingSettings(
    dependencies.householdId
  )
  const expected = await dependencies.repository.getCycleByPeriod(
    expectedOpenCyclePeriod(settings, nowInstant()).toString()
  )
  return expected && !expected.closedAt ? expected : openCycle
}

function periodFromLocalDate(localDate: Temporal.PlainDate): BillingPeriod {
  return BillingPeriod.fromString(`${localDate.year}-${String(localDate.month).padStart(2, '0')}`)
}

export type BillPaymentErrorCode =
  | 'invalid'
  | 'too_much'
  | 'plan_changed'
  | 'choose_beyond'
  | 'gift_too_big'
  | 'gift_unavailable'
  | 'forbidden'
  | 'closed'

/** A bill payment that cannot be saved as asked; the code says why, for the screen. */
export class BillPaymentError extends Error {
  constructor(
    message: string,
    readonly code: BillPaymentErrorCode
  ) {
    super(message)
  }
}

export function expectedOpenCyclePeriod(
  settings: {
    rentDueDay: number
    timezone: string
  },
  instant: Temporal.Instant
): BillingPeriod {
  const localDate = instant.toZonedDateTimeISO(settings.timezone).toPlainDate()
  // A due date makes unpaid rent overdue; it does not start the next billing month.
  return periodFromLocalDate(localDate)
}

function purchaseOccurredAtFromDate(input: {
  occurredOn: string
  timezone: string
}): Temporal.Instant {
  const date = Temporal.PlainDate.from(input.occurredOn)

  return date
    .toZonedDateTime({
      timeZone: input.timezone,
      plainTime: Temporal.PlainTime.from('12:00:00')
    })
    .toInstant()
}

type PurchaseMutationSplit = {
  mode: 'equal' | 'custom_amounts'
  participants: readonly {
    memberId: string
    included?: boolean
    shareAmountMajor?: string
  }[]
}

interface NormalizedPurchaseParticipant {
  memberId: string
  included: boolean
  shareAmountMinor: bigint | null
}

function invalidPurchaseInput(message: string): never {
  throw new DomainError(DOMAIN_ERROR_CODE.INVALID_SETTLEMENT_INPUT, message)
}

function validatePositivePurchaseAmount(amount: Money): void {
  if (amount.amountMinor <= 0n) {
    invalidPurchaseInput('Purchase amount must be positive')
  }
}

function activePurchaseMemberIds(members: readonly HouseholdMemberRecord[]): ReadonlySet<string> {
  return new Set(members.filter((member) => member.status === 'active').map((member) => member.id))
}

function normalizePurchaseMutationSplit(input: {
  preserved?: ReadonlyMap<string, bigint>
  amount: Money
  payerMemberId: string
  split: PurchaseMutationSplit | undefined
  members: readonly HouseholdMemberRecord[]
}): {
  splitMode?: 'equal' | 'custom_amounts'
  participants?: readonly NormalizedPurchaseParticipant[]
} {
  validatePositivePurchaseAmount(input.amount)

  const memberIds = new Set(input.members.map((member) => member.id))
  const activeMemberIds = activePurchaseMemberIds(input.members)

  if (!activeMemberIds.has(input.payerMemberId)) {
    invalidPurchaseInput('Purchase payer must be an active household member')
  }

  if (!input.split) {
    return {}
  }

  const seenParticipantIds = new Set<string>()
  const normalizedParticipants = input.split.participants.map((participant) => {
    if (seenParticipantIds.has(participant.memberId)) {
      invalidPurchaseInput(`Purchase split contains duplicate participant: ${participant.memberId}`)
    }
    seenParticipantIds.add(participant.memberId)

    if (!memberIds.has(participant.memberId)) {
      invalidPurchaseInput(
        `Purchase participant is not a household member: ${participant.memberId}`
      )
    }

    const included = participant.included !== false
    if (
      included &&
      !activeMemberIds.has(participant.memberId) &&
      !(
        input.split?.mode === 'custom_amounts' &&
        participant.shareAmountMajor !== undefined &&
        input.preserved?.get(participant.memberId) ===
          Money.fromMajor(participant.shareAmountMajor, input.amount.currency).amountMinor
      )
    ) {
      invalidPurchaseInput(
        `Purchase participant must be an active household member: ${participant.memberId}`
      )
    }

    return {
      memberId: participant.memberId,
      included,
      shareAmountMinor: null
    } satisfies NormalizedPurchaseParticipant
  })

  const includedParticipants = normalizedParticipants.filter((participant) => participant.included)
  if (input.split.participants.length > 0 && includedParticipants.length === 0) {
    invalidPurchaseInput('Purchase split must include at least one active participant')
  }

  const splitMode = input.split.mode as string
  if (splitMode !== 'equal' && splitMode !== 'custom_amounts') {
    invalidPurchaseInput('Purchase split mode is not supported')
  }

  if (splitMode === 'equal') {
    return {
      splitMode: 'equal',
      participants: normalizedParticipants
    }
  }

  if (includedParticipants.length === 0) {
    invalidPurchaseInput('Purchase custom split must include at least one active participant')
  }

  let totalMinor = 0n
  const participants = input.split.participants.map((participant, index) => {
    const normalized = normalizedParticipants[index]!
    if (!normalized.included) {
      return normalized
    }

    if (participant.shareAmountMajor === undefined) {
      invalidPurchaseInput(
        'Purchase custom split must include explicit share amounts for every included participant'
      )
    }

    const share = Money.fromMajor(participant.shareAmountMajor, input.amount.currency)
    if (share.amountMinor <= 0n) {
      invalidPurchaseInput('Purchase custom split shares must be positive')
    }

    totalMinor += share.amountMinor

    return {
      ...normalized,
      shareAmountMinor: share.amountMinor
    } satisfies NormalizedPurchaseParticipant
  })

  if (totalMinor !== input.amount.amountMinor) {
    invalidPurchaseInput('Purchase custom split must add up to the full amount')
  }

  return {
    splitMode: 'custom_amounts',
    participants
  }
}

function preventImplicitCustomPurchaseAmountChange(input: {
  existingPurchase: FinanceParsedPurchaseRecord | null
  amount: Money
  currency: CurrencyCode
  split: PurchaseMutationSplit | undefined
}): void {
  if (
    input.split ||
    !input.existingPurchase ||
    input.existingPurchase.splitMode !== 'custom_amounts'
  ) {
    return
  }

  if (
    input.existingPurchase.amountMinor === input.amount.amountMinor &&
    input.existingPurchase.currency === input.currency
  ) {
    return
  }

  invalidPurchaseInput('Purchase custom split must be resubmitted when changing amount or currency')
}

export interface FinanceDashboardMemberLine {
  memberId: string
  displayName: string
  status?: 'active' | 'away' | 'left'
  daysPresent?: number
  predictedUtilityShare?: Money | null
  rentShare: Money
  utilityShare: Money
  purchaseOffset: Money
  netDue: Money
  paid: Money
  remaining: Money
  overduePayments: readonly FinanceMemberOverduePaymentRecord[]
  explanations: readonly string[]
}

export interface FinanceDashboardPaymentMemberSummary {
  memberId: string
  displayName: string
  suggestedAmount: Money
  baseDue: Money
  paid: Money
  remaining: Money
  effectivelySettled: boolean
}

export interface FinanceDashboardPaymentKindSummary {
  /** Snapshot behind a mark-paid button. Changes when assignments or amounts move. */
  revision?: string
  kind: FinancePaymentKind
  totalDue: Money
  totalPaid: Money
  totalRemaining: Money
  unresolvedMembers: readonly FinanceDashboardPaymentMemberSummary[]
}

export interface FinanceDashboardPaymentPeriodSummary {
  period: string
  utilityTotal: Money
  hasOverdueBalance: boolean
  isCurrentPeriod: boolean
  kinds: readonly FinanceDashboardPaymentKindSummary[]
}

export interface FinanceClosePaymentPeriodResult {
  period: string
  kind: FinancePaymentKind
  closedMembers: readonly {
    memberId: string
    displayName: string
    amount: Money
  }[]
  skippedMembers: readonly {
    memberId: string
    displayName: string
    reason: 'already_settled' | 'not_found'
  }[]
  dashboard: FinanceDashboard
  /**
   * Set when a payment recorded late, for an already closed month, made the open
   * month redraw its utilities plan; its payment card is stale and needs a refresh.
   */
  redrawnOpenPeriod?: string
}

export interface FinanceDashboardLedgerEntry {
  reviewPending?: boolean
  id: string
  kind: 'purchase' | 'transfer' | 'utility' | 'payment'
  title: string
  memberId: string | null
  amount: Money
  currency: CurrencyCode
  displayAmount: Money
  displayCurrency: CurrencyCode
  fxRateMicros: bigint | null
  fxEffectiveDate: string | null
  actorDisplayName: string | null
  occurredAt: string | null
  paymentKind: FinancePaymentKind | null
  isRoundingAdjustment?: boolean
  createdByMemberId?: string | null
  purchaseSplitMode?: 'equal' | 'custom_amounts'
  purchaseParticipants?: readonly {
    memberId: string
    included: boolean
    /** The share as entered, in the purchase's currency. */
    shareAmount: Money | null
    /** The same share as the bill counts it, in the bill's currency. */
    displayShareAmount: Money | null
  }[]
  payerMemberId?: string
  originPeriod?: string | null
  /** The bill (YYYY-MM) a purchase or transfer goes into. */
  billingPeriod?: string
  /** An admin moved it out of the bill the close day gives. */
  billingPeriodOverridden?: boolean
  hasRecordedAllocations?: boolean
  resolutionStatus?: 'unresolved' | 'resolved'
  resolvedAt?: string | null
  originalShareByMember?: readonly { memberId: string; amount: Money }[]
  outstandingByMember?: readonly {
    memberId: string
    amount: Money
  }[]
}

export interface FinanceDashboard {
  purchaseReview?: PendingPurchaseReview
  balanceUpdatePending?: boolean
  period: string
  currency: CurrencyCode
  timezone: string
  rentWarningDay: number
  rentDueDay: number
  utilitiesReminderDay: number
  utilitiesDueDay: number
  paymentBalanceAdjustmentPolicy: 'utilities' | 'rent' | 'separate'
  rentPaymentDestinations: readonly HouseholdRentPaymentDestination[] | null
  totalDue: Money
  totalPaid: Money
  totalRemaining: Money
  billingStage: 'utilities' | 'rent' | 'idle'
  rentSourceAmount: Money
  rentDisplayAmount: Money
  rentFxRateMicros: bigint | null
  rentFxEffectiveDate: string | null
  utilityBillingPlan: FinanceDashboardUtilityBillingPlan | null
  rentBillingState: FinanceDashboardRentBillingState
  members: readonly FinanceDashboardMemberLine[]
  paymentPeriods?: readonly FinanceDashboardPaymentPeriodSummary[]
  ledger: readonly FinanceDashboardLedgerEntry[]
  /** What each member's purchase balance is made of; see FinanceBalanceMovement. */
  balanceMovements?: readonly FinanceBalanceMovement[]
}

/**
 * One change to a member's purchase balance, in the sign of `purchaseOffset`: plus
 * raises what they pay, minus lowers it. A member's movements add up to their
 * current `purchaseOffset`; the household's statement is built from them.
 */
export interface FinanceBalanceMovement {
  memberId: string
  /** The bill (YYYY-MM) the movement belongs to. */
  period: string
  /**
   * purchase / transfer: a share in someone else's purchase (+) or what others owe
   * the payer (−). settled_outside: a purchase share paid back outside the bot.
   * month_settled: a closed month's payment against the member's own base share.
   * contribution: paying more of a bill by choice (+), or the others' part of it (−).
   */
  kind: 'purchase' | 'transfer' | 'settled_outside' | 'month_settled' | 'contribution'
  sourceId: string | null
  title: string | null
  /** When it happened, if not the purchase's own date (an outside repayment). */
  occurredAt?: string
  /** A contribution's contributor and whole amount; purchases take these from the ledger. */
  byMemberId?: string
  sourceAmountMinor?: bigint
  amountMinor: bigint
  month?: {
    kind: FinancePaymentKind
    shareMinor: bigint
    paidMinor: bigint
    remainingMinor: bigint
  }
}

export interface FinanceCycleHistoryMember {
  memberId: string
  displayName: string
  rentShare: Money
  utilityShare: Money
  purchaseOffset: Money
  netDue: Money
  paid: Money
  remaining: Money
}

export interface FinanceCycleHistoryContributor {
  memberId: string
  displayName: string
  amount: Money
  purchaseCount: number
}

export interface FinanceCycleHistoryEntry {
  period: string
  currency: CurrencyCode
  source: 'frozen' | 'legacy'
  totalDue: Money
  totalPaid: Money
  totalRemaining: Money
  rentTotal: Money
  utilityTotal: Money
  purchaseVolume: Money
  purchaseCount: number
  members: readonly FinanceCycleHistoryMember[]
  purchaseContributors: readonly FinanceCycleHistoryContributor[]
}

const CYCLE_HISTORY_ARCHIVE_KEY = 'cycleHistoryArchive'

function cycleHistoryArchiveMetadata(dashboard: FinanceDashboard): Record<string, unknown> {
  const currentPurchases = dashboard.ledger.filter(
    (entry) => entry.kind === 'purchase' && entry.billingPeriod === dashboard.period
  )
  const contributorByMemberId = new Map<
    string,
    { displayName: string; amountMinor: bigint; purchaseCount: number }
  >()

  for (const purchase of currentPurchases) {
    const memberId = purchase.payerMemberId ?? purchase.memberId
    if (!memberId) {
      continue
    }

    const current = contributorByMemberId.get(memberId) ?? {
      displayName: purchase.actorDisplayName ?? memberId,
      amountMinor: 0n,
      purchaseCount: 0
    }
    contributorByMemberId.set(memberId, {
      ...current,
      amountMinor: current.amountMinor + purchase.displayAmount.amountMinor,
      purchaseCount: current.purchaseCount + 1
    })
  }

  return {
    version: 1,
    period: dashboard.period,
    currency: dashboard.currency,
    totalDueMinor: dashboard.totalDue.amountMinor.toString(),
    totalPaidMinor: dashboard.totalPaid.amountMinor.toString(),
    totalRemainingMinor: dashboard.totalRemaining.amountMinor.toString(),
    rentTotalMinor: dashboard.members
      .reduce((sum, member) => sum + member.rentShare.amountMinor, 0n)
      .toString(),
    utilityTotalMinor: dashboard.members
      .reduce((sum, member) => sum + member.utilityShare.amountMinor, 0n)
      .toString(),
    purchaseVolumeMinor: currentPurchases
      .reduce((sum, purchase) => sum + purchase.displayAmount.amountMinor, 0n)
      .toString(),
    purchaseCount: currentPurchases.length,
    members: dashboard.members.map((member) => ({
      memberId: member.memberId,
      displayName: member.displayName,
      rentShareMinor: member.rentShare.amountMinor.toString(),
      utilityShareMinor: member.utilityShare.amountMinor.toString(),
      purchaseOffsetMinor: member.purchaseOffset.amountMinor.toString(),
      netDueMinor: member.netDue.amountMinor.toString(),
      paidMinor: member.paid.amountMinor.toString(),
      remainingMinor: member.remaining.amountMinor.toString()
    })),
    purchaseContributors: [...contributorByMemberId.entries()]
      .map(([memberId, contributor]) => ({
        memberId,
        displayName: contributor.displayName,
        amountMinor: contributor.amountMinor.toString(),
        purchaseCount: contributor.purchaseCount
      }))
      .sort((left, right) => {
        const amountComparison = BigInt(right.amountMinor) - BigInt(left.amountMinor)
        return amountComparison === 0n
          ? left.displayName.localeCompare(right.displayName)
          : amountComparison > 0n
            ? 1
            : -1
      })
  }
}

function archiveRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function archiveBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) {
    return null
  }

  try {
    return BigInt(value)
  } catch {
    return null
  }
}

function parseFrozenCycleHistory(input: {
  cycle: FinanceCycleRecord
  snapshot: SettlementSnapshotRecord
}): FinanceCycleHistoryEntry | null {
  const archive = archiveRecord(input.snapshot.metadata[CYCLE_HISTORY_ARCHIVE_KEY])
  if (!archive || archive.version !== 1 || archive.period !== input.cycle.period) {
    return null
  }

  const totals = {
    totalDue: archiveBigInt(archive.totalDueMinor),
    totalPaid: archiveBigInt(archive.totalPaidMinor),
    totalRemaining: archiveBigInt(archive.totalRemainingMinor),
    rentTotal: archiveBigInt(archive.rentTotalMinor),
    utilityTotal: archiveBigInt(archive.utilityTotalMinor),
    purchaseVolume: archiveBigInt(archive.purchaseVolumeMinor)
  }
  if (Object.values(totals).some((value) => value === null)) {
    return null
  }

  const members = Array.isArray(archive.members)
    ? archive.members
        .map((value): FinanceCycleHistoryMember | null => {
          const member = archiveRecord(value)
          if (!member || typeof member.memberId !== 'string') {
            return null
          }

          const amounts = {
            rentShare: archiveBigInt(member.rentShareMinor),
            utilityShare: archiveBigInt(member.utilityShareMinor),
            purchaseOffset: archiveBigInt(member.purchaseOffsetMinor),
            netDue: archiveBigInt(member.netDueMinor),
            paid: archiveBigInt(member.paidMinor),
            remaining: archiveBigInt(member.remainingMinor)
          }
          if (Object.values(amounts).some((amount) => amount === null)) {
            return null
          }

          return {
            memberId: member.memberId,
            displayName:
              typeof member.displayName === 'string' ? member.displayName : member.memberId,
            rentShare: Money.fromMinor(amounts.rentShare!, input.cycle.currency),
            utilityShare: Money.fromMinor(amounts.utilityShare!, input.cycle.currency),
            purchaseOffset: Money.fromMinor(amounts.purchaseOffset!, input.cycle.currency),
            netDue: Money.fromMinor(amounts.netDue!, input.cycle.currency),
            paid: Money.fromMinor(amounts.paid!, input.cycle.currency),
            remaining: Money.fromMinor(amounts.remaining!, input.cycle.currency)
          }
        })
        .filter((member): member is FinanceCycleHistoryMember => member !== null)
    : []

  const purchaseContributors = Array.isArray(archive.purchaseContributors)
    ? archive.purchaseContributors
        .map((value): FinanceCycleHistoryContributor | null => {
          const contributor = archiveRecord(value)
          const amountMinor = archiveBigInt(contributor?.amountMinor)
          if (
            !contributor ||
            typeof contributor.memberId !== 'string' ||
            amountMinor === null ||
            typeof contributor.purchaseCount !== 'number'
          ) {
            return null
          }

          return {
            memberId: contributor.memberId,
            displayName:
              typeof contributor.displayName === 'string'
                ? contributor.displayName
                : contributor.memberId,
            amount: Money.fromMinor(amountMinor, input.cycle.currency),
            purchaseCount: contributor.purchaseCount
          }
        })
        .filter(
          (contributor): contributor is FinanceCycleHistoryContributor => contributor !== null
        )
    : []

  return {
    period: input.cycle.period,
    currency: input.cycle.currency,
    source: 'frozen',
    totalDue: Money.fromMinor(totals.totalDue!, input.cycle.currency),
    totalPaid: Money.fromMinor(totals.totalPaid!, input.cycle.currency),
    totalRemaining: Money.fromMinor(totals.totalRemaining!, input.cycle.currency),
    rentTotal: Money.fromMinor(totals.rentTotal!, input.cycle.currency),
    utilityTotal: Money.fromMinor(totals.utilityTotal!, input.cycle.currency),
    purchaseVolume: Money.fromMinor(totals.purchaseVolume!, input.cycle.currency),
    purchaseCount:
      typeof archive.purchaseCount === 'number' && Number.isInteger(archive.purchaseCount)
        ? archive.purchaseCount
        : 0,
    members,
    purchaseContributors
  }
}

async function buildLegacyCycleHistory(input: {
  repository: FinanceRepository
  cycle: FinanceCycleRecord
  snapshot: SettlementSnapshotRecord
  members: readonly FinanceMemberRecord[]
  purchases: readonly FinanceParsedPurchaseRecord[]
}): Promise<FinanceCycleHistoryEntry> {
  const memberNameById = new Map(input.members.map((member) => [member.id, member.displayName]))
  const payments = await input.repository.listPaymentRecordsForCycle(input.cycle.id)
  const cyclePurchases = input.purchases.filter(
    (purchase) =>
      purchase.cycleId === input.cycle.id ||
      (purchase.cycleId === null && purchase.cyclePeriod === input.cycle.period)
  )

  async function intoCycleCurrency(
    amountMinor: bigint,
    currency: CurrencyCode
  ): Promise<Money | null> {
    const amount = Money.fromMinor(amountMinor, currency)
    if (currency === input.cycle.currency) {
      return amount
    }

    const rate = await input.repository.getCycleExchangeRate(
      input.cycle.id,
      currency,
      input.cycle.currency
    )
    return rate ? convertMoney(amount, input.cycle.currency, rate.rateMicros) : null
  }

  const convertedPayments = (
    await Promise.all(
      payments.map(async (payment) => ({
        memberId: payment.memberId,
        amount: await intoCycleCurrency(payment.amountMinor, payment.currency)
      }))
    )
  ).filter((payment): payment is { memberId: string; amount: Money } => payment.amount !== null)
  const convertedPurchases = (
    await Promise.all(
      cyclePurchases.map(async (purchase) => ({
        payerMemberId: purchase.payerMemberId,
        amount: await intoCycleCurrency(purchase.amountMinor, purchase.currency)
      }))
    )
  ).filter(
    (purchase): purchase is { payerMemberId: string; amount: Money } => purchase.amount !== null
  )

  const paidByMemberId = new Map<string, bigint>()
  for (const payment of convertedPayments) {
    paidByMemberId.set(
      payment.memberId,
      (paidByMemberId.get(payment.memberId) ?? 0n) + payment.amount.amountMinor
    )
  }

  const contributorByMemberId = new Map<string, { amountMinor: bigint; purchaseCount: number }>()
  for (const purchase of convertedPurchases) {
    const current = contributorByMemberId.get(purchase.payerMemberId) ?? {
      amountMinor: 0n,
      purchaseCount: 0
    }
    contributorByMemberId.set(purchase.payerMemberId, {
      amountMinor: current.amountMinor + purchase.amount.amountMinor,
      purchaseCount: current.purchaseCount + 1
    })
  }

  const members = input.snapshot.lines.map((line) => {
    const paidMinor = paidByMemberId.get(line.memberId) ?? 0n
    return {
      memberId: line.memberId,
      displayName: memberNameById.get(line.memberId) ?? line.memberId,
      rentShare: Money.fromMinor(line.rentShareMinor, input.cycle.currency),
      utilityShare: Money.fromMinor(line.utilityShareMinor, input.cycle.currency),
      purchaseOffset: Money.fromMinor(line.purchaseOffsetMinor, input.cycle.currency),
      netDue: Money.fromMinor(line.netDueMinor, input.cycle.currency),
      paid: Money.fromMinor(paidMinor, input.cycle.currency),
      remaining: Money.fromMinor(line.netDueMinor - paidMinor, input.cycle.currency)
    }
  })

  return {
    period: input.cycle.period,
    currency: input.cycle.currency,
    source: 'legacy',
    totalDue: Money.fromMinor(input.snapshot.totalDueMinor, input.cycle.currency),
    totalPaid: Money.fromMinor(
      convertedPayments.reduce((sum, payment) => sum + payment.amount.amountMinor, 0n),
      input.cycle.currency
    ),
    totalRemaining: Money.fromMinor(
      members.reduce((sum, member) => sum + member.remaining.amountMinor, 0n),
      input.cycle.currency
    ),
    rentTotal: Money.fromMinor(
      input.snapshot.lines.reduce((sum, line) => sum + line.rentShareMinor, 0n),
      input.cycle.currency
    ),
    utilityTotal: Money.fromMinor(
      input.snapshot.lines.reduce((sum, line) => sum + line.utilityShareMinor, 0n),
      input.cycle.currency
    ),
    purchaseVolume: Money.fromMinor(
      convertedPurchases.reduce((sum, purchase) => sum + purchase.amount.amountMinor, 0n),
      input.cycle.currency
    ),
    purchaseCount: cyclePurchases.length,
    members,
    purchaseContributors: [...contributorByMemberId.entries()]
      .map(([memberId, contributor]) => ({
        memberId,
        displayName: memberNameById.get(memberId) ?? memberId,
        amount: Money.fromMinor(contributor.amountMinor, input.cycle.currency),
        purchaseCount: contributor.purchaseCount
      }))
      .sort((left, right) => {
        if (right.amount.amountMinor === left.amount.amountMinor) {
          return left.displayName.localeCompare(right.displayName)
        }
        return right.amount.amountMinor > left.amount.amountMinor ? 1 : -1
      })
  }
}

export interface FinanceUtilityBillPaymentDetails {
  providerName: string | null
  customerNumber: string | null
  paymentLink: string | null
  note: string | null
}

export interface FinanceDashboardUtilityBillingPlan {
  id: string
  version: number
  status: FinanceUtilityBillingPlanStatus
  dueDate: string
  updatedFromVersion: number | null
  reason: string | null
  categories: readonly {
    utilityBillId: string
    billName: string
    billTotal: Money
    assignedAmount: Money
    remainingAmount: Money
    assignedMemberId: string
    assignedDisplayName: string
    paidAmount: Money
    isFullAssignment: boolean
    splitGroupId: string | null
    /** How to pay this bill, from the household's utility category of the same name. */
    paymentDetails?: FinanceUtilityBillPaymentDetails | null
  }[]
  memberSummaries: readonly {
    memberId: string
    displayName: string
    fairShare: Money
    vendorPaid: Money
    assignedThisCycle: Money
    projectedDeltaAfterPlan: Money
    /** Rounding split parts to whole units moved this member's amount by this much. */
    rounding?: Money
  }[]
  vendorPayments?: readonly {
    id: string
    utilityBillId: string | null
    billName: string
    payerMemberId: string
    payerDisplayName: string
    amount: Money
    /** How much of it was given to the others; zero when none. */
    gift: Money
    recordedByMemberId: string | null
    /** Made from a payment record, which goes with it: only an admin takes it back. */
    fromPaymentRecord: boolean
    matchedPlan: boolean
    recordedAt: Instant
  }[]
  // The current-cycle purchases whose shares this plan folded into member fair
  // shares. Used to prevent plan-matched payments from auto-resolving same-cycle
  // purchases that were logged after the plan and never priced into anyone's share.
  accountedPurchaseIds?: readonly string[]
}

export interface FinanceDashboardRentBillingState {
  dueDate: string
  memberSummaries: readonly {
    memberId: string
    displayName: string
    due: Money
    paid: Money
    remaining: Money
  }[]
  paymentDestinations: readonly HouseholdRentPaymentDestination[] | null
}

export interface FinanceAdminCycleState {
  cycle: FinanceCycleRecord | null
  rentRule: FinanceRentRuleRecord | null
  utilityBills: readonly {
    id: string
    billName: string
    amount: Money
    currency: CurrencyCode
    createdByMemberId: string | null
    createdAt: Temporal.Instant
  }[]
}

export interface FinanceCurrentBillPlan {
  purchaseReview?: PendingPurchaseReview
  period: string
  currency: CurrencyCode
  timezone: string
  billingStage: 'utilities' | 'rent' | 'idle'
  paymentBalanceAdjustmentPolicy: 'utilities' | 'rent' | 'separate'
  rentConversion: {
    sourceAmount: Money
    settlementAmount: Money
    rateMicros: bigint | null
    effectiveDate: string | null
  }
  utilityBillingPlan: FinanceDashboardUtilityBillingPlan | null
  rentBillingState: FinanceDashboardRentBillingState
  members?: readonly {
    memberId: string
    displayName: string
    utilityShare: Money
    purchaseOffset: Money
    purchaseDrivers: readonly {
      purchaseId: string
      title: string
      amount: Money
      direction: 'credit' | 'debit'
      payerMemberId: string | null
      occurredAt: string | null
      originPeriod: string | null
    }[]
  }[]
}

export interface FinanceAuditMoney {
  amountMinor: string
  amountMajor: string
  currency: CurrencyCode
  display: string
}

export interface FinanceAuditJsonObject {
  [key: string]: unknown
}

export interface FinanceBillingAuditExport {
  meta: {
    exportVersion: string
    exportedAt: string
    period: string
    billingStage: 'utilities' | 'rent' | 'idle'
    adjustmentPolicy: 'utilities' | 'rent' | 'separate'
    householdId: string
    currency: CurrencyCode
    timezone: string
  }
  descriptions: {
    sections: Record<string, string>
    adjustmentPolicies: Record<'utilities' | 'rent' | 'separate', string>
    derivedFields: Record<string, string>
    snapshotSemantics: {
      settlementSnapshotLines: string
      utilityPlanPayloadFairShareByMember: string
    }
  }
  warnings: readonly {
    code: string
    severity: 'info' | 'warning'
    section: string
    message: string
  }[]
  household: {
    householdId: string
  }
  settings: {
    settlementCurrency: CurrencyCode
    timezone: string
    rentDueDay: number
    rentWarningDay: number
    utilitiesDueDay: number
    utilitiesReminderDay: number
    paymentBalanceAdjustmentPolicy: 'utilities' | 'rent' | 'separate'
    rentAmount: FinanceAuditMoney | null
    rentPaymentDestinations: readonly HouseholdRentPaymentDestination[] | null
    utilityCategories: readonly {
      id: string
      slug: string
      name: string
      sortOrder: number
      isActive: boolean
      providerName: string | null
      customerNumber: string | null
      paymentLink: string | null
      note: string | null
    }[]
  }
  cycle: {
    openCycle: {
      id: string
      period: string
      currency: CurrencyCode
    } | null
    selectedCycle: {
      id: string
      period: string
      currency: CurrencyCode
    }
    rentRule: {
      amount: FinanceAuditMoney
      sourceCurrency: CurrencyCode
    } | null
    rentFx: {
      sourceAmount: FinanceAuditMoney
      settlementAmount: FinanceAuditMoney
      rateMicros: string | null
      effectiveDate: string | null
    }
  }
  members: readonly {
    memberId: string
    displayName: string
    status: 'active' | 'away' | 'left'
    isAdmin: boolean
    rentShareWeight: number
    preferredLocale: string | null
    householdDefaultLocale: string
    daysPresent: number
  }[]
  presenceDays: readonly {
    memberId: string
    period: string
    daysPresent: number
  }[]
  rawInputs: {
    utilityBills: readonly {
      id: string
      billName: string
      amount: FinanceAuditMoney
      createdByMemberId: string | null
      createdAt: string
    }[]
    parsedPurchases: readonly {
      id: string
      cycleId: string | null
      cyclePeriod: string | null
      payerMemberId: string
      amount: FinanceAuditMoney
      description: string | null
      occurredAt: string | null
      splitMode: 'equal' | 'custom_amounts'
      participants: readonly {
        id?: string
        memberId: string
        included: boolean
        shareAmount: FinanceAuditMoney | null
      }[]
    }[]
    paymentRecords: readonly {
      id: string
      cycleId: string
      cyclePeriod: string | null
      memberId: string
      kind: FinancePaymentKind
      amount: FinanceAuditMoney
      recordedAt: string
    }[]
    utilityVendorPaymentFacts: readonly {
      id: string
      cycleId: string
      utilityBillId: string | null
      billName: string
      payerMemberId: string
      amount: FinanceAuditMoney
      plannedForMemberId: string | null
      planVersion: number | null
      matchedPlan: boolean
      recordedByMemberId: string | null
      recordedAt: string
      createdAt: string
    }[]
    utilityReimbursementFacts: readonly {
      id: string
      cycleId: string
      fromMemberId: string
      toMemberId: string
      amount: FinanceAuditMoney
      plannedFromMemberId: string | null
      plannedToMemberId: string | null
      planVersion: number | null
      matchedPlan: boolean
      recordedByMemberId: string | null
      recordedAt: string
      createdAt: string
    }[]
    paymentPurchaseAllocations: readonly {
      id: string
      paymentRecordId: string
      purchaseId: string
      memberId: string
      amount: FinanceAuditMoney
      resolutionCycleId: string | null
      resolutionMethod: 'utilities_plan' | 'rent_plan' | 'manual' | null
      resolutionPlanId: string | null
      recordedAt: string
    }[]
    utilityPlanVersions: readonly {
      id: string
      version: number
      status: FinanceUtilityBillingPlanStatus
      dueDate: string
      currency: CurrencyCode
      maxCategoriesPerMemberApplied: number
      updatedFromPlanId: string | null
      reason: string | null
      createdAt: string
      payload: FinanceUtilityBillingPlanPayload
    }[]
    settlementSnapshot: {
      isFrozenHistoricalSnapshot: boolean
      description: string
      lines: readonly {
        memberId: string
        rentShare: FinanceAuditMoney
        utilityShare: FinanceAuditMoney
        purchaseOffset: FinanceAuditMoney
        netDue: FinanceAuditMoney
      }[]
    }
  }
  derived: {
    totals: {
      totalDue: FinanceAuditMoney
      totalPaid: FinanceAuditMoney
      totalRemaining: FinanceAuditMoney
    }
    members: readonly {
      memberId: string
      displayName: string
      rawUtilityFairShare: FinanceAuditMoney
      adjustedUtilityTarget: FinanceAuditMoney
      rawRentShare: FinanceAuditMoney
      adjustedRentTarget: FinanceAuditMoney
      purchaseOffset: FinanceAuditMoney
      netDue: FinanceAuditMoney
      paid: FinanceAuditMoney
      remaining: FinanceAuditMoney
      overduePayments: readonly {
        kind: FinancePaymentKind
        amountMinor: string
        periods: readonly string[]
      }[]
      explanations: readonly string[]
    }[]
    paymentPeriods: readonly FinanceAuditJsonObject[] | undefined
  }
  utilityPlan: {
    explanation: string
    fieldSemantics: {
      rawCycleFairShareByMember: string
      adjustedTargetByMember: string
      planPayloadFairShareByMember: string
    }
    rawCycleFairShareByMember: readonly {
      memberId: string
      displayName: string
      amount: FinanceAuditMoney
    }[]
    adjustedTargetByMember: readonly {
      memberId: string
      displayName: string
      amount: FinanceAuditMoney
    }[]
    plan: FinanceAuditJsonObject | null
  }
  rentState: {
    explanation: string
    state: FinanceAuditJsonObject
  }
  dashboard: {
    snapshot: FinanceAuditJsonObject
  }
}

interface FinanceCommandServiceDependencies {
  householdId: string
  repository: FinanceRepository
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    | 'getHouseholdBillingSettings'
    | 'listHouseholdMembers'
    | 'listHouseholdMemberPresenceDays'
    | 'listHouseholdUtilityCategories'
  >
  exchangeRateProvider: ExchangeRateProvider
  logger?: FinanceCommandLogger
}

export interface FinanceCommandLogger {
  error: (payload: object, message: string) => void
}

// Those per-cycle loops ask for one cycle at a time, so a household with a year of
// history issued a query per cycle per table even though they all run concurrently.
// Requests that land in the same tick are collected and answered by a single batched
// read, which keeps a dashboard flat in the number of cycles rather than linear.
//
// Pure coalescing, no caching: `memoizeReads` above it owns the caching, including
// dropping it on writes.
function createBatchQueue<R>(
  loadMany: (keys: readonly string[]) => Promise<ReadonlyMap<string, readonly R[]>>
): (key: string) => Promise<readonly R[]> {
  let pending: {
    key: string
    resolve: (records: readonly R[]) => void
    reject: (error: unknown) => void
  }[] = []

  async function flush() {
    const batch = pending
    pending = []

    try {
      const grouped = await loadMany([...new Set(batch.map((entry) => entry.key))])
      for (const entry of batch) {
        entry.resolve(grouped.get(entry.key) ?? [])
      }
    } catch (error) {
      for (const entry of batch) {
        entry.reject(error)
      }
    }
  }

  return (key) =>
    new Promise((resolve, reject) => {
      if (pending.length === 0) {
        queueMicrotask(flush)
      }
      pending.push({ key, resolve, reject })
    })
}

function groupBy<R>(records: readonly R[], keyOf: (record: R) => string): ReadonlyMap<string, R[]> {
  const grouped = new Map<string, R[]>()
  for (const record of records) {
    const existing = grouped.get(keyOf(record))
    if (existing) {
      existing.push(record)
      continue
    }
    grouped.set(keyOf(record), [record])
  }

  return grouped
}

function batchPerCycleReads(
  repository: FinanceRepository,
  operationCache: OperationReadCache
): FinanceRepository {
  const loadBills = createBatchQueue(async (cycleIds) => {
    const groups = await repository.listUtilityBillsForCycles(cycleIds)
    return new Map(groups.map((group) => [group.cycleId, group.bills]))
  })
  const loadPaymentRecords = createBatchQueue(async (cycleIds) =>
    groupBy(await repository.listPaymentRecordsForCycles(cycleIds), (record) => record.cycleId)
  )
  const loadBillingPlans = createBatchQueue(async (cycleIds) =>
    groupBy(await repository.listUtilityBillingPlansForCycles(cycleIds), (plan) => plan.cycleId)
  )
  const loadVendorFacts = createBatchQueue(async (cycleIds) =>
    groupBy(
      await repository.listUtilityVendorPaymentFactsForCycles(cycleIds),
      (fact) => fact.cycleId
    )
  )

  const loadSnapshotLines = createBatchQueue(
    async (cycleIds) =>
      new Map(
        (await repository.listSettlementSnapshotsForCycles(cycleIds)).map((snapshot) => [
          snapshot.cycleId,
          [...snapshot.lines]
        ])
      )
  )

  // Rent rules are few and cover period ranges, so one read answers every period the
  // operation asks about.
  const overrides: Partial<FinanceRepository> = {
    listUtilityBillsForCycle: (cycleId) => loadBills(cycleId),
    listPaymentRecordsForCycle: (cycleId) => loadPaymentRecords(cycleId),
    listUtilityBillingPlansForCycle: (cycleId) => loadBillingPlans(cycleId),
    listUtilityVendorPaymentFactsForCycle: (cycleId) => loadVendorFacts(cycleId),
    getSettlementSnapshotLines: (cycleId) => loadSnapshotLines(cycleId),
    async getRentRuleForPeriod(period) {
      const entries = operationCache.entries()
      const key = 'finance:rentRuleRanges'
      const pending =
        (entries?.get(key) as Promise<readonly FinanceRentRuleRangeRecord[]> | undefined) ??
        repository.listRentRuleRanges()
      entries?.set(key, pending)
      const ranges = await pending.catch((error: unknown) => {
        if (entries?.get(key) === pending) entries.delete(key)
        throw error
      })

      // Same rule the database applies: the latest range that covers the period.
      const match = [...ranges]
        .sort((left, right) => right.effectiveFromPeriod.localeCompare(left.effectiveFromPeriod))
        .find(
          (range) =>
            range.effectiveFromPeriod.localeCompare(period) <= 0 &&
            (range.effectiveToPeriod === null || range.effectiveToPeriod.localeCompare(period) >= 0)
        )

      return match ? { amountMinor: match.amountMinor, currency: match.currency } : null
    }
  }

  return new Proxy(repository, {
    get(target, property, receiver) {
      const override = Reflect.get(overrides, property) as unknown
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== 'function' || typeof property !== 'string') {
        return value
      }

      return typeof override === 'function' ? override : value.bind(target)
    }
  })
}

// A single dashboard build fans out across three per-cycle loops that each need the
// same rent rules, bills, plans and payment records, and one Telegram button press
// can rebuild the dashboard several times over. Reading those rows once per operation
// instead of once per call site is the difference between a couple of hundred database
// round trips and a couple of dozen.
//
// Only `get*`/`list*` are treated as reads. Anything else is a mutation and drops the
// whole cache, so a read that follows a write inside the same operation still sees the
// new rows. Promises are cached (not values) so concurrent callers share one query.
const READ_METHOD_PATTERN = /^(get|list)/

interface OperationReadCache {
  entries(): Map<string, Promise<unknown>> | undefined
  reset(): void
  run<T>(operation: () => T): T
}

function memoizeReads<T extends object>(target: T, cache: OperationReadCache): T {
  const bound = new Map<PropertyKey, unknown>()

  return new Proxy(target, {
    get(source, property, receiver) {
      const value = Reflect.get(source, property, receiver)
      if (typeof value !== 'function' || typeof property !== 'string') {
        return value
      }

      const cached = bound.get(property)
      if (cached) {
        return cached
      }

      const isRead = READ_METHOD_PATTERN.test(property)
      const wrapped = (...args: unknown[]) => {
        const entries = cache.entries()
        if (!entries) return value.apply(source, args)
        if (!isRead) {
          // Conservative: any mutation invalidates every cached read, including ones
          // it cannot possibly affect. Cheap, and it cannot serve stale rows.
          entries.clear()
          return value.apply(source, args)
        }

        const key = `${property}(${stableCacheKey(args)})`
        const hit = entries.get(key)
        if (hit) {
          return hit
        }

        const pending = Promise.resolve(value.apply(source, args)).catch((error: unknown) => {
          // A rejected read must not be replayed to later callers.
          if (entries.get(key) === pending) entries.delete(key)
          throw error
        })
        entries.set(key, pending)
        return pending
      }

      bound.set(property, wrapped)
      return wrapped
    }
  })
}

function stableCacheKey(args: readonly unknown[]): string {
  return JSON.stringify(args, (_key, value) => (typeof value === 'bigint' ? `${value}n` : value))
}

function withOperationReadCache(dependencies: FinanceCommandServiceDependencies): {
  dependencies: FinanceCommandServiceDependencies
  cache: OperationReadCache
} {
  const storage = new AsyncLocalStorage<Map<string, Promise<unknown>>>()
  const cache: OperationReadCache = {
    entries: () => storage.getStore(),
    reset() {
      storage.getStore()?.clear()
    },
    run(operation) {
      return storage.run(new Map(), operation)
    }
  }

  return {
    dependencies: {
      ...dependencies,
      repository: memoizeReads(batchPerCycleReads(dependencies.repository, cache), cache),
      householdConfigurationRepository: memoizeReads(
        dependencies.householdConfigurationRepository,
        cache
      ),
      exchangeRateProvider: memoizeReads(dependencies.exchangeRateProvider, cache)
    },
    cache
  }
}

// Every public entry point starts a fresh operation, so the cache never outlives a
// single service call and cannot leak state between Telegram updates.
function withOperationBoundary<T extends object>(service: T, cache: OperationReadCache): T {
  const bound = new Map<PropertyKey, unknown>()

  return new Proxy(service, {
    get(source, property, receiver) {
      const value = Reflect.get(source, property, receiver)
      if (typeof value !== 'function') {
        return value
      }

      const cached = bound.get(property)
      if (cached) {
        return cached
      }

      const wrapped = (...args: unknown[]) => cache.run(() => value.apply(source, args))
      bound.set(property, wrapped)
      return wrapped
    }
  })
}

interface ResolvedMemberCycleParticipation {
  memberId: string
  daysPresent: number
}

function cycleDateRange(period: BillingPeriod): {
  start: Temporal.PlainDate
  endExclusive: Temporal.PlainDate
  daysInMonth: number
} {
  const start = Temporal.PlainDate.from({
    year: period.year,
    month: period.month,
    day: 1
  })

  return {
    start,
    endExclusive: start.add({ months: 1 }),
    daysInMonth: start.daysInMonth
  }
}

function resolveMemberCycleParticipation(input: {
  members: readonly HouseholdMemberRecord[]
  presenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  period: string
}): ReadonlyMap<string, ResolvedMemberCycleParticipation> {
  const period = BillingPeriod.fromString(input.period)
  const { daysInMonth } = cycleDateRange(period)
  const resolved = new Map<string, ResolvedMemberCycleParticipation>()
  const presenceByMemberId = new Map(
    input.presenceDays
      .filter((entry) => entry.period === input.period)
      .map((entry) => [entry.memberId, entry])
  )

  for (const member of input.members) {
    const defaultUtilityParticipationDays = member.status === 'active' ? daysInMonth : 0
    const override = presenceByMemberId.get(member.id)
    const daysPresent = Math.max(
      0,
      Math.min(override?.daysPresent ?? defaultUtilityParticipationDays, daysInMonth)
    )

    resolved.set(member.id, {
      memberId: member.id,
      daysPresent
    })
  }

  return resolved
}

interface ConvertedCycleMoney {
  originalAmount: Money
  settlementAmount: Money
  fxRateMicros: bigint | null
  fxEffectiveDate: string | null
}

// Shared settlement inputs; transfers are never persisted as purchase messages.
type SettlementReceivable = FinanceParsedPurchaseRecord & { sourceKind?: 'purchase' | 'transfer' }

/**
 * The bill a purchase went into when it was confirmed. Older rows and households
 * without settings at the time fall back to the same rule, read from today's settings.
 */
function assignedBillingPeriod(
  purchase: Pick<FinanceParsedPurchaseRecord, 'billingPeriod' | 'recordedAt'>,
  settings: { timezone: string; utilitiesReminderDay: number }
): string {
  return (
    purchase.billingPeriod ??
    purchaseBillingPeriod({
      recordedAt: purchase.recordedAt,
      timezone: settings.timezone,
      closeDay: settings.utilitiesReminderDay
    }).toString()
  )
}

interface PurchaseHistoryState {
  purchase: SettlementReceivable
  converted: ConvertedCycleMoney
  shareByMemberId: ReadonlyMap<string, Money>
  outstandingByMemberId: ReadonlyMap<string, Money>
  outstandingTotal: Money
  hasRecordedAllocations: boolean
  resolvedAt: string | null
}

interface CycleBaseMemberLine {
  memberId: string
  rentShare: Money
  utilityShare: Money
  purchaseOffset: Money
  rentPaid: Money
  utilityPaid: Money
}

interface MutableOverdueSummary {
  rent: { amountMinor: bigint; periods: string[] }
  utilities: { amountMinor: bigint; periods: string[] }
}

interface UtilityPlanPaymentMemberSummary {
  baseDue: Money
  paid: Money
  remaining: Money
  isSettled: boolean
}

const PAYMENT_SETTLEMENT_TOLERANCE_MINOR = 200n

function effectiveRemainingMinor(expectedMinor: bigint, paidMinor: bigint): bigint {
  const shortfallMinor = expectedMinor - paidMinor

  if (shortfallMinor <= PAYMENT_SETTLEMENT_TOLERANCE_MINOR) {
    return 0n
  }

  return shortfallMinor
}

function roundSuggestedPaymentMinor(kind: FinancePaymentKind, amountMinor: bigint): bigint {
  if (kind !== 'rent') {
    return amountMinor
  }

  if (amountMinor <= 0n) {
    return 0n
  }

  const wholeMinor = amountMinor / 100n
  const remainderMinor = amountMinor % 100n

  return (remainderMinor >= 50n ? wholeMinor + 1n : wholeMinor) * 100n
}

function resolvedPaymentBalanceAdjustmentPolicy(
  settings: HouseholdBillingSettingsRecord
): 'utilities' | 'rent' | 'separate' {
  return settings.paymentBalanceAdjustmentPolicy ?? 'utilities'
}

function clampNonNegativeMinor(amountMinor: bigint): bigint {
  return amountMinor > 0n ? amountMinor : 0n
}

function adjustedPaymentBaseMinor(input: {
  kind: FinancePaymentKind
  baseMinor: bigint
  purchaseOffsetMinor: bigint
  settings: HouseholdBillingSettingsRecord
}): bigint {
  const policy = resolvedPaymentBalanceAdjustmentPolicy(input.settings)
  const adjustedMinor =
    policy === input.kind ? input.baseMinor + input.purchaseOffsetMinor : input.baseMinor

  return clampNonNegativeMinor(adjustedMinor)
}

function actionablePaymentDueMinor(input: {
  kind: FinancePaymentKind
  baseMinor: bigint
  purchaseOffsetMinor: bigint
  settings: HouseholdBillingSettingsRecord
}): bigint {
  return roundSuggestedPaymentMinor(input.kind, adjustedPaymentBaseMinor(input))
}

function serializeMoney(amount: Money): FinanceAuditMoney {
  return {
    amountMinor: amount.amountMinor.toString(),
    amountMajor: amount.toMajorString(),
    currency: amount.currency,
    display:
      amount.currency === 'USD' ? `$${amount.toMajorString()}` : `${amount.toMajorString()} ₾`
  }
}

function serializeOptionalMoney(amount: Money | null): FinanceAuditMoney | null {
  return amount ? serializeMoney(amount) : null
}

function serializeBigInt(value: bigint | null): string | null {
  return value === null ? null : value.toString()
}

function serializeDashboardUtilityBillingPlan(
  plan: FinanceDashboardUtilityBillingPlan | null
): FinanceAuditJsonObject | null {
  if (!plan) {
    return null
  }

  return {
    version: plan.version,
    status: plan.status,
    dueDate: plan.dueDate,
    updatedFromVersion: plan.updatedFromVersion,
    reason: plan.reason,
    categories: plan.categories.map((category) => ({
      utilityBillId: category.utilityBillId,
      billName: category.billName,
      billTotal: serializeMoney(category.billTotal),
      assignedAmount: serializeMoney(category.assignedAmount),
      assignedMemberId: category.assignedMemberId,
      assignedDisplayName: category.assignedDisplayName,
      paidAmount: serializeMoney(category.paidAmount),
      isFullAssignment: category.isFullAssignment,
      splitGroupId: category.splitGroupId
    })),
    memberSummaries: plan.memberSummaries.map((summary) => ({
      memberId: summary.memberId,
      displayName: summary.displayName,
      fairShare: serializeMoney(summary.fairShare),
      vendorPaid: serializeMoney(summary.vendorPaid),
      assignedThisCycle: serializeMoney(summary.assignedThisCycle),
      projectedDeltaAfterPlan: serializeMoney(summary.projectedDeltaAfterPlan),
      rounding: serializeMoney(summary.rounding ?? Money.zero(summary.fairShare.currency))
    }))
  }
}

function auditWarning(input: {
  code: string
  severity: 'info' | 'warning'
  section: string
  message: string
}): FinanceBillingAuditExport['warnings'][number] {
  return input
}

function serializeDashboardRentBillingState(
  state: FinanceDashboardRentBillingState
): FinanceAuditJsonObject {
  return {
    dueDate: state.dueDate,
    paymentDestinations: state.paymentDestinations,
    memberSummaries: state.memberSummaries.map((summary) => ({
      memberId: summary.memberId,
      displayName: summary.displayName,
      due: serializeMoney(summary.due),
      paid: serializeMoney(summary.paid),
      remaining: serializeMoney(summary.remaining)
    }))
  }
}

function serializeDashboardPaymentPeriods(
  paymentPeriods: FinanceDashboard['paymentPeriods']
): readonly FinanceAuditJsonObject[] | undefined {
  return paymentPeriods?.map((period) => ({
    period: period.period,
    utilityTotal: serializeMoney(period.utilityTotal),
    hasOverdueBalance: period.hasOverdueBalance,
    isCurrentPeriod: period.isCurrentPeriod,
    kinds: period.kinds.map((kind) => ({
      kind: kind.kind,
      totalDue: serializeMoney(kind.totalDue),
      totalPaid: serializeMoney(kind.totalPaid),
      totalRemaining: serializeMoney(kind.totalRemaining),
      unresolvedMembers: kind.unresolvedMembers.map((member) => ({
        memberId: member.memberId,
        displayName: member.displayName,
        suggestedAmount: serializeMoney(member.suggestedAmount),
        baseDue: serializeMoney(member.baseDue),
        paid: serializeMoney(member.paid),
        remaining: serializeMoney(member.remaining),
        effectivelySettled: member.effectivelySettled
      }))
    }))
  }))
}

function serializeDashboard(dashboard: FinanceDashboard): FinanceAuditJsonObject {
  return {
    period: dashboard.period,
    currency: dashboard.currency,
    timezone: dashboard.timezone,
    rentWarningDay: dashboard.rentWarningDay,
    rentDueDay: dashboard.rentDueDay,
    utilitiesReminderDay: dashboard.utilitiesReminderDay,
    utilitiesDueDay: dashboard.utilitiesDueDay,
    paymentBalanceAdjustmentPolicy: dashboard.paymentBalanceAdjustmentPolicy,
    rentPaymentDestinations: dashboard.rentPaymentDestinations,
    totalDue: serializeMoney(dashboard.totalDue),
    totalPaid: serializeMoney(dashboard.totalPaid),
    totalRemaining: serializeMoney(dashboard.totalRemaining),
    billingStage: dashboard.billingStage,
    rentSourceAmount: serializeMoney(dashboard.rentSourceAmount),
    rentDisplayAmount: serializeMoney(dashboard.rentDisplayAmount),
    rentFxRateMicros: serializeBigInt(dashboard.rentFxRateMicros),
    rentFxEffectiveDate: dashboard.rentFxEffectiveDate,
    utilityBillingPlan: serializeDashboardUtilityBillingPlan(dashboard.utilityBillingPlan),
    rentBillingState: serializeDashboardRentBillingState(dashboard.rentBillingState),
    members: dashboard.members.map((member) => ({
      memberId: member.memberId,
      displayName: member.displayName,
      status: member.status,
      daysPresent: member.daysPresent,
      predictedUtilityShare: serializeOptionalMoney(member.predictedUtilityShare ?? null),
      rentShare: serializeMoney(member.rentShare),
      utilityShare: serializeMoney(member.utilityShare),
      purchaseOffset: serializeMoney(member.purchaseOffset),
      netDue: serializeMoney(member.netDue),
      paid: serializeMoney(member.paid),
      remaining: serializeMoney(member.remaining),
      overduePayments: member.overduePayments.map((payment) => ({
        kind: payment.kind,
        amountMinor: payment.amountMinor.toString(),
        periods: payment.periods
      })),
      explanations: member.explanations
    })),
    paymentPeriods: serializeDashboardPaymentPeriods(dashboard.paymentPeriods),
    ledger: dashboard.ledger.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      memberId: entry.memberId,
      amount: serializeMoney(entry.amount),
      currency: entry.currency,
      displayAmount: serializeMoney(entry.displayAmount),
      displayCurrency: entry.displayCurrency,
      fxRateMicros: serializeBigInt(entry.fxRateMicros),
      fxEffectiveDate: entry.fxEffectiveDate,
      actorDisplayName: entry.actorDisplayName,
      occurredAt: entry.occurredAt,
      paymentKind: entry.paymentKind,
      purchaseSplitMode: entry.purchaseSplitMode,
      purchaseParticipants: entry.purchaseParticipants?.map((participant) => ({
        memberId: participant.memberId,
        included: participant.included,
        shareAmount: serializeOptionalMoney(participant.shareAmount)
      })),
      payerMemberId: entry.payerMemberId,
      originPeriod: entry.originPeriod,
      billingPeriod: entry.billingPeriod,
      billingPeriodOverridden: entry.billingPeriodOverridden,
      resolutionStatus: entry.resolutionStatus,
      resolvedAt: entry.resolvedAt,
      outstandingByMember: entry.outstandingByMember?.map((item) => ({
        memberId: item.memberId,
        amount: serializeMoney(item.amount)
      }))
    }))
  }
}

/** The rounding a saved plan asked for, by member. */
function priorRoundingOf(
  plan: { payload: FinanceUtilityBillingPlanPayload } | null
): ReadonlyMap<string, bigint> {
  return new Map(
    (plan?.payload.memberSummaries ?? []).map(
      (summary) => [summary.memberId, BigInt(summary.roundingMinor ?? '0')] as const
    )
  )
}

function utilityPlanPayloadChanged(
  left: UtilityBillingPlanComputed,
  right: UtilityBillingPlanComputed
): boolean {
  const leftPayload = serializeUtilityBillingPlanPayload(left)
  const rightPayload = serializeUtilityBillingPlanPayload(right)

  // Ignore paidAmountMinor in categories when comparing to avoid creating new versions
  // just because a planned payment was recorded. Assignments and fair shares are what matter.
  const stripPaidAmount = (payload: FinanceUtilityBillingPlanPayload) => ({
    ...payload,
    categories: payload.categories.map(({ paidAmountMinor: _paidAmountMinor, ...rest }) => rest)
  })

  return (
    JSON.stringify(stripPaidAmount(leftPayload)) !==
      JSON.stringify(stripPaidAmount(rightPayload)) ||
    left.status !== right.status ||
    left.maxCategoriesPerMemberApplied !== right.maxCategoriesPerMemberApplied
  )
}

function utilityPlanInputsChangedAfterPlan(input: {
  activePlan: Awaited<ReturnType<FinanceRepository['listUtilityBillingPlansForCycle']>>[number]
  preferredUtilityPayerMemberId: string | null
  convertedUtilityBills: readonly {
    bill: Awaited<ReturnType<FinanceRepository['listUtilityBillsForCycle']>>[number]
    converted: ConvertedCycleMoney
  }[]
  purchaseIds?: readonly string[]
}): {
  utilityBillsChanged: boolean
  purchasesChanged: boolean
  preferredUtilityPayerChanged: boolean
  anyChanged: boolean
} {
  const plannedUtilityBillIds = new Set(
    input.activePlan.payload.categories.map((category) => category.utilityBillId)
  )
  const utilityBillsChanged = input.convertedUtilityBills.some(
    ({ bill, converted }) =>
      converted.settlementAmount.amountMinor > 0n && !plannedUtilityBillIds.has(bill.id)
  )
  const currentPurchaseIds = new Set(input.purchaseIds ?? [])
  const plannedPurchaseIds = new Set(input.activePlan.payload.purchaseIds ?? [])
  const purchasesChanged =
    currentPurchaseIds.size !== plannedPurchaseIds.size ||
    [...currentPurchaseIds].some((purchaseId) => !plannedPurchaseIds.has(purchaseId))
  const preferredUtilityPayerChanged =
    (input.activePlan.payload.preferredUtilityPayerMemberId ?? null) !==
    (input.preferredUtilityPayerMemberId ?? null)

  return {
    utilityBillsChanged,
    purchasesChanged,
    preferredUtilityPayerChanged,
    anyChanged: utilityBillsChanged || purchasesChanged || preferredUtilityPayerChanged
  }
}

function utilityMatchedPlanPaidMinor(input: {
  plan: {
    id: string
    version: number
  }
  vendorFacts: readonly {
    planId?: string | null
    utilityBillId: string | null
    payerMemberId: string
    plannedForMemberId: string | null
    planVersion: number | null
    matchedPlan: boolean
    amountMinor: bigint
  }[]
  utilityBillId: string
  payerMemberId: string
}): bigint {
  return input.vendorFacts
    .filter(
      (fact) =>
        fact.matchedPlan &&
        (fact.planId ? fact.planId === input.plan.id : fact.planVersion === input.plan.version) &&
        fact.utilityBillId === input.utilityBillId &&
        fact.payerMemberId === input.payerMemberId &&
        fact.plannedForMemberId === input.payerMemberId
    )
    .reduce((sum, fact) => sum + fact.amountMinor, 0n)
}

function utilityFactMatchesPlan(
  fact: {
    planId?: string | null
    planVersion: number | null
    matchedPlan: boolean
  },
  plan: {
    id: string
    version: number
  }
): boolean {
  if (!fact.matchedPlan) {
    return false
  }

  return fact.planId ? fact.planId === plan.id : fact.planVersion === plan.version
}

// True once every plan category is fully covered by on-plan vendor facts,
// i.e. the last member paid their assigned share. Empty plans never count.
function utilityPlanFullyCovered(input: {
  plan: FinanceDashboardUtilityBillingPlan
  vendorFacts: readonly FinanceUtilityVendorPaymentFactRecord[]
}): boolean {
  if (input.plan.categories.length === 0) {
    return false
  }

  return input.plan.categories.every((category) => {
    if (category.assignedAmount.amountMinor <= 0n) {
      return true
    }

    if (category.paidAmount.amountMinor >= category.billTotal.amountMinor) return true
    const coveredMinor = input.vendorFacts
      .filter(
        (fact) =>
          fact.utilityBillId === category.utilityBillId ||
          (!fact.utilityBillId &&
            fact.billName.trim().toLowerCase() === category.billName.trim().toLowerCase())
      )
      .reduce((sum, fact) => sum + fact.amountMinor, 0n)
    if (coveredMinor >= category.billTotal.amountMinor) return true
    const paidMinor = utilityMatchedPlanPaidMinor({
      plan: input.plan,
      vendorFacts: input.vendorFacts,
      utilityBillId: category.utilityBillId,
      payerMemberId: category.assignedMemberId
    })

    return paidMinor >= category.assignedAmount.amountMinor
  })
}

function currentUtilityBillingPlanRecord(
  plans: readonly Awaited<
    ReturnType<FinanceRepository['listUtilityBillingPlansForCycle']>
  >[number][]
): Awaited<ReturnType<FinanceRepository['listUtilityBillingPlansForCycle']>>[number] | null {
  return (
    [...plans].reverse().find((plan) => plan.status === 'active' || plan.status === 'settled') ??
    null
  )
}

function utilityPlanHasPaymentTargets(computed: UtilityBillingPlanComputed): boolean {
  return (
    computed.categories.length > 0 ||
    computed.memberSummaries.some(
      (summary) =>
        summary.assignedThisCycle.amountMinor > 0n ||
        summary.fairShare.amountMinor > 0n ||
        summary.vendorPaid.amountMinor > 0n
    )
  )
}

function utilityPlanPaymentSummariesByMemberId(input: {
  plan: Awaited<ReturnType<FinanceRepository['listUtilityBillingPlansForCycle']>>[number]
  vendorFacts: readonly Awaited<
    ReturnType<FinanceRepository['listUtilityVendorPaymentFactsForCycle']>
  >[number][]
}): ReadonlyMap<string, UtilityPlanPaymentMemberSummary> | null {
  const computed = materializeUtilityBillingPlanRecord(input.plan)
  if (!utilityPlanHasPaymentTargets(computed)) {
    return null
  }

  const matchedPaidByMemberId = input.vendorFacts
    .filter((fact) => utilityFactMatchesPlan(fact, input.plan))
    .reduce((totals, fact) => {
      totals.set(fact.payerMemberId, (totals.get(fact.payerMemberId) ?? 0n) + fact.amountMinor)
      return totals
    }, new Map<string, bigint>())

  return new Map(
    computed.memberSummaries.map((summary) => {
      const baseDueMinor = summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor
      const matchedPaidMinor =
        summary.vendorPaid.amountMinor + (matchedPaidByMemberId.get(summary.memberId) ?? 0n)
      const paidMinor =
        input.plan.status === 'settled'
          ? matchedPaidMinor > baseDueMinor
            ? matchedPaidMinor
            : baseDueMinor
          : matchedPaidMinor
      const remainingMinor =
        input.plan.status === 'settled'
          ? 0n
          : baseDueMinor > matchedPaidMinor
            ? baseDueMinor - matchedPaidMinor
            : 0n

      return [
        summary.memberId,
        {
          baseDue: Money.fromMinor(baseDueMinor, input.plan.currency),
          paid: Money.fromMinor(paidMinor, input.plan.currency),
          remaining: Money.fromMinor(remainingMinor, input.plan.currency),
          isSettled: input.plan.status === 'settled'
        }
      ] as const
    })
  )
}

/**
 * Provider payments that no payment record covers, by payer. A payment record carries
 * the provider payments it was made of; any other provider payment is money on top.
 */
function unlinkedProviderPaidByMemberId(
  vendorFacts: readonly FinanceUtilityVendorPaymentFactRecord[]
): Map<string, bigint> {
  const paid = new Map<string, bigint>()
  for (const fact of vendorFacts) {
    if (fact.paymentRecordId) continue
    paid.set(fact.payerMemberId, (paid.get(fact.payerMemberId) ?? 0n) + fact.amountMinor)
  }
  return paid
}

function utilityPlanRemainingAfterRecordedPayments(input: {
  plannedSummary: UtilityPlanPaymentMemberSummary
  recordedPaid: Money
  /** Provider payments outside any payment record: paid on top of `recordedPaid`. */
  unlinkedProviderPaidMinor: bigint
}): UtilityPlanPaymentMemberSummary {
  if (input.plannedSummary.isSettled) {
    return input.plannedSummary
  }

  // Payment records and the provider payments outside them are separate money; the
  // plan's own count of provider payments may already hold all of it.
  const recordedPaidMinor = input.recordedPaid.amountMinor + input.unlinkedProviderPaidMinor
  const effectivePaidMinor =
    recordedPaidMinor > input.plannedSummary.paid.amountMinor
      ? recordedPaidMinor
      : input.plannedSummary.paid.amountMinor
  const remainingMinor =
    input.plannedSummary.baseDue.amountMinor > effectivePaidMinor
      ? input.plannedSummary.baseDue.amountMinor - effectivePaidMinor
      : 0n

  return {
    ...input.plannedSummary,
    paid: Money.fromMinor(effectivePaidMinor, input.plannedSummary.paid.currency),
    remaining: Money.fromMinor(remainingMinor, input.plannedSummary.remaining.currency)
  }
}

async function ensureUtilityBillingPlan(input: {
  dependencies: FinanceCommandServiceDependencies
  cycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  settings: HouseholdBillingSettingsRecord
  settlementLines: readonly {
    memberId: string
    utilityShare: Money
    purchaseOffset: Money
  }[]
  skipRebalance?: boolean
  /**
   * Redraw the plan even though a payment has frozen it, treating what has been
   * paid as coverage so those bills are not handed to somebody else. For when
   * the inputs moved after publication — a purchase edited or deleted — and the
   * standing instruction no longer matches what members actually owe.
   */
  forceRecompute?: boolean
  /** Draw the plan but persist nothing, so a redraw can be shown before it is applied. */
  dryRun?: boolean
  readOnly?: boolean
  convertedUtilityBills: readonly {
    bill: Awaited<ReturnType<FinanceRepository['listUtilityBillsForCycle']>>[number]
    converted: ConvertedCycleMoney
  }[]
  purchaseIds?: readonly string[]
}): Promise<{
  record: Awaited<ReturnType<FinanceRepository['saveUtilityBillingPlan']>> | null
  computed: UtilityBillingPlanComputed | null
}> {
  const adjustmentPolicy = resolvedPaymentBalanceAdjustmentPolicy(input.settings)
  const [existingPlans, vendorFacts] = await Promise.all([
    input.dependencies.repository.listUtilityBillingPlansForCycle(input.cycle.id),
    input.dependencies.repository.listUtilityVendorPaymentFactsForCycle(input.cycle.id)
  ])

  const activePlan =
    [...existingPlans]
      .reverse()
      .find((plan) => plan.status === 'active' || plan.status === 'settled') ?? null
  if (input.readOnly && !activePlan) {
    return {
      record: null,
      computed: null
    }
  }
  const inputChangeStatus = activePlan
    ? utilityPlanInputsChangedAfterPlan({
        activePlan,
        preferredUtilityPayerMemberId: input.settings.preferredUtilityPayerMemberId,
        convertedUtilityBills: input.convertedUtilityBills,
        ...(input.purchaseIds === undefined ? {} : { purchaseIds: input.purchaseIds })
      })
    : {
        anyChanged: false,
        utilityBillsChanged: false,
        purchasesChanged: false,
        preferredUtilityPayerChanged: false
      }

  const validMatchedFacts = activePlan
    ? vendorFacts.filter((fact) => utilityFactMatchesPlan(fact, activePlan))
    : []
  const activePlanHasCategories = (activePlan?.payload.categories.length ?? 0) > 0
  const isLocked =
    activePlan &&
    (vendorFacts.some((fact) => fact.amountMinor > 0n) ||
      (activePlan.status === 'settled' && activePlanHasCategories))

  // Existing contributions keep issued assignments frozen across plan versions.
  // New off-plan facts and bills still trigger the explicit coverage rebalancing below.
  //
  // A fact belongs to the plan it was recorded against, so once that plan is
  // superseded its facts stop matching the current one. A forced redraw creates
  // exactly that state while payments exist, and counting such a fact as neither
  // matched nor off-plan would drop it from coverage — handing a bill somebody
  // already settled to a housemate on the next recompute.
  const offPlanFacts = vendorFacts.filter(
    (fact) =>
      !fact.matchedPlan || (activePlan !== null && !utilityFactMatchesPlan(fact, activePlan))
  )
  const hadOffPlanFact = offPlanFacts.length > 0
  const hasPendingOffPlanFact =
    !activePlan ||
    offPlanFacts.some((fact) => {
      if (fact.planVersion !== null && fact.planVersion !== undefined) {
        return fact.planVersion >= activePlan.version
      }

      return Temporal.Instant.compare(fact.createdAt, activePlan.createdAt) >= 0
    })

  // Decide whether to recompute the plan assignments.
  // We MUST recompute if:
  // - There is no active plan yet.
  // - Someone paid "off-plan" before the plan froze.
  // New positive bills reopen the payment queue even after earlier bills were paid.
  // Purchase/configuration changes still leave a paid plan frozen until explicit redraw.
  const shouldRecompute =
    (!input.readOnly || input.dryRun === true) &&
    (input.forceRecompute === true ||
      !activePlan ||
      inputChangeStatus.utilityBillsChanged ||
      (!input.skipRebalance && hasPendingOffPlanFact) ||
      (!isLocked && inputChangeStatus.anyChanged))

  // Orphan matched facts are ignored unless they reference the selected current plan.
  // A forced redraw is the exception: every payment already made has to count as
  // coverage, or a bill somebody has settled would be reassigned to a housemate.
  // A bill that has been paid is paid whether or not a plan still stands over it.
  // Deleting any payment invalidates the plan for the cycle, and while none was
  // active these lists came out empty — so the next draw read somebody else's
  // settled bill as open and handed it back into the pot.
  //
  // Deleted plan *rows* stay excluded, which is the case a5b9d44 guarded: facts
  // orphaned that way have no plan left to be read against, and a fresh plan
  // should be drawn over the full bills rather than born settled from history
  // nobody can see. A superseded plan is still there to be read.
  const everyFactCounts =
    shouldRecompute &&
    (input.forceRecompute === true ||
      inputChangeStatus.utilityBillsChanged ||
      (activePlan !== null && hasPendingOffPlanFact) ||
      (!activePlan && existingPlans.length > 0))
  const vendorPaymentsForCompute = everyFactCounts ? vendorFacts : offPlanFacts
  const billCoveragePaymentsForCompute = everyFactCounts ? vendorFacts : offPlanFacts

  let computed = shouldRecompute
    ? (() => {
        return computeUtilityBillingPlan({
          currency: input.cycle.currency,
          members: input.settlementLines.map((line) => ({
            memberId: line.memberId,
            displayName:
              input.members.find((member) => member.id === line.memberId)?.displayName ??
              line.memberId,
            fairShare: Money.fromMinor(
              adjustedPaymentBaseMinor({
                kind: 'utilities',
                baseMinor: line.utilityShare.amountMinor,
                purchaseOffsetMinor: line.purchaseOffset.amountMinor,
                settings: input.settings
              }),
              input.cycle.currency
            )
          })),
          bills: input.convertedUtilityBills.map(({ bill, converted }) => ({
            utilityBillId: bill.id,
            billName: bill.billName,
            amount: converted.settlementAmount
          })),
          vendorPayments: vendorPaymentsForCompute.map((fact) => ({
            utilityBillId: fact.utilityBillId,
            billName: fact.billName,
            payerMemberId: fact.payerMemberId,
            amount: Money.fromMinor(fact.amountMinor, fact.currency)
          })),
          billCoveragePayments: billCoveragePaymentsForCompute.map((fact) => ({
            utilityBillId: fact.utilityBillId,
            billName: fact.billName,
            payerMemberId: fact.payerMemberId,
            amount: Money.fromMinor(fact.amountMinor, fact.currency)
          })),
          strategy: adjustmentPolicy === 'rent' ? 'whole_bills_first' : 'same_cycle',
          preferredUtilityPayerMemberId: input.settings.preferredUtilityPayerMemberId,
          purchaseIds: input.purchaseIds ?? [],
          // Lari are paid whole. Only the utilities policy settles the difference
          // with the month, so the others keep exact parts.
          wholeUnits: adjustmentPolicy === 'utilities' && input.cycle.currency === 'GEL',
          priorRounding: priorRoundingOf(existingPlans.at(-1) ?? null)
        })
      })()
    : activePlan
      ? materializeUtilityBillingPlanRecord(activePlan)
      : null

  if (!computed) {
    return {
      record: null,
      computed: null
    }
  }

  const progressFacts = [...offPlanFacts, ...validMatchedFacts]
  const plannedPaidByMemberId = (everyFactCounts ? [] : validMatchedFacts).reduce(
    (totals, fact) => {
      totals.set(fact.payerMemberId, (totals.get(fact.payerMemberId) ?? 0n) + fact.amountMinor)
      return totals
    },
    new Map<string, bigint>()
  )

  // Overlay immutable plan assignments with payment progress from facts that belong to this plan.
  computed = {
    ...computed,
    categories: computed.categories.map((category) => {
      const totalPaidMinor = progressFacts
        .filter((fact) => {
          if (fact.utilityBillId) {
            return fact.utilityBillId === category.utilityBillId
          }
          return fact.billName.trim().toLowerCase() === category.billName.trim().toLowerCase()
        })
        .reduce((sum, fact) => sum + fact.amountMinor, 0n)

      return {
        ...category,
        paidAmount: Money.fromMinor(totalPaidMinor, category.paidAmount.currency),
        remainingAmount: Money.fromMinor(
          totalPaidMinor >= category.billTotal.amountMinor
            ? 0n
            : (() => {
                const currentPaid = everyFactCounts
                  ? 0n
                  : validMatchedFacts
                      .filter(
                        (fact) =>
                          fact.utilityBillId === category.utilityBillId &&
                          fact.payerMemberId === category.assignedMemberId
                      )
                      .reduce((sum, fact) => sum + fact.amountMinor, 0n)
                return category.remainingAmount.amountMinor > currentPaid
                  ? category.remainingAmount.amountMinor - currentPaid
                  : 0n
              })(),
          category.assignedAmount.currency
        )
      }
    }),
    memberSummaries: computed.memberSummaries.map((summary) => {
      const plannedPaidMinor = plannedPaidByMemberId.get(summary.memberId) ?? 0n
      const remainingAssignedMinor =
        summary.assignedThisCycle.amountMinor > plannedPaidMinor
          ? summary.assignedThisCycle.amountMinor - plannedPaidMinor
          : 0n

      return {
        ...summary,
        vendorPaid: Money.fromMinor(
          summary.vendorPaid.amountMinor + plannedPaidMinor,
          summary.vendorPaid.currency
        ),
        assignedThisCycle: Money.fromMinor(
          remainingAssignedMinor,
          summary.assignedThisCycle.currency
        )
      }
    })
  }

  if (computed.categories.length === 0 && input.convertedUtilityBills.length === 0) {
    return {
      record: null,
      computed: null
    }
  }

  // A preview stops here: the caller wants to show what a redraw would do, and
  // seeing it must not be the thing that changes it.
  if (input.dryRun || input.readOnly) {
    return {
      record: activePlan,
      computed
    }
  }

  if (activePlan && isLocked && !shouldRecompute) {
    return {
      record: activePlan,
      computed
    }
  }

  if (activePlan) {
    const materialized = materializeUtilityBillingPlanRecord(activePlan)
    if (!utilityPlanPayloadChanged(materialized, computed)) {
      return {
        record: activePlan,
        computed
      }
    }
  }

  // Another concurrent request may have already materialized the exact same plan
  // after we loaded `activePlan`. Reuse that latest plan instead of minting a
  // duplicate version with identical assignments.
  const latestPlans = await input.dependencies.repository.listUtilityBillingPlansForCycle(
    input.cycle.id
  )
  const latestActivePlan =
    [...latestPlans]
      .reverse()
      .find((plan) => plan.status === 'active' || plan.status === 'settled') ?? null

  if (latestActivePlan) {
    const latestMaterialized = materializeUtilityBillingPlanRecord(latestActivePlan)
    if (!utilityPlanPayloadChanged(latestMaterialized, computed)) {
      return {
        record: latestActivePlan,
        computed
      }
    }
  }

  const dueDate = billingPeriodLockDate(
    BillingPeriod.fromString(input.cycle.period),
    input.settings.utilitiesDueDay
  ).toString()
  const planToSupersede = latestActivePlan ?? activePlan
  const record = await input.dependencies.repository.replaceCurrentUtilityBillingPlan({
    cycleId: input.cycle.id,
    status: computed.status,
    dueDate,
    currency: input.cycle.currency,
    maxCategoriesPerMemberApplied: computed.maxCategoriesPerMemberApplied,
    previousPlanId: planToSupersede?.id ?? null,
    previousPlanReplacementStatus: planToSupersede
      ? hadOffPlanFact
        ? 'diverged'
        : 'superseded'
      : null,
    reason: input.forceRecompute
      ? 'manual_refresh'
      : planToSupersede && vendorFacts.some((fact) => !fact.matchedPlan)
        ? 'rebalanced_after_off_plan_change'
        : planToSupersede
          ? 'rebalanced_after_cycle_change'
          : null,
    payload: serializeUtilityBillingPlanPayload(computed)
  })

  if (utilityPlanPayloadChanged(materializeUtilityBillingPlanRecord(record), computed))
    throw new FinanceDashboardRetryError('Utility plan changed while building the dashboard')
  return { record, computed }
}

function buildDashboardUtilityBillingPlan(input: {
  planRecord: Awaited<ReturnType<FinanceRepository['saveUtilityBillingPlan']>>
  computed: UtilityBillingPlanComputed
  memberNameById: ReadonlyMap<string, string>
  priorVersionByPlanId: ReadonlyMap<string, number>
  vendorFacts: readonly FinanceUtilityVendorPaymentFactRecord[]
  utilityCategories: readonly HouseholdUtilityCategoryRecord[]
  /** The part of a payment given to the others, by payment. */
  giftByFactId: ReadonlyMap<string, bigint>
}): FinanceDashboardUtilityBillingPlan {
  // Bills are named after their category, so the name is the join key.
  const detailsByName = new Map(
    input.utilityCategories.map((category) => [
      category.name.trim().toLowerCase(),
      {
        providerName: category.providerName ?? null,
        customerNumber: category.customerNumber ?? null,
        paymentLink: category.paymentLink ?? null,
        note: category.note ?? null
      }
    ])
  )
  return {
    id: input.planRecord.id,
    version: input.planRecord.version,
    status: input.planRecord.status,
    dueDate: input.planRecord.dueDate,
    updatedFromVersion: input.planRecord.updatedFromPlanId
      ? (input.priorVersionByPlanId.get(input.planRecord.updatedFromPlanId) ?? null)
      : null,
    reason: input.planRecord.reason,
    categories: input.computed.categories.map((category) => ({
      utilityBillId: category.utilityBillId,
      billName: category.billName,
      billTotal: category.billTotal,
      assignedAmount: category.assignedAmount,
      remainingAmount: category.remainingAmount,
      assignedMemberId: category.assignedMemberId,
      assignedDisplayName:
        input.memberNameById.get(category.assignedMemberId) ?? category.assignedMemberId,
      paidAmount: category.paidAmount,
      isFullAssignment: category.isFullAssignment,
      splitGroupId: category.splitGroupId,
      paymentDetails: detailsByName.get(category.billName.trim().toLowerCase()) ?? null
    })),
    memberSummaries: input.computed.memberSummaries.map((summary) => {
      return {
        memberId: summary.memberId,
        displayName: input.memberNameById.get(summary.memberId) ?? summary.memberId,
        fairShare: summary.fairShare,
        vendorPaid: summary.vendorPaid,
        assignedThisCycle: summary.assignedThisCycle,
        projectedDeltaAfterPlan: summary.projectedDeltaAfterPlan,
        rounding: summary.rounding
      }
    }),
    // Surfaced so a wrong "paid" mark can be found and undone; nothing else
    // could remove these facts before.
    vendorPayments: input.vendorFacts.map((fact) => ({
      id: fact.id,
      utilityBillId: fact.utilityBillId,
      billName: fact.billName,
      payerMemberId: fact.payerMemberId,
      payerDisplayName: input.memberNameById.get(fact.payerMemberId) ?? fact.payerMemberId,
      amount: Money.fromMinor(fact.amountMinor, fact.currency),
      gift: Money.fromMinor(input.giftByFactId.get(fact.id) ?? 0n, fact.currency),
      recordedByMemberId: fact.recordedByMemberId,
      fromPaymentRecord: Boolean(fact.paymentRecordId),
      matchedPlan: fact.matchedPlan,
      recordedAt: fact.recordedAt
    })),
    accountedPurchaseIds: input.planRecord.payload.purchaseIds ?? []
  }
}

function purchaseShareForMember(input: {
  entry: FinanceDashboardLedgerEntry
  memberId: string
}): Money | null {
  if (input.entry.kind !== 'purchase') {
    return null
  }

  const participants = (input.entry.purchaseParticipants ?? []).filter(
    (participant) => participant.included
  )
  const participantIndex = participants.findIndex(
    (participant) => participant.memberId === input.memberId
  )
  if (participantIndex === -1) {
    return null
  }

  const participant = participants[participantIndex]
  if (participant?.displayShareAmount) {
    return participant.displayShareAmount
  }

  return (
    splitEvenlyByMember(
      input.entry.displayAmount,
      participants.map((participant) => participant.memberId)
    ).get(input.memberId) ?? null
  )
}

function purchaseDriverForMember(input: {
  entry: FinanceDashboardLedgerEntry
  memberId: string
  period: string
  currency: CurrencyCode
}): {
  purchaseId: string
  title: string
  amount: Money
  direction: 'credit' | 'debit'
  payerMemberId: string | null
  occurredAt: string | null
  originPeriod: string | null
} | null {
  if (input.entry.kind !== 'purchase' || input.entry.resolutionStatus === 'resolved') {
    return null
  }
  // A purchase waiting for a later bill does not drive this one.
  const billingPeriod = input.entry.billingPeriod ?? input.entry.originPeriod ?? input.period
  if (billingPeriod > input.period) {
    return null
  }

  const payerMemberId = input.entry.payerMemberId ?? input.entry.memberId
  const isCurrentPeriod = billingPeriod === input.period
  const hasParticipantData = (input.entry.purchaseParticipants?.length ?? 0) > 0
  let impactMinor = 0n

  if (isCurrentPeriod && hasParticipantData) {
    const shareOf = (memberId: string) =>
      purchaseShareForMember({ entry: input.entry, memberId })?.amountMinor ?? 0n
    // The payer is owed what the others owe, the same as their balance: never the price
    // less their own share, which differs whenever the shares miss the price.
    impactMinor =
      payerMemberId === input.memberId
        ? -(input.entry.purchaseParticipants ?? [])
            .filter((participant) => participant.included && participant.memberId !== payerMemberId)
            .reduce((sum, participant) => sum + shareOf(participant.memberId), 0n)
        : shareOf(input.memberId)
  } else {
    const outstanding = input.entry.outstandingByMember ?? []
    const memberOutstandingMinor =
      outstanding.find((item) => item.memberId === input.memberId)?.amount.amountMinor ?? 0n
    const payerCreditMinor =
      payerMemberId === input.memberId
        ? outstanding.reduce((sum, item) => sum - item.amount.amountMinor, 0n)
        : 0n
    impactMinor = memberOutstandingMinor + payerCreditMinor
  }

  if (impactMinor === 0n) {
    return null
  }

  return {
    purchaseId: input.entry.id,
    title: input.entry.title,
    amount: Money.fromMinor(impactMinor < 0n ? -impactMinor : impactMinor, input.currency),
    direction: impactMinor < 0n ? 'credit' : 'debit',
    payerMemberId,
    occurredAt: input.entry.occurredAt ?? null,
    originPeriod: input.entry.originPeriod ?? null
  }
}

function resolveBillingStage(input: {
  period: string
  settings: HouseholdBillingSettingsRecord
  utilityBillingPlan: FinanceDashboardUtilityBillingPlan | null
  rentBillingState: FinanceDashboardRentBillingState
  todayOverride?: string
}): 'utilities' | 'rent' | 'idle' {
  const localDate = input.todayOverride
    ? Temporal.PlainDate.from(input.todayOverride)
    : localDateInTimezone(input.settings.timezone)
  const period = BillingPeriod.fromString(input.period)
  const utilitiesReminder = billingPeriodLockDate(period, input.settings.utilitiesReminderDay)
  const rentReminder = billingPeriodLockDate(period, input.settings.rentWarningDay)
  const utilitiesOpen =
    input.utilityBillingPlan &&
    input.utilityBillingPlan.status !== 'settled' &&
    input.utilityBillingPlan.memberSummaries.some(
      (member) => member.assignedThisCycle.amountMinor > 0n
    ) &&
    (Temporal.PlainDate.compare(localDate, utilitiesReminder) >= 0 ||
      Temporal.PlainDate.compare(localDate, rentReminder) >= 0)

  if (utilitiesOpen) {
    return 'utilities'
  }

  const rentOpen =
    input.rentBillingState.memberSummaries.some((member) => member.remaining.amountMinor > 0n) &&
    Temporal.PlainDate.compare(localDate, rentReminder) >= 0

  return rentOpen ? 'rent' : 'idle'
}

async function invalidateCurrentUtilityBillingPlan(
  dependencies: FinanceCommandServiceDependencies
): Promise<void> {
  const { repository } = dependencies
  const cycle = await getCycleByPeriodOrLatest(dependencies)
  if (!cycle) {
    return
  }

  await invalidateUtilityBillingPlanForCycle(repository, cycle.id)
}

/**
 * Drops the plans a purchase change can move: the plan of the purchase's own bill
 * while that bill is still open, and the open bill's plan when the purchase is in it
 * or in an earlier bill (that one reaches it through the balance carried in). A
 * purchase waiting for a later bill moves no balance yet, so the open plan stays.
 * Closed bills are never touched.
 */
async function invalidateUtilityBillingPlansForPurchaseBills(
  dependencies: FinanceCommandServiceDependencies,
  purchases: readonly Pick<
    FinanceParsedPurchaseRecord,
    'billingPeriod' | 'billingPeriodOverride' | 'recordedAt'
  >[]
): Promise<void> {
  const { repository } = dependencies
  const open = await getDefaultOpenCycle(dependencies)
  if (!open) {
    return
  }

  const settings = await dependencies.householdConfigurationRepository.getHouseholdBillingSettings(
    dependencies.householdId
  )
  const periods = new Set(
    purchases.map(
      (purchase) => purchase.billingPeriodOverride ?? assignedBillingPeriod(purchase, settings)
    )
  )
  if (periods.size === 0 || [...periods].some((period) => period <= open.period)) {
    await invalidateUtilityBillingPlanForCycle(repository, open.id)
  }

  for (const period of periods) {
    if (period === open.period) continue
    const own = await repository.getCycleByPeriod(period)
    if (own && !own.closedAt) {
      await invalidateUtilityBillingPlanForCycle(repository, own.id)
    }
  }
}

async function invalidateUtilityBillingPlanForCycle(
  repository: FinanceRepository,
  cycleId: string
): Promise<void> {
  const plans = await repository.listUtilityBillingPlansForCycle(cycleId)
  const activePlan =
    [...plans].reverse().find((plan) => plan.status === 'active' || plan.status === 'settled') ??
    null

  if (!activePlan) {
    return
  }

  const vendorFacts = await repository.listUtilityVendorPaymentFactsForCycle(cycleId)
  if (activePlan.status === 'settled') {
    const hasCategories = activePlan.payload.categories.length > 0
    if (hasCategories || vendorFacts.length > 0) {
      return
    }
  }

  if (vendorFacts.some((fact) => fact.amountMinor > 0n)) {
    return
  }

  await repository.updateUtilityBillingPlanStatus(activePlan.id, 'superseded')
}

function periodFromInstant(instant: Temporal.Instant | null | undefined): string | null {
  if (!instant) {
    return null
  }

  const zdt = instant.toZonedDateTimeISO('UTC')
  return `${zdt.year}-${String(zdt.month).padStart(2, '0')}`
}

function purchaseOriginPeriod(
  purchase: Awaited<ReturnType<FinanceRepository['listParsedPurchases']>>[number]
): string | null {
  return purchase.cyclePeriod ?? periodFromInstant(purchase.occurredAt)
}

async function convertIntoCycleCurrency(
  dependencies: FinanceCommandServiceDependencies,
  input: {
    cycle: FinanceCycleRecord
    period: BillingPeriod
    lockDay: number
    timezone: string
    amount: Money
  }
): Promise<ConvertedCycleMoney> {
  if (input.amount.currency === input.cycle.currency) {
    return {
      originalAmount: input.amount,
      settlementAmount: input.amount,
      fxRateMicros: null,
      fxEffectiveDate: null
    }
  }

  const rate = await resolveCycleExchangeRate({
    repository: dependencies.repository,
    exchangeRateProvider: dependencies.exchangeRateProvider,
    cycleId: input.cycle.id,
    sourceCurrency: input.amount.currency,
    targetCurrency: input.cycle.currency,
    period: input.period,
    lockDay: input.lockDay,
    timezone: input.timezone
  })

  return {
    originalAmount: input.amount,
    settlementAmount: convertMoney(input.amount, input.cycle.currency, rate.rateMicros),
    fxRateMicros: rate.rateMicros,
    fxEffectiveDate: rate.effectiveDate
  }
}

async function convertPaymentRecordAmount(
  dependencies: FinanceCommandServiceDependencies,
  cycle: FinanceCycleRecord,
  settings: HouseholdBillingSettingsRecord,
  payment: FinancePaymentRecord
) {
  return convertIntoCycleCurrency(dependencies, {
    cycle,
    period: BillingPeriod.fromString(cycle.period),
    lockDay: payment.kind === 'rent' ? settings.rentWarningDay : settings.utilitiesReminderDay,
    timezone: settings.timezone,
    amount: Money.fromMinor(payment.amountMinor, payment.currency)
  })
}

/**
 * Rent paid in full before the month's exchange rate is fixed stays paid.
 *
 * Rent is set in dollars and turned into lari at the rate of the lock day. Someone who
 * pays before then pays the amount the bot showed them that day; when the rate is
 * fixed and their share comes out higher, they owe nothing more. A payment that fell
 * short of what was shown counts as part of the rent, as usual, and so does paying
 * more than the fixed share.
 *
 * Only when the rate is what moves rent, and only when rent carries no purchase debt
 * (under the 'rent' policy an early payment mixes the two).
 *
 * Returns, for each member covered this way, what they had paid when it was covered.
 */
function earlyRentCoverage(input: {
  payments: readonly FinancePaymentRecord[]
  settlementMinorOf: (payment: FinancePaymentRecord) => bigint
  period: BillingPeriod
  settings: HouseholdBillingSettingsRecord
  rentCurrency: CurrencyCode
  cycleCurrency: CurrencyCode
}): ReadonlyMap<string, bigint> {
  if (
    input.rentCurrency === input.cycleCurrency ||
    resolvedPaymentBalanceAdjustmentPolicy(input.settings) === 'rent'
  )
    return new Map()
  const lockDate = billingPeriodLockDate(input.period, input.settings.rentWarningDay)
  const paidByMemberId = new Map<string, bigint>()
  const covered = new Map<string, bigint>()
  const rent = input.payments
    .filter((payment) => payment.kind === 'rent')
    .toSorted(
      (left, right) =>
        Temporal.Instant.compare(left.recordedAt, right.recordedAt) ||
        left.id.localeCompare(right.id)
    )
  for (const payment of rent) {
    if (covered.has(payment.memberId)) continue
    const paid = (paidByMemberId.get(payment.memberId) ?? 0n) + input.settlementMinorOf(payment)
    paidByMemberId.set(payment.memberId, paid)
    const recordedOn = payment.recordedAt.toZonedDateTimeISO(input.settings.timezone).toPlainDate()
    const shownMinor = BigInt(payment.purchaseFundingContext?.baseMinor ?? '0')
    // Rent is shown and paid in whole lari, so paying it all can land up to a lari short.
    if (
      Temporal.PlainDate.compare(recordedOn, lockDate) < 0 &&
      shownMinor > 0n &&
      paid + 100n >= shownMinor
    )
      covered.set(payment.memberId, paid)
  }
  return covered
}

/** The settlement with covered members' rent capped at what they paid early. */
function withEarlyRent<T extends { lines: readonly SettlementMemberLine[]; totalDue: Money }>(
  settlement: T,
  coverage: ReadonlyMap<string, bigint>
): T {
  if (coverage.size === 0) return settlement
  let delta = 0n
  const lines = settlement.lines.map((line) => {
    const paid = coverage.get(line.memberId.toString())
    if (paid === undefined || paid >= line.rentShare.amountMinor) return line
    const change = paid - line.rentShare.amountMinor
    delta += change
    const amount = (minor: bigint) => Money.fromMinor(minor, line.rentShare.currency)
    return {
      ...line,
      rentShare: amount(paid),
      netDue: line.netDue.add(amount(change))
    }
  })
  return {
    ...settlement,
    lines,
    totalDue: settlement.totalDue.add(Money.fromMinor(delta, settlement.totalDue.currency))
  }
}

async function buildCycleBaseMemberLines(input: {
  dependencies: FinanceCommandServiceDependencies
  cycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
}): Promise<readonly CycleBaseMemberLine[]> {
  const period = BillingPeriod.fromString(input.cycle.period)
  const resolvedParticipation = resolveMemberCycleParticipation({
    members: input.members,
    presenceDays: input.memberPresenceDays,
    period: input.cycle.period
  })
  const [rentRule, utilityBills, paymentRecords] = await Promise.all([
    input.dependencies.repository.getRentRuleForPeriod(input.cycle.period),
    input.dependencies.repository.listUtilityBillsForCycle(input.cycle.id),
    input.dependencies.repository.listPaymentRecordsForCycle(input.cycle.id)
  ])

  const rentAmountMinor = rentRule?.amountMinor ?? 0n
  const rentCurrency = rentRule?.currency ?? input.cycle.currency
  const convertedRent = await convertIntoCycleCurrency(input.dependencies, {
    cycle: input.cycle,
    period,
    lockDay: input.settings.rentWarningDay,
    timezone: input.settings.timezone,
    amount: Money.fromMinor(rentAmountMinor, rentCurrency)
  })
  const convertedUtilityBills = await Promise.all(
    utilityBills.map(async (bill) => {
      const converted = await convertIntoCycleCurrency(input.dependencies, {
        cycle: input.cycle,
        period,
        lockDay: input.settings.utilitiesReminderDay,
        timezone: input.settings.timezone,
        amount: Money.fromMinor(bill.amountMinor, bill.currency)
      })

      return converted.settlementAmount
    })
  )

  const utilities = convertedUtilityBills.reduce(
    (sum, amount) => sum.add(amount),
    Money.zero(input.cycle.currency)
  )
  const paymentSettlementMinor = new Map<string, bigint>()
  for (const payment of paymentRecords)
    paymentSettlementMinor.set(
      payment.id,
      (await convertPaymentRecordAmount(input.dependencies, input.cycle, input.settings, payment))
        .settlementAmount.amountMinor
    )
  const settlementBeforeEarlyRent = calculateMonthlySettlement({
    cycleId: BillingCycleId.from(input.cycle.id),
    period,
    rent: convertedRent.settlementAmount,
    utilities,
    utilitySplitMode: 'weighted_by_days',
    members: input.members.map((member) => {
      const participation = resolvedParticipation.get(member.id)

      return {
        memberId: MemberId.from(member.id),
        active: member.status !== 'left',
        participatesInRent: member.status !== 'left',
        participatesInUtilities: member.status !== 'left' && (participation?.daysPresent ?? 0) > 0,
        participatesInPurchases: member.status === 'active',
        rentWeight: member.rentShareWeight,
        utilityDays: Math.max(participation?.daysPresent ?? 0, 1)
      }
    }),
    purchases: []
  })
  const settlement = withEarlyRent(
    settlementBeforeEarlyRent,
    earlyRentCoverage({
      payments: paymentRecords,
      settlementMinorOf: (payment) => paymentSettlementMinor.get(payment.id) ?? 0n,
      period,
      settings: input.settings,
      rentCurrency,
      cycleCurrency: input.cycle.currency
    })
  )

  const rentPaidByMemberId = new Map<string, Money>()
  const utilityPaidByMemberId = new Map<string, Money>()
  for (const payment of paymentRecords) {
    const targetMap = payment.kind === 'rent' ? rentPaidByMemberId : utilityPaidByMemberId
    const current = targetMap.get(payment.memberId) ?? Money.zero(input.cycle.currency)
    targetMap.set(
      payment.memberId,
      current.add(
        Money.fromMinor(paymentSettlementMinor.get(payment.id) ?? 0n, input.cycle.currency)
      )
    )
  }

  return settlement.lines.map((line) => ({
    memberId: line.memberId.toString(),
    rentShare: line.rentShare,
    utilityShare: line.utilityShare,
    purchaseOffset: line.purchaseOffset,
    rentPaid: rentPaidByMemberId.get(line.memberId.toString()) ?? Money.zero(input.cycle.currency),
    utilityPaid:
      utilityPaidByMemberId.get(line.memberId.toString()) ?? Money.zero(input.cycle.currency)
  }))
}

/**
 * How much more (positive) or less (negative) each member has put into the months
 * before `currentCycle` than their own rent and utility shares.
 *
 * This is where purchase debt is really settled: a member who owes for purchases pays
 * a bigger utilities target, and the member who is owed pays a smaller one. Counting
 * the money itself, instead of per-purchase "settled" marks, keeps the books exact.
 *
 * Whatever a past month still asks for (its unpaid remaining) is counted as if paid,
 * because the overdue reminders collect it separately; counting it here as well would
 * charge it twice. Once paid, the real amount takes its place.
 */
/**
 * A closed month's shares as they were when it closed. Recomputing them uses today's
 * members: someone who has since left, gone away or joined would re-split every past
 * month, and money that was settled would turn back into debt. The frozen shares are
 * used while they still add up to the month's bills; a month whose bills changed after
 * closing falls back to the recomputed shares.
 */
async function frozenCycleBaseLines(input: {
  dependencies: FinanceCommandServiceDependencies
  settings: HouseholdBillingSettingsRecord
  cycle: FinanceCycleRecord
  recomputedLines: readonly CycleBaseMemberLine[]
  snapshotLines: readonly FinanceSettlementSnapshotLineRecord[]
  paymentRecords: readonly FinancePaymentRecord[]
}): Promise<readonly CycleBaseMemberLine[]> {
  const sum = (amounts: readonly bigint[]) => amounts.reduce((total, amount) => total + amount, 0n)
  const usable =
    Boolean(input.cycle.closedAt) &&
    input.snapshotLines.length > 0 &&
    sum(input.snapshotLines.map((line) => line.utilityShareMinor)) ===
      sum(input.recomputedLines.map((line) => line.utilityShare.amountMinor))
  if (!usable) return input.recomputedLines

  const currency = input.cycle.currency
  const paidByMemberId = new Map<string, { rent: bigint; utilities: bigint }>()
  for (const payment of input.paymentRecords) {
    const converted = await convertPaymentRecordAmount(
      input.dependencies,
      input.cycle,
      input.settings,
      payment
    )
    const paid = paidByMemberId.get(payment.memberId) ?? { rent: 0n, utilities: 0n }
    paid[payment.kind] += converted.settlementAmount.amountMinor
    paidByMemberId.set(payment.memberId, paid)
  }

  return input.snapshotLines.map((line) => ({
    memberId: line.memberId,
    rentShare: Money.fromMinor(line.rentShareMinor, currency),
    utilityShare: Money.fromMinor(line.utilityShareMinor, currency),
    purchaseOffset: Money.zero(currency),
    rentPaid: Money.fromMinor(paidByMemberId.get(line.memberId)?.rent ?? 0n, currency),
    utilityPaid: Money.fromMinor(paidByMemberId.get(line.memberId)?.utilities ?? 0n, currency)
  }))
}

/**
 * What one member owed and paid in a closed month for the kind that carries purchase
 * balances. `surplusMinor` (paid + still owed − own base share) is what that month
 * moved their purchase balance by: paying a target raised by purchases settles them.
 */
interface PastCycleSettlement {
  period: string
  memberId: string
  kind: FinancePaymentKind
  shareMinor: bigint
  paidMinor: bigint
  remainingMinor: bigint
  surplusMinor: bigint
}

async function pastCycleSettlements(input: {
  dependencies: FinanceCommandServiceDependencies
  currentCycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
}): Promise<readonly PastCycleSettlement[]> {
  const policy = resolvedPaymentBalanceAdjustmentPolicy(input.settings)
  if (policy !== 'rent' && policy !== 'utilities') return []
  const cycles = (await input.dependencies.repository.listCycles()).filter(
    (cycle) => cycle.period.localeCompare(input.currentCycle.period) < 0
  )
  const cycleReads = await Promise.all(
    cycles.map(async (cycle) => {
      const [recomputedLines, utilityPlans, vendorFacts, snapshotLines, paymentRecords] =
        await Promise.all([
          buildCycleBaseMemberLines({
            dependencies: input.dependencies,
            cycle,
            members: input.members,
            memberPresenceDays: input.memberPresenceDays,
            settings: input.settings
          }),
          input.dependencies.repository.listUtilityBillingPlansForCycle(cycle.id),
          input.dependencies.repository.listUtilityVendorPaymentFactsForCycle(cycle.id),
          input.dependencies.repository.getSettlementSnapshotLines(cycle.id),
          input.dependencies.repository.listPaymentRecordsForCycle(cycle.id)
        ])
      return {
        baseLines: await frozenCycleBaseLines({
          dependencies: input.dependencies,
          settings: input.settings,
          cycle,
          recomputedLines,
          snapshotLines,
          paymentRecords
        }),
        utilityPlans,
        vendorFacts,
        period: cycle.period
      }
    })
  )

  const settlements: PastCycleSettlement[] = []
  for (const { baseLines, utilityPlans, vendorFacts, period } of cycleReads) {
    const plan = currentUtilityBillingPlanRecord(utilityPlans)
    const computedPlan = plan ? materializeUtilityBillingPlanRecord(plan) : null
    const plannedSummaries =
      plan && computedPlan && utilityPlanHasPaymentTargets(computedPlan)
        ? new Map(computedPlan.memberSummaries.map((summary) => [summary.memberId, summary]))
        : null
    const unlinkedProviderPaid = unlinkedProviderPaidByMemberId(vendorFacts)
    const matchedFactsByMemberId = new Map<string, bigint>()
    if (plan) {
      for (const fact of vendorFacts) {
        if (!utilityFactMatchesPlan(fact, plan)) continue
        matchedFactsByMemberId.set(
          fact.payerMemberId,
          (matchedFactsByMemberId.get(fact.payerMemberId) ?? 0n) + fact.amountMinor
        )
      }
    }

    for (const line of baseLines) {
      const rentDueMinor = actionablePaymentDueMinor({
        kind: 'rent',
        baseMinor: line.rentShare.amountMinor,
        purchaseOffsetMinor: 0n,
        settings: input.settings
      })
      const rentPaidMinor = line.rentPaid.amountMinor
      const rentRemainingMinor = effectiveRemainingMinor(rentDueMinor, rentPaidMinor)

      // Real money only: a settled plan reports the target as "paid", which it is not.
      const recordedUtilityPaidMinor = line.utilityPaid.amountMinor
      const planned = plannedSummaries?.get(line.memberId) ?? null
      // Provider payments outside any payment record are money on top of the records.
      let utilityPaidMinor =
        recordedUtilityPaidMinor + (unlinkedProviderPaid.get(line.memberId) ?? 0n)
      let utilityRemainingMinor: bigint
      if (plan && planned) {
        const factPaidMinor =
          planned.vendorPaid.amountMinor + (matchedFactsByMemberId.get(line.memberId) ?? 0n)
        if (factPaidMinor > utilityPaidMinor) utilityPaidMinor = factPaidMinor
        const plannedDueMinor =
          planned.vendorPaid.amountMinor + planned.assignedThisCycle.amountMinor
        utilityRemainingMinor =
          plan.status === 'settled' || plannedDueMinor <= utilityPaidMinor
            ? 0n
            : plannedDueMinor - utilityPaidMinor
      } else {
        utilityRemainingMinor = effectiveRemainingMinor(
          line.utilityShare.amountMinor,
          utilityPaidMinor
        )
      }

      // Only the kind that carries purchase balances counts. The other one is paid
      // as is, and its rounding (rent is rounded to whole lari) is nobody's debt.
      const [shareMinor, paidMinor, remainingMinor] =
        policy === 'rent'
          ? [line.rentShare.amountMinor, rentPaidMinor, rentRemainingMinor]
          : [line.utilityShare.amountMinor, utilityPaidMinor, utilityRemainingMinor]
      settlements.push({
        period,
        memberId: line.memberId,
        kind: policy,
        shareMinor,
        paidMinor,
        remainingMinor,
        surplusMinor: paidMinor + remainingMinor - shareMinor
      })
    }
  }

  return settlements
}

async function computeMemberOverduePayments(input: {
  held: ReadonlyMap<string, FinancePaymentKind>
  dependencies: FinanceCommandServiceDependencies
  currentCycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
  todayOverride?: string
}): Promise<ReadonlyMap<string, readonly FinanceMemberOverduePaymentRecord[]>> {
  const localDate = input.todayOverride
    ? Temporal.PlainDate.from(input.todayOverride)
    : localDateInTimezone(input.settings.timezone)
  const overdueByMemberId = new Map<string, MutableOverdueSummary>()
  const cycles = (await input.dependencies.repository.listCycles()).filter(
    (cycle) => cycle.period.localeCompare(input.currentCycle.period) <= 0
  )

  // Every cycle is independent, so fetch them all at once. Serially awaiting one cycle
  // at a time made the whole dashboard scale with round-trip latency times cycle count.
  const cycleReads = await Promise.all(
    cycles.map(async (cycle) => {
      const [baseLines, utilityPlans, vendorFacts] = await Promise.all([
        buildCycleBaseMemberLines({
          dependencies: input.dependencies,
          cycle,
          members: input.members,
          memberPresenceDays: input.memberPresenceDays,
          settings: input.settings
        }),
        input.dependencies.repository.listUtilityBillingPlansForCycle(cycle.id),
        input.dependencies.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
      ])

      return { cycle, baseLines, utilityPlans, vendorFacts }
    })
  )

  // Folded back in cycle order so the reported `periods` lists stay ordered.
  for (const { cycle, baseLines, utilityPlans, vendorFacts } of cycleReads) {
    const rentDueDate = billingPeriodLockDate(
      BillingPeriod.fromString(cycle.period),
      input.settings.rentDueDay
    )
    const utilitiesDueDate = billingPeriodLockDate(
      BillingPeriod.fromString(cycle.period),
      input.settings.utilitiesDueDay
    )
    const unlinkedProviderPaid = unlinkedProviderPaidByMemberId(vendorFacts)
    const utilityPlanSummaryByMemberId = (() => {
      const plan = currentUtilityBillingPlanRecord(utilityPlans)
      return plan ? utilityPlanPaymentSummariesByMemberId({ plan, vendorFacts }) : null
    })()

    for (const line of baseLines) {
      const current = overdueByMemberId.get(line.memberId) ?? {
        rent: { amountMinor: 0n, periods: [] },
        utilities: { amountMinor: 0n, periods: [] }
      }

      const rentDueMinor = adjustedPaymentBaseMinor({
        kind: 'rent',
        baseMinor: line.rentShare.amountMinor,
        purchaseOffsetMinor: line.purchaseOffset.amountMinor,
        settings: input.settings
      })
      const rentRemainingMinor = effectiveRemainingMinor(rentDueMinor, line.rentPaid.amountMinor)
      if (
        input.held.get(cycle.period) !== 'rent' &&
        Temporal.PlainDate.compare(localDate, rentDueDate) > 0 &&
        rentRemainingMinor > 0n
      ) {
        current.rent.amountMinor += rentRemainingMinor
        current.rent.periods.push(cycle.period)
      }

      const plannedSummary = utilityPlanSummaryByMemberId?.get(line.memberId) ?? null
      const plannedUtilityRemainingMinor = plannedSummary
        ? utilityPlanRemainingAfterRecordedPayments({
            plannedSummary,
            recordedPaid: line.utilityPaid,
            unlinkedProviderPaidMinor: unlinkedProviderPaid.get(line.memberId) ?? 0n
          }).remaining.amountMinor
        : null
      const utilityRemainingMinor =
        plannedUtilityRemainingMinor ??
        effectiveRemainingMinor(
          line.utilityShare.amountMinor,
          line.utilityPaid.amountMinor + (unlinkedProviderPaid.get(line.memberId) ?? 0n)
        )
      if (
        input.held.get(cycle.period) !== 'utilities' &&
        Temporal.PlainDate.compare(localDate, utilitiesDueDate) > 0 &&
        utilityRemainingMinor > 0n
      ) {
        current.utilities.amountMinor += utilityRemainingMinor
        current.utilities.periods.push(cycle.period)
      }

      overdueByMemberId.set(line.memberId, current)
    }
  }

  return new Map(
    [...overdueByMemberId.entries()].map(([memberId, overdue]) => {
      const items: FinanceMemberOverduePaymentRecord[] = []
      if (overdue.rent.amountMinor > 0n) {
        items.push({
          kind: 'rent',
          amountMinor: overdue.rent.amountMinor,
          periods: overdue.rent.periods
        })
      }
      if (overdue.utilities.amountMinor > 0n) {
        items.push({
          kind: 'utilities',
          amountMinor: overdue.utilities.amountMinor,
          periods: overdue.utilities.periods
        })
      }

      return [memberId, items] as const
    })
  )
}

// One cycle of the payment-period view. Split out of buildPaymentPeriodSummaries so
// the cycles can be resolved concurrently instead of one await at a time.
async function buildCyclePaymentPeriodSummary(input: {
  dependencies: FinanceCommandServiceDependencies
  cycle: FinanceCycleRecord
  currentCycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
  localDate: Temporal.PlainDate
  memberNameById: ReadonlyMap<string, string>
}): Promise<FinanceDashboardPaymentPeriodSummary> {
  const { cycle, localDate, memberNameById } = input
  const [baseLines, utilityBills, utilityPlans, vendorFacts] = await Promise.all([
    buildCycleBaseMemberLines({
      dependencies: input.dependencies,
      cycle,
      members: input.members,
      memberPresenceDays: input.memberPresenceDays,
      settings: input.settings
    }),
    input.dependencies.repository.listUtilityBillsForCycle(cycle.id),
    input.dependencies.repository.listUtilityBillingPlansForCycle(cycle.id),
    input.dependencies.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
  ])

  // Bills are not required to be denominated in the cycle currency, so they have to be
  // converted before they can be summed. Adding them raw threw CURRENCY_MISMATCH and
  // took the whole dashboard — and therefore every button — down with it.
  const convertedUtilityBills = await Promise.all(
    utilityBills.map((bill) =>
      convertIntoCycleCurrency(input.dependencies, {
        cycle,
        period: BillingPeriod.fromString(cycle.period),
        lockDay: input.settings.utilitiesReminderDay,
        timezone: input.settings.timezone,
        amount: Money.fromMinor(bill.amountMinor, bill.currency)
      })
    )
  )
  const utilityTotal = convertedUtilityBills.reduce(
    (sum, converted) => sum.add(converted.settlementAmount),
    Money.zero(cycle.currency)
  )
  const rentDueDate = billingPeriodLockDate(
    BillingPeriod.fromString(cycle.period),
    input.settings.rentDueDay
  )
  const rentReminderDate = billingPeriodLockDate(
    BillingPeriod.fromString(cycle.period),
    input.settings.rentWarningDay
  )
  const utilitiesDueDate = billingPeriodLockDate(
    BillingPeriod.fromString(cycle.period),
    input.settings.utilitiesDueDay
  )
  const plan = currentUtilityBillingPlanRecord(utilityPlans)
  const utilityPlanSummaryByMemberId = plan
    ? utilityPlanPaymentSummariesByMemberId({ plan, vendorFacts })
    : null
  const rentIsActionable =
    cycle.period !== input.currentCycle.period ||
    Temporal.PlainDate.compare(localDate, rentReminderDate) >= 0

  const rentMembers = baseLines.map((line) => {
    const dueMinor = actionablePaymentDueMinor({
      kind: 'rent',
      baseMinor: line.rentShare.amountMinor,
      purchaseOffsetMinor: line.purchaseOffset.amountMinor,
      settings: input.settings
    })
    const remainingMinor = effectiveRemainingMinor(dueMinor, line.rentPaid.amountMinor)
    return {
      memberId: line.memberId,
      displayName: memberNameById.get(line.memberId) ?? line.memberId,
      suggestedAmount: Money.fromMinor(
        roundSuggestedPaymentMinor('rent', remainingMinor),
        cycle.currency
      ),
      baseDue: Money.fromMinor(dueMinor, cycle.currency),
      paid: line.rentPaid,
      remaining: Money.fromMinor(remainingMinor, cycle.currency),
      effectivelySettled: remainingMinor === 0n
    } satisfies FinanceDashboardPaymentMemberSummary
  })
  const visibleRentMembers = rentIsActionable ? rentMembers : []

  const unlinkedProviderPaid = unlinkedProviderPaidByMemberId(vendorFacts)
  const utilitiesMembers = baseLines.map((line) => {
    const plannedSummary = utilityPlanSummaryByMemberId?.get(line.memberId) ?? null
    if (plannedSummary) {
      const effectivePlannedSummary = utilityPlanRemainingAfterRecordedPayments({
        plannedSummary,
        recordedPaid: line.utilityPaid,
        unlinkedProviderPaidMinor: unlinkedProviderPaid.get(line.memberId) ?? 0n
      })

      return {
        memberId: line.memberId,
        displayName: memberNameById.get(line.memberId) ?? line.memberId,
        suggestedAmount: effectivePlannedSummary.remaining,
        baseDue: effectivePlannedSummary.baseDue,
        paid: effectivePlannedSummary.paid,
        remaining: effectivePlannedSummary.remaining,
        effectivelySettled: effectivePlannedSummary.remaining.amountMinor === 0n
      } satisfies FinanceDashboardPaymentMemberSummary
    }

    const dueMinor = adjustedPaymentBaseMinor({
      kind: 'utilities',
      baseMinor: line.utilityShare.amountMinor,
      purchaseOffsetMinor: line.purchaseOffset.amountMinor,
      settings: input.settings
    })
    // Provider payments outside any payment record are money on top of the records.
    const paid = line.utilityPaid.add(
      Money.fromMinor(unlinkedProviderPaid.get(line.memberId) ?? 0n, cycle.currency)
    )
    const remainingMinor = effectiveRemainingMinor(dueMinor, paid.amountMinor)
    return {
      memberId: line.memberId,
      displayName: memberNameById.get(line.memberId) ?? line.memberId,
      suggestedAmount: Money.fromMinor(remainingMinor, cycle.currency),
      baseDue: Money.fromMinor(dueMinor, cycle.currency),
      paid,
      remaining: Money.fromMinor(remainingMinor, cycle.currency),
      effectivelySettled: remainingMinor === 0n
    } satisfies FinanceDashboardPaymentMemberSummary
  })

  // Include every row even before rent opens. A card for an earlier month must
  // get the same revision when that month is requested on its own.
  function revision(
    kind: FinancePaymentKind,
    rows: readonly FinanceDashboardPaymentMemberSummary[]
  ) {
    const amounts = rows
      .map((row) => [
        row.memberId,
        row.suggestedAmount.amountMinor.toString(),
        row.paid.amountMinor.toString()
      ])
      .sort(([a], [b]) => a!.localeCompare(b!))
    const snapshot = [
      cycle.id,
      cycle.currency,
      kind,
      kind === 'utilities' ? plan?.id : input.settings.rentPaymentDestinations,
      amounts
    ]
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('base64url').slice(0, 8)
  }

  const hasOverdueBalance =
    (Temporal.PlainDate.compare(localDate, rentDueDate) > 0 &&
      rentMembers.some((member) => !member.effectivelySettled)) ||
    (Temporal.PlainDate.compare(localDate, utilitiesDueDate) > 0 &&
      utilitiesMembers.some((member) => !member.effectivelySettled))

  return {
    period: cycle.period,
    utilityTotal,
    hasOverdueBalance,
    isCurrentPeriod: cycle.period === input.currentCycle.period,
    kinds: [
      {
        kind: 'rent',
        revision: revision('rent', rentMembers),
        totalDue: rentMembers.reduce(
          (sum, member) => sum.add(member.baseDue),
          Money.zero(cycle.currency)
        ),
        totalPaid: rentMembers.reduce(
          (sum, member) => sum.add(member.paid),
          Money.zero(cycle.currency)
        ),
        totalRemaining: rentMembers.reduce(
          (sum, member) => sum.add(member.remaining),
          Money.zero(cycle.currency)
        ),
        unresolvedMembers: visibleRentMembers.filter((member) => !member.effectivelySettled)
      },
      {
        kind: 'utilities',
        revision: revision('utilities', utilitiesMembers),
        totalDue: utilitiesMembers.reduce(
          (sum, member) => sum.add(member.baseDue),
          Money.zero(cycle.currency)
        ),
        totalPaid: utilitiesMembers.reduce(
          (sum, member) => sum.add(member.paid),
          Money.zero(cycle.currency)
        ),
        totalRemaining: utilitiesMembers.reduce(
          (sum, member) => sum.add(member.remaining),
          Money.zero(cycle.currency)
        ),
        unresolvedMembers: utilitiesMembers.filter((member) => !member.effectivelySettled)
      }
    ]
  }
}

async function buildPaymentPeriodSummaries(input: {
  dependencies: FinanceCommandServiceDependencies
  currentCycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
  todayOverride?: string
}): Promise<readonly FinanceDashboardPaymentPeriodSummary[]> {
  const localDate = input.todayOverride
    ? Temporal.PlainDate.from(input.todayOverride)
    : localDateInTimezone(input.settings.timezone)
  const memberNameById = new Map(input.members.map((member) => [member.id, member.displayName]))
  const cycles = (await input.dependencies.repository.listCycles())
    .filter((cycle) => cycle.period.localeCompare(input.currentCycle.period) <= 0)
    .sort((left, right) => right.period.localeCompare(left.period))

  // One await per cycle serialized the whole summary build behind round-trip latency.
  // Promise.all preserves input order, so the newest-first sort above still holds.
  return Promise.all(
    cycles.map((cycle) =>
      buildCyclePaymentPeriodSummary({
        dependencies: input.dependencies,
        cycle,
        currentCycle: input.currentCycle,
        members: input.members,
        memberPresenceDays: input.memberPresenceDays,
        settings: input.settings,
        localDate,
        memberNameById
      })
    )
  )
}

/** A member's provider payments outside any payment record: money on top of the records. */
async function memberUnlinkedProviderPaidMinor(
  dependencies: FinanceCommandServiceDependencies,
  cycleId: string,
  memberId: string
): Promise<bigint> {
  return (
    unlinkedProviderPaidByMemberId(
      await dependencies.repository.listUtilityVendorPaymentFactsForCycle(cycleId)
    ).get(memberId) ?? 0n
  )
}

async function getCycleKindBaseRemaining(input: {
  dependencies: FinanceCommandServiceDependencies
  cycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
  memberId: string
  kind: FinancePaymentKind
}): Promise<bigint> {
  const baseLine = (
    await buildCycleBaseMemberLines({
      dependencies: input.dependencies,
      cycle: input.cycle,
      members: input.members,
      memberPresenceDays: input.memberPresenceDays,
      settings: input.settings
    })
  ).find((line) => line.memberId === input.memberId)

  if (!baseLine) {
    return 0n
  }

  return input.kind === 'rent'
    ? effectiveRemainingMinor(baseLine.rentShare.amountMinor, baseLine.rentPaid.amountMinor)
    : effectiveRemainingMinor(
        baseLine.utilityShare.amountMinor,
        baseLine.utilityPaid.amountMinor +
          (await memberUnlinkedProviderPaidMinor(
            input.dependencies,
            input.cycle.id,
            input.memberId
          ))
      )
}

async function resolveAutomaticPaymentTargets(input: {
  dependencies: FinanceCommandServiceDependencies
  currentCycle: FinanceCycleRecord
  members: readonly HouseholdMemberRecord[]
  memberPresenceDays: readonly HouseholdMemberPresenceDaysRecord[]
  settings: HouseholdBillingSettingsRecord
  memberId: string
  kind: FinancePaymentKind
}): Promise<
  readonly {
    cycle: FinanceCycleRecord
    baseRemainingMinor: bigint
    allowOverflow: boolean
  }[]
> {
  const localDate = localDateInTimezone(input.settings.timezone)
  const cycles = (await input.dependencies.repository.listCycles()).filter(
    (cycle) => cycle.period.localeCompare(input.currentCycle.period) <= 0
  )
  // Cycles are independent here too, so resolve them concurrently and keep the
  // order Promise.all guarantees — the caller relies on the last target overflowing.
  const candidates = await Promise.all(
    cycles.map(async (cycle) => {
      const baseLine = (
        await buildCycleBaseMemberLines({
          dependencies: input.dependencies,
          cycle,
          members: input.members,
          memberPresenceDays: input.memberPresenceDays,
          settings: input.settings
        })
      ).find((line) => line.memberId === input.memberId)

      if (!baseLine) {
        return null
      }

      const dueDate = billingPeriodLockDate(
        BillingPeriod.fromString(cycle.period),
        input.kind === 'rent' ? input.settings.rentDueDay : input.settings.utilitiesDueDay
      )
      if (Temporal.PlainDate.compare(localDate, dueDate) <= 0) {
        return null
      }

      const remainingMinor =
        input.kind === 'rent'
          ? effectiveRemainingMinor(baseLine.rentShare.amountMinor, baseLine.rentPaid.amountMinor)
          : effectiveRemainingMinor(
              baseLine.utilityShare.amountMinor,
              baseLine.utilityPaid.amountMinor +
                (await memberUnlinkedProviderPaidMinor(
                  input.dependencies,
                  cycle.id,
                  input.memberId
                ))
            )

      if (remainingMinor <= 0n) {
        return null
      }

      return {
        cycle,
        baseRemainingMinor: remainingMinor,
        allowOverflow: false
      }
    })
  )
  const overdueTargets = candidates.filter(
    (target): target is NonNullable<typeof target> => target !== null
  )

  const currentCycleAlreadyIncluded = overdueTargets.some(
    (target) => target.cycle.id === input.currentCycle.id
  )

  if (currentCycleAlreadyIncluded) {
    return overdueTargets.map((target, index) => ({
      ...target,
      allowOverflow: index === overdueTargets.length - 1
    }))
  }

  return [
    ...overdueTargets,
    {
      cycle: input.currentCycle,
      baseRemainingMinor: 0n,
      allowOverflow: true
    }
  ]
}

// `inputHash` alone is not enough: it deliberately ignores payments, while the archive
// metadata and the line totals do not. Compare the whole payload instead.
function isSameSettlementSnapshot(
  left: SettlementSnapshotRecord,
  right: SettlementSnapshotRecord
): boolean {
  return settlementSnapshotFingerprint(left) === settlementSnapshotFingerprint(right)
}

function settlementSnapshotFingerprint(snapshot: SettlementSnapshotRecord): string {
  return JSON.stringify(
    {
      inputHash: snapshot.inputHash,
      totalDueMinor: snapshot.totalDueMinor.toString(),
      currency: snapshot.currency,
      metadata: snapshot.metadata,
      lines: [...snapshot.lines]
        .map((line) => ({
          memberId: line.memberId,
          rentShareMinor: line.rentShareMinor.toString(),
          utilityShareMinor: line.utilityShareMinor.toString(),
          purchaseOffsetMinor: line.purchaseOffsetMinor.toString(),
          netDueMinor: line.netDueMinor.toString(),
          explanations: line.explanations
        }))
        // Stored lines come back in database order, computed ones in settlement order.
        .sort((first, second) => first.memberId.localeCompare(second.memberId))
    },
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value)
  )
}

class FinanceDashboardRetryError extends Error {}

async function buildFinanceDashboard(
  ...args: Parameters<typeof buildFinanceDashboardOnce>
): Promise<FinanceDashboard | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await buildFinanceDashboardOnce(...args)
    } catch (error) {
      if (attempt === 2 || !(error instanceof FinanceDashboardRetryError)) throw error
    }
  }
  return null
}

async function buildFinanceDashboardOnce(
  dependencies: FinanceCommandServiceDependencies,
  periodArg?: string,
  options: {
    todayOverride?: string
    skipPlanRebalance?: boolean
    forcePlanRefresh?: boolean
    previewPlanRefresh?: boolean
    freezeCycle?: boolean
  } = {}
): Promise<FinanceDashboard | null> {
  const cycle = await getCycleByPeriodOrLatest(dependencies, periodArg)
  if (!cycle) {
    return null
  }
  const openCycle = await getDefaultOpenCycle(dependencies)
  const isOpenCycle = openCycle?.id === cycle.id

  const [members, memberPresenceDays, rentRule, settings] = await Promise.all([
    dependencies.householdConfigurationRepository.listHouseholdMembers(dependencies.householdId),
    dependencies.householdConfigurationRepository.listHouseholdMemberPresenceDays?.(
      dependencies.householdId
    ) ?? Promise.resolve([]),
    dependencies.repository.getRentRuleForPeriod(cycle.period),
    dependencies.householdConfigurationRepository.getHouseholdBillingSettings(
      dependencies.householdId
    )
  ])

  const reviews = dependencies.repository.purchaseReviews
  const reviewBill = await reviews?.getBill(cycle.period)
  let purchaseRate = reviewBill?.purchaseRate
  let purchaseReview: PendingPurchaseReview | undefined
  if (reviews && !cycle.closedAt) {
    const bill = reviewBill
    const policy = resolvedPaymentBalanceAdjustmentPolicy(settings)
    const enabled = settings.purchaseReviewEnabled && policy !== 'separate'
    if (bill?.status !== 'released' && (enabled || bill?.status === 'pending')) {
      if (dependencies.repository.withPaymentClose) {
        purchaseReview = await pendingPurchaseReview(reviews, cycle.period, nowInstant())
      } else if (enabled) {
        // A payment transaction holds the cycle already. Never acquire a review
        // lock in reverse order. Only a previously released bill may be closed.
        purchaseReview = {
          kind: policy,
          billingPeriod: cycle.period,
          reviewerIds: [],
          pendingIds: [],
          objectionCount: 0
        }
      }
    }
  }

  if (members.length === 0) {
    throw new Error('No household members configured')
  }

  const rentAmountMinor = rentRule?.amountMinor ?? 0n
  const rentCurrency = rentRule?.currency ?? cycle.currency

  const period = BillingPeriod.fromString(cycle.period)
  const { end } = monthRange(period)
  const resolvedParticipation = resolveMemberCycleParticipation({
    members,
    presenceDays: memberPresenceDays,
    period: cycle.period
  })
  const [purchases, utilityBills, paymentPurchaseAllocations, repayments, allContributions] =
    await Promise.all([
      dependencies.repository.listParsedPurchases(),
      dependencies.repository.listUtilityBillsForCycle(cycle.id),
      dependencies.repository.listPaymentPurchaseAllocations(),
      dependencies.repository.listRepayments(),
      dependencies.repository.listContributions()
    ])
  // A contribution to a later bill waits for that bill, like a purchase does.
  const contributions = allContributions.filter(
    (contribution) => contribution.period <= cycle.period
  )
  // A direct transfer creates an equal reverse obligation. Net it against existing
  // shares below, before any future billing payment can allocate those shares.
  const allPurchases: SettlementReceivable[] = [
    ...purchases,
    ...repayments
      .filter(
        (record) =>
          record.kind === 'transfer' &&
          record.status === 'confirmed' &&
          record.occurredOn < end.toString().slice(0, 10)
      )
      .map((record) => ({
        id: record.id,
        sourceKind: 'transfer' as const,
        cycleId: null,
        cyclePeriod: record.occurredOn.slice(0, 7),
        createdByMemberId: record.fromMemberId,
        payerMemberId: record.fromMemberId!,
        amountMinor: record.amountMinor,
        currency: record.currency,
        description: 'Direct repayment',
        occurredAt: Temporal.Instant.from(`${record.occurredOn}T00:00:00Z`),
        recordedAt: Temporal.Instant.from(`${record.occurredOn}T00:00:00Z`),
        billingPeriod: record.occurredOn.slice(0, 7),
        billingPeriodOverride: null,
        coreVersion: 1,
        splitMode: 'custom_amounts' as const,
        participants: [{ memberId: record.toMemberId, shareAmountMinor: record.amountMinor }]
      }))
  ]
  const paymentRecords = await dependencies.repository.listPaymentRecordsForCycle(cycle.id)
  const paymentConversions = new Map(
    await Promise.all(
      paymentRecords.map(
        async (payment) =>
          [
            payment.id,
            await convertPaymentRecordAmount(dependencies, cycle, settings, payment)
          ] as const
      )
    )
  )
  const previousCycle = await dependencies.repository.getCycleByPeriod(period.previous().toString())
  const previousSnapshotLines = previousCycle
    ? await dependencies.repository.getSettlementSnapshotLines(previousCycle.id)
    : []
  const previousUtilityShareByMemberId = new Map(
    previousSnapshotLines.map((line) => [
      line.memberId,
      Money.fromMinor(line.utilityShareMinor, cycle.currency)
    ])
  )

  // The utility review and rent can use the same currency pair on different
  // days. Keep the first committed review quote separate from the rent rate.
  const belongsToBill = (p: SettlementReceivable) =>
    p.sourceKind !== 'transfer' &&
    (p.billingPeriodOverride ?? assignedBillingPeriod(p, settings)) === cycle.period
  if (
    !purchaseRate &&
    reviews &&
    dependencies.repository.withPaymentClose &&
    purchaseReview?.kind === 'utilities'
  ) {
    const foreign = purchases.find((p) => belongsToBill(p) && p.currency !== cycle.currency)
    const date = billingPeriodLockDate(period, settings.utilitiesReminderDay)
    if (foreign && Temporal.PlainDate.compare(localDateInTimezone(settings.timezone), date) >= 0) {
      const quote = await resolveCycleExchangeRate({
        repository: dependencies.repository,
        quoteOnly: true,
        exchangeRateProvider: dependencies.exchangeRateProvider,
        cycleId: cycle.id,
        sourceCurrency: foreign.currency,
        targetCurrency: cycle.currency,
        period,
        lockDay: settings.utilitiesReminderDay,
        timezone: settings.timezone
      })
      if (!quote.stale)
        purchaseRate = await reviews.savePurchaseRate(cycle.period, {
          source: foreign.currency,
          target: cycle.currency,
          micros: quote.rateMicros.toString(),
          effectiveDate: quote.effectiveDate
        })
    }
  }

  const convertedRent = await convertIntoCycleCurrency(dependencies, {
    cycle,
    period,
    lockDay: settings.rentWarningDay,
    timezone: settings.timezone,
    amount: Money.fromMinor(rentAmountMinor, rentCurrency)
  })

  const convertedUtilityBills = await Promise.all(
    utilityBills.map(async (bill) => {
      const converted = await convertIntoCycleCurrency(dependencies, {
        cycle,
        period,
        lockDay: settings.utilitiesReminderDay,
        timezone: settings.timezone,
        amount: Money.fromMinor(bill.amountMinor, bill.currency)
      })

      return {
        bill,
        converted
      }
    })
  )

  // Reconstruct prior purchases at their own reviewed prices, so a later rate
  // cannot turn an already settled share back into a debt.
  const priorRates =
    reviews && purchases.some((p) => !belongsToBill(p) && p.currency !== cycle.currency)
      ? await reviews.listPurchaseRates()
      : undefined
  const convertedPurchases = await Promise.all(
    allPurchases.map(async (purchase) => {
      const rate =
        purchase.sourceKind === 'transfer'
          ? undefined
          : belongsToBill(purchase)
            ? purchaseRate
            : priorRates?.get(
                purchase.billingPeriodOverride ?? assignedBillingPeriod(purchase, settings)
              )
      if (rate && rate.source === purchase.currency && rate.target === cycle.currency) {
        const originalAmount = Money.fromMinor(purchase.amountMinor, purchase.currency)
        const fxRateMicros = BigInt(rate.micros)
        return {
          purchase,
          converted: {
            originalAmount,
            settlementAmount: convertMoney(originalAmount, cycle.currency, fxRateMicros),
            fxRateMicros,
            fxEffectiveDate: rate.effectiveDate
          }
        }
      }
      const converted = await convertIntoCycleCurrency(dependencies, {
        cycle,
        period,
        lockDay: settings.rentWarningDay,
        timezone: settings.timezone,
        amount: Money.fromMinor(purchase.amountMinor, purchase.currency)
      })

      return {
        purchase,
        converted
      }
    })
  )

  // Each purchase goes into one bill: the one still open when it was recorded, or
  // the one an admin chose. A transfer goes into the bill of its month.
  const billingPeriodByRule = (purchase: SettlementReceivable): string =>
    purchase.sourceKind === 'transfer'
      ? (purchase.cyclePeriod ?? cycle.period)
      : assignedBillingPeriod(purchase, settings)
  const billingPeriodOf = (purchase: SettlementReceivable): string =>
    (purchase.sourceKind !== 'transfer' ? purchase.billingPeriodOverride : null) ??
    billingPeriodByRule(purchase)
  const currentCyclePurchaseIds = new Set(
    allPurchases
      .filter((purchase) => billingPeriodOf(purchase) === cycle.period)
      .map((purchase) => purchase.id)
  )
  // A review may outlive its calendar month. Keep the other kind payable.
  const held = new Map<string, FinancePaymentKind>()
  if (purchaseReview) held.set(cycle.period, purchaseReview.kind)
  const policy = resolvedPaymentBalanceAdjustmentPolicy(settings)
  if (reviews && settings.purchaseReviewEnabled && policy !== 'separate') {
    for (const bill of await reviews.listOutstandingBills()) {
      if (bill.status === 'pending' && bill.billingPeriod < cycle.period)
        held.set(bill.billingPeriod, policy)
    }
  }
  // Keep pending purchases in history but out of other bills and payment funding.
  const heldPurchaseIds = new Set(
    allPurchases
      .filter((p) => p.sourceKind !== 'transfer' && held.has(billingPeriodOf(p)))
      .map((p) => p.id)
  )
  // Purchases waiting for a later bill: shown, but they move no balance yet.
  const deferredPurchaseIds = new Set(
    allPurchases
      .filter(
        (purchase) => billingPeriodOf(purchase) > cycle.period || heldPurchaseIds.has(purchase.id)
      )
      .map((purchase) => purchase.id)
  )

  const activePurchaseParticipantIds = members
    .filter((member) => member.status === 'active')
    .map((member) => member.id)
  const allocationsByPurchaseId = groupBy(
    paymentPurchaseAllocations,
    (allocation) => allocation.purchaseId
  )
  const allocatedByPurchaseAndMemberId = new Map<string, Map<string, bigint>>()
  for (const [purchaseId, allocations] of allocationsByPurchaseId) {
    const byMemberId = new Map<string, bigint>()
    for (const allocation of allocations) {
      byMemberId.set(
        allocation.memberId,
        (byMemberId.get(allocation.memberId) ?? 0n) + allocation.amountMinor
      )
    }
    allocatedByPurchaseAndMemberId.set(purchaseId, byMemberId)
  }

  const purchaseHistory: PurchaseHistoryState[] = convertedPurchases.map(
    ({ purchase, converted }) => {
      const shareMap =
        purchase.sourceKind === 'transfer'
          ? new Map([[purchase.participants![0]!.memberId, converted.settlementAmount]])
          : buildPurchaseShareMap({
              purchase,
              amount: converted.settlementAmount,
              activePurchaseParticipantIds
            })
      const outstandingEntries = [...shareMap.entries()]
        .filter(([memberId]) => memberId !== purchase.payerMemberId)
        .map(([memberId, shareAmount]) => {
          const allocatedMinor =
            allocatedByPurchaseAndMemberId.get(purchase.id)?.get(memberId) ?? 0n
          const outstandingMinor =
            shareAmount.amountMinor > allocatedMinor ? shareAmount.amountMinor - allocatedMinor : 0n

          return [
            memberId,
            Money.fromMinor(outstandingMinor, converted.settlementAmount.currency)
          ] as const
        })
        .filter(([, amount]) => amount.amountMinor > 0n)

      const outstandingByMemberId = new Map<string, Money>(outstandingEntries)
      const outstandingTotal = outstandingEntries.reduce(
        (sum, [, amount]) => sum.add(amount),
        Money.zero(converted.settlementAmount.currency)
      )
      const purchaseAllocations = allocationsByPurchaseId.get(purchase.id) ?? []
      const resolvedAt =
        outstandingEntries.length === 0
          ? (purchaseAllocations
              .map((allocation) => allocation.recordedAt.toString())
              .sort()
              .at(-1) ?? null)
          : null

      return {
        purchase,
        converted,
        shareByMemberId: shareMap,
        outstandingByMemberId,
        outstandingTotal,
        hasRecordedAllocations: purchaseAllocations.length > 0,
        resolvedAt
      }
    }
  )

  const obligations = purchaseHistory.map((state) => ({
    id: state.purchase.id,
    payerId: state.purchase.payerMemberId,
    transfer: state.purchase.sourceKind === 'transfer',
    outstanding: new Map(
      [...state.outstandingByMemberId].map(([id, amount]) => [id, amount.amountMinor])
    )
  }))
  // Net only within bills that have opened: a transfer counted now must not be
  // eaten by a purchase that waits for a later bill, or neither shows as owed.
  netRepaymentObligations(
    obligations.filter((obligation) => !deferredPurchaseIds.has(obligation.id))
  )
  for (const [index, state] of purchaseHistory.entries()) {
    const amounts = obligations[index]!.outstanding
    state.outstandingByMemberId = new Map(
      [...amounts]
        .filter(([, amount]) => amount > 0n)
        .map(([id, amount]) => [id, Money.fromMinor(amount, cycle.currency)])
    )
    state.outstandingTotal = Money.fromMinor(
      [...amounts.values()].reduce((sum, amount) => sum + amount, 0n),
      cycle.currency
    )
  }

  // Each member's balance is counted from money, not from per-purchase "settled"
  // marks: what they bought for others minus their own shares, plus what they paid
  // into past months beyond their own rent and utilities. Marks drift (a payment that
  // clears the payer's debts gross never nets what the payer was owed), money does not.
  const balanceMovements: FinanceBalanceMovement[] = []
  const move = (movement: FinanceBalanceMovement) => {
    // A month paid exactly at the share still shows on the statement.
    if (movement.amountMinor !== 0n || movement.kind === 'month_settled') {
      balanceMovements.push(movement)
    }
  }
  for (const past of await pastCycleSettlements({
    dependencies,
    currentCycle: cycle,
    members,
    memberPresenceDays,
    settings
  })) {
    move({
      memberId: past.memberId,
      period: past.period,
      kind: 'month_settled',
      sourceId: null,
      title: null,
      amountMinor: -past.surplusMinor,
      month: {
        kind: past.kind,
        shareMinor: past.shareMinor,
        paidMinor: past.paidMinor,
        remainingMinor: past.remainingMinor
      }
    })
  }
  const payerByPurchaseId = new Map<string, string>()
  const purchaseById = new Map<string, SettlementReceivable>()
  for (const { purchase, shareByMemberId } of purchaseHistory) {
    payerByPurchaseId.set(purchase.id, purchase.payerMemberId)
    purchaseById.set(purchase.id, purchase)
    if (deferredPurchaseIds.has(purchase.id)) continue
    const kind = purchase.sourceKind === 'transfer' ? 'transfer' : 'purchase'
    const period = billingPeriodOf(purchase)
    for (const [memberId, share] of shareByMemberId) {
      if (memberId === purchase.payerMemberId) continue
      const common = {
        period,
        kind,
        sourceId: purchase.id,
        title: purchase.description ?? null
      } as const
      move({ ...common, memberId, amountMinor: share.amountMinor })
      move({ ...common, memberId: purchase.payerMemberId, amountMinor: -share.amountMinor })
    }
  }
  // A manual resolution is money that changed hands outside the bot.
  for (const allocation of paymentPurchaseAllocations) {
    if (allocation.resolutionMethod !== 'manual') continue
    const { recordedAt, purchaseId, memberId, amountMinor } = allocation
    if (Temporal.Instant.compare(recordedAt, end) >= 0) continue
    // Counted with its purchase, once that purchase reaches a bill.
    if (deferredPurchaseIds.has(purchaseId)) continue
    const payerMemberId = payerByPurchaseId.get(purchaseId)
    if (!payerMemberId || payerMemberId === memberId) continue
    const local = recordedAt.toZonedDateTimeISO(settings.timezone)
    const recordedIn = BillingPeriod.from(local.year, local.month).toString()
    // Never before its purchase's bill: a repayment made in advance is counted when the
    // purchase is, so an earlier month's statement does not change after the fact.
    const purchase = purchaseById.get(purchaseId)
    const purchaseBill = purchase ? billingPeriodOf(purchase) : recordedIn
    const effective = recordedIn > purchaseBill ? recordedIn : purchaseBill
    const common = {
      period: effective > cycle.period ? cycle.period : effective,
      kind: 'settled_outside',
      sourceId: purchaseId,
      title: purchase?.description ?? null,
      occurredAt: recordedAt.toString()
    } as const
    move({ ...common, memberId, amountMinor: -amountMinor })
    move({ ...common, memberId: payerMemberId, amountMinor })
  }
  // A contribution raises the contributor's bill and lowers the others' by the split
  // saved with it, so a later change in who lives here does not rewrite it.
  for (const contribution of contributions) {
    const common = {
      period: contribution.period,
      kind: 'contribution',
      sourceId: contribution.id,
      title: contribution.note,
      occurredAt: contribution.createdAt,
      byMemberId: contribution.memberId,
      sourceAmountMinor: contribution.amountMinor
    } as const
    move({ ...common, memberId: contribution.memberId, amountMinor: contribution.amountMinor })
    for (const share of contribution.shares) {
      move({ ...common, memberId: share.memberId, amountMinor: -share.amountMinor })
    }
  }

  // Each member's balance is counted from money, not from per-purchase "settled"
  // marks: their shares in others' purchases minus what they bought for others, less
  // what they paid into past months beyond their own rent and utilities. Marks drift
  // (a payment that clears the payer's debts gross never nets what the payer was owed),
  // money does not. The settlement takes the opposite sign: a balance carried in.
  const balanceCarriedInByMemberId = new Map<string, bigint>()
  for (const movement of balanceMovements) {
    balanceCarriedInByMemberId.set(
      movement.memberId,
      (balanceCarriedInByMemberId.get(movement.memberId) ?? 0n) - movement.amountMinor
    )
  }

  const utilities = convertedUtilityBills.reduce(
    (sum, current) => sum.add(current.converted.settlementAmount),
    Money.zero(cycle.currency)
  )

  const settlement = withEarlyRent(
    calculateMonthlySettlement({
      cycleId: BillingCycleId.from(cycle.id),
      period,
      rent: convertedRent.settlementAmount,
      utilities,
      utilitySplitMode: 'weighted_by_days',
      members: members.map((member) => {
        const participation = resolvedParticipation.get(member.id)

        return {
          memberId: MemberId.from(member.id),
          active: member.status !== 'left',
          participatesInRent: member.status !== 'left',
          participatesInUtilities:
            member.status !== 'left' && (participation?.daysPresent ?? 0) > 0,
          participatesInPurchases: member.status === 'active',
          rentWeight: member.rentShareWeight,
          utilityDays: Math.max(participation?.daysPresent ?? 0, 1)
        }
      }),
      purchases: [],
      balancesCarriedIn: [...balanceCarriedInByMemberId].map(([memberId, amountMinor]) => ({
        memberId: MemberId.from(memberId),
        amount: Money.fromMinor(amountMinor, cycle.currency)
      }))
    }),
    earlyRentCoverage({
      payments: paymentRecords,
      settlementMinorOf: (payment) =>
        paymentConversions.get(payment.id)?.settlementAmount.amountMinor ?? 0n,
      period,
      settings,
      rentCurrency,
      cycleCurrency: cycle.currency
    })
  )

  const settlementSnapshotBase: SettlementSnapshotRecord = {
    cycleId: cycle.id,
    inputHash: computeInputHash({
      cycleId: cycle.id,
      rentMinor: convertedRent.settlementAmount.amountMinor.toString(),
      utilitiesMinor: utilities.amountMinor.toString(),
      purchaseMinors: convertedPurchases.map(({ purchase, converted }) => ({
        id: purchase.id,
        minor: converted.settlementAmount.amountMinor.toString(),
        currency: converted.settlementAmount.currency
      })),
      memberCount: members.length,
      balancesCarriedIn: [...balanceCarriedInByMemberId]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([memberId, amountMinor]) => [memberId, amountMinor.toString()])
    }),
    totalDueMinor: settlement.totalDue.amountMinor,
    currency: cycle.currency,
    metadata: {
      generatedBy: 'bot-command',
      source: 'finance-service',
      rentSourceMinor: convertedRent.originalAmount.amountMinor.toString(),
      rentSourceCurrency: convertedRent.originalAmount.currency,
      rentFxRateMicros: convertedRent.fxRateMicros?.toString() ?? null,
      rentFxEffectiveDate: convertedRent.fxEffectiveDate,
      balancesCarriedIn: [...balanceCarriedInByMemberId]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([memberId, amountMinor]) => ({
          memberId,
          amountMinor: amountMinor.toString(),
          currency: cycle.currency
        }))
    },
    lines: settlement.lines.map((line) => ({
      memberId: line.memberId.toString(),
      rentShareMinor: line.rentShare.amountMinor,
      utilityShareMinor: line.utilityShare.amountMinor,
      purchaseOffsetMinor: line.purchaseOffset.amountMinor,
      netDueMinor: line.netDue.amountMinor,
      explanations: line.explanations
    }))
  }

  const memberNameById = new Map(members.map((member) => [member.id, member.displayName]))
  const paymentsByMemberId = new Map<string, Money>()

  for (const payment of paymentRecords) {
    const current = paymentsByMemberId.get(payment.memberId) ?? Money.zero(cycle.currency)
    paymentsByMemberId.set(
      payment.memberId,
      current.add(paymentConversions.get(payment.id)!.settlementAmount)
    )
  }
  const ensuredUtilityPlan = await ensureUtilityBillingPlan({
    dependencies,
    cycle,
    members,
    settings,
    settlementLines: settlement.lines.map((line) => ({
      memberId: line.memberId.toString(),
      utilityShare: line.utilityShare,
      purchaseOffset: line.purchaseOffset
    })),
    convertedUtilityBills,
    // Transfers and contributions ride along, so adding or removing one redraws the plan.
    purchaseIds: [
      ...new Set([
        ...currentCyclePurchaseIds,
        ...allPurchases
          .filter((purchase) => purchase.sourceKind === 'transfer')
          .map((purchase) => purchase.id),
        ...contributions.map((contribution) => `${CONTRIBUTION_PLAN_ID}${contribution.id}`)
      ])
    ],
    ...(options.forcePlanRefresh && isOpenCycle ? { forceRecompute: true } : {}),
    ...(options.previewPlanRefresh && isOpenCycle ? { forceRecompute: true, dryRun: true } : {}),
    ...(options.skipPlanRebalance || !isOpenCycle ? { skipRebalance: true } : {}),
    ...((!isOpenCycle && !(await reviews?.getBill(cycle.period))?.publishPending) ||
    purchaseReview?.kind === 'utilities'
      ? { readOnly: true }
      : {})
  })
  const overduePaymentsByMemberId = await computeMemberOverduePayments({
    held,
    dependencies,
    currentCycle: cycle,
    members,
    memberPresenceDays,
    settings,
    ...(options.todayOverride ? { todayOverride: options.todayOverride } : {})
  })
  const unlinkedProviderPaid = unlinkedProviderPaidByMemberId(
    await dependencies.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
  )
  const dashboardMembers = settlement.lines.map((line) => {
    const memberId = line.memberId.toString()
    const unlinkedMinor = unlinkedProviderPaid.get(memberId) ?? 0n
    // Provider payments outside any payment record are money on top of the records.
    const recordedPaid = (paymentsByMemberId.get(memberId) ?? Money.zero(cycle.currency)).add(
      Money.fromMinor(unlinkedMinor, cycle.currency)
    )
    const recordedUtilityPaidMinor =
      paymentRecords
        .filter((payment) => payment.memberId === memberId && payment.kind === 'utilities')
        .reduce(
          (sum, payment) => sum + paymentConversions.get(payment.id)!.settlementAmount.amountMinor,
          0n
        ) + unlinkedMinor
    const planned = ensuredUtilityPlan.computed?.memberSummaries.find(
      (member) => member.memberId === memberId
    )
    const vendorPaidMinor = planned?.vendorPaid.amountMinor ?? 0n
    // The plan asks for whole lari; what a member owes this month is what it asks.
    const netDue = line.netDue.add(planned?.rounding ?? Money.zero(cycle.currency))
    const paid = recordedPaid.add(
      Money.fromMinor(
        vendorPaidMinor > recordedUtilityPaidMinor
          ? vendorPaidMinor - recordedUtilityPaidMinor
          : 0n,
        cycle.currency
      )
    )

    return {
      memberId,
      displayName: memberNameById.get(memberId) ?? memberId,
      status: members.find((member) => member.id === memberId)?.status ?? 'active',
      daysPresent: resolvedParticipation.get(memberId)?.daysPresent ?? 0,
      predictedUtilityShare: previousUtilityShareByMemberId.get(memberId) ?? null,
      rentShare: line.rentShare,
      utilityShare: line.utilityShare,
      purchaseOffset: line.purchaseOffset,
      netDue,
      paid,
      remaining: netDue.subtract(paid),
      overduePayments:
        overduePaymentsByMemberId.get(memberId)?.map((overdue) => ({
          kind: overdue.kind,
          amountMinor: overdue.amountMinor,
          periods: overdue.periods
        })) ?? [],
      explanations: line.explanations
    }
  })
  const summaries = await buildPaymentPeriodSummaries({
    dependencies,
    currentCycle: cycle,
    members,
    memberPresenceDays,
    settings,
    ...(options.todayOverride ? { todayOverride: options.todayOverride } : {})
  })
  const paymentPeriods = summaries.map((summary) => {
    const waiting = held.get(summary.period)
    if (!waiting || summary.period === cycle.period) return summary
    const kinds = summary.kinds.filter((k) => k.kind !== waiting)
    return {
      ...summary,
      kinds,
      hasOverdueBalance: kinds.some((k) => k.totalRemaining.amountMinor > 0n)
    }
  })
  const utilityPlanVersions = await dependencies.repository.listUtilityBillingPlansForCycle(
    cycle.id
  )
  const utilityPlanVersionById = new Map(
    utilityPlanVersions.map((plan) => [plan.id, plan.version] as const)
  )
  const dashboardUtilityBillingPlan =
    ensuredUtilityPlan.record && ensuredUtilityPlan.computed
      ? buildDashboardUtilityBillingPlan({
          planRecord: ensuredUtilityPlan.record,
          computed: ensuredUtilityPlan.computed,
          memberNameById,
          priorVersionByPlanId: utilityPlanVersionById,
          vendorFacts: await dependencies.repository.listUtilityVendorPaymentFactsForCycle(
            cycle.id
          ),
          utilityCategories:
            await dependencies.householdConfigurationRepository.listHouseholdUtilityCategories(
              dependencies.householdId
            ),
          giftByFactId: new Map(
            allContributions.flatMap((contribution) =>
              contribution.vendorPaymentFactId
                ? [[contribution.vendorPaymentFactId, contribution.amountMinor] as const]
                : []
            )
          )
        })
      : null
  const rentPaidByMemberId = new Map<string, Money>()
  for (const payment of paymentRecords.filter((payment) => payment.kind === 'rent')) {
    rentPaidByMemberId.set(
      payment.memberId,
      (rentPaidByMemberId.get(payment.memberId) ?? Money.zero(cycle.currency)).add(
        paymentConversions.get(payment.id)!.settlementAmount
      )
    )
  }
  const rentBillingState: FinanceDashboardRentBillingState = {
    dueDate: billingPeriodLockDate(period, settings.rentDueDay).toString(),
    paymentDestinations: settings.rentPaymentDestinations ?? null,
    memberSummaries: dashboardMembers.map((member) => {
      const paid = rentPaidByMemberId.get(member.memberId) ?? Money.zero(cycle.currency)
      const dueMinor = actionablePaymentDueMinor({
        kind: 'rent',
        baseMinor: member.rentShare.amountMinor,
        purchaseOffsetMinor: member.purchaseOffset.amountMinor,
        settings
      })
      return {
        memberId: member.memberId,
        displayName: member.displayName,
        due: Money.fromMinor(dueMinor, cycle.currency),
        paid,
        remaining: Money.fromMinor(
          effectiveRemainingMinor(dueMinor, paid.amountMinor),
          cycle.currency
        )
      }
    })
  }
  const billingStage = resolveBillingStage({
    period: cycle.period,
    settings,
    utilityBillingPlan: dashboardUtilityBillingPlan,
    rentBillingState,
    ...(options.todayOverride ? { todayOverride: options.todayOverride } : {})
  })

  const ledger: FinanceDashboardLedgerEntry[] = [
    ...convertedUtilityBills.map(({ bill, converted }) => ({
      id: bill.id,
      kind: 'utility' as const,
      title: bill.billName,
      memberId: bill.createdByMemberId,
      amount: converted.originalAmount,
      currency: bill.currency,
      displayAmount: converted.settlementAmount,
      displayCurrency: cycle.currency,
      fxRateMicros: converted.fxRateMicros,
      fxEffectiveDate: converted.fxEffectiveDate,
      actorDisplayName: bill.createdByMemberId
        ? (memberNameById.get(bill.createdByMemberId) ?? null)
        : null,
      occurredAt: bill.createdAt.toString(),
      paymentKind: null
    })),
    ...purchaseHistory.map(
      ({
        purchase,
        converted,
        shareByMemberId,
        outstandingByMemberId,
        hasRecordedAllocations,
        resolvedAt
      }) => {
        const entry: FinanceDashboardLedgerEntry = {
          id: purchase.id,
          kind: purchase.sourceKind === 'transfer' ? 'transfer' : 'purchase',
          title: purchase.description ?? 'Shared purchase',
          memberId: purchase.payerMemberId,
          payerMemberId: purchase.payerMemberId,
          amount: converted.originalAmount,
          currency: purchase.currency,
          displayAmount: converted.settlementAmount,
          displayCurrency: cycle.currency,
          fxRateMicros: converted.fxRateMicros,
          fxEffectiveDate: converted.fxEffectiveDate,
          actorDisplayName: memberNameById.get(purchase.payerMemberId) ?? null,
          occurredAt: purchase.occurredAt?.toString() ?? null,
          paymentKind: null,
          createdByMemberId: purchase.createdByMemberId,
          purchaseSplitMode: purchase.splitMode ?? 'equal',
          originPeriod: purchaseOriginPeriod(purchase),
          billingPeriod: billingPeriodOf(purchase),
          ...(heldPurchaseIds.has(purchase.id) ? { reviewPending: true } : {}),
          billingPeriodOverridden: billingPeriodOf(purchase) !== billingPeriodByRule(purchase),
          hasRecordedAllocations,
          resolutionStatus: outstandingByMemberId.size === 0 ? 'resolved' : 'unresolved',
          resolvedAt,
          originalShareByMember: [...shareByMemberId]
            .filter(([id]) => id !== purchase.payerMemberId)
            .map(([memberId, amount]) => ({ memberId, amount })),
          outstandingByMember: [...outstandingByMemberId.entries()].map(([memberId, amount]) => ({
            memberId,
            amount
          }))
        }

        if (purchase.participants) {
          entry.purchaseParticipants = purchase.participants.map((participant) => ({
            memberId: participant.memberId,
            included: participant.included !== false,
            shareAmount:
              participant.shareAmountMinor !== null
                ? Money.fromMinor(participant.shareAmountMinor, purchase.currency)
                : null,
            displayShareAmount:
              participant.included !== false
                ? (shareByMemberId.get(participant.memberId) ??
                  Money.zero(converted.settlementAmount.currency))
                : null
          }))
        }

        return entry
      }
    ),
    ...paymentRecords.map((payment) => ({
      id: payment.id,
      kind: 'payment' as const,
      title: payment.kind,
      memberId: payment.memberId,
      amount: Money.fromMinor(payment.amountMinor, payment.currency),
      currency: payment.currency,
      displayAmount: paymentConversions.get(payment.id)!.settlementAmount,
      displayCurrency: cycle.currency,
      fxRateMicros: paymentConversions.get(payment.id)!.fxRateMicros,
      fxEffectiveDate: paymentConversions.get(payment.id)!.fxEffectiveDate,
      actorDisplayName: memberNameById.get(payment.memberId) ?? null,
      occurredAt: payment.recordedAt.toString(),
      paymentKind: payment.kind,
      isRoundingAdjustment: payment.isRoundingAdjustment ?? false
    }))
  ].sort((left, right) => {
    if (left.occurredAt === right.occurredAt) {
      return right.title.localeCompare(left.title)
    }

    return (right.occurredAt ?? '').localeCompare(left.occurredAt ?? '')
  })

  const dashboard: FinanceDashboard = {
    ...(purchaseReview ? { purchaseReview } : {}),
    ...(paymentRecords.some((p) => p.purchaseReconciliationPending)
      ? { balanceUpdatePending: true }
      : {}),
    period: cycle.period,
    currency: cycle.currency,
    timezone: settings.timezone,
    rentWarningDay: settings.rentWarningDay,
    rentDueDay: settings.rentDueDay,
    utilitiesReminderDay: settings.utilitiesReminderDay,
    utilitiesDueDay: settings.utilitiesDueDay,
    paymentBalanceAdjustmentPolicy: settings.paymentBalanceAdjustmentPolicy ?? 'utilities',
    rentPaymentDestinations: settings.rentPaymentDestinations ?? null,
    totalDue: settlement.totalDue,
    totalPaid: dashboardMembers.reduce(
      (sum, member) => sum.add(member.paid),
      Money.zero(cycle.currency)
    ),
    totalRemaining: dashboardMembers.reduce(
      (sum, member) => sum.add(member.remaining),
      Money.zero(cycle.currency)
    ),
    rentSourceAmount: convertedRent.originalAmount,
    rentDisplayAmount: convertedRent.settlementAmount,
    rentFxRateMicros: convertedRent.fxRateMicros,
    rentFxEffectiveDate: convertedRent.fxEffectiveDate,
    billingStage,
    utilityBillingPlan: dashboardUtilityBillingPlan,
    rentBillingState,
    members: dashboardMembers,
    paymentPeriods,
    ledger,
    balanceMovements
  }

  if (isOpenCycle || options.freezeCycle) {
    const nextSnapshot: SettlementSnapshotRecord = {
      ...settlementSnapshotBase,
      metadata: {
        ...settlementSnapshotBase.metadata,
        [CYCLE_HISTORY_ARCHIVE_KEY]: cycleHistoryArchiveMetadata(dashboard)
      }
    }

    // Reading the dashboard used to rewrite the snapshot every single time, so a
    // read-only button press paid for a write transaction. Skip the write when the
    // stored snapshot already matches what we just computed.
    const storedSnapshot = await dependencies.repository.getSettlementSnapshot(cycle.id)
    if (!storedSnapshot || !isSameSettlementSnapshot(storedSnapshot, nextSnapshot)) {
      await dependencies.repository.replaceSettlementSnapshot(nextSnapshot)
    }
  }

  return dashboard
}

async function allocatePaymentPurchaseOverage(input: {
  dependencies: FinanceCommandServiceDependencies
  cyclePeriod: string
  memberId: string
  kind: FinancePaymentKind
  paymentAmount: Money
  settings: HouseholdBillingSettingsRecord
  // When re-resolving an existing payment, the allocations it already holds have
  // reduced the outstanding balances visible in the dashboard. Pass the payment id
  // so its own prior allocations are added back, letting the recompute reproduce
  // the full allocation set. Without this, a re-resolve only sees newly-found debt
  // and the subsequent replace silently drops the earlier (still valid) resolutions.
  reresolvePaymentRecordIds?: readonly string[]
}): Promise<{
  allocations: readonly {
    purchaseId: string
    sourceKind?: 'purchase' | 'transfer'
    memberId: string
    amountMinor: bigint
  }[]
  resolutionMethod: 'utilities_plan' | 'rent_plan'
  resolutionPlanId: string | null
}> {
  const policy = input.settings.paymentBalanceAdjustmentPolicy ?? 'utilities'
  if (policy === 'separate' || policy !== input.kind) {
    return {
      allocations: [],
      resolutionMethod: input.kind === 'utilities' ? 'utilities_plan' : 'rent_plan',
      resolutionPlanId: null
    }
  }

  const dashboard = await buildFinanceDashboard(input.dependencies, input.cyclePeriod, {
    skipPlanRebalance: true
  })
  if (!dashboard) {
    return {
      allocations: [],
      resolutionMethod: input.kind === 'utilities' ? 'utilities_plan' : 'rent_plan',
      resolutionPlanId: null
    }
  }

  const memberLine = dashboard.members.find((member) => member.memberId === input.memberId)
  if (!memberLine) {
    return {
      allocations: [],
      resolutionMethod: input.kind === 'utilities' ? 'utilities_plan' : 'rent_plan',
      resolutionPlanId: null
    }
  }

  // Check if there's an active utility billing plan with rebalanced amounts
  const utilityPlan = dashboard.utilityBillingPlan
  const plannedSummary = utilityPlan?.memberSummaries.find(
    (summary) => summary.memberId === input.memberId
  )

  // A plan-matched payment only covers purchases the plan actually priced into
  // member fair shares: this bill's purchases recorded on the plan, plus any from
  // earlier bills (folded in via purchase offset). A purchase of this bill that is
  // NOT on the plan was logged after the plan was materialized and was never paid
  // for, and one waiting for a later bill is not in it at all: neither may be
  // auto-resolved here, or a buy closes itself for free.
  const planAccountedPurchaseIds = new Set(utilityPlan?.accountedPurchaseIds ?? [])
  const isPurchaseCoveredByPlan = (
    entry: FinanceDashboardLedgerEntry & { kind: 'purchase' | 'transfer' }
  ): boolean => {
    if (
      entry.reviewPending ||
      (entry.billingPeriod !== undefined && entry.billingPeriod > dashboard.period)
    ) {
      return false
    }
    if (!utilityPlan) {
      return true
    }
    if (planAccountedPurchaseIds.has(entry.id)) {
      return true
    }
    // From an earlier bill — its offset is baked into this plan.
    return entry.billingPeriod !== undefined && entry.billingPeriod < dashboard.period
  }

  // Add back this payment's own prior allocations (see reresolvePaymentRecordIds).
  const priorAllocationByPurchaseId = new Map<string, bigint>()
  if (input.reresolvePaymentRecordIds?.length) {
    const allAllocations = await input.dependencies.repository.listPaymentPurchaseAllocations()
    for (const allocation of allAllocations) {
      if (
        input.reresolvePaymentRecordIds.includes(allocation.paymentRecordId) &&
        allocation.memberId === input.memberId
      ) {
        priorAllocationByPurchaseId.set(
          allocation.purchaseId,
          (priorAllocationByPurchaseId.get(allocation.purchaseId) ?? 0n) + allocation.amountMinor
        )
      }
    }
  }
  const memberOutstandingMinor = (
    entry: FinanceDashboardLedgerEntry & {
      kind: 'purchase' | 'transfer'
      outstandingByMember: readonly { memberId: string; amount: Money }[]
    }
  ): bigint => {
    const current =
      entry.outstandingByMember.find((o) => o.memberId === input.memberId)?.amount.amountMinor ?? 0n
    return current + (priorAllocationByPurchaseId.get(entry.id) ?? 0n)
  }
  const isPurchaseEntry = (
    entry: FinanceDashboardLedgerEntry
  ): entry is FinanceDashboardLedgerEntry & {
    kind: 'purchase' | 'transfer'
    outstandingByMember: readonly { memberId: string; amount: Money }[]
  } =>
    (entry.kind === 'purchase' || entry.kind === 'transfer') &&
    Array.isArray(entry.outstandingByMember)

  let remainingMinor: bigint

  if (plannedSummary && input.kind === 'utilities') {
    // Gross clearing is only funded when the real money reaches the member's adjusted
    // target. No upper bound: paying above the target funds it all the more, and the
    // loop below still caps every purchase at its own outstanding. The caller must
    // pass actual money — a plan target here makes the predicate tautological and
    // clears purchase debt the payment never covered.
    // What the plan asks, rounded to whole lari: paying it is paying the plan.
    const plannedAmountMinor =
      plannedSummary.fairShare.amountMinor + (plannedSummary.rounding?.amountMinor ?? 0n)
    const paymentFundsPlan = input.paymentAmount.amountMinor >= plannedAmountMinor

    if (paymentFundsPlan) {
      // Payment funds the plan - allocate based on gross outstanding purchase debt.
      // The net purchaseOffset can be 0 when paid/owed purchases cancel out,
      // but individual purchases still need resolution. The plan's fairShare
      // guarantees all debts are covered when every member pays their share.
      const grossOutstandingMinor = dashboard.ledger
        .filter(isPurchaseEntry)
        .filter((entry) => isPurchaseCoveredByPlan(entry))
        .reduce((sum, entry) => sum + memberOutstandingMinor(entry), 0n)

      remainingMinor = grossOutstandingMinor
    } else {
      // Payment doesn't match plan - use traditional overage calculation with BASE amount
      const baseAmount = memberLine.utilityShare
      const baseThresholdMinor = roundSuggestedPaymentMinor(input.kind, baseAmount.amountMinor)
      remainingMinor = input.paymentAmount.amountMinor - baseThresholdMinor
    }
  } else {
    // No plan or not utilities - use traditional overage calculation
    const baseAmount = input.kind === 'rent' ? memberLine.rentShare : memberLine.utilityShare
    const baseThresholdMinor = roundSuggestedPaymentMinor(input.kind, baseAmount.amountMinor)
    remainingMinor = input.paymentAmount.amountMinor - baseThresholdMinor
  }

  if (remainingMinor <= 0n) {
    return {
      allocations: [],
      resolutionMethod: input.kind === 'utilities' ? 'utilities_plan' : 'rent_plan',
      resolutionPlanId: utilityPlan?.id ?? null
    }
  }

  const purchaseEntries = dashboard.ledger
    .filter(isPurchaseEntry)
    .filter((entry) => isPurchaseCoveredByPlan(entry))
    .sort((left, right) => {
      const leftKey = `${left.originPeriod ?? ''}:${left.occurredAt ?? ''}:${left.id}`
      const rightKey = `${right.originPeriod ?? ''}:${right.occurredAt ?? ''}:${right.id}`
      return leftKey.localeCompare(rightKey)
    })

  const allocations: {
    purchaseId: string
    sourceKind?: 'purchase' | 'transfer'
    memberId: string
    amountMinor: bigint
  }[] = []

  for (const entry of purchaseEntries) {
    const outstandingMinor = memberOutstandingMinor(entry)
    if (outstandingMinor <= 0n) {
      continue
    }

    const allocatedMinor = remainingMinor >= outstandingMinor ? outstandingMinor : remainingMinor

    if (allocatedMinor <= 0n) {
      continue
    }

    allocations.push({
      purchaseId: entry.id,
      ...(entry.kind === 'transfer' ? { sourceKind: 'transfer' as const } : {}),
      memberId: input.memberId,
      amountMinor: allocatedMinor
    })
    remainingMinor -= allocatedMinor

    if (remainingMinor === 0n) {
      break
    }
  }

  return {
    allocations,
    resolutionMethod: input.kind === 'utilities' ? 'utilities_plan' : 'rent_plan',
    resolutionPlanId: utilityPlan?.id ?? null
  }
}

export interface FinanceCommandService {
  capturePaymentFundingContext(
    memberId: string,
    kind: FinancePaymentKind,
    period: string,
    currency: CurrencyCode
  ): Promise<PaymentFundingContext | undefined>
  reconcilePaymentPurchaseAllocations(paymentId: string): Promise<void>
  repayments: ReturnType<typeof createRepaymentService>
  contributions: ReturnType<typeof createContributionService>
  previewPurchasePosition(input: PurchasePositionRequest): Promise<PurchasePositionPreview>
  changePurchasePosition(
    input: PurchasePositionRequest & { revision: string }
  ): Promise<PurchasePositionPreview>
  purchaseReviews: PurchaseReviewDesk
  chipIns: ReturnType<typeof createChipInService>
  getMemberByTelegramUserId(telegramUserId: string): Promise<FinanceMemberRecord | null>
  listMembers(): Promise<readonly FinanceMemberRecord[]>
  listCycleHistory(): Promise<readonly FinanceCycleHistoryEntry[]>
  /** Read-only: every payment, purchase, bill and transfer of these months (YYYY-MM, inclusive). */
  listLedgerHistory(input: { fromPeriod: string; toPeriod: string }): Promise<LedgerHistory>
  getOpenCycle(): Promise<FinanceCycleRecord | null>
  ensureExpectedCycle(referenceInstant?: Temporal.Instant): Promise<FinanceCycleRecord>
  /** Prepare current/next-period rent for an advance payment without advancing the default period. */
  preparePaymentPeriod(period: string): Promise<FinanceDashboard | null>
  getAdminCycleState(periodArg?: string): Promise<FinanceAdminCycleState>
  openCycle(periodArg: string, currencyArg?: string): Promise<FinanceCycleRecord>
  closeCycle(periodArg?: string): Promise<FinanceCycleRecord | null>
  setRent(
    amountArg: string,
    currencyArg?: string,
    periodArg?: string,
    fxRateMicrosArg?: string
  ): Promise<{
    amount: Money
    currency: CurrencyCode
    period: string
    fxRateMicros?: bigint | null
  } | null>
  addUtilityBill(
    billName: string,
    amountArg: string,
    createdByMemberId: string,
    currencyArg?: string,
    periodArg?: string
  ): Promise<{
    amount: Money
    currency: CurrencyCode
    period: string
  } | null>
  addUtilityBills(
    entries: readonly {
      billName: string
      amountMajor: string
    }[],
    createdByMemberId: string,
    currencyArg?: string,
    periodArg?: string
  ): Promise<{
    entries: readonly {
      billName: string
      amount: Money
    }[]
    currency: CurrencyCode
    period: string
  } | null>
  updateUtilityBill(
    billId: string,
    billName: string,
    amountArg: string,
    currencyArg?: string
  ): Promise<{
    billId: string
    amount: Money
    currency: CurrencyCode
  } | null>
  deleteUtilityBill(billId: string): Promise<boolean>
  updatePurchase(
    purchaseId: string,
    description: string,
    amountArg: string,
    currencyArg?: string,
    split?: {
      mode: 'equal' | 'custom_amounts'
      participants: readonly {
        memberId: string
        included?: boolean
        shareAmountMajor?: string
      }[]
    },
    payerMemberId?: string,
    occurredOnArg?: string
  ): Promise<{
    purchaseId: string
    amount: Money
    currency: CurrencyCode
  } | null>
  addPurchase(
    description: string,
    amountArg: string,
    payerMemberId: string,
    currencyArg?: string,
    split?: {
      mode: 'equal' | 'custom_amounts'
      participants: readonly {
        memberId: string
        included?: boolean
        shareAmountMajor?: string
      }[]
    },
    occurredOnArg?: string,
    createdByMemberId?: string
  ): Promise<{
    purchaseId: string
    amount: Money
    currency: CurrencyCode
  }>
  deletePurchase(purchaseId: string): Promise<boolean>
  setPurchaseParticipation?(input: {
    purchaseId: string
    actorTelegramUserId: string
    included: boolean
  }): Promise<FinanceSavedPurchaseParticipationResult>
  addPayment(
    memberId: string,
    kind: FinancePaymentKind,
    amountArg: string,
    currencyArg?: string,
    periodArg?: string
  ): Promise<{
    paymentId: string
    amount: Money
    currency: CurrencyCode
    period: string
  } | null>
  closePaymentPeriod(input: {
    expectedRevision?: string
    periodArg: string
    kind: FinancePaymentKind
    actorMemberId: string
    memberIds?: readonly string[]
    allMembers?: boolean
  }): Promise<FinanceClosePaymentPeriodResult | null>
  updatePayment(
    paymentId: string,
    memberId: string,
    kind: FinancePaymentKind,
    amountArg: string,
    currencyArg?: string,
    actorMemberId?: string
  ): Promise<{
    paymentId: string
    amount: Money
    currency: CurrencyCode
  } | null>
  deletePayment(paymentId: string): Promise<boolean>
  /**
   * Removes a provider payment mark, and the gift saved with it. An admin removes any;
   * anyone else only one they paid or recorded, while its month is still open.
   */
  deleteUtilityVendorPaymentFact(
    factId: string,
    actor?: { memberId: string; isAdmin: boolean }
  ): Promise<boolean>
  getPayment(paymentId: string): Promise<FinancePaymentRecord | null>
  getPurchase(purchaseId: string): Promise<FinanceParsedPurchaseRecord | null>
  generateCurrentBillPlan(periodArg?: string): Promise<FinanceCurrentBillPlan | null>
  resolveUtilityBillAsPlanned(input: {
    memberId?: string
    actorMemberId?: string
    periodArg?: string
    allMembers?: boolean
  }): Promise<{
    period: string
    resolvedBillIds: readonly string[]
    resolvedAssignments: readonly {
      memberId: string
      displayName: string
      utilityBillId: string
      billName: string
      amount: Money
    }[]
    settledJustNow: boolean
    plan: FinanceDashboardUtilityBillingPlan | null
  } | null>
  /**
   * A payment straight to a bill's provider. Paying more than one still owes for the
   * month needs a word on the rest (`beyondShare`): given to the others as a
   * contribution, saved in the same write and removed with the payment, or left for
   * them to pay back.
   */
  recordUtilityVendorPayment(input: {
    utilityBillId: string
    payerMemberId: string
    actorMemberId?: string
    amountArg?: string
    currencyArg?: string
    periodArg?: string
    /** Stable per attempt (a UUID): a retry finds the payment, and its gift, saved. */
    requestId?: string
    beyondShare?: 'gift' | 'refund'
    /** The part beyond the payer's share as they were shown it; if it moved, nothing is saved. */
    expectedBeyondMinor?: bigint
  }): Promise<{
    period: string
    settledJustNow: boolean
    plan: FinanceDashboardUtilityBillingPlan | null
    /** What the payment came to beyond what the payer still owed for the month. */
    beyondMinor: bigint
    giftMinor: bigint
    /** True when this was a retry of a request already saved: nothing new was written. */
    replayed: boolean
    /** What this request saved, for telling the household; absent on a retry. */
    saved?: {
      billName: string
      amount: Money
      /** What is still to be paid on the bill after this payment. */
      billLeft: Money
    }
  } | null>
  recordUtilityReimbursement(input: {
    fromMemberId: string
    toMemberId: string
    actorMemberId?: string
    amountArg: string
    currencyArg?: string
    periodArg?: string
  }): Promise<{
    period: string
    plan: FinanceDashboardUtilityBillingPlan | null
  } | null>
  rebalanceUtilityPlan(periodArg?: string): Promise<FinanceDashboardUtilityBillingPlan | null>
  manuallyResolvePurchase(input: {
    purchaseId: string
    allocations: readonly {
      memberId: string
      amountMajor: string
    }[]
  }): Promise<{
    purchaseId: string
    resolvedAmount: Money
  }>
  generateDashboard(
    periodArg?: string,
    options?: {
      todayOverride?: string
    }
  ): Promise<FinanceDashboard | null>
  ensureDashboardMaterialized(
    periodArg?: string,
    options?: {
      todayOverride?: string
    }
  ): Promise<FinanceDashboard | null>
  /**
   * Redraw the utility plan from what members owe right now, keeping every
   * payment already made. Published plans are frozen on purpose, so this is the
   * explicit way to reissue one after the inputs moved underneath it.
   */
  refreshUtilityBillingPlan(periodArg?: string): Promise<FinanceDashboard | null>
  /**
   * An admin's override of the close-day rule: count a purchase that waits for a
   * later bill in the open one (or send it back), and redraw the open bill.
   */
  setPurchaseBill(input: {
    purchaseId: string
    intoOpenBill: boolean
  }): Promise<
    | { status: 'moved'; billingPeriod: string; dashboard: FinanceDashboard | null }
    | { status: 'not_found' | 'not_movable' }
  >
  /** The same redraw, computed and returned without being saved. */
  previewUtilityBillingPlanRefresh(periodArg?: string): Promise<FinanceDashboard | null>
  generateBillingAuditExport(periodArg?: string): Promise<FinanceBillingAuditExport | null>
  generateStatement(periodArg?: string): Promise<string | null>
}

export function createFinanceCommandService(
  rawDependencies: FinanceCommandServiceDependencies
): FinanceCommandService {
  const { dependencies, cache: operationCache } = withOperationReadCache(rawDependencies)
  const { repository, householdConfigurationRepository } = dependencies

  async function capturePaymentFundingContext(
    memberId: string,
    kind: FinancePaymentKind,
    period: string,
    currency: CurrencyCode
  ): Promise<PaymentFundingContext | undefined> {
    const cycle = await repository.getCycleByPeriod(period)
    if (!cycle) return undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      operationCache.reset()
      const before = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
      const context = await capturePaymentFundingContextOnce(memberId, kind, period, currency)
      const after = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
      if (before === after) return context ? { ...context, inputRevision: after } : undefined
    }
    throw new Error('Payment pricing changed; retry confirmation')
  }

  async function cashFundingRecords(cycleId: string, memberId: string, kind: FinancePaymentKind) {
    const manualIds = new Set(
      (await repository.listPaymentPurchaseAllocations())
        .filter((a) => a.resolutionMethod === 'manual')
        .map((a) => a.paymentRecordId)
    )
    return (await repository.listPaymentRecordsForCycle(cycleId)).filter(
      (p) => p.memberId === memberId && p.kind === kind && !manualIds.has(p.id)
    )
  }

  async function capturePaymentFundingContextOnce(
    memberId: string,
    kind: FinancePaymentKind,
    period: string,
    currency: CurrencyCode
  ): Promise<PaymentFundingContext | undefined> {
    const dashboard = await buildFinanceDashboard(dependencies, period, { skipPlanRebalance: true })
    const cycle = await repository.getCycleByPeriod(period)
    const line = dashboard?.members.find((m) => m.memberId === memberId)
    if (!dashboard || !cycle || !line) return undefined
    const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
      dependencies.householdId
    )
    const records = await cashFundingRecords(cycle.id, memberId, kind)
    const recordIds = new Set(records.map((p) => p.id))
    const prior = (await repository.listPaymentPurchaseAllocations()).filter(
      (a) => recordIds.has(a.paymentRecordId) && a.memberId === memberId
    )
    const plan = kind === 'utilities' ? dashboard.utilityBillingPlan : null
    const accounted = new Set(plan?.accountedPurchaseIds ?? [])
    const debts = dashboard.ledger
      .filter(
        (e) =>
          !e.reviewPending &&
          (e.kind === 'purchase' || e.kind === 'transfer') &&
          e.billingPeriod !== undefined &&
          e.billingPeriod <= dashboard.period &&
          (!plan || accounted.has(e.id) || e.billingPeriod < dashboard.period)
      )
      .sort((a, b) =>
        `${a.originPeriod ?? ''}:${a.occurredAt ?? ''}:${a.id}`.localeCompare(
          `${b.originPeriod ?? ''}:${b.occurredAt ?? ''}:${b.id}`
        )
      )
      .map((e) => ({
        purchaseId: e.id,
        sourceKind: e.kind === 'transfer' ? ('transfer' as const) : ('purchase' as const),
        amountMinor: (
          (e.outstandingByMember?.find((m) => m.memberId === memberId)?.amount.amountMinor ?? 0n) +
          prior.filter((a) => a.purchaseId === e.id).reduce((n, a) => n + a.amountMinor, 0n)
        ).toString()
      }))
      .filter((d) => BigInt(d.amountMinor) > 0n)
    let rateMicros = 1000000n
    if (currency !== cycle.currency) {
      rateMicros = (
        await resolveCycleExchangeRate({
          repository,
          exchangeRateProvider: dependencies.exchangeRateProvider,
          cycleId: cycle.id,
          sourceCurrency: currency,
          targetCurrency: cycle.currency,
          period: BillingPeriod.fromString(period),
          lockDay: kind === 'rent' ? settings.rentWarningDay : settings.utilitiesReminderDay,
          timezone: settings.timezone
        })
      ).rateMicros
    }
    const base = kind === 'utilities' ? line.utilityShare : line.rentShare
    return {
      policy: settings.paymentBalanceAdjustmentPolicy ?? 'utilities',
      currency: cycle.currency,
      rateMicros: rateMicros.toString(),
      baseMinor: roundSuggestedPaymentMinor(kind, base.amountMinor).toString(),
      targetMinor: (() => {
        const summary = plan?.memberSummaries.find((m) => m.memberId === memberId)
        return summary
          ? (summary.fairShare.amountMinor + (summary.rounding?.amountMinor ?? 0n)).toString()
          : null
      })(),
      planId: plan?.id ?? null,
      debts
    }
  }

  async function prepareFundingContexts(paymentId: string): Promise<void> {
    const anchor = await repository.getPaymentRecord(paymentId)
    if (!anchor) return
    const cycle = (await repository.listCycles()).find((c) => c.id === anchor.cycleId)
    if (!cycle || cycle.closedAt) return
    const records = (await cashFundingRecords(cycle.id, anchor.memberId, anchor.kind)).sort(
      (a, b) =>
        a.fundingPhase !== undefined && b.fundingPhase !== undefined
          ? a.fundingPhase < b.fundingPhase
            ? -1
            : a.fundingPhase > b.fundingPhase
              ? 1
              : 0
          : a.recordedAt.toString().localeCompare(b.recordedAt.toString()) ||
            a.id.localeCompare(b.id)
    )
    const allocations = await repository.listPaymentPurchaseAllocations()
    const plans = await repository.listUtilityBillingPlansForCycle(cycle.id)
    let cumulative = 0n
    for (const record of records) {
      let context =
        record.purchaseFundingContext ??
        (await capturePaymentFundingContext(
          record.memberId,
          record.kind,
          cycle.period,
          record.currency
        ))
      if (!context) continue
      cumulative += convertMoney(
        Money.fromMinor(record.amountMinor, record.currency),
        context.currency,
        BigInt(context.rateMicros)
      ).amountMinor
      if (record.purchaseFundingContext) continue
      const own = allocations.filter(
        (a) => a.paymentRecordId === record.id && a.memberId === record.memberId
      )
      const priorFunded = own.reduce((n, a) => n + a.amountMinor, 0n)
      const originalPlan = plans.find((p) => own.some((a) => a.resolutionPlanId === p.id))
      const original = originalPlan?.payload.memberSummaries.find(
        (m) => m.memberId === record.memberId
      )
      if (
        priorFunded > 0n &&
        own.every(
          (a) =>
            a.resolutionMethod === (record.kind === 'utilities' ? 'utilities_plan' : 'rent_plan')
        )
      ) {
        const target = original?.fairShareMinor ?? context.targetMinor
        const ids = new Set(originalPlan?.payload.purchaseIds ?? [])
        context = {
          ...context,
          policy: record.kind,
          targetMinor: target,
          planId: originalPlan?.id ?? context.planId,
          baseMinor:
            target !== null && cumulative >= BigInt(target)
              ? context.baseMinor
              : (cumulative > priorFunded ? cumulative - priorFunded : 0n).toString(),
          debts: context.debts.filter(
            (d) => ids.has(d.purchaseId) || own.some((a) => a.purchaseId === d.purchaseId)
          )
        }
      }
      await repository.setPaymentFundingContextIfMissing(record.id, context)
    }
  }

  async function reconcilePaymentPurchaseAllocations(paymentId: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const anchor = await repository.getPaymentRecord(paymentId)
      if (!anchor) return
      const cycle = (await repository.listCycles()).find((c) => c.id === anchor.cycleId)
      if (!cycle || cycle.closedAt) {
        await repository.clearPaymentReconciliationPending(anchor.id)
        return
      }
      await prepareFundingContexts(paymentId)
      const records = (await cashFundingRecords(cycle.id, anchor.memberId, anchor.kind)).sort(
        (a, b) =>
          a.fundingPhase !== undefined && b.fundingPhase !== undefined
            ? a.fundingPhase < b.fundingPhase
              ? -1
              : a.fundingPhase > b.fundingPhase
                ? 1
                : 0
            : a.recordedAt.toString().localeCompare(b.recordedAt.toString()) ||
              a.id.localeCompare(b.id)
      )
      const latest = records.at(-1)
      if (!latest) return
      if (records.some((p) => !p.purchaseFundingContext))
        throw new Error('Payment pricing context is unavailable')
      operationCache.reset()
      const sourceRevision = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
      const ids = new Set(records.map((p) => p.id))
      const allAllocations = await repository.listPaymentPurchaseAllocations()
      const prior = allAllocations.filter(
        (a) => ids.has(a.paymentRecordId) && a.memberId === anchor.memberId
      )
      const dashboard = await buildFinanceDashboard(dependencies, cycle.period, {
        skipPlanRebalance: true
      })
      if (!dashboard) throw new Error('Payment balance is unavailable')
      // A payment for this bill never funds one waiting for a later bill, even when
      // its saved debt list was taken while an admin had pulled that purchase in.
      const available = new Map(
        dashboard.ledger
          .filter(
            (e) =>
              !e.reviewPending &&
              (e.kind === 'purchase' || e.kind === 'transfer') &&
              (e.billingPeriod === undefined || e.billingPeriod <= cycle.period)
          )
          .map((e) => {
            const owned = prior
              .filter((a) => a.purchaseId === e.id)
              .reduce((n, a) => n + a.amountMinor, 0n)
            const outstanding =
              e.outstandingByMember?.find((m) => m.memberId === anchor.memberId)?.amount
                .amountMinor ?? 0n
            const original =
              e.originalShareByMember?.find((m) => m.memberId === anchor.memberId)?.amount
                .amountMinor ?? 0n
            const other = allAllocations
              .filter(
                (a) =>
                  a.purchaseId === e.id &&
                  a.memberId === anchor.memberId &&
                  !ids.has(a.paymentRecordId)
              )
              .reduce((n, a) => n + a.amountMinor, 0n)
            const cap = original > other ? original - other : 0n
            return [
              `${e.kind}:${e.id}`,
              outstanding + owned < cap ? outstanding + owned : cap
            ] as const
          })
      )
      const allocations = replayPaymentPurchaseFunding(
        records.map((p) => ({ ...p, purchaseFundingContext: p.purchaseFundingContext! })),
        available
      ).map((a) => ({
        purchaseId: a.purchaseId,
        amountMinor: a.amountMinor,
        memberId: anchor.memberId,
        ...(a.sourceKind === 'transfer' ? { sourceKind: a.sourceKind } : {})
      }))
      try {
        await repository.replacePaymentPurchaseAllocations({
          paymentRecordId: latest.id,
          cycleId: cycle.id,
          resolutionMethod: anchor.kind === 'utilities' ? 'utilities_plan' : 'rent_plan',
          resolutionPlanId: latest.purchaseFundingContext?.planId ?? null,
          allocations,
          replaceRecordIds: records.map((p) => p.id),
          expectedPricingRevision: sourceRevision,
          expectedPaymentRevision: paymentFundingRevision(records)
        })
        return
      } catch (error) {
        if (
          attempt === 2 ||
          !(error instanceof Error) ||
          !error.message.includes('Payment funding changed')
        )
          throw error
      }
    }
  }

  async function prepareOpenPaymentContexts(): Promise<void> {
    for (const cycle of await repository.listCycles()) {
      if (cycle.closedAt) continue
      const seen = new Set<string>()
      for (const receipt of await repository.listPaymentRecordsForCycle(cycle.id)) {
        const key = receipt.memberId + ':' + receipt.kind
        if (seen.has(key)) continue
        seen.add(key)
        await prepareFundingContexts(receipt.id)
      }
    }
  }

  async function recoverPendingPaymentBalances(cycleId: string): Promise<void> {
    const seen = new Set<string>()
    for (const record of await repository.listPendingPaymentReconciliations(cycleId)) {
      const key = record.memberId + ':' + record.kind
      if (seen.has(key)) continue
      seen.add(key)
      await reconcilePaymentPurchaseAllocations(record.id)
    }
  }

  async function ensureExpectedCycle(referenceInstant = nowInstant()): Promise<FinanceCycleRecord> {
    const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
      dependencies.householdId
    )
    const period = expectedOpenCyclePeriod(settings, referenceInstant).toString()
    let cycle = await repository.getCycleByPeriod(period)

    if (!cycle) {
      await repository.openCycle(period, settings.settlementCurrency)
      cycle = await repository.getCycleByPeriod(period)
    }

    if (!cycle) {
      throw new Error(`Failed to ensure billing cycle for period ${period}`)
    }

    // Close every past cycle, not just the newest open one: closing one at a time
    // left older cycles open forever, which made closedAt meaningless.
    const priorOpenPeriods = new Map(
      (await repository.listCycles())
        .filter((c) => c.period < period && !c.closedAt)
        .map((c) => [c.id, c.period])
    )
    const priorOpenIds = new Set(priorOpenPeriods.keys())
    if (priorOpenIds.size > 0) {
      const recovered = new Set<string>()
      for (const record of await repository.listPendingPaymentReconciliations()) {
        const key = record.cycleId + ':' + record.memberId + ':' + record.kind
        if (priorOpenIds.has(record.cycleId) && !recovered.has(key)) {
          recovered.add(key)
          // One stuck payment must not take every dashboard and reminder down with it:
          // its month stays open below and is retried on the next call.
          try {
            await reconcilePaymentPurchaseAllocations(record.id)
          } catch (error) {
            rawDependencies.logger?.error(
              {
                event: 'finance.pending_reconciliation_failed',
                householdId: dependencies.householdId,
                paymentId: record.id,
                period: priorOpenPeriods.get(record.cycleId),
                kind: record.kind,
                error
              },
              'A payment balance could not be reconciled; its month stays open'
            )
          }
        }
      }
      await repository.closeCyclesBeforePeriod(period, referenceInstant)
    }

    if (
      settings.rentAmountMinor !== null &&
      !(await repository.getRentRuleStartingAtPeriod(period))
    ) {
      await repository.saveRentRule(period, settings.rentAmountMinor, settings.rentCurrency, {
        overwriteExisting: false
      })
    }

    return cycle
  }

  async function ensureCycleForPeriod(
    settings: HouseholdBillingSettingsRecord,
    periodArg?: string
  ): Promise<FinanceCycleRecord> {
    if (!periodArg) {
      return ensureExpectedCycle()
    }

    const period = BillingPeriod.fromString(periodArg).toString()
    let cycle = await repository.getCycleByPeriod(period)
    if (!cycle) {
      await repository.openCycle(period, settings.settlementCurrency)
      cycle = await repository.getCycleByPeriod(period)
    }

    if (!cycle) {
      throw new Error(`Failed to ensure billing cycle for period ${period}`)
    }

    return cycle
  }

  function materializeDashboard(
    periodArg?: string,
    options?: {
      todayOverride?: string
    }
  ): Promise<FinanceDashboard | null> {
    return periodArg
      ? buildFinanceDashboard(dependencies, periodArg, {
          skipPlanRebalance: true,
          ...options
        })
      : ensureExpectedCycle().then(() =>
          buildFinanceDashboard(dependencies, undefined, {
            skipPlanRebalance: true,
            ...options
          })
        )
  }

  async function resolvePlannedUtilitiesForMember(input: {
    cycle: FinanceCycleRecord
    dashboard: FinanceDashboard
    utilityPlan: FinanceDashboardUtilityBillingPlan
    memberId: string
    actorMemberId?: string
    recordedAt: Instant
    existingVendorFacts: Awaited<
      ReturnType<FinanceRepository['listUtilityVendorPaymentFactsForCycle']>
    >
    existingPaymentRecords: Awaited<ReturnType<FinanceRepository['listPaymentRecordsForCycle']>>
  }): Promise<{ resolvedBillIds: readonly string[]; paymentRecorded: boolean }> {
    const plannedSummary = input.utilityPlan.memberSummaries.find(
      (summary) => summary.memberId === input.memberId
    )
    const categories = input.utilityPlan.categories.filter(
      (category) =>
        category.assignedMemberId === input.memberId && category.assignedAmount.amountMinor > 0n
    )
    if (!plannedSummary && categories.length === 0) {
      throw new Error('No planned utility bills assigned to this member')
    }

    const categoriesToRecord = categories
      .filter((category) => category.remainingAmount.amountMinor > 0n)
      .map((category) => {
        const remainingMinor = category.remainingAmount.amountMinor

        return {
          category,
          remainingMinor: remainingMinor > 0n ? remainingMinor : 0n
        }
      })
      .filter((item) => item.remainingMinor > 0n)

    const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
      dependencies.householdId
    )
    const normalizeAmount = async (amountMinor: bigint, currency: CurrencyCode) =>
      (
        await convertIntoCycleCurrency(dependencies, {
          cycle: input.cycle,
          period: BillingPeriod.fromString(input.dashboard.period),
          lockDay: settings.utilitiesReminderDay,
          timezone: settings.timezone,
          amount: Money.fromMinor(amountMinor, currency)
        })
      ).settlementAmount.amountMinor
    const existingUtilityPaymentMinor = (
      await Promise.all(
        input.existingPaymentRecords
          .filter((p) => p.memberId === input.memberId && p.kind === 'utilities')
          .map((p) => normalizeAmount(p.amountMinor, p.currency))
      )
    ).reduce((n, a) => n + a, 0n)
    const existingVendorPaidMinor = (
      await Promise.all(
        input.existingVendorFacts
          .filter((f) => f.payerMemberId === input.memberId)
          .map((f) => normalizeAmount(f.amountMinor, f.currency))
      )
    ).reduce((n, a) => n + a, 0n)
    let insertedMatchedPlanPaidMinor = 0n
    const insertedBillIds: string[] = []
    const insertedFactIds: string[] = []
    for (const { category, remainingMinor } of categoriesToRecord) {
      const fact = await repository.addUtilityVendorPaymentFactIfNew({
        cycleId: input.cycle.id,
        planId: input.utilityPlan.id,
        utilityBillId: category.utilityBillId,
        billName: category.billName,
        payerMemberId: input.memberId,
        amountMinor: remainingMinor,
        currency: input.dashboard.currency,
        plannedForMemberId: input.memberId,
        planVersion: input.utilityPlan.version,
        matchedPlan: true,
        recordedByMemberId: input.actorMemberId ?? input.memberId,
        recordedAt: input.recordedAt,
        idempotencyKey: `close-payment-period:${dependencies.householdId}:${input.cycle.id}:utility-vendor:${input.utilityPlan.id}:${category.utilityBillId}:${input.memberId}`
      })
      if (fact) {
        insertedMatchedPlanPaidMinor += fact.amountMinor
        insertedBillIds.push(category.utilityBillId)
        insertedFactIds.push(fact.id)
      }
    }

    const currentPlanPaymentIds = new Set(
      input.existingVendorFacts
        .filter(
          (fact) =>
            utilityFactMatchesPlan(fact, input.utilityPlan) &&
            fact.payerMemberId === input.memberId &&
            fact.paymentRecordId
        )
        .map((fact) => fact.paymentRecordId)
    )
    const ownFacts = input.existingVendorFacts.filter(
      (fact) => fact.payerMemberId === input.memberId
    )
    const onlyCurrentPlanFacts =
      ownFacts.length > 0 &&
      ownFacts.every((fact) => utilityFactMatchesPlan(fact, input.utilityPlan))
    const existingPaymentRecord =
      input.existingPaymentRecords
        .filter(
          (payment) =>
            payment.memberId === input.memberId &&
            payment.kind === 'utilities' &&
            (currentPlanPaymentIds.has(payment.id) ||
              (currentPlanPaymentIds.size === 0 && onlyCurrentPlanFacts))
        )
        .sort((left, right) =>
          (right.recordedAt.toString() ?? '').localeCompare(left.recordedAt.toString() ?? '')
        )[0] ??
      (existingVendorPaidMinor + insertedMatchedPlanPaidMinor <= existingUtilityPaymentMinor
        ? input.existingPaymentRecords
            .filter((p) => p.memberId === input.memberId && p.kind === 'utilities')
            .sort((a, b) => b.recordedAt.toString().localeCompare(a.recordedAt.toString()))[0]
        : undefined)
    // Payment records and the provider payments outside them are separate money. The
    // record takes in this member's plan payments not yet in a record, so it holds
    // what they put into the plan (what pays purchase debts is worked out from it),
    // and each payment still counts once. A payment off the plan or carrying a gift
    // stays on its own, so its payer can still take it back.
    const giftFactIds = new Set(
      (await repository.listContributions())
        .map((entry) => entry.vendorPaymentFactId)
        .filter((id): id is string => Boolean(id))
    )
    // A close that failed after saving its provider payments left them unlinked: they
    // are the rest this close pays, not money paid beside it.
    const closeFactKeyPrefix = `close-payment-period:${dependencies.householdId}:${input.cycle.id}:utility-vendor:${input.utilityPlan.id}:`
    const isEarlierCloseFact = (fact: (typeof input.existingVendorFacts)[number]) =>
      !fact.paymentRecordId &&
      fact.payerMemberId === input.memberId &&
      Boolean(fact.idempotencyKey?.startsWith(closeFactKeyPrefix))
    const earlierCloseFacts = input.existingVendorFacts.filter(isEarlierCloseFact)
    const earlierCloseMinor = (
      await Promise.all(
        earlierCloseFacts.map((fact) => normalizeAmount(fact.amountMinor, fact.currency))
      )
    ).reduce((n, a) => n + a, 0n)
    const unlinkedOwnFacts = input.existingVendorFacts.filter(
      (fact) =>
        !fact.paymentRecordId &&
        fact.payerMemberId === input.memberId &&
        utilityFactMatchesPlan(fact, input.utilityPlan) &&
        !giftFactIds.has(fact.id) &&
        !isEarlierCloseFact(fact)
    )
    const unlinkedOwnMinor = (
      await Promise.all(
        unlinkedOwnFacts.map((fact) => normalizeAmount(fact.amountMinor, fact.currency))
      )
    ).reduce((n, a) => n + a, 0n)
    // Money already in records with no provider payment behind it (a transfer, a
    // payment an admin entered) is part of what this close pays for: the plan counts
    // only provider payments, so the inserted rest still includes it.
    const linkedOwnMinor = (
      await Promise.all(
        input.existingVendorFacts
          .filter((fact) => fact.paymentRecordId && fact.payerMemberId === input.memberId)
          .map((fact) => normalizeAmount(fact.amountMinor, fact.currency))
      )
    ).reduce((n, a) => n + a, 0n)
    const plainRecordMinor =
      existingUtilityPaymentMinor > linkedOwnMinor
        ? existingUtilityPaymentMinor - linkedOwnMinor
        : 0n
    // That plain money pays only for the rest inserted now; the plan payments taken in
    // are money of their own.
    const effectivePaymentAmountMinor =
      unlinkedOwnMinor +
      (insertedMatchedPlanPaidMinor + earlierCloseMinor > plainRecordMinor
        ? insertedMatchedPlanPaidMinor + earlierCloseMinor - plainRecordMinor
        : 0n)
    const factIdsToCover = [
      ...new Set([
        ...insertedFactIds,
        ...earlierCloseFacts.map((fact) => fact.id),
        ...unlinkedOwnFacts.map((fact) => fact.id)
      ])
    ]
    // When records already hold enough plain money, the facts go into the latest
    // record with plain money left in it: never a rounding record, nor a confirmation
    // whose money is its own provider payment.
    const linkedMinorByRecordId = new Map<string, bigint>()
    for (const fact of input.existingVendorFacts) {
      if (!fact.paymentRecordId || fact.payerMemberId !== input.memberId) continue
      linkedMinorByRecordId.set(
        fact.paymentRecordId,
        (linkedMinorByRecordId.get(fact.paymentRecordId) ?? 0n) +
          (await normalizeAmount(fact.amountMinor, fact.currency))
      )
    }
    const ownRecordsLatestFirst = input.existingPaymentRecords
      .filter((record) => record.memberId === input.memberId && record.kind === 'utilities')
      .toSorted((a, b) => b.recordedAt.toString().localeCompare(a.recordedAt.toString()))
    let plainHolder: (typeof ownRecordsLatestFirst)[number] | undefined
    for (const record of ownRecordsLatestFirst) {
      if (record.isRoundingAdjustment) continue
      const plainMinor =
        (await normalizeAmount(record.amountMinor, record.currency)) -
        (linkedMinorByRecordId.get(record.id) ?? 0n)
      if (plainMinor > 0n) {
        plainHolder = record
        break
      }
    }
    // Allocate against the money the member actually put into this cycle, never the
    // plan target: when the cycle's bills are smaller than the member's adjusted
    // target, the target overstates the payment and purchase debt clears for free.
    // Cumulative (existing + inserted), not the inserted delta — on a repair or
    // re-resolve the delta is zero and the still-valid allocations would be dropped.
    const actualVendorPaidMinor = existingVendorPaidMinor + insertedMatchedPlanPaidMinor
    const pricing = await capturePaymentFundingContext(
      input.memberId,
      'utilities',
      input.dashboard.period,
      input.dashboard.currency
    )
    const allocationResult = await allocatePaymentPurchaseOverage({
      dependencies,
      cyclePeriod: input.dashboard.period,
      memberId: input.memberId,
      kind: 'utilities',
      paymentAmount: Money.fromMinor(actualVendorPaidMinor, input.dashboard.currency),
      settings,
      ...(existingPaymentRecord ? { reresolvePaymentRecordIds: [existingPaymentRecord.id] } : {})
    })
    const payment =
      effectivePaymentAmountMinor > 0n
        ? await repository.addPaymentRecordIfNew({
            cycleId: input.cycle.id,
            memberId: input.memberId,
            kind: 'utilities',
            amountMinor: effectivePaymentAmountMinor,
            currency: input.dashboard.currency,
            ...(pricing ? { purchaseFundingContext: pricing } : {}),
            recordedAt: input.recordedAt,
            idempotencyKey: `close-payment-period:${dependencies.householdId}:${input.cycle.id}:utilities:${input.utilityPlan.id}:${input.memberId}`
          })
        : (existingPaymentRecord ??
          (allocationResult.allocations.length > 0
            ? await repository.addPaymentRecordIfNew({
                cycleId: input.cycle.id,
                memberId: input.memberId,
                kind: 'utilities',
                amountMinor: 0n,
                currency: input.dashboard.currency,
                ...(pricing ? { purchaseFundingContext: pricing } : {}),
                recordedAt: input.recordedAt,
                idempotencyKey: `close-payment-period:${dependencies.householdId}:${input.cycle.id}:utilities:${input.utilityPlan.id}:${input.memberId}`
              })
            : undefined))

    if (payment) {
      const existingAllocations = await repository.listPaymentPurchaseAllocations()
      const existingPaymentAllocations = existingAllocations.filter(
        (allocation) => allocation.paymentRecordId === payment.id
      )
      if (allocationResult.allocations.length > 0 || existingPaymentAllocations.length === 0) {
        await repository.replacePaymentPurchaseAllocations({
          paymentRecordId: payment.id,
          cycleId: input.cycle.id,
          resolutionMethod: allocationResult.resolutionMethod,
          resolutionPlanId: allocationResult.resolutionPlanId,
          allocations: allocationResult.allocations
        })
      }
    }
    // Every fact this close covers goes into a record, or it would count on its own
    // on top of the money that covers it.
    const linkTarget =
      effectivePaymentAmountMinor > 0n
        ? payment
        : (plainHolder ??
          payment ??
          ownRecordsLatestFirst.find((record) => !record.isRoundingAdjustment) ??
          ownRecordsLatestFirst[0])
    if (linkTarget && factIdsToCover.length > 0)
      await repository.attachUtilityVendorPaymentFactsToPayment({
        factIds: factIdsToCover,
        paymentRecordId: linkTarget.id
      })
    if (payment) await reconcilePaymentPurchaseAllocations(payment.id)

    return {
      resolvedBillIds: [...new Set(insertedBillIds)],
      paymentRecorded: Boolean(payment && !existingPaymentRecord)
    }
  }

  /**
   * A closed month's plan already charged its payer for purchase debt, and while
   * that payment was unrecorded the debt stayed outstanding — so the open month's
   * plan charges it a second time. Recording the payment late clears the debt;
   * redraw the open plan so the second charge goes away. Payments already made
   * against it count as coverage, the same as any redraw after publication.
   */
  async function redrawOpenPlanAfterLatePayment(
    cycle: FinanceCycleRecord,
    recordedCount: number
  ): Promise<string | null> {
    if (!cycle.closedAt || recordedCount === 0) return null
    const openCycle = await getDefaultOpenCycle(dependencies)
    if (!openCycle || openCycle.id === cycle.id) return null
    await buildFinanceDashboard(dependencies, openCycle.period, { forcePlanRefresh: true })
    return openCycle.period
  }

  async function reconcilePurchaseEdit(
    existingPurchase: FinanceParsedPurchaseRecord | null,
    updated: FinanceParsedPurchaseRecord
  ) {
    await invalidateUtilityBillingPlansForPurchaseBills(
      dependencies,
      existingPurchase ? [existingPurchase, updated] : [updated]
    )
    const current = await getDefaultOpenCycle(dependencies)
    if (current) {
      const seen = new Set<string>()
      for (const receipt of await repository.listPaymentRecordsForCycle(current.id)) {
        const key = receipt.memberId + ':' + receipt.kind
        if (seen.has(key)) continue
        seen.add(key)
        await reconcilePaymentPurchaseAllocations(receipt.id)
      }
    }
  }

  async function positionSource(input: Omit<PurchasePositionRequest, 'position'>) {
    const [purchase, members, settings, chipIn] = await Promise.all([
      repository.getParsedPurchase(input.purchaseId),
      householdConfigurationRepository.listHouseholdMembers(dependencies.householdId),
      householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
      repository.getChipIn(input.purchaseId)
    ])
    if (!settings.purchaseReviewEnabled || settings.paymentBalanceAdjustmentPolicy === 'separate')
      throw new PurchasePositionError('disabled')
    if (
      !purchase ||
      (purchase.billingPeriodOverride ??
        purchase.billingPeriod ??
        purchaseBillingPeriod({
          recordedAt: purchase.recordedAt,
          timezone: settings.timezone,
          closeDay: settings.utilitiesReminderDay
        }).toString()) !== input.billingPeriod
    )
      throw new FinanceWriteRefusedError('Purchase changed', 'state_changed')
    return { purchase, members, chipIn }
  }

  async function positionChange(input: PurchasePositionRequest) {
    const { purchase, members, chipIn } = await positionSource(input)
    const { preview, preserved, answer, activeIds, split } = calculatePurchasePosition(
      input,
      purchase,
      members,
      chipIn
    )
    const normalized = normalizePurchaseMutationSplit({
      amount: Money.fromMinor(purchase.amountMinor, purchase.currency),
      payerMemberId: purchase.payerMemberId,
      members,
      preserved,
      split
    })
    return { preview, answer, activeIds, normalized, chipIn, purchase }
  }

  const service: FinanceCommandService = {
    capturePaymentFundingContext,
    reconcilePaymentPurchaseAllocations,
    contributions: createContributionService({
      repository: rawDependencies.repository,
      async context() {
        operationCache.reset()
        const [settings, members] = await Promise.all([
          householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
          householdConfigurationRepository.listHouseholdMembers(dependencies.householdId)
        ])
        const cycle = await getDefaultOpenCycle(dependencies)
        return {
          currency: cycle?.currency ?? settings.settlementCurrency,
          openPeriod: cycle?.period ?? null,
          policy: settings.paymentBalanceAdjustmentPolicy ?? 'utilities',
          members,
          async openAmounts() {
            if (!cycle) return null
            // The plan as the next redraw draws it: a stored one can still miss a
            // contribution saved a moment ago, and would let a second one through.
            // With no plan saved yet, the regular build draws one fresh, from them all.
            const plan =
              (
                await buildFinanceDashboard(dependencies, cycle.period, {
                  previewPlanRefresh: true
                })
              )?.utilityBillingPlan ??
              (await buildFinanceDashboard(dependencies, cycle.period))?.utilityBillingPlan
            if (!plan || plan.memberSummaries.length === 0) return null
            return new Map(
              plan.memberSummaries.map((summary) => [
                summary.memberId,
                summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor
              ])
            )
          },
          async state() {
            if (!cycle) return null
            const [facts, contributions] = await Promise.all([
              repository.listUtilityVendorPaymentFactsForCycle(cycle.id),
              repository.listContributions()
            ])
            return {
              cycleId: cycle.id,
              factIds: facts.map((fact) => fact.id),
              contributionIds: contributions
                .filter((entry) => entry.period === cycle.period)
                .map((entry) => entry.id)
            }
          }
        }
      },
      // Contributions only move amounts, so a locked or settled plan would keep the
      // old ones: redraw it, counting what was already paid against it.
      async changed() {
        operationCache.reset()
        const cycle = await getDefaultOpenCycle(dependencies)
        if (cycle)
          await buildFinanceDashboard(dependencies, cycle.period, { forcePlanRefresh: true })
      }
    }),
    async previewPurchasePosition(input) {
      return (await positionChange(input)).preview
    },
    async changePurchasePosition(input) {
      const { preview, answer, activeIds, normalized, chipIn, purchase } =
        await positionChange(input)
      if (input.revision !== preview.revision)
        throw new FinanceWriteRefusedError('Split changed', 'state_changed')
      // A held bill stays open across rollover. The locked write still verifies
      // its own cycle and refuses released or closed reviews.
      const currentPeriod = (await getDefaultOpenCycle(dependencies))?.period
      const openPeriod =
        currentPeriod && input.billingPeriod < currentPeriod ? input.billingPeriod : currentPeriod
      if (chipIn && !openPeriod) throw new FinanceWriteRefusedError('No open bill', 'state_changed')
      await prepareOpenPaymentContexts()
      const updated = await repository.updateParsedPurchase({
        purchaseId: purchase.id,
        amountMinor: purchase.amountMinor,
        currency: purchase.currency,
        description: purchase.description,
        ...normalized,
        reviewChange: {
          memberId: input.memberId,
          billingPeriod: input.billingPeriod,
          previous: purchase,
          activeIds,
          shareMinor: preview.shareMinor
        },
        ...(answer && chipIn && openPeriod
          ? {
              chipInWrite: {
                previous: chipIn,
                coreVersion: purchase.coreVersion,
                activeMemberIds: activeIds,
                openPeriod,
                change: { action: 'choose' as const, memberId: input.memberId, choice: answer }
              }
            }
          : {})
      })
      if (!updated) throw new FinanceWriteRefusedError('Purchase changed', 'state_changed')
      await reconcilePurchaseEdit(purchase, updated)
      return preview
    },
    purchaseReviews: createPurchaseReviewDesk({
      reviews: rawDependencies.repository.purchaseReviews,
      async context() {
        const [members, cycle, settings] = await Promise.all([
          rawDependencies.householdConfigurationRepository.listHouseholdMembers(
            dependencies.householdId
          ),
          getDefaultOpenCycle(rawDependencies),
          rawDependencies.householdConfigurationRepository.getHouseholdBillingSettings(
            dependencies.householdId
          )
        ])
        return {
          enabled:
            settings.purchaseReviewEnabled === true &&
            resolvedPaymentBalanceAdjustmentPolicy(settings) !== 'separate',
          openPeriod: cycle?.period ?? null,
          acceptingPeriod: purchaseBillingPeriod({
            recordedAt: nowInstant(),
            timezone: settings.timezone,
            closeDay: settings.utilitiesReminderDay
          }).toString(),
          members
        }
      },
      async refreshBill(billingPeriod) {
        await publicService.generateDashboard(billingPeriod)
      },
      async positionOptions(input) {
        const { purchase, members, chipIn } = await positionSource(input)
        return purchasePositionOptions(input, purchase, members, chipIn)
      },
      previewPosition: (input) => publicService.previewPurchasePosition(input),
      changePosition: (input) => publicService.changePurchasePosition(input),
      settledPurchaseIds: async () =>
        new Set(
          (await rawDependencies.repository.listPaymentPurchaseAllocations()).map(
            (allocation) => allocation.purchaseId
          )
        ),
      async postpone(input) {
        const before = await rawDependencies.repository.getParsedPurchase(input.purchaseId)
        if (!before) return false
        const settings =
          await rawDependencies.householdConfigurationRepository.getHouseholdBillingSettings(
            dependencies.householdId
          )
        const moved = await rawDependencies.repository.setPurchaseBillingPeriodOverride({
          purchaseId: input.purchaseId,
          // Going back to the bill it was confirmed into needs no override.
          billingPeriodOverride:
            assignedBillingPeriod(before, settings) === input.to ? null : input.to,
          openPeriod: input.from,
          postponeReview: { coreVersion: input.coreVersion }
        })
        if (!moved) return false
        const after = await rawDependencies.repository.getParsedPurchase(input.purchaseId)
        if (after) await reconcilePurchaseEdit(before, after)
        return true
      }
    }),
    chipIns: createChipInService({
      repository: rawDependencies.repository,
      async context() {
        operationCache.reset()
        const [members, cycle, settings] = await Promise.all([
          householdConfigurationRepository.listHouseholdMembers(dependencies.householdId),
          getDefaultOpenCycle(dependencies),
          householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId)
        ])
        return {
          members,
          openPeriod: cycle?.period ?? null,
          preserveInactive:
            settings.purchaseReviewEnabled === true &&
            settings.paymentBalanceAdjustmentPolicy !== 'separate'
        }
      },
      billClosed: async (period) =>
        Boolean((await rawDependencies.repository.getCycleByPeriod(period))?.closedAt),
      purchase: (purchaseId) => rawDependencies.repository.getParsedPurchase(purchaseId),
      async saveSplit(purchase, shares, chipInWrite) {
        const members = await householdConfigurationRepository.listHouseholdMembers(
          dependencies.householdId
        )
        const amount = Money.fromMinor(purchase.amountMinor, purchase.currency)
        const split = normalizePurchaseMutationSplit({
          amount,
          payerMemberId: purchase.payerMemberId,
          members,
          preserved: new Map(
            (purchase.participants ?? [])
              .filter((row) => row.included !== false)
              .map((row) => [row.memberId, row.shareAmountMinor ?? 0n])
          ),
          split: {
            mode: shares ? 'custom_amounts' : 'equal',
            participants: [
              ...new Set([...chipInWrite.activeMemberIds, ...(shares?.keys() ?? [])])
            ].map((memberId) => {
              if (!shares) return { memberId, included: true }
              const minor = shares.get(memberId) ?? 0n
              return minor > 0n
                ? {
                    memberId,
                    included: true,
                    shareAmountMajor: Money.fromMinor(minor, purchase.currency).toMajorString()
                  }
                : { memberId, included: false }
            })
          }
        })
        await prepareOpenPaymentContexts()
        const updated = await repository
          .updateParsedPurchase({
            purchaseId: purchase.id,
            amountMinor: purchase.amountMinor,
            currency: purchase.currency,
            description: purchase.description,
            ...split,
            chipInWrite
          })
          .catch((error: unknown) => {
            if (error instanceof FinanceWriteRefusedError && error.reason === 'state_changed')
              throw new ChipInError('Chip-in changed', 'stale')
            throw error
          })
        if (!updated) throw new ChipInError('Purchase not found', 'not_found')
        await reconcilePurchaseEdit(purchase, updated)
      }
    }),
    repayments: createRepaymentService({
      repository: rawDependencies.repository,
      async context() {
        operationCache.reset()
        const [settings, members] = await Promise.all([
          householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
          householdConfigurationRepository.listHouseholdMembers(dependencies.householdId)
        ])
        const cycle = await getDefaultOpenCycle(dependencies)
        return {
          currency: cycle?.currency ?? settings.settlementCurrency,
          timezone: settings.timezone,
          members
        }
      },
      async credit(memberId) {
        await ensureExpectedCycle()
        const [dashboard, settings] = await Promise.all([
          buildFinanceDashboard(rawDependencies),
          householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId)
        ])
        const member = dashboard?.members.find((entry) => entry.memberId === memberId)
        const offset = member?.purchaseOffset.amountMinor ?? 0n
        if (!member || offset >= 0n) return 0n
        // This month's bill already pays out the credit by asking the member for less,
        // down to zero. Only what that cannot absorb is left to ask for directly.
        const policy = resolvedPaymentBalanceAdjustmentPolicy(settings)
        const absorbedMinor =
          policy === 'utilities'
            ? member.utilityShare.amountMinor
            : policy === 'rent'
              ? member.rentShare.amountMinor
              : 0n
        const leftMinor = -offset - absorbedMinor
        return leftMinor > 0n ? leftMinor : 0n
      }
    }),
    getMemberByTelegramUserId(telegramUserId) {
      return repository.getMemberByTelegramUserId(telegramUserId)
    },

    listMembers() {
      return repository.listMembers()
    },

    async listLedgerHistory(input) {
      const settings =
        await dependencies.householdConfigurationRepository.getHouseholdBillingSettings(
          dependencies.householdId
        )
      return listLedgerHistory({
        repository,
        timezone: settings.timezone,
        billingPeriodOf: (purchase) =>
          purchase.billingPeriodOverride ?? assignedBillingPeriod(purchase, settings),
        ...input
      })
    },

    async listCycleHistory() {
      const [cycles, openCycle] = await Promise.all([
        repository.listCycles(),
        getDefaultOpenCycle(dependencies)
      ])
      const closedCycles = cycles
        .filter((cycle) => cycle.id !== openCycle?.id)
        .sort((left, right) => right.period.localeCompare(left.period))

      const snapshots = new Map(
        (
          await repository.listSettlementSnapshotsForCycles(closedCycles.map((cycle) => cycle.id))
        ).map((snapshot) => [snapshot.cycleId, snapshot])
      )
      let legacyInputs:
        | Promise<{
            members: readonly FinanceMemberRecord[]
            purchases: readonly FinanceParsedPurchaseRecord[]
          }>
        | undefined
      const history = await Promise.all(
        closedCycles.map(async (cycle) => {
          const snapshot = snapshots.get(cycle.id)
          if (!snapshot) {
            return null
          }

          const frozen = parseFrozenCycleHistory({ cycle, snapshot })
          if (frozen) return frozen

          legacyInputs ??= Promise.all([
            repository.listMembers(),
            repository.listParsedPurchases()
          ]).then(([members, purchases]) => ({ members, purchases }))
          return buildLegacyCycleHistory({
            repository,
            cycle,
            snapshot,
            ...(await legacyInputs)
          })
        })
      )

      return history.filter((entry): entry is FinanceCycleHistoryEntry => entry !== null)
    },

    getOpenCycle() {
      return getDefaultOpenCycle(dependencies)
    },

    ensureExpectedCycle(referenceInstant) {
      return ensureExpectedCycle(referenceInstant)
    },

    async preparePaymentPeriod(periodArg) {
      const period = BillingPeriod.fromString(periodArg).toString()
      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const expected = expectedOpenCyclePeriod(settings, nowInstant())
      const existing = await repository.getCycleByPeriod(period)
      if (!existing && period !== expected.toString() && period !== expected.next().toString())
        return null

      // Keep the normal cycle available before preparing an upcoming one. All
      // default reads continue to select it by the household date, not creation order.
      await ensureExpectedCycle()
      await ensureCycleForPeriod(settings, period)
      if (settings.rentAmountMinor !== null) {
        await repository.saveRentRule(period, settings.rentAmountMinor, settings.rentCurrency, {
          overwriteExisting: false
        })
      }
      return materializeDashboard(period)
    },

    async getAdminCycleState(periodArg) {
      const period = periodArg ? BillingPeriod.fromString(periodArg).toString() : null
      const cycle = period ? await repository.getCycleByPeriod(period) : await ensureExpectedCycle()
      const requestedPeriod = period ?? cycle?.period ?? null

      if (!requestedPeriod) {
        return {
          cycle: null,
          rentRule: null,
          utilityBills: []
        }
      }

      const [rentRule, utilityBills] = await Promise.all([
        repository.getRentRuleStartingAtPeriod(requestedPeriod),
        cycle ? repository.listUtilityBillsForCycle(cycle.id) : Promise.resolve([])
      ])

      return {
        cycle,
        rentRule,
        utilityBills: utilityBills.map((bill) => ({
          id: bill.id,
          billName: bill.billName,
          amount: Money.fromMinor(bill.amountMinor, bill.currency),
          currency: bill.currency,
          createdByMemberId: bill.createdByMemberId,
          createdAt: bill.createdAt
        }))
      }
    },

    async openCycle(periodArg, currencyArg) {
      const period = BillingPeriod.fromString(periodArg).toString()
      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const currency = parseCurrency(currencyArg, settings.settlementCurrency)

      await repository.openCycle(period, currency)

      const cycle = await repository.getCycleByPeriod(period)
      if (!cycle) {
        throw new Error(`Failed to load billing cycle for period ${period}`)
      }

      return cycle
    },

    async closeCycle(periodArg) {
      const cycle = await getCycleByPeriodOrLatest(dependencies, periodArg)
      if (!cycle || cycle.closedAt) return cycle
      for (let attempt = 0; attempt < 3; attempt++) {
        await recoverPendingPaymentBalances(cycle.id)
        operationCache.reset()
        const before = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
        const dashboard = await buildFinanceDashboard(dependencies, cycle.period, {
          freezeCycle: true
        })
        if (dashboard?.purchaseReview)
          throw new FinanceWriteRefusedError('Purchase review pending', 'state_changed')
        if (!dashboard)
          throw new Error(`Failed to materialize final dashboard for cycle ${cycle.period}`)
        const after = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
        if (before !== after) continue
        try {
          await repository.closeCycle(cycle.id, nowInstant(), after)
          return cycle
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('Payment pricing changed'))
            throw error
        }
      }
      throw new Error('Payment pricing changed; retry closing the period')
    },

    async setRent(amountArg, currencyArg, periodArg, fxRateMicrosArg) {
      const [settings, cycle] = await Promise.all([
        householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
        periodArg ? Promise.resolve(null) : ensureExpectedCycle()
      ])
      const period = periodArg ?? cycle?.period
      if (!period) {
        return null
      }

      const currency = parseCurrency(currencyArg, settings.rentCurrency)
      const amount = Money.fromMajor(amountArg, currency)

      await repository.saveRentRule(
        BillingPeriod.fromString(period).toString(),
        amount.amountMinor,
        currency
      )

      const targetCycle =
        cycle ?? (await repository.getCycleByPeriod(BillingPeriod.fromString(period).toString()))
      const targetRateMicros =
        fxRateMicrosArg && /^\d+$/.test(fxRateMicrosArg) ? BigInt(fxRateMicrosArg) : null

      if (targetCycle && targetRateMicros && currency !== targetCycle.currency) {
        await repository.saveCycleExchangeRate({
          cycleId: targetCycle.id,
          sourceCurrency: currency,
          targetCurrency: targetCycle.currency,
          rateMicros: targetRateMicros,
          effectiveDate: billingPeriodLockDate(
            BillingPeriod.fromString(period),
            settings.rentWarningDay
          ).toString(),
          source: 'nbg'
        })
      }

      return {
        amount,
        currency,
        period: BillingPeriod.fromString(period).toString(),
        fxRateMicros: targetRateMicros
      }
    },

    async addUtilityBill(billName, amountArg, createdByMemberId, currencyArg, periodArg) {
      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const targetCycle = await ensureCycleForPeriod(settings, periodArg)

      const currency = parseCurrency(currencyArg, settings.settlementCurrency)
      const amount = Money.fromMajor(amountArg, currency)

      await repository.addUtilityBill({
        cycleId: targetCycle.id,
        billName,
        amountMinor: amount.amountMinor,
        currency,
        createdByMemberId
      })
      await invalidateUtilityBillingPlanForCycle(repository, targetCycle.id)

      return {
        amount,
        currency,
        period: targetCycle.period
      }
    },

    async addUtilityBills(entries, createdByMemberId, currencyArg, periodArg) {
      if (entries.length === 0) {
        return null
      }

      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const targetCycle = await ensureCycleForPeriod(settings, periodArg)
      const currency = parseCurrency(currencyArg, settings.settlementCurrency)

      const savedEntries: { billName: string; amount: Money }[] = []
      for (const entry of entries) {
        const amount = Money.fromMajor(entry.amountMajor, currency)
        await repository.addUtilityBill({
          cycleId: targetCycle.id,
          billName: entry.billName,
          amountMinor: amount.amountMinor,
          currency,
          createdByMemberId
        })
        savedEntries.push({ billName: entry.billName, amount })
      }

      // Recompute the plan once for the whole batch instead of per bill.
      await invalidateUtilityBillingPlanForCycle(repository, targetCycle.id)

      return {
        entries: savedEntries,
        currency,
        period: targetCycle.period
      }
    },

    async updateUtilityBill(billId, billName, amountArg, currencyArg) {
      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const currency = parseCurrency(currencyArg, settings.settlementCurrency)
      const amount = Money.fromMajor(amountArg, currency)
      const updated = await repository.updateUtilityBill({
        billId,
        billName,
        amountMinor: amount.amountMinor,
        currency
      })

      if (!updated) {
        return null
      }
      await invalidateCurrentUtilityBillingPlan(dependencies)

      return {
        billId: updated.id,
        amount,
        currency
      }
    },

    async deleteUtilityBill(billId) {
      const deleted = await repository.deleteUtilityBill(billId)
      if (deleted) {
        await invalidateCurrentUtilityBillingPlan(dependencies)
      }

      return deleted
    },

    async updatePurchase(
      purchaseId,
      description,
      amountArg,
      currencyArg,
      split,
      payerMemberId,
      occurredOnArg
    ) {
      const [settings, members, existingPurchase] = await Promise.all([
        householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
        householdConfigurationRepository.listHouseholdMembers(dependencies.householdId),
        repository.getParsedPurchase(purchaseId)
      ])
      if (!existingPurchase && !payerMemberId) {
        return null
      }

      const currency = parseCurrency(currencyArg, settings.settlementCurrency)
      const amount = Money.fromMajor(amountArg, currency)
      preventImplicitCustomPurchaseAmountChange({
        existingPurchase,
        amount,
        currency,
        split
      })
      const normalizedSplit = normalizePurchaseMutationSplit({
        amount,
        payerMemberId: payerMemberId ?? existingPurchase!.payerMemberId,
        split,
        members
      })

      await prepareOpenPaymentContexts()
      const updated = await repository.updateParsedPurchase({
        purchaseId,
        amountMinor: amount.amountMinor,
        currency,
        description: description.trim().length > 0 ? description.trim() : null,
        ...(payerMemberId
          ? {
              payerMemberId
            }
          : {}),
        ...(occurredOnArg
          ? {
              occurredAt: purchaseOccurredAtFromDate({
                occurredOn: occurredOnArg,
                timezone: settings.timezone
              })
            }
          : {}),
        ...(split
          ? {
              splitMode: normalizedSplit.splitMode,
              participants: normalizedSplit.participants
            }
          : {})
      })

      if (!updated) {
        return null
      }

      await reconcilePurchaseEdit(existingPurchase, updated)

      return {
        purchaseId: updated.id,
        amount,
        currency
      }
    },

    async addPurchase(
      description,
      amountArg,
      payerMemberId,
      currencyArg,
      split,
      occurredOnArg,
      createdByMemberId
    ) {
      const [settings, members] = await Promise.all([
        householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
        householdConfigurationRepository.listHouseholdMembers(dependencies.householdId)
      ])
      const currency = parseCurrency(currencyArg, settings.settlementCurrency)
      const amount = Money.fromMajor(amountArg, currency)
      const normalizedSplit = normalizePurchaseMutationSplit({
        amount,
        payerMemberId,
        split,
        members
      })

      const openCycle = await getDefaultOpenCycle(dependencies)
      if (!openCycle) {
        throw new DomainError(DOMAIN_ERROR_CODE.INVALID_SETTLEMENT_INPUT, 'No open billing cycle')
      }

      const created = await repository.addParsedPurchase({
        cycleId: openCycle.id,
        createdByMemberId: createdByMemberId ?? payerMemberId,
        payerMemberId,
        amountMinor: amount.amountMinor,
        currency,
        description: description.trim().length > 0 ? description.trim() : null,
        occurredAt: occurredOnArg
          ? purchaseOccurredAtFromDate({
              occurredOn: occurredOnArg,
              timezone: settings.timezone
            })
          : nowInstant(),
        ...(split
          ? {
              splitMode: normalizedSplit.splitMode,
              participants: normalizedSplit.participants
            }
          : {})
      })

      await invalidateUtilityBillingPlansForPurchaseBills(dependencies, [created])

      return {
        purchaseId: created.id,
        amount,
        currency
      }
    },

    async deletePurchase(purchaseId) {
      await prepareOpenPaymentContexts()
      const purchase = await repository.getParsedPurchase(purchaseId)
      const deleted = await repository.deleteParsedPurchase(purchaseId)
      if (deleted) {
        await invalidateUtilityBillingPlansForPurchaseBills(
          dependencies,
          purchase ? [purchase] : []
        )
      }

      return deleted
    },

    async setPurchaseParticipation(input) {
      await prepareOpenPaymentContexts()
      const result = await repository.setSavedPurchaseParticipation(input)
      if (result.status === 'updated') {
        const purchase = await repository.getParsedPurchase(input.purchaseId)
        await invalidateUtilityBillingPlansForPurchaseBills(
          dependencies,
          purchase ? [purchase] : []
        )
      }
      return result
    },

    async addPayment(memberId, kind, amountArg, currencyArg, periodArg) {
      const [settings, members, memberPresenceDays] = await Promise.all([
        householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
        householdConfigurationRepository.listHouseholdMembers(dependencies.householdId),
        householdConfigurationRepository.listHouseholdMemberPresenceDays?.(
          dependencies.householdId
        ) ?? Promise.resolve([])
      ])
      const currentCycle = periodArg
        ? await repository.getCycleByPeriod(BillingPeriod.fromString(periodArg).toString())
        : await ensureExpectedCycle()

      if (!currentCycle) {
        return null
      }

      const currency = parseCurrency(currencyArg, settings.settlementCurrency)
      const amount = Money.fromMajor(amountArg, currency)

      if (periodArg) {
        const explicitRemainingMinor = await getCycleKindBaseRemaining({
          dependencies,
          cycle: currentCycle,
          members,
          memberPresenceDays,
          settings,
          memberId,
          kind
        })
        if (explicitRemainingMinor === 0n) {
          throw new Error('Payment period is already settled')
        }
      }

      const paymentTargets = periodArg
        ? [
            {
              cycle: currentCycle,
              baseRemainingMinor: 0n,
              allowOverflow: true
            }
          ]
        : await resolveAutomaticPaymentTargets({
            dependencies,
            currentCycle,
            members,
            memberPresenceDays,
            settings,
            memberId,
            kind
          })

      if (!periodArg && paymentTargets.every((target) => target.cycle.id === currentCycle.id)) {
        const currentCycleRemainingMinor = await getCycleKindBaseRemaining({
          dependencies,
          cycle: currentCycle,
          members,
          memberPresenceDays,
          settings,
          memberId,
          kind
        })
        if (currentCycleRemainingMinor === 0n) {
          throw new Error('Payment period is already settled')
        }
      }

      let remainingMinor = amount.amountMinor
      let firstPayment: Awaited<ReturnType<FinanceRepository['addPaymentRecord']>> | null = null

      for (const target of paymentTargets) {
        if (remainingMinor <= 0n) {
          break
        }

        const amountMinor =
          target.allowOverflow || target.baseRemainingMinor <= 0n
            ? remainingMinor
            : remainingMinor > target.baseRemainingMinor
              ? target.baseRemainingMinor
              : remainingMinor

        if (amountMinor <= 0n) {
          continue
        }

        const payment = await repository.addPaymentRecord({
          ...(await capturePaymentFundingContext(
            memberId,
            kind,
            target.cycle.period,
            currency
          ).then((c) => (c ? { purchaseFundingContext: c } : {}))),
          cycleId: target.cycle.id,
          memberId,
          kind,
          amountMinor,
          currency,
          recordedAt: nowInstant()
        })
        if (!firstPayment) {
          firstPayment = payment
        }

        if (target.allowOverflow) {
          try {
            await reconcilePaymentPurchaseAllocations(payment.id)
          } catch {
            /* The saved receipt retains durable pending work. */
          }
        } else {
          await repository.clearPaymentReconciliationPending(payment.id)
        }

        remainingMinor -= amountMinor
      }

      if (!firstPayment) {
        return null
      }

      return {
        paymentId: firstPayment.id,
        amount,
        currency,
        period: firstPayment.cyclePeriod ?? currentCycle.period
      }
    },

    async closePaymentPeriod(input) {
      if (rawDependencies.repository.withPaymentClose) {
        return rawDependencies.repository.withPaymentClose(input.periodArg, (locked, households) =>
          createFinanceCommandService({
            ...rawDependencies,
            repository: locked,
            householdConfigurationRepository: households
          }).closePaymentPeriod(input)
        )
      }
      const dashboard = await buildFinanceDashboard(dependencies, input.periodArg)
      if (!dashboard) {
        return null
      }

      const cycle = await repository.getCycleByPeriod(dashboard.period)
      if (!cycle) {
        return null
      }

      if (dashboard.purchaseReview?.kind === input.kind)
        throw new FinanceWriteRefusedError('Purchase review pending', 'state_changed')
      const kindSummary = dashboard.paymentPeriods
        ?.find((summary) => summary.period === dashboard.period)
        ?.kinds.find((summary) => summary.kind === input.kind)
      if (!kindSummary) {
        return null
      }

      // Rent stays out of the summary until its window opens, but it can be paid
      // ahead: then the rent state says what is left, for those who pay rent this month.
      const rentAheadSettings =
        input.kind === 'rent' && kindSummary.unresolvedMembers.length === 0
          ? await householdConfigurationRepository.getHouseholdBillingSettings(
              dependencies.householdId
            )
          : null
      const rentAhead =
        rentAheadSettings !== null &&
        Temporal.PlainDate.compare(
          localDateInTimezone(rentAheadSettings.timezone),
          billingPeriodLockDate(
            BillingPeriod.fromString(dashboard.period),
            rentAheadSettings.rentWarningDay
          )
        ) < 0
      const unresolvedMembers = rentAhead
        ? dashboard.rentBillingState.memberSummaries
            .filter(
              (member) =>
                member.remaining.amountMinor > 0n &&
                (dashboard.members.find((line) => line.memberId === member.memberId)?.rentShare
                  .amountMinor ?? 0n) > 0n
            )
            .map((member) => ({
              memberId: member.memberId,
              displayName: member.displayName,
              suggestedAmount: Money.fromMinor(
                roundSuggestedPaymentMinor('rent', member.remaining.amountMinor),
                dashboard.currency
              )
            }))
        : kindSummary.unresolvedMembers
      const requestedMemberIds = new Set(input.memberIds ?? [])
      const requestedAll = input.allMembers === true
      const candidateMembers = unresolvedMembers.filter((member) =>
        requestedAll ? true : requestedMemberIds.has(member.memberId)
      )
      const memberNameById = new Map(
        dashboard.members.map((member) => [member.memberId, member.displayName])
      )
      const skippedMembers = [...requestedMemberIds]
        .filter((memberId) => !unresolvedMembers.some((member) => member.memberId === memberId))
        .map((memberId) => ({
          memberId,
          displayName: memberNameById.get(memberId) ?? memberId,
          reason: memberNameById.has(memberId)
            ? ('already_settled' as const)
            : ('not_found' as const)
        }))

      if (candidateMembers.length === 0) {
        return {
          period: dashboard.period,
          kind: input.kind,
          closedMembers: [],
          skippedMembers,
          dashboard
        }
      }

      if (
        dashboard.balanceUpdatePending ||
        (input.expectedRevision !== undefined && input.expectedRevision !== kindSummary.revision)
      ) {
        throw new FinanceWriteRefusedError('Payment details changed', 'state_changed')
      }

      if (input.kind === 'utilities') {
        const utilityPlan = dashboard.utilityBillingPlan
        if (!utilityPlan) {
          return null
        }

        const recordedAt = nowInstant()
        const [existingVendorFacts, existingPaymentRecords] = await Promise.all([
          repository.listUtilityVendorPaymentFactsForCycle(cycle.id),
          repository.listPaymentRecordsForCycle(cycle.id)
        ])
        const closedMembers: {
          memberId: string
          displayName: string
          amount: Money
        }[] = []
        for (const member of candidateMembers) {
          const result = await resolvePlannedUtilitiesForMember({
            cycle,
            dashboard,
            utilityPlan,
            memberId: member.memberId,
            actorMemberId: input.actorMemberId,
            recordedAt,
            existingVendorFacts,
            existingPaymentRecords
          })
          if (result.resolvedBillIds.length > 0 || result.paymentRecorded) {
            closedMembers.push({
              memberId: member.memberId,
              displayName: member.displayName,
              amount: member.suggestedAmount
            })
          } else {
            skippedMembers.push({
              memberId: member.memberId,
              displayName: member.displayName,
              reason: 'already_settled'
            })
          }
        }

        const vendorFacts = await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
        const allCategoriesCovered = utilityPlan.categories.every((category) => {
          const billPaidMinor = vendorFacts
            .filter((fact) => fact.utilityBillId === category.utilityBillId)
            .reduce((sum, fact) => sum + fact.amountMinor, 0n)
          if (billPaidMinor >= category.billTotal.amountMinor) return true
          const paidMinor = utilityMatchedPlanPaidMinor({
            plan: utilityPlan,
            vendorFacts,
            utilityBillId: category.utilityBillId,
            payerMemberId: category.assignedMemberId
          })

          return paidMinor >= category.assignedAmount.amountMinor
        })
        if (allCategoriesCovered) {
          await repository.updateUtilityBillingPlanStatus(utilityPlan.id, 'settled')
        }

        const redrawnOpenPeriod = await redrawOpenPlanAfterLatePayment(cycle, closedMembers.length)
        const nextDashboard =
          (await buildFinanceDashboard(dependencies, dashboard.period, {
            skipPlanRebalance: true
          })) ?? dashboard

        return {
          period: dashboard.period,
          kind: input.kind,
          closedMembers,
          skippedMembers,
          dashboard: nextDashboard,
          ...(redrawnOpenPeriod ? { redrawnOpenPeriod } : {})
        }
      }

      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const recordedAt = nowInstant()
      const closedMembers: {
        memberId: string
        displayName: string
        amount: Money
      }[] = []
      for (const member of candidateMembers) {
        if (member.suggestedAmount.amountMinor <= 0n) {
          skippedMembers.push({
            memberId: member.memberId,
            displayName: member.displayName,
            reason: 'already_settled'
          })
          continue
        }

        // The price it was paid at: rent paid in full before the rate is fixed stays paid.
        const pricing = await capturePaymentFundingContext(
          member.memberId,
          input.kind,
          dashboard.period,
          dashboard.currency
        )
        const payment = await repository.addPaymentRecordIfNew({
          cycleId: cycle.id,
          memberId: member.memberId,
          kind: input.kind,
          amountMinor: member.suggestedAmount.amountMinor,
          currency: dashboard.currency,
          ...(pricing ? { purchaseFundingContext: pricing } : {}),
          recordedAt,
          // Keyed by what was paid before it, so a repeated tap records once but a later
          // close (rent fixed higher, a partial payment) is recorded too.
          idempotencyKey: `close-payment-period:${dependencies.householdId}:${cycle.id}:${input.kind}:${member.memberId}:${
            dashboard.rentBillingState.memberSummaries.find(
              (summary) => summary.memberId === member.memberId
            )?.paid.amountMinor ?? 0n
          }`
        })
        if (!payment) {
          skippedMembers.push({
            memberId: member.memberId,
            displayName: member.displayName,
            reason: 'already_settled'
          })
          continue
        }
        const allocationResult = await allocatePaymentPurchaseOverage({
          dependencies,
          cyclePeriod: dashboard.period,
          memberId: member.memberId,
          kind: input.kind,
          paymentAmount: member.suggestedAmount,
          settings
        })
        await repository.replacePaymentPurchaseAllocations({
          paymentRecordId: payment.id,
          cycleId: cycle.id,
          resolutionMethod: allocationResult.resolutionMethod,
          resolutionPlanId: allocationResult.resolutionPlanId,
          allocations: allocationResult.allocations
        })
        closedMembers.push({
          memberId: member.memberId,
          displayName: member.displayName,
          amount: member.suggestedAmount
        })
      }

      const redrawnOpenPeriod = await redrawOpenPlanAfterLatePayment(cycle, closedMembers.length)
      return {
        period: dashboard.period,
        kind: input.kind,
        closedMembers,
        skippedMembers,
        dashboard: (await buildFinanceDashboard(dependencies, dashboard.period)) ?? dashboard,
        ...(redrawnOpenPeriod ? { redrawnOpenPeriod } : {})
      }
    },

    async updatePayment(paymentId, memberId, kind, amountArg, currencyArg, actorMemberId) {
      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const currency = parseCurrency(currencyArg, settings.settlementCurrency)
      const amount = Money.fromMajor(amountArg, currency)
      const existingPayment = await repository.getPaymentRecord(paymentId)
      if (!existingPayment) {
        return null
      }
      await prepareFundingContexts(paymentId)
      const payment = await repository.updatePaymentRecord({
        paymentId,
        memberId,
        kind,
        amountMinor: amount.amountMinor,
        currency,
        ...(actorMemberId ? { actorMemberId } : {})
      })

      if (!payment) {
        return null
      }

      try {
        await reconcilePaymentPurchaseAllocations(payment.id)
      } catch {
        /* The saved receipt retains durable pending work. */
      }
      if (existingPayment.memberId !== memberId || existingPayment.kind !== kind) {
        const previous = (
          await repository.listPaymentRecordsForCycle(existingPayment.cycleId)
        ).find((p) => p.memberId === existingPayment.memberId && p.kind === existingPayment.kind)
        if (previous)
          try {
            await reconcilePaymentPurchaseAllocations(previous.id)
          } catch {
            /* Durable pending work keeps the saved correction recoverable. */
          }
      }

      return {
        paymentId: payment.id,
        amount,
        currency
      }
    },

    async deletePayment(paymentId) {
      const existing = await repository.getPaymentRecord(paymentId)
      // A closed month keeps its payments: its provider payments go with the record.
      if (existing) {
        const cycle = (await repository.listCycles()).find((entry) => entry.id === existing.cycleId)
        if (cycle?.closedAt) throw new Error('That month is closed; the payment stays')
      }
      await prepareFundingContexts(paymentId)
      const deleted = await repository.deletePaymentRecord(paymentId)
      if (!deleted || !existing) {
        return deleted
      }

      // Vendor payment facts and balance credits derived from this payment are
      // gone with it (cascade), so a settled plan may no longer be covered.
      const plans = await repository.listUtilityBillingPlansForCycle(existing.cycleId)
      const currentPlan = currentUtilityBillingPlanRecord([...plans])
      if (currentPlan?.status === 'settled') {
        await repository.updateUtilityBillingPlanStatus(currentPlan.id, 'active')
      }
      await invalidateUtilityBillingPlanForCycle(repository, existing.cycleId)

      const remaining = (await repository.listPaymentRecordsForCycle(existing.cycleId)).find(
        (p) => p.memberId === existing.memberId && p.kind === existing.kind
      )
      if (remaining)
        try {
          await reconcilePaymentPurchaseAllocations(remaining.id)
        } catch {
          /* The deletion is saved; surviving receipts retain pending reconciliation. */
        }
      return true
    },

    async deleteUtilityVendorPaymentFact(factId, actor) {
      const fact = await repository.getUtilityVendorPaymentFact(factId)
      if (fact && actor && !actor.isAdmin) {
        if (fact.payerMemberId !== actor.memberId && fact.recordedByMemberId !== actor.memberId)
          throw new BillPaymentError('Only who paid or recorded it can take it back', 'forbidden')
        // Marks made from a payment record go with that record, which an admin manages.
        if (fact.paymentRecordId)
          throw new BillPaymentError('This mark belongs to a payment record', 'forbidden')
        const openCycle = await getDefaultOpenCycle(dependencies)
        if (openCycle?.id !== fact.cycleId)
          throw new BillPaymentError('That month is closed; the payment stays', 'closed')
      }
      // A closed month keeps its payments, whoever asks.
      if (fact) {
        const cycle = (await repository.listCycles()).find((entry) => entry.id === fact.cycleId)
        if (cycle?.closedAt)
          throw new BillPaymentError('That month is closed; the payment stays', 'closed')
      }
      if (fact?.paymentRecordId) await prepareFundingContexts(fact.paymentRecordId)
      const hadGift = fact
        ? (await repository.listContributions()).some(
            (entry) => entry.vendorPaymentFactId === fact.id
          )
        : false
      const deleted = await repository.deleteUtilityVendorPaymentFact(factId)
      if (!deleted || !fact) {
        return deleted
      }

      const plans = await repository.listUtilityBillingPlansForCycle(fact.cycleId)
      const currentPlan = currentUtilityBillingPlanRecord([...plans])
      if (currentPlan?.status === 'settled') {
        await repository.updateUtilityBillingPlanStatus(currentPlan.id, 'active')
      }
      await invalidateUtilityBillingPlanForCycle(repository, fact.cycleId)
      // A plan drawn around an off-plan payment or its gift is wrong without them, and
      // other payments keep it locked: redraw it from what is left.
      if (!fact.matchedPlan || hadGift) {
        const openCycle = await getDefaultOpenCycle(dependencies)
        if (openCycle?.id === fact.cycleId) {
          operationCache.reset()
          await buildFinanceDashboard(dependencies, openCycle.period, { forcePlanRefresh: true })
        }
      }

      const remaining = (await repository.listPaymentRecordsForCycle(fact.cycleId)).find(
        (p) => p.memberId === fact.payerMemberId && p.kind === 'utilities'
      )
      if (remaining)
        try {
          await reconcilePaymentPurchaseAllocations(remaining.id)
        } catch {
          /* The deletion is saved; surviving receipts retain pending reconciliation. */
        }
      return true
    },

    getPayment(paymentId) {
      return repository.getPaymentRecord(paymentId)
    },

    getPurchase(purchaseId) {
      return repository.getParsedPurchase(purchaseId)
    },

    async setPurchaseBill({ purchaseId, intoOpenBill }) {
      const [openCycle, purchase, settings, allocations] = await Promise.all([
        getDefaultOpenCycle(dependencies),
        repository.getParsedPurchase(purchaseId),
        householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
        repository.listPaymentPurchaseAllocations()
      ])
      if (!openCycle || !purchase) return { status: 'not_found' }
      const assigned = assignedBillingPeriod(purchase, settings)
      const current = purchase.billingPeriodOverride ?? assigned
      // Only a purchase waiting for a later bill can be pulled into the open one, and
      // only one pulled in can go back, while nothing has paid for it yet. Asking
      // again for where it already is redraws the bill once more (a retry). One postponed
      // out of the open bill's review can come back the same way.
      const movable = intoOpenBill
        ? current > openCycle.period ||
          (current === openCycle.period && assigned > openCycle.period)
        : assigned > openCycle.period &&
          (purchase.billingPeriodOverride === null ||
            purchase.billingPeriodOverride === openCycle.period) &&
          !allocations.some((allocation) => allocation.purchaseId === purchaseId)
      if (!movable) return { status: 'not_movable' }

      const billingPeriod = intoOpenBill ? openCycle.period : assigned
      const written = await repository.setPurchaseBillingPeriodOverride({
        purchaseId,
        billingPeriodOverride:
          intoOpenBill && assigned !== openCycle.period ? openCycle.period : null,
        openPeriod: openCycle.period
      })
      if (!written) return { status: 'not_found' }
      const dashboard = await buildFinanceDashboard(dependencies, openCycle.period, {
        forcePlanRefresh: true
      })
      return { status: 'moved', billingPeriod, dashboard }
    },

    async generateCurrentBillPlan(periodArg) {
      const dashboard = await (periodArg
        ? buildFinanceDashboard(dependencies, periodArg)
        : ensureExpectedCycle().then(() => buildFinanceDashboard(dependencies)))

      if (!dashboard) {
        return null
      }

      return {
        period: dashboard.period,
        currency: dashboard.currency,
        timezone: dashboard.timezone,
        billingStage: dashboard.billingStage,
        ...(dashboard.purchaseReview ? { purchaseReview: dashboard.purchaseReview } : {}),
        paymentBalanceAdjustmentPolicy: dashboard.paymentBalanceAdjustmentPolicy,
        rentConversion: {
          sourceAmount: dashboard.rentSourceAmount,
          settlementAmount: dashboard.rentDisplayAmount,
          rateMicros: dashboard.rentFxRateMicros,
          effectiveDate: dashboard.rentFxEffectiveDate
        },
        utilityBillingPlan: dashboard.utilityBillingPlan,
        rentBillingState: dashboard.rentBillingState,
        members: dashboard.members.map((member) => ({
          memberId: member.memberId,
          displayName: member.displayName,
          utilityShare: member.utilityShare,
          purchaseOffset: member.purchaseOffset,
          purchaseDrivers: dashboard.ledger
            .map((entry) =>
              purchaseDriverForMember({
                entry,
                memberId: member.memberId,
                period: dashboard.period,
                currency: dashboard.currency
              })
            )
            .filter(
              (driver): driver is NonNullable<typeof driver> =>
                driver !== null && driver.payerMemberId === member.memberId
            )
        }))
      }
    },

    async resolveUtilityBillAsPlanned(input) {
      const dashboard = await (input.periodArg
        ? buildFinanceDashboard(dependencies, input.periodArg)
        : ensureExpectedCycle().then(() => buildFinanceDashboard(dependencies)))

      if (!dashboard?.utilityBillingPlan) {
        return null
      }

      const utilityPlan = dashboard.utilityBillingPlan
      const memberIds = input.allMembers
        ? [
            ...new Set([
              ...utilityPlan.categories
                .filter((category) => category.assignedAmount.amountMinor > 0n)
                .map((category) => category.assignedMemberId),
              ...utilityPlan.memberSummaries.map((summary) => summary.memberId)
            ])
          ]
        : input.memberId
          ? [input.memberId]
          : []
      if (memberIds.length === 0) {
        throw new Error('No planned utility bills assigned')
      }
      const memberNameById = new Map(
        utilityPlan.memberSummaries.map((summary) => [summary.memberId, summary.displayName])
      )
      const resolvedAssignments = utilityPlan.categories
        .filter(
          (category) =>
            memberIds.includes(category.assignedMemberId) &&
            category.remainingAmount.amountMinor > 0n
        )
        .map((category) => ({
          memberId: category.assignedMemberId,
          displayName:
            memberNameById.get(category.assignedMemberId) ?? category.assignedDisplayName,
          utilityBillId: category.utilityBillId,
          billName: category.billName,
          amount: category.remainingAmount
        }))

      const cycle = await repository.getCycleByPeriod(dashboard.period)
      if (!cycle) {
        return null
      }

      const recordedAt = nowInstant()
      const [existingVendorFacts, existingPaymentRecords] = await Promise.all([
        repository.listUtilityVendorPaymentFactsForCycle(cycle.id),
        repository.listPaymentRecordsForCycle(cycle.id)
      ])

      const resolvedBillIds: string[] = []
      for (const memberId of memberIds) {
        const result = await resolvePlannedUtilitiesForMember({
          cycle,
          dashboard,
          utilityPlan,
          memberId,
          ...(input.actorMemberId ? { actorMemberId: input.actorMemberId } : {}),
          recordedAt,
          existingVendorFacts,
          existingPaymentRecords
        })
        resolvedBillIds.push(...result.resolvedBillIds)
      }

      // Settle the plan once the last assigned share is covered by on-plan facts.
      const vendorFacts = await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
      const settledJustNow =
        utilityPlan.status !== 'settled' &&
        utilityPlanFullyCovered({ plan: utilityPlan, vendorFacts })
      if (settledJustNow) {
        await repository.updateUtilityBillingPlanStatus(utilityPlan.id, 'settled')
      }

      const nextDashboard = await buildFinanceDashboard(dependencies, dashboard.period, {
        skipPlanRebalance: true
      })
      return {
        period: dashboard.period,
        resolvedBillIds: [...new Set(resolvedBillIds)],
        resolvedAssignments,
        settledJustNow,
        plan: nextDashboard?.utilityBillingPlan ?? null
      }
    },

    async recordUtilityVendorPayment(input) {
      const dashboard = await (input.periodArg
        ? buildFinanceDashboard(dependencies, input.periodArg)
        : ensureExpectedCycle().then(() => buildFinanceDashboard(dependencies)))
      if (!dashboard) {
        return null
      }

      const cycle = await repository.getCycleByPeriod(dashboard.period)
      if (!cycle) {
        return null
      }

      const utilityBills = await repository.listUtilityBillsForCycle(cycle.id)
      const bill = utilityBills.find((item) => item.id === input.utilityBillId)
      if (!bill) {
        throw new Error('Utility bill not found')
      }
      // A retry of a saved request returns it as saved: the payment itself moved the
      // figures, so checking them again would call the plan changed.
      const requestKey = input.requestId
        ? `bill-payment:${dependencies.householdId}:${input.requestId}`
        : null
      if (requestKey) {
        const saved = (await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).find(
          (fact) => fact.idempotencyKey === requestKey
        )
        if (saved) {
          const sameAmount =
            !input.amountArg ||
            parseCurrency(input.currencyArg, dashboard.currency) !== dashboard.currency ||
            Money.fromMajor(input.amountArg, dashboard.currency).amountMinor === saved.amountMinor
          if (
            saved.utilityBillId !== bill.id ||
            saved.payerMemberId !== input.payerMemberId ||
            !sameAmount
          )
            throw new BillPaymentError('That request was saved with other details', 'invalid')
          const gift = (await repository.listContributions()).find(
            (entry) => entry.vendorPaymentFactId === saved.id
          )
          return {
            period: dashboard.period,
            settledJustNow: false,
            plan: dashboard.utilityBillingPlan ?? null,
            beyondMinor: gift?.amountMinor ?? 0n,
            giftMinor: gift?.amountMinor ?? 0n,
            replayed: true
          }
        }
      }
      // A closed month's balances are final: a payment found late is recorded as a
      // payment now, not added to that month.
      if (cycle.closedAt)
        throw new BillPaymentError('That month is closed; record it as a payment', 'closed')

      const assignedAmounts =
        dashboard.utilityBillingPlan?.categories.filter(
          (category) => category.utilityBillId === bill.id
        ) ?? []
      const defaultMinor = assignedAmounts
        .filter((category) => category.assignedMemberId === input.payerMemberId)
        .reduce((sum, category) => sum + category.remainingAmount.amountMinor, 0n)
      const currency = parseCurrency(input.currencyArg, dashboard.currency)
      const priorFacts = await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
      const billPaidMinor = priorFacts
        .filter(
          (fact) =>
            fact.utilityBillId === bill.id ||
            (!fact.utilityBillId &&
              fact.billName.trim().toLowerCase() === bill.billName.trim().toLowerCase())
        )
        .reduce((sum, fact) => sum + fact.amountMinor, 0n)
      const billTotalMinor =
        dashboard.ledger.find((entry) => entry.kind === 'utility' && entry.id === bill.id)
          ?.displayAmount.amountMinor ?? 0n
      const remainingBillMinor =
        billTotalMinor > billPaidMinor ? billTotalMinor - billPaidMinor : 0n
      if (remainingBillMinor <= 0n)
        throw new BillPaymentError('This utility bill is already covered', 'too_much')
      const settings = await householdConfigurationRepository.getHouseholdBillingSettings(
        dependencies.householdId
      )
      const amount = input.amountArg
        ? (
            await convertIntoCycleCurrency(dependencies, {
              cycle,
              period: BillingPeriod.fromString(dashboard.period),
              lockDay: settings.utilitiesReminderDay,
              timezone: settings.timezone,
              amount: Money.fromMajor(input.amountArg, currency)
            })
          ).settlementAmount
        : Money.fromMinor(
            defaultMinor > 0n && defaultMinor < remainingBillMinor
              ? defaultMinor
              : remainingBillMinor,
            dashboard.currency
          )
      if (amount.amountMinor <= 0n)
        throw new BillPaymentError('Payment must be positive', 'invalid')
      if (amount.amountMinor > remainingBillMinor)
        throw new BillPaymentError('Payment cannot exceed the remaining bill amount', 'too_much')

      // What the payer still owes for the month, as their pay screen shows it.
      const owedMinor =
        dashboard.paymentPeriods
          ?.find((entry) => entry.period === dashboard.period)
          ?.kinds.find((kind) => kind.kind === 'utilities')
          ?.unresolvedMembers.find((member) => member.memberId === input.payerMemberId)?.remaining
          .amountMinor ?? 0n
      const beyondMinor =
        amount.amountMinor > owedMinor ? amount.amountMinor - (owedMinor > 0n ? owedMinor : 0n) : 0n
      if (input.expectedBeyondMinor !== undefined && input.expectedBeyondMinor !== beyondMinor)
        throw new BillPaymentError('The plan changed; check the new figures', 'plan_changed')
      if (beyondMinor > 0n && !input.beyondShare && input.requestId)
        throw new BillPaymentError('Say what to do with the rest', 'choose_beyond')
      let contribution: Awaited<
        ReturnType<FinanceCommandService['contributions']['prepare']>
      > | null = null
      if (beyondMinor > 0n && input.beyondShare === 'gift') {
        if (!input.requestId) throw new BillPaymentError('A gift needs a request id', 'invalid')
        try {
          contribution = await service.contributions.prepare(input.payerMemberId, {
            id: input.requestId,
            amountMinor: beyondMinor,
            period: dashboard.period,
            note: bill.billName
          })
        } catch (error) {
          if (!(error instanceof ContributionError)) throw error
          throw new BillPaymentError(
            error.message,
            /more than the others/.test(error.message) ? 'gift_too_big' : 'gift_unavailable'
          )
        }
      }

      const matchingCategory = assignedAmounts.find(
        (category) =>
          category.assignedMemberId === input.payerMemberId &&
          category.remainingAmount.amountMinor === amount.amountMinor
      )

      // What this decision was made on; the write is refused if it moved meanwhile.
      const expected = requestKey
        ? {
            factIds: priorFacts.map((entry) => entry.id),
            contributionIds: (await repository.listContributions())
              .filter((entry) => entry.period === dashboard.period)
              .map((entry) => entry.id)
          }
        : undefined
      let fact: Awaited<ReturnType<typeof repository.addUtilityVendorPaymentFactIfNew>>
      try {
        fact = await repository.addUtilityVendorPaymentFactIfNew({
          cycleId: cycle.id,
          utilityBillId: bill.id,
          billName: bill.billName,
          payerMemberId: input.payerMemberId,
          amountMinor: amount.amountMinor,
          currency: dashboard.currency,
          planId: matchingCategory ? (dashboard.utilityBillingPlan?.id ?? null) : null,
          plannedForMemberId: matchingCategory?.assignedMemberId ?? null,
          planVersion: dashboard.utilityBillingPlan?.version ?? null,
          matchedPlan: Boolean(matchingCategory),
          recordedByMemberId: input.actorMemberId ?? input.payerMemberId,
          recordedAt: nowInstant(),
          idempotencyKey:
            requestKey ??
            `vendor-payment:${dependencies.householdId}:${cycle.id}:${dashboard.utilityBillingPlan?.id ?? 'no-plan'}:${bill.id}:${input.payerMemberId}:${billPaidMinor}:${amount.amountMinor}`,
          ...(contribution ? { contribution } : {}),
          ...(expected ? { expected } : {})
        })
      } catch (error) {
        if (!(error instanceof FinanceWriteRefusedError)) throw error
        throw new BillPaymentError(
          error.message,
          error.reason === 'over_bill' ? 'too_much' : 'plan_changed'
        )
      }
      const giftMinor = contribution?.amountMinor ?? 0n
      const saved = {
        billName: bill.billName,
        amount: Money.fromMinor(amount.amountMinor, dashboard.currency),
        billLeft: Money.fromMinor(
          remainingBillMinor > amount.amountMinor ? remainingBillMinor - amount.amountMinor : 0n,
          dashboard.currency
        )
      }

      if (!fact) {
        // Saved by another request with the same key: report what that one saved.
        const earlier = requestKey
          ? (await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).find(
              (entry) => entry.idempotencyKey === requestKey
            )
          : undefined
        const savedGift = earlier
          ? ((await repository.listContributions()).find(
              (entry) => entry.vendorPaymentFactId === earlier.id
            )?.amountMinor ?? 0n)
          : 0n
        return {
          period: dashboard.period,
          settledJustNow: false,
          plan:
            (await buildFinanceDashboard(dependencies, dashboard.period))?.utilityBillingPlan ??
            null,
          beyondMinor: requestKey ? savedGift : beyondMinor,
          giftMinor: requestKey ? savedGift : giftMinor,
          replayed: true
        }
      }
      if (contribution) {
        // A contribution only moves amounts: redraw even a locked plan, counting what
        // was already paid against it.
        operationCache.reset()
        const nextDashboard = await buildFinanceDashboard(dependencies, dashboard.period, {
          forcePlanRefresh: true
        })
        // The redrawn plan may be paid in full by now, this payment included.
        const nextPlan = nextDashboard?.utilityBillingPlan ?? null
        const coveredNow = Boolean(
          nextPlan &&
          (nextPlan.status === 'settled' ||
            utilityPlanFullyCovered({
              plan: nextPlan,
              vendorFacts: await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
            }))
        )
        if (coveredNow && nextPlan!.status !== 'settled')
          await repository.updateUtilityBillingPlanStatus(nextPlan!.id, 'settled')
        return {
          period: dashboard.period,
          settledJustNow: coveredNow && dashboard.utilityBillingPlan?.status !== 'settled',
          plan: coveredNow ? { ...nextPlan!, status: 'settled' } : nextPlan,
          beyondMinor,
          giftMinor,
          replayed: false,
          saved
        }
      }

      // Settle the plan when this on-plan payment covers the last assigned share.
      const plan = dashboard.utilityBillingPlan
      let settledJustNow = false
      if (matchingCategory && plan && plan.status !== 'settled') {
        const vendorFacts = await repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
        if (utilityPlanFullyCovered({ plan, vendorFacts })) {
          await repository.updateUtilityBillingPlanStatus(plan.id, 'settled')
          settledJustNow = true
        }
      }

      // Only skip rebalancing for on-plan payments.
      // Off-plan payments (when someone pays a bill not assigned to them) must trigger rebalancing.
      const nextDashboard = await buildFinanceDashboard(dependencies, dashboard.period, {
        skipPlanRebalance: Boolean(matchingCategory)
      })
      return {
        period: dashboard.period,
        settledJustNow,
        plan: nextDashboard?.utilityBillingPlan ?? null,
        beyondMinor,
        giftMinor,
        replayed: false,
        saved
      }
    },

    async recordUtilityReimbursement(input) {
      const dashboard = await (input.periodArg
        ? buildFinanceDashboard(dependencies, input.periodArg)
        : ensureExpectedCycle().then(() => buildFinanceDashboard(dependencies)))
      if (!dashboard) {
        return null
      }

      const cycle = await repository.getCycleByPeriod(dashboard.period)
      if (!cycle) {
        return null
      }

      const currency = parseCurrency(input.currencyArg, dashboard.currency)
      const amount = Money.fromMajor(input.amountArg, currency)
      await repository.addUtilityReimbursementFact({
        cycleId: cycle.id,
        fromMemberId: input.fromMemberId,
        toMemberId: input.toMemberId,
        amountMinor: amount.amountMinor,
        currency,
        plannedFromMemberId: null,
        plannedToMemberId: null,
        planVersion: dashboard.utilityBillingPlan?.version ?? null,
        matchedPlan: false,
        recordedByMemberId: input.actorMemberId ?? input.fromMemberId,
        recordedAt: nowInstant()
      })

      // Reimbursements are always off-plan, so don't skip rebalancing
      const nextDashboard = await buildFinanceDashboard(dependencies, dashboard.period)
      return {
        period: dashboard.period,
        plan: nextDashboard?.utilityBillingPlan ?? null
      }
    },

    async rebalanceUtilityPlan(periodArg) {
      const dashboard = await (periodArg
        ? buildFinanceDashboard(dependencies, periodArg)
        : ensureExpectedCycle().then(() => buildFinanceDashboard(dependencies)))

      return dashboard?.utilityBillingPlan ?? null
    },

    async refreshUtilityBillingPlan(periodArg) {
      return await buildFinanceDashboard(dependencies, periodArg, { forcePlanRefresh: true })
    },

    async previewUtilityBillingPlanRefresh(periodArg) {
      return await buildFinanceDashboard(dependencies, periodArg, { previewPlanRefresh: true })
    },

    async generateBillingAuditExport(periodArg) {
      const dashboard = await (periodArg
        ? buildFinanceDashboard(dependencies, periodArg)
        : ensureExpectedCycle().then(() => buildFinanceDashboard(dependencies)))
      if (!dashboard) {
        return null
      }

      const [cycle, openCycle, settings, members, presenceDays, utilityCategories] =
        await Promise.all([
          repository.getCycleByPeriod(dashboard.period),
          getDefaultOpenCycle(dependencies),
          householdConfigurationRepository.getHouseholdBillingSettings(dependencies.householdId),
          householdConfigurationRepository.listHouseholdMembers(dependencies.householdId),
          householdConfigurationRepository.listHouseholdMemberPresenceDays?.(
            dependencies.householdId
          ) ?? Promise.resolve([]),
          householdConfigurationRepository.listHouseholdUtilityCategories(dependencies.householdId)
        ])
      if (!cycle) {
        return null
      }

      const [
        rentRule,
        utilityBills,
        paymentRecords,
        parsedPurchases,
        utilityVendorPaymentFacts,
        utilityReimbursementFacts,
        paymentPurchaseAllocations,
        utilityPlanVersions,
        settlementSnapshotLines
      ] = await Promise.all([
        repository.getRentRuleForPeriod(cycle.period),
        repository.listUtilityBillsForCycle(cycle.id),
        repository.listPaymentRecordsForCycle(cycle.id),
        repository.listParsedPurchases(),
        repository.listUtilityVendorPaymentFactsForCycle(cycle.id),
        repository.listUtilityReimbursementFactsForCycle(cycle.id),
        repository.listPaymentPurchaseAllocations(),
        repository.listUtilityBillingPlansForCycle(cycle.id),
        repository.getSettlementSnapshotLines(cycle.id)
      ])

      const descriptions: FinanceBillingAuditExport['descriptions'] = {
        sections: {
          meta: 'Export metadata and cycle selection context.',
          warnings:
            'Non-fatal audit flags and interpretation notes that should be checked before trusting the cycle output.',
          settings: 'Billing settings and category metadata that shape the calculation.',
          rawInputs: 'Raw persisted finance facts and records used as calculation inputs.',
          derived:
            'Per-member derived balances, adjusted targets, and totals used for current guidance.',
          utilityPlan: 'Current utility execution plan derived from the selected adjustment mode.',
          rentState: 'Current rent dues and settlement routing for the selected cycle.',
          dashboard: 'Final public read model snapshot for comparison with the app and bot.'
        },
        adjustmentPolicies: {
          utilities:
            'Purchase balance is applied through utility targets and utility payment guidance.',
          rent: 'Utility assignments stay raw; purchase balance and residual adjustment move into rent.',
          separate:
            'Manual mode: rent and utilities stay raw; purchase balance is informational only.'
        },
        derivedFields: {
          purchaseOffset:
            'Net shared-purchase position for the member. Negative means the member is ahead; positive means others covered more.',
          rawUtilityFairShare:
            'Utility fair share before any automatic adjustment policy is applied.',
          adjustedUtilityTarget:
            'Utility amount after policy-based purchase-balance adjustment, if utilities mode is active.',
          rawRentShare: 'Base rent share before automatic adjustment.',
          adjustedRentTarget:
            'Rent amount after policy-based purchase-balance adjustment, if rent mode is active.',
          assignedThisCycle: 'Utility amount assigned in the current plan version for this cycle.',
          projectedDeltaAfterPlan:
            'Expected difference between the member target and total utility vendor payments after the plan completes.',
          remaining: 'Current unpaid remainder after recorded payments.'
        },
        snapshotSemantics: {
          settlementSnapshotLines:
            'Settlement snapshot lines are frozen historical settlement inputs captured at snapshot time. They are not guaranteed to match the latest active utility plan or current dashboard state.',
          utilityPlanPayloadFairShareByMember:
            'utilityPlanVersions[].payload.fairShareByMember stores the fair-share input passed into that plan version. In utilities mode this may already include purchase-balance adjustment. Use derived.members.rawUtilityFairShare for raw cycle utility share and derived.members.adjustedUtilityTarget for the current adjusted target.'
        }
      }

      const adjustmentPolicy = resolvedPaymentBalanceAdjustmentPolicy(settings)
      const auditCycleDays = cycleDateRange(BillingPeriod.fromString(dashboard.period)).daysInMonth
      const billedUtilityNames = new Set(
        utilityBills.map((bill) => bill.billName.trim().toLowerCase())
      )
      const warnings: FinanceBillingAuditExport['warnings'] = [
        ...utilityCategories
          .filter(
            (category) =>
              category.isActive && !billedUtilityNames.has(category.name.trim().toLowerCase())
          )
          .map((category) =>
            auditWarning({
              code: 'ACTIVE_UTILITY_CATEGORY_WITHOUT_BILL',
              severity: 'warning',
              section: 'rawInputs.utilityBills',
              message: `Active utility category "${category.name}" has no bill entered for cycle ${dashboard.period}.`
            })
          ),
        ...(settlementSnapshotLines.length > 0
          ? [
              auditWarning({
                code: 'SETTLEMENT_SNAPSHOT_IS_HISTORICAL',
                severity: 'info',
                section: 'rawInputs.settlementSnapshot',
                message:
                  'Settlement snapshot lines are frozen historical data and may differ from the latest active utility plan or dashboard-derived targets.'
              })
            ]
          : []),
        ...(utilityPlanVersions.length > 0
          ? [
              auditWarning({
                code: 'UTILITY_PLAN_PAYLOAD_FAIR_SHARE_IS_PLAN_INPUT',
                severity: 'info',
                section: 'rawInputs.utilityPlanVersions',
                message:
                  'utilityPlanVersions[].payload.fairShareByMember reflects the fair-share input passed into that plan version, not necessarily the raw cycle utility fair share.'
              })
            ]
          : []),
        adjustmentPolicy === 'utilities'
          ? auditWarning({
              code: 'UTILITIES_MODE_APPLIES_PURCHASE_BALANCE_TO_UTILITY_TARGETS',
              severity: 'info',
              section: 'derived.members',
              message:
                'Utilities mode is active, so purchase offsets are routed into adjusted utility targets instead of rent.'
            })
          : adjustmentPolicy === 'rent'
            ? auditWarning({
                code: 'RENT_MODE_DEFERS_BALANCE_ADJUSTMENT_TO_RENT',
                severity: 'info',
                section: 'derived.members',
                message:
                  'Rent mode is active, so utility assignments stay raw and purchase offsets are routed into adjusted rent targets.'
              })
            : auditWarning({
                code: 'MANUAL_MODE_DISABLES_AUTOMATIC_BALANCE_ADJUSTMENT',
                severity: 'info',
                section: 'derived.members',
                message:
                  'Manual mode is active, so utilities and rent stay raw and purchase offsets remain informational only.'
              })
      ]

      return {
        meta: {
          exportVersion: 'billing-audit/v1',
          exportedAt: nowInstant().toString(),
          period: dashboard.period,
          billingStage: dashboard.billingStage,
          adjustmentPolicy: dashboard.paymentBalanceAdjustmentPolicy,
          householdId: dependencies.householdId,
          currency: dashboard.currency,
          timezone: dashboard.timezone
        },
        descriptions,
        warnings,
        household: {
          householdId: dependencies.householdId
        },
        settings: {
          settlementCurrency: settings.settlementCurrency,
          timezone: settings.timezone,
          rentDueDay: settings.rentDueDay,
          rentWarningDay: settings.rentWarningDay,
          utilitiesDueDay: settings.utilitiesDueDay,
          utilitiesReminderDay: settings.utilitiesReminderDay,
          paymentBalanceAdjustmentPolicy: resolvedPaymentBalanceAdjustmentPolicy(settings),
          rentAmount:
            settings.rentAmountMinor === null
              ? null
              : serializeMoney(Money.fromMinor(settings.rentAmountMinor, settings.rentCurrency)),
          rentPaymentDestinations: settings.rentPaymentDestinations ?? null,
          utilityCategories: utilityCategories.map((category) => ({
            id: category.id,
            slug: category.slug,
            name: category.name,
            sortOrder: category.sortOrder,
            isActive: category.isActive,
            providerName: category.providerName ?? null,
            customerNumber: category.customerNumber ?? null,
            paymentLink: category.paymentLink ?? null,
            note: category.note ?? null
          }))
        },
        cycle: {
          openCycle: openCycle
            ? {
                id: openCycle.id,
                period: openCycle.period,
                currency: openCycle.currency
              }
            : null,
          selectedCycle: {
            id: cycle.id,
            period: cycle.period,
            currency: cycle.currency
          },
          rentRule: rentRule
            ? {
                amount: serializeMoney(Money.fromMinor(rentRule.amountMinor, rentRule.currency)),
                sourceCurrency: rentRule.currency
              }
            : null,
          rentFx: {
            sourceAmount: serializeMoney(dashboard.rentSourceAmount),
            settlementAmount: serializeMoney(dashboard.rentDisplayAmount),
            rateMicros: serializeBigInt(dashboard.rentFxRateMicros),
            effectiveDate: dashboard.rentFxEffectiveDate
          }
        },
        members: members.map((member) => {
          const dashboardMember = dashboard.members.find((item) => item.memberId === member.id)
          return {
            memberId: member.id,
            displayName: member.displayName,
            status: member.status,
            isAdmin: member.isAdmin,
            rentShareWeight: member.rentShareWeight,
            preferredLocale: member.preferredLocale ?? null,
            householdDefaultLocale: member.householdDefaultLocale,
            daysPresent:
              dashboardMember?.daysPresent ?? (member.status === 'active' ? auditCycleDays : 0)
          }
        }),
        presenceDays: presenceDays.map((entry) => ({
          memberId: entry.memberId,
          period: entry.period,
          daysPresent: entry.daysPresent
        })),
        rawInputs: {
          utilityBills: utilityBills.map((bill) => ({
            id: bill.id,
            billName: bill.billName,
            amount: serializeMoney(Money.fromMinor(bill.amountMinor, bill.currency)),
            createdByMemberId: bill.createdByMemberId ?? null,
            createdAt: bill.createdAt.toString()
          })),
          parsedPurchases: parsedPurchases.map((purchase) => ({
            id: purchase.id,
            cycleId: purchase.cycleId ?? null,
            cyclePeriod: purchase.cyclePeriod ?? null,
            payerMemberId: purchase.payerMemberId,
            amount: serializeMoney(Money.fromMinor(purchase.amountMinor, purchase.currency)),
            description: purchase.description ?? null,
            occurredAt: purchase.occurredAt?.toString() ?? null,
            splitMode: purchase.splitMode ?? 'equal',
            participants: (purchase.participants ?? []).map((participant) => ({
              ...(participant.id === undefined ? {} : { id: participant.id }),
              memberId: participant.memberId,
              included: participant.included !== false,
              shareAmount:
                participant.shareAmountMinor === null
                  ? null
                  : serializeMoney(Money.fromMinor(participant.shareAmountMinor, purchase.currency))
            }))
          })),
          paymentRecords: paymentRecords.map((payment) => ({
            id: payment.id,
            cycleId: payment.cycleId,
            cyclePeriod: payment.cyclePeriod ?? null,
            memberId: payment.memberId,
            kind: payment.kind,
            amount: serializeMoney(Money.fromMinor(payment.amountMinor, payment.currency)),
            recordedAt: payment.recordedAt.toString()
          })),
          utilityVendorPaymentFacts: utilityVendorPaymentFacts.map((fact) => ({
            id: fact.id,
            cycleId: fact.cycleId,
            utilityBillId: fact.utilityBillId ?? null,
            billName: fact.billName,
            payerMemberId: fact.payerMemberId,
            amount: serializeMoney(Money.fromMinor(fact.amountMinor, fact.currency)),
            plannedForMemberId: fact.plannedForMemberId ?? null,
            planVersion: fact.planVersion ?? null,
            matchedPlan: fact.matchedPlan,
            recordedByMemberId: fact.recordedByMemberId ?? null,
            recordedAt: fact.recordedAt.toString(),
            createdAt: fact.createdAt.toString()
          })),
          utilityReimbursementFacts: utilityReimbursementFacts.map((fact) => ({
            id: fact.id,
            cycleId: fact.cycleId,
            fromMemberId: fact.fromMemberId,
            toMemberId: fact.toMemberId,
            amount: serializeMoney(Money.fromMinor(fact.amountMinor, fact.currency)),
            plannedFromMemberId: fact.plannedFromMemberId ?? null,
            plannedToMemberId: fact.plannedToMemberId ?? null,
            planVersion: fact.planVersion ?? null,
            matchedPlan: fact.matchedPlan,
            recordedByMemberId: fact.recordedByMemberId ?? null,
            recordedAt: fact.recordedAt.toString(),
            createdAt: fact.createdAt.toString()
          })),
          paymentPurchaseAllocations: paymentPurchaseAllocations.map((allocation) => ({
            id: allocation.id,
            paymentRecordId: allocation.paymentRecordId,
            purchaseId: allocation.purchaseId,
            memberId: allocation.memberId,
            amount: serializeMoney(Money.fromMinor(allocation.amountMinor, cycle.currency)),
            resolutionCycleId: allocation.resolutionCycleId ?? null,
            resolutionMethod: allocation.resolutionMethod ?? null,
            resolutionPlanId: allocation.resolutionPlanId ?? null,
            recordedAt: allocation.recordedAt.toString()
          })),
          utilityPlanVersions: utilityPlanVersions.map((plan) => ({
            id: plan.id,
            version: plan.version,
            status: plan.status,
            dueDate: plan.dueDate,
            currency: plan.currency,
            maxCategoriesPerMemberApplied: plan.maxCategoriesPerMemberApplied,
            updatedFromPlanId: plan.updatedFromPlanId ?? null,
            reason: plan.reason ?? null,
            createdAt: plan.createdAt.toString(),
            payload: plan.payload
          })),
          settlementSnapshot: {
            isFrozenHistoricalSnapshot: true,
            description: descriptions.snapshotSemantics.settlementSnapshotLines,
            lines: settlementSnapshotLines.map((line) => ({
              memberId: line.memberId,
              rentShare: serializeMoney(Money.fromMinor(line.rentShareMinor, dashboard.currency)),
              utilityShare: serializeMoney(
                Money.fromMinor(line.utilityShareMinor, dashboard.currency)
              ),
              purchaseOffset: serializeMoney(
                Money.fromMinor(line.purchaseOffsetMinor, dashboard.currency)
              ),
              netDue: serializeMoney(Money.fromMinor(line.netDueMinor, dashboard.currency))
            }))
          }
        },
        derived: {
          totals: {
            totalDue: serializeMoney(dashboard.totalDue),
            totalPaid: serializeMoney(dashboard.totalPaid),
            totalRemaining: serializeMoney(dashboard.totalRemaining)
          },
          members: dashboard.members.map((member) => ({
            memberId: member.memberId,
            displayName: member.displayName,
            rawUtilityFairShare: serializeMoney(member.utilityShare),
            adjustedUtilityTarget: serializeMoney(
              Money.fromMinor(
                actionablePaymentDueMinor({
                  kind: 'utilities',
                  baseMinor: member.utilityShare.amountMinor,
                  purchaseOffsetMinor: member.purchaseOffset.amountMinor,
                  settings
                }),
                dashboard.currency
              )
            ),
            rawRentShare: serializeMoney(member.rentShare),
            adjustedRentTarget: serializeMoney(
              Money.fromMinor(
                actionablePaymentDueMinor({
                  kind: 'rent',
                  baseMinor: member.rentShare.amountMinor,
                  purchaseOffsetMinor: member.purchaseOffset.amountMinor,
                  settings
                }),
                dashboard.currency
              )
            ),
            purchaseOffset: serializeMoney(member.purchaseOffset),
            netDue: serializeMoney(member.netDue),
            paid: serializeMoney(member.paid),
            remaining: serializeMoney(member.remaining),
            overduePayments: member.overduePayments.map((overdue) => ({
              kind: overdue.kind,
              amountMinor: overdue.amountMinor.toString(),
              periods: overdue.periods
            })),
            explanations: member.explanations
          })),
          paymentPeriods: serializeDashboardPaymentPeriods(dashboard.paymentPeriods)
        },
        utilityPlan: {
          explanation:
            adjustmentPolicy === 'utilities'
              ? 'Utility planning includes purchase-balance adjustment in the member targets.'
              : adjustmentPolicy === 'rent'
                ? 'Utility planning stays raw and convenience-first; purchase-balance adjustment is deferred to rent.'
                : 'Manual mode keeps utility planning raw with no automatic balance adjustment.',
          fieldSemantics: {
            rawCycleFairShareByMember:
              'Raw cycle utility fair share before automatic balance adjustment.',
            adjustedTargetByMember:
              'Current utility target after applying the selected adjustment policy.',
            planPayloadFairShareByMember:
              descriptions.snapshotSemantics.utilityPlanPayloadFairShareByMember
          },
          rawCycleFairShareByMember: dashboard.members.map((member) => ({
            memberId: member.memberId,
            displayName: member.displayName,
            amount: serializeMoney(member.utilityShare)
          })),
          adjustedTargetByMember: dashboard.members.map((member) => ({
            memberId: member.memberId,
            displayName: member.displayName,
            amount: serializeMoney(
              Money.fromMinor(
                actionablePaymentDueMinor({
                  kind: 'utilities',
                  baseMinor: member.utilityShare.amountMinor,
                  purchaseOffsetMinor: member.purchaseOffset.amountMinor,
                  settings
                }),
                dashboard.currency
              )
            )
          })),
          plan: serializeDashboardUtilityBillingPlan(dashboard.utilityBillingPlan)
        },
        rentState: {
          explanation:
            adjustmentPolicy === 'rent'
              ? 'Rent dues include purchase-balance adjustment in this mode.'
              : adjustmentPolicy === 'utilities'
                ? 'Rent dues stay close to raw rent share because purchase-balance adjustment happens through utilities.'
                : 'Manual mode keeps rent dues raw with no automatic balance adjustment.',
          state: serializeDashboardRentBillingState(dashboard.rentBillingState)
        },
        dashboard: {
          snapshot: serializeDashboard(dashboard)
        }
      }
    },

    async generateStatement(periodArg) {
      if (!periodArg) {
        await ensureExpectedCycle()
      }

      const dashboard = await buildFinanceDashboard(dependencies, periodArg)
      if (!dashboard) {
        return null
      }

      const statementLines = dashboard.members.map((line) => {
        return `- ${line.displayName}: due ${line.netDue.toMajorString()} ${dashboard.currency}, paid ${line.paid.toMajorString()} ${dashboard.currency}, remaining ${line.remaining.toMajorString()} ${dashboard.currency}`
      })

      const rentLine =
        dashboard.rentSourceAmount.currency === dashboard.rentDisplayAmount.currency
          ? `Rent: ${dashboard.rentDisplayAmount.toMajorString()} ${dashboard.currency}`
          : `Rent: ${dashboard.rentSourceAmount.toMajorString()} ${dashboard.rentSourceAmount.currency} (~${dashboard.rentDisplayAmount.toMajorString()} ${dashboard.currency})`

      return [
        `Statement for ${dashboard.period}`,
        rentLine,
        ...statementLines,
        `Total due: ${dashboard.totalDue.toMajorString()} ${dashboard.currency}`,
        `Total paid: ${dashboard.totalPaid.toMajorString()} ${dashboard.currency}`,
        `Total remaining: ${dashboard.totalRemaining.toMajorString()} ${dashboard.currency}`
      ].join('\n')
    },

    async generateDashboard(periodArg, options) {
      const current = periodArg
        ? await repository.getCycleByPeriod(periodArg)
        : await getDefaultOpenCycle(dependencies)
      if (current && !current.closedAt) {
        const pending = await repository.listPendingPaymentReconciliations(current.id)
        const seen = new Set<string>()
        for (const record of pending) {
          const key = record.memberId + ':' + record.kind
          if (seen.has(key)) continue
          seen.add(key)
          try {
            await reconcilePaymentPurchaseAllocations(record.id)
          } catch {
            /* Keep pending status visible until recovery succeeds. */
          }
        }
      }
      return materializeDashboard(periodArg, options)
    },

    ensureDashboardMaterialized(periodArg, options) {
      return service.generateDashboard(periodArg, options)
    },

    async manuallyResolvePurchase(input) {
      // Get the purchase to find its cycle
      const purchases = await dependencies.repository.listParsedPurchases()
      const purchase = purchases.find((p) => p.id === input.purchaseId)
      if (!purchase) {
        throw new Error(`Purchase not found: ${input.purchaseId}`)
      }

      // Use the current open cycle for resolution
      const cycle = await getDefaultOpenCycle(dependencies)
      if (!cycle) {
        throw new Error('No open billing cycle')
      }

      await recoverPendingPaymentBalances(cycle.id)
      let sourceRevision = ''
      let dashboard: FinanceDashboard | null = null
      for (let attempt = 0; attempt < 3; attempt++) {
        operationCache.reset()
        const before = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
        const next = await buildFinanceDashboard(dependencies, cycle.period, {
          skipPlanRebalance: true
        })
        const after = await rawDependencies.repository.getPaymentPricingRevision(cycle.id)
        if (before === after) {
          sourceRevision = after
          dashboard = next
          break
        }
      }
      if (!dashboard || !sourceRevision)
        throw new Error('Payment pricing changed; retry manual resolution')
      const outstanding =
        dashboard?.ledger.find((e) => e.kind === 'purchase' && e.id === input.purchaseId)
          ?.outstandingByMember ?? []
      const seen = new Set<string>()
      // Parse and validate allocations
      const allocations = input.allocations.map((allocation) => {
        const amount = Money.fromMajor(allocation.amountMajor, cycle.currency)
        const remaining =
          outstanding.find((m) => m.memberId === allocation.memberId)?.amount.amountMinor ?? 0n
        if (
          seen.has(allocation.memberId) ||
          amount.amountMinor <= 0n ||
          amount.amountMinor > remaining
        )
          throw new Error('Manual resolution exceeds the current unpaid purchase share')
        seen.add(allocation.memberId)
        return {
          memberId: allocation.memberId,
          amountMinor: amount.amountMinor
        }
      })

      const totalResolved = allocations.reduce((sum, alloc) => sum + alloc.amountMinor, 0n)

      // Create manual allocations
      await dependencies.repository.createManualPurchaseAllocations({
        expectedPricingRevision: sourceRevision,
        purchaseId: input.purchaseId,
        cycleId: cycle.id,
        allocations,
        recordedAt: nowInstant()
      })

      return {
        purchaseId: input.purchaseId,
        resolvedAmount: Money.fromMinor(totalResolved, cycle.currency)
      }
    }
  }

  const publicService = withOperationBoundary(service, operationCache)
  return publicService
}

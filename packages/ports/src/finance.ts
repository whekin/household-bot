import type { PurchaseReviewRepository } from './purchase-reviews'
import type { HouseholdConfigurationRepository } from './household-config'
import type { ChipInRepository, ChipInWrite } from './chip-ins'
import type { ContributionRepository, UtilityContribution } from './contributions'
import type { RepaymentRepository } from './repayments'
import type { CurrencyCode, Instant, PaymentFundingContext } from '@household/domain'

export interface FinanceMemberRecord {
  id: string
  telegramUserId: string
  displayName: string
  rentShareWeight: number
  isAdmin: boolean
}

export interface FinanceCycleRecord {
  closedAt?: Instant | null
  id: string
  period: string
  currency: CurrencyCode
}

export interface FinanceMemberOverduePaymentRecord {
  kind: FinancePaymentKind
  amountMinor: bigint
  periods: readonly string[]
}

export interface FinanceCycleExchangeRateRecord {
  cycleId: string
  sourceCurrency: CurrencyCode
  targetCurrency: CurrencyCode
  rateMicros: bigint
  effectiveDate: string
  source: 'nbg'
}

export interface FinanceRentRuleRecord {
  amountMinor: bigint
  currency: CurrencyCode
}

// The period range each rule covers, so a caller that needs the rule for many periods
// can read the household's rules once and resolve the rest without another round trip.
export interface FinanceRentRuleRangeRecord extends FinanceRentRuleRecord {
  effectiveFromPeriod: string
  effectiveToPeriod: string | null
}

export interface FinanceParsedPurchaseRecord {
  id: string
  cycleId: string | null
  cyclePeriod?: string | null
  createdByMemberId: string | null
  payerMemberId: string
  amountMinor: bigint
  currency: CurrencyCode
  description: string | null
  occurredAt: Instant | null
  /** When the household learned of it. */
  recordedAt: Instant
  /** The bill (YYYY-MM) it went into when confirmed; null only before confirmation. */
  billingPeriod: string | null
  /** An admin's choice of a different bill (YYYY-MM). */
  billingPeriodOverride: string | null
  /**
   * Bumped when what the purchase is changes (amount, currency, payer, bill), so its
   * reviews need doing again (HOUSEBOT-101). A re-split or new description keeps it.
   */
  coreVersion: number
  splitMode?: 'equal' | 'custom_amounts'
  participants?: readonly {
    id?: string
    memberId: string
    included?: boolean
    shareAmountMinor: bigint | null
  }[]
}

export interface FinancePurchaseTopicMessageRecord {
  purchaseMessageId: string
  householdId: string
  telegramChatId: string
  telegramThreadId: string
  telegramMessageId: string
  status: 'sent' | 'failed' | 'deleted'
  lastError: string | null
}

export type FinanceSavedPurchaseParticipationResult =
  | {
      /** `unchanged`: the member was already in (or out); pressing twice is harmless. */
      status: 'updated' | 'unchanged'
      purchase: FinanceParsedPurchaseRecord
    }
  | {
      status:
        | 'not_found'
        | 'forbidden'
        | 'not_participant'
        | 'not_editable'
        | 'at_least_one_required'
    }

export interface FinancePaymentPurchaseAllocationRecord {
  id: string
  paymentRecordId: string
  purchaseId: string
  memberId: string
  amountMinor: bigint
  resolutionCycleId: string | null
  resolutionMethod: 'utilities_plan' | 'rent_plan' | 'manual' | null
  resolutionPlanId: string | null
  recordedAt: Instant
}

export interface FinanceUtilityBillRecord {
  id: string
  billName: string
  amountMinor: bigint
  currency: CurrencyCode
  createdByMemberId: string | null
  createdAt: Instant
}

export type FinancePaymentKind = 'rent' | 'utilities'
export type FinanceUtilityBillingPlanStatus = 'active' | 'diverged' | 'superseded' | 'settled'

export interface FinanceUtilityBillingPlanMemberPayload {
  memberId: string
  amountMinor: string
}

export interface FinanceUtilityBillingPlanCategoryPayload {
  utilityBillId: string
  billName: string
  billTotalMinor: string
  assignedAmountMinor: string
  /** Baseline remainder; absent on plans created before remainder tracking. */
  remainingAmountMinor?: string
  assignedMemberId: string
  paidAmountMinor: string
  isFullAssignment: boolean
  splitGroupId: string | null
}

export interface FinanceUtilityBillingPlanMemberSummaryPayload {
  memberId: string
  fairShareMinor: string
  vendorPaidMinor: string
  assignedThisCycleMinor: string
  projectedDeltaAfterPlanMinor: string
  /** Rounding split parts to whole units moved this member's amount by this much. */
  roundingMinor?: string
}

export interface FinanceUtilityBillingPlanCarryForwardPayload {
  memberId: string
  creditCreatedMinor: string
  creditConsumedMinor: string
  policyTarget: 'utilities' | 'rent'
}

export interface FinanceUtilityBillingPlanPayload {
  fairShareByMember: readonly FinanceUtilityBillingPlanMemberPayload[]
  categories: readonly FinanceUtilityBillingPlanCategoryPayload[]
  memberSummaries: readonly FinanceUtilityBillingPlanMemberSummaryPayload[]
  carryForwardCredits?: readonly FinanceUtilityBillingPlanCarryForwardPayload[]
  purchaseIds?: readonly string[]
  preferredUtilityPayerMemberId?: string | null
}

export interface FinanceUtilityBillingPlanRecord {
  id: string
  householdId: string
  cycleId: string
  version: number
  status: FinanceUtilityBillingPlanStatus
  dueDate: string
  currency: CurrencyCode
  maxCategoriesPerMemberApplied: number
  updatedFromPlanId: string | null
  reason: string | null
  payload: FinanceUtilityBillingPlanPayload
  createdAt: Instant
  announcedAt?: Instant | null
}

export interface FinanceUtilityVendorPaymentFactRecord {
  id: string
  cycleId: string
  planId?: string | null
  utilityBillId: string | null
  billName: string
  payerMemberId: string
  amountMinor: bigint
  currency: CurrencyCode
  plannedForMemberId: string | null
  planVersion: number | null
  matchedPlan: boolean
  recordedByMemberId: string | null
  paymentRecordId: string | null
  /** Set on facts saved once per request; a retry finds its fact by it. */
  idempotencyKey?: string | null
  recordedAt: Instant
  createdAt: Instant
}

export interface FinanceUtilityReimbursementFactRecord {
  id: string
  cycleId: string
  fromMemberId: string
  toMemberId: string
  amountMinor: bigint
  currency: CurrencyCode
  plannedFromMemberId: string | null
  plannedToMemberId: string | null
  planVersion: number | null
  matchedPlan: boolean
  recordedByMemberId: string | null
  recordedAt: Instant
  createdAt: Instant
}

export interface FinancePaymentRecord {
  id: string
  cycleId: string
  cyclePeriod?: string | null
  memberId: string
  kind: FinancePaymentKind
  amountMinor: bigint
  currency: CurrencyCode
  recordedAt: Instant
  isRoundingAdjustment?: boolean
  fundingPhase?: bigint
  purchaseFundingContext?: PaymentFundingContext
  purchaseReconciliationPending?: boolean
}

export interface FinanceSettlementSnapshotLineRecord {
  memberId: string
  rentShareMinor: bigint
  utilityShareMinor: bigint
  purchaseOffsetMinor: bigint
  netDueMinor: bigint
}

export interface FinancePaymentConfirmationMessage {
  senderTelegramUserId: string
  rawText: string
  normalizedText: string
  sourceKey?: string
  telegramChatId: string
  telegramMessageId: string
  telegramThreadId: string
  telegramUpdateId: string
  attachmentCount: number
  messageSentAt: Instant | null
}

export type FinancePaymentConfirmationReviewReason =
  | 'member_not_found'
  | 'cycle_not_found'
  | 'settlement_not_ready'
  | 'intent_missing'
  | 'kind_ambiguous'
  | 'multiple_members'
  | 'non_positive_amount'
  | 'invalid_amount'
  | 'amount_ambiguous'

export type FinancePaymentConfirmationSaveInput =
  | (FinancePaymentConfirmationMessage & {
      status: 'recorded'
      cycleId: string
      memberId: string
      kind: FinancePaymentKind
      amountMinor: bigint
      currency: CurrencyCode
      explicitAmountMinor: bigint | null
      explicitCurrency: CurrencyCode | null
      recordedAt: Instant
      utilityBillId?: string
      purchaseFundingContext?: PaymentFundingContext
    })
  | (FinancePaymentConfirmationMessage & {
      status: 'needs_review'
      cycleId: string | null
      memberId: string | null
      kind: FinancePaymentKind | null
      amountMinor: bigint | null
      currency: CurrencyCode | null
      explicitAmountMinor: bigint | null
      explicitCurrency: CurrencyCode | null
      reviewReason: FinancePaymentConfirmationReviewReason
    })

export type FinancePaymentConfirmationSaveResult =
  | {
      status: 'duplicate'
    }
  | {
      status: 'recorded'
      paymentRecord: FinancePaymentRecord
    }
  | {
      status: 'needs_review'
      reviewReason: FinancePaymentConfirmationReviewReason
    }

export interface SettlementSnapshotLineRecord {
  memberId: string
  rentShareMinor: bigint
  utilityShareMinor: bigint
  purchaseOffsetMinor: bigint
  netDueMinor: bigint
  explanations: readonly string[]
}

export interface SettlementSnapshotRecord {
  cycleId: string
  inputHash: string
  totalDueMinor: bigint
  currency: CurrencyCode
  metadata: Record<string, unknown>
  lines: readonly SettlementSnapshotLineRecord[]
}

export interface FinanceRepository
  extends RepaymentRepository, ContributionRepository, ChipInRepository {
  readonly purchaseReviews?: PurchaseReviewRepository
  /** The callback reads and records the whole bill on one locked connection.
   * Only root database repositories supply the transaction boundary. */
  withPaymentClose?<T>(
    period: string,
    run: (repository: FinanceRepository, households: HouseholdConfigurationRepository) => Promise<T>
  ): Promise<T>
  getMemberByTelegramUserId(telegramUserId: string): Promise<FinanceMemberRecord | null>
  listMembers(): Promise<readonly FinanceMemberRecord[]>
  listCycles(): Promise<readonly FinanceCycleRecord[]>
  getOpenCycle(): Promise<FinanceCycleRecord | null>
  getCycleByPeriod(period: string): Promise<FinanceCycleRecord | null>
  getLatestCycle(): Promise<FinanceCycleRecord | null>
  openCycle(period: string, currency: CurrencyCode): Promise<void>
  closeCycle(cycleId: string, closedAt: Instant, expectedPricingRevision?: string): Promise<void>
  /** Closes earlier open months, except those with pending balance work; returns the closed ids. */
  closeCyclesBeforePeriod(period: string, closedAt: Instant): Promise<readonly string[]>
  saveRentRule(
    period: string,
    amountMinor: bigint,
    currency: CurrencyCode,
    options?: { overwriteExisting?: boolean }
  ): Promise<void>
  getCycleExchangeRate(
    cycleId: string,
    sourceCurrency: CurrencyCode,
    targetCurrency: CurrencyCode
  ): Promise<FinanceCycleExchangeRateRecord | null>
  saveCycleExchangeRate(
    input: FinanceCycleExchangeRateRecord
  ): Promise<FinanceCycleExchangeRateRecord>
  /** Most recent stored rate for the pair, across cycles — the fallback when the provider is down. */
  getLatestExchangeRate(
    sourceCurrency: CurrencyCode,
    targetCurrency: CurrencyCode
  ): Promise<FinanceCycleExchangeRateRecord | null>
  addUtilityBill(input: {
    cycleId: string
    billName: string
    amountMinor: bigint
    currency: CurrencyCode
    createdByMemberId: string
  }): Promise<void>
  addParsedPurchase(input: {
    cycleId: string
    createdByMemberId: string
    payerMemberId: string
    amountMinor: bigint
    currency: CurrencyCode
    description: string | null
    occurredAt: Instant
    splitMode?: 'equal' | 'custom_amounts'
    participants?: readonly {
      memberId: string
      included?: boolean
      shareAmountMinor: bigint | null
    }[]
  }): Promise<FinanceParsedPurchaseRecord>
  /**
   * An admin's override of a purchase's bill (null clears it). It only takes when
   * `openPeriod` is still the open cycle's; false if the purchase or that cycle is gone.
   */
  setPurchaseBillingPeriodOverride(input: {
    purchaseId: string
    billingPeriodOverride: string | null
    openPeriod: string
    /**
     * Postpones a purchase that holds up its bill's review (HOUSEBOT-101). It moves only
     * while it is still the purchase the admin saw, in `openPeriod`'s pending review, with
     * nothing paid for it, and into a bill that has not gone out.
     */
    postponeReview?: { coreVersion: number }
  }): Promise<boolean>
  updateParsedPurchase(input: {
    chipInWrite?: ChipInWrite
    /** Compare the full split before replacing it, then confirm under the same lock. */
    reviewChange?: {
      memberId: string
      billingPeriod: string
      previous: FinanceParsedPurchaseRecord
      activeIds: readonly string[]
      shareMinor: bigint
    }
    purchaseId: string
    amountMinor: bigint
    currency: CurrencyCode
    description: string | null
    payerMemberId?: string
    occurredAt?: Instant
    splitMode?: 'equal' | 'custom_amounts'
    participants?: readonly {
      memberId: string
      included?: boolean
      shareAmountMinor: bigint | null
    }[]
    /**
     * Set when this write also records the editor's own purchase review (HOUSEBOT-101):
     * the bill's review row is created and locked right after the purchase row, before
     * the months, as `writePurchaseReview` with `purchaseLock: 'update'` requires.
     */
    ensureReviewBill?: boolean
  }): Promise<FinanceParsedPurchaseRecord | null>
  deleteParsedPurchase(purchaseId: string): Promise<boolean>
  getParsedPurchase(purchaseId: string): Promise<FinanceParsedPurchaseRecord | null>
  ensureEqualPurchaseParticipants(purchaseId: string): Promise<FinanceParsedPurchaseRecord | null>
  /** Puts the acting member in or out of a saved purchase's equal split. */
  setSavedPurchaseParticipation(input: {
    purchaseId: string
    actorTelegramUserId: string
    included: boolean
    /**
     * Set when this write also records the editor's own purchase review (HOUSEBOT-101):
     * the bill's review row is created and locked right after the purchase row, before
     * the months, as `writePurchaseReview` with `purchaseLock: 'update'` requires.
     */
    ensureReviewBill?: boolean
  }): Promise<FinanceSavedPurchaseParticipationResult>
  getPurchaseTopicMessage(purchaseId: string): Promise<FinancePurchaseTopicMessageRecord | null>
  upsertPurchaseTopicMessage(input: {
    purchaseMessageId: string
    telegramChatId: string
    telegramThreadId: string
    telegramMessageId: string
    status: 'sent' | 'failed' | 'deleted'
    lastError?: string | null
  }): Promise<FinancePurchaseTopicMessageRecord>
  updateUtilityBill(input: {
    billId: string
    billName: string
    amountMinor: bigint
    currency: CurrencyCode
  }): Promise<FinanceUtilityBillRecord | null>
  deleteUtilityBill(billId: string): Promise<boolean>
  addPaymentRecord(input: {
    cycleId: string
    memberId: string
    kind: FinancePaymentKind
    amountMinor: bigint
    currency: CurrencyCode
    recordedAt: Instant
    purchaseFundingContext?: PaymentFundingContext
  }): Promise<FinancePaymentRecord>
  addPaymentRecordIfNew(input: {
    cycleId: string
    memberId: string
    kind: FinancePaymentKind
    amountMinor: bigint
    currency: CurrencyCode
    recordedAt: Instant
    purchaseFundingContext?: PaymentFundingContext
    idempotencyKey: string
  }): Promise<FinancePaymentRecord | null>
  getPaymentRecord(paymentId: string): Promise<FinancePaymentRecord | null>
  getPaymentRecordByConfirmationSource(
    telegramChatId: string,
    sourceKey: string
  ): Promise<FinancePaymentRecord | null>
  clearPaymentReconciliationPending(paymentId: string): Promise<void>
  getPaymentPricingRevision(cycleId: string): Promise<string>
  listPendingPaymentReconciliations(cycleId?: string): Promise<readonly FinancePaymentRecord[]>
  setPaymentFundingContextIfMissing(
    paymentId: string,
    context: PaymentFundingContext
  ): Promise<void>
  replacePaymentPurchaseAllocations(input: {
    paymentRecordId: string
    replaceRecordIds?: readonly string[]
    expectedPricingRevision?: string
    expectedPaymentRevision?: string
    cycleId: string
    resolutionMethod: 'utilities_plan' | 'rent_plan'
    resolutionPlanId?: string | null
    allocations: readonly {
      sourceKind?: 'purchase' | 'transfer'
      purchaseId: string
      memberId: string
      amountMinor: bigint
    }[]
  }): Promise<void>
  updatePaymentRecord(input: {
    paymentId: string
    memberId: string
    kind: FinancePaymentKind
    amountMinor: bigint
    currency: CurrencyCode
    actorMemberId?: string
  }): Promise<FinancePaymentRecord | null>
  deletePaymentRecord(paymentId: string): Promise<boolean>
  getRentRuleForPeriod(period: string): Promise<FinanceRentRuleRecord | null>
  getRentRuleStartingAtPeriod(period: string): Promise<FinanceRentRuleRecord | null>
  listRentRuleRanges(): Promise<readonly FinanceRentRuleRangeRecord[]>
  getUtilityTotalForCycle(cycleId: string): Promise<bigint>
  listUtilityBillsForCycle(cycleId: string): Promise<readonly FinanceUtilityBillRecord[]>
  listUtilityBillsForCycles(
    cycleIds: readonly string[]
  ): Promise<readonly { cycleId: string; bills: readonly FinanceUtilityBillRecord[] }[]>
  getActiveUtilityBillingPlan(cycleId: string): Promise<FinanceUtilityBillingPlanRecord | null>
  listUtilityBillingPlansForCycle(
    cycleId: string
  ): Promise<readonly FinanceUtilityBillingPlanRecord[]>
  listUtilityBillingPlansForCycles(
    cycleIds: readonly string[]
  ): Promise<readonly FinanceUtilityBillingPlanRecord[]>
  saveUtilityBillingPlan(input: {
    cycleId: string
    version: number
    status: FinanceUtilityBillingPlanStatus
    dueDate: string
    currency: CurrencyCode
    maxCategoriesPerMemberApplied: number
    updatedFromPlanId: string | null
    reason: string | null
    payload: FinanceUtilityBillingPlanPayload
  }): Promise<FinanceUtilityBillingPlanRecord>
  replaceCurrentUtilityBillingPlan(input: {
    cycleId: string
    status: FinanceUtilityBillingPlanStatus
    dueDate: string
    currency: CurrencyCode
    maxCategoriesPerMemberApplied: number
    previousPlanId: string | null
    previousPlanReplacementStatus: FinanceUtilityBillingPlanStatus | null
    reason: string | null
    payload: FinanceUtilityBillingPlanPayload
  }): Promise<FinanceUtilityBillingPlanRecord>
  updateUtilityBillingPlanStatus(
    planId: string,
    status: FinanceUtilityBillingPlanStatus
  ): Promise<FinanceUtilityBillingPlanRecord | null>
  /** Claims the announcement of a plan version; true for the one caller that got it. */
  markUtilityBillingPlanAnnounced(planId: string, announcedAt: Instant): Promise<boolean>
  listUtilityVendorPaymentFactsForCycle(
    cycleId: string
  ): Promise<readonly FinanceUtilityVendorPaymentFactRecord[]>
  listUtilityVendorPaymentFactsForCycles(
    cycleIds: readonly string[]
  ): Promise<readonly FinanceUtilityVendorPaymentFactRecord[]>
  getUtilityVendorPaymentFact(factId: string): Promise<FinanceUtilityVendorPaymentFactRecord | null>
  deleteUtilityVendorPaymentFact(factId: string): Promise<boolean>
  attachUtilityVendorPaymentFactsToPayment(input: {
    factIds: readonly string[]
    paymentRecordId: string
  }): Promise<void>
  addUtilityVendorPaymentFact(input: {
    cycleId: string
    planId?: string | null
    utilityBillId?: string | null
    billName: string
    payerMemberId: string
    amountMinor: bigint
    currency: CurrencyCode
    plannedForMemberId?: string | null
    planVersion?: number | null
    matchedPlan: boolean
    recordedByMemberId?: string | null
    paymentRecordId?: string | null
    recordedAt: Instant
  }): Promise<FinanceUtilityVendorPaymentFactRecord>
  addUtilityVendorPaymentFactIfNew(input: {
    cycleId: string
    planId?: string | null
    utilityBillId?: string | null
    billName: string
    payerMemberId: string
    amountMinor: bigint
    currency: CurrencyCode
    plannedForMemberId?: string | null
    planVersion?: number | null
    matchedPlan: boolean
    recordedByMemberId?: string | null
    paymentRecordId?: string | null
    recordedAt: Instant
    idempotencyKey: string
    /**
     * Saved in the same write and linked to the payment: what the payer paid beyond
     * their own share, given to the others. Removing the payment removes it too.
     */
    contribution?: Omit<UtilityContribution, 'createdAt' | 'vendorPaymentFactId'>
    /**
     * What the caller decided on: the month's provider payments and contributions it
     * read. Anything added or removed since refuses the write under the month's lock.
     */
    expected?: { factIds: readonly string[]; contributionIds: readonly string[] }
  }): Promise<FinanceUtilityVendorPaymentFactRecord | null>
  listUtilityReimbursementFactsForCycle(
    cycleId: string
  ): Promise<readonly FinanceUtilityReimbursementFactRecord[]>
  addUtilityReimbursementFact(input: {
    cycleId: string
    fromMemberId: string
    toMemberId: string
    amountMinor: bigint
    currency: CurrencyCode
    plannedFromMemberId?: string | null
    plannedToMemberId?: string | null
    planVersion?: number | null
    matchedPlan: boolean
    recordedByMemberId?: string | null
    recordedAt: Instant
  }): Promise<FinanceUtilityReimbursementFactRecord>
  listPaymentRecordsForCycle(cycleId: string): Promise<readonly FinancePaymentRecord[]>
  listPaymentRecordsForCycles(cycleIds: readonly string[]): Promise<readonly FinancePaymentRecord[]>
  listParsedPurchasesForRange(
    start: Instant,
    end: Instant
  ): Promise<readonly FinanceParsedPurchaseRecord[]>
  listParsedPurchases(): Promise<readonly FinanceParsedPurchaseRecord[]>
  listPaymentPurchaseAllocations(): Promise<readonly FinancePaymentPurchaseAllocationRecord[]>
  createManualPurchaseAllocations(input: {
    expectedPricingRevision?: string
    purchaseId: string
    cycleId: string
    allocations: readonly {
      memberId: string
      amountMinor: bigint
    }[]
    recordedAt: Instant
  }): Promise<void>
  getSettlementSnapshotLines(
    cycleId: string
  ): Promise<readonly FinanceSettlementSnapshotLineRecord[]>
  getSettlementSnapshot(cycleId: string): Promise<SettlementSnapshotRecord | null>
  listSettlementSnapshotsForCycles(
    cycleIds: readonly string[]
  ): Promise<readonly SettlementSnapshotRecord[]>
  savePaymentConfirmation(
    input: FinancePaymentConfirmationSaveInput
  ): Promise<FinancePaymentConfirmationSaveResult>
  replaceSettlementSnapshot(snapshot: SettlementSnapshotRecord): Promise<void>
}

/** A write the repository refused under its lock: what the caller read has moved on. */
export class FinanceWriteRefusedError extends Error {
  readonly reason: 'state_changed' | 'over_bill'
  constructor(message: string, reason: 'state_changed' | 'over_bill') {
    super(message)
    this.name = 'FinanceWriteRefusedError'
    this.reason = reason
  }
}

import { describe, expect, test } from 'bun:test'

import { BillingPeriod, instantFromIso, Money, type Instant } from '@household/domain'
import type {
  ExchangeRateProvider,
  FinanceCycleExchangeRateRecord,
  FinancePaymentRecord,
  FinanceCycleRecord,
  FinanceMemberRecord,
  FinancePaymentPurchaseAllocationRecord,
  FinanceParsedPurchaseRecord,
  FinanceRentRuleRangeRecord,
  FinanceRentRuleRecord,
  FinanceRepository,
  HouseholdBillingSettingsRecord,
  HouseholdConfigurationRepository,
  SettlementSnapshotRecord
} from '@household/ports'

import { FinanceWriteRefusedError } from '@household/ports'

import { findBalanceInconsistencies } from './balance-invariants'
import { buildBalanceStatement } from './balance-statement'
import {
  createFinanceCommandService,
  expectedOpenCyclePeriod,
  type FinanceCommandService,
  type FinanceDashboard
} from './finance-command-service'
import { createPaymentConfirmationService } from './payment-confirmation-service'

function expectedCurrentCyclePeriod(timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date())
  const year = Number(parts.find((part) => part.type === 'year')?.value ?? '0')
  const month = Number(parts.find((part) => part.type === 'month')?.value ?? '1')
  return `${year}-${String(month).padStart(2, '0')}`
}

type FinanceParsedPurchaseFixture = Omit<
  FinanceParsedPurchaseRecord,
  'createdByMemberId' | 'recordedAt' | 'billingPeriod' | 'billingPeriodOverride' | 'coreVersion'
> & {
  createdByMemberId?: string | null
  recordedAt?: Instant
  billingPeriod?: string | null
  billingPeriodOverride?: string | null
  coreVersion?: number
}

// Unless a fixture says otherwise, a purchase goes into the bill of its own month,
// whatever the close day: most tests are about that month's numbers, not the cutoff.
function purchaseRecord(fixture: FinanceParsedPurchaseFixture): FinanceParsedPurchaseRecord {
  const ownMonth =
    fixture.cyclePeriod ??
    fixture.occurredAt?.toZonedDateTimeISO('UTC').toPlainDate().toString().slice(0, 7) ??
    null
  return {
    ...fixture,
    createdByMemberId: fixture.createdByMemberId ?? fixture.payerMemberId,
    recordedAt:
      fixture.recordedAt ?? fixture.occurredAt ?? instantFromIso('2026-03-12T11:00:00.000Z'),
    billingPeriod: fixture.billingPeriod === undefined ? ownMonth : fixture.billingPeriod,
    billingPeriodOverride: fixture.billingPeriodOverride ?? null,
    coreVersion: fixture.coreVersion ?? 1
  }
}

class FinanceRepositoryStub implements FinanceRepository {
  householdId = 'household-1'
  member: FinanceMemberRecord | null = null
  members: readonly FinanceMemberRecord[] = []
  memberStatuses = new Map<string, 'active' | 'away' | 'left'>()
  memberPresenceDays: readonly {
    memberId: string
    period: string
    daysPresent: number
  }[] = []
  openCycleRecord: FinanceCycleRecord | null = null
  cycleByPeriodRecord: FinanceCycleRecord | null = null
  latestCycleRecord: FinanceCycleRecord | null = null
  cycles: readonly FinanceCycleRecord[] = []
  rentRule: FinanceRentRuleRecord | null = null
  rentRulesByPeriod = new Map<string, FinanceRentRuleRecord>()
  purchases: readonly FinanceParsedPurchaseFixture[] = []
  utilityBills: readonly {
    id: string
    cycleId?: string
    billName: string
    amountMinor: bigint
    currency: 'USD' | 'GEL'
    createdByMemberId: string | null
    createdAt: Instant
  }[] = []
  utilityCategories: readonly {
    id: string
    slug: string
    name: string
    sortOrder: number
    isActive: boolean
    providerName?: string | null
    customerNumber?: string | null
    paymentLink?: string | null
    note?: string | null
  }[] = []
  utilityBillingPlans: Array<Parameters<FinanceRepository['saveUtilityBillingPlan']>[0]> = []
  billingSettingsOverride: Partial<
    Awaited<ReturnType<HouseholdConfigurationRepository['getHouseholdBillingSettings']>>
  > | null = null
  utilityVendorPaymentFacts: Array<
    Awaited<ReturnType<FinanceRepository['listUtilityVendorPaymentFactsForCycle']>>[number]
  > = []
  utilityReimbursementFacts: Array<
    Awaited<ReturnType<FinanceRepository['listUtilityReimbursementFactsForCycle']>>[number]
  > = []
  paymentRecords: readonly {
    id: string
    cycleId: string
    cyclePeriod?: string | null
    memberId: string
    kind: 'rent' | 'utilities'
    amountMinor: bigint
    currency: 'USD' | 'GEL'
    recordedAt: Instant
    purchaseFundingContext?: NonNullable<FinancePaymentRecord['purchaseFundingContext']>
  }[] = []
  lastSavedRentRule: {
    period: string
    amountMinor: bigint
    currency: 'USD' | 'GEL'
  } | null = null
  lastUtilityBill: {
    cycleId: string
    billName: string
    amountMinor: bigint
    currency: 'USD' | 'GEL'
    createdByMemberId: string
  } | null = null
  replacedSnapshot: SettlementSnapshotRecord | null = null
  settlementSnapshots = new Map<string, SettlementSnapshotRecord>()
  replaceSnapshotCalls = 0
  closedCycleIds: string[] = []
  snapshotCycleIdsObservedAtClose: string[] = []
  cycleExchangeRates = new Map<string, FinanceCycleExchangeRateRecord>()
  lastUpdatedPurchaseInput: Parameters<FinanceRepository['updateParsedPurchase']>[0] | null = null
  lastAddedPurchaseInput: Parameters<FinanceRepository['addParsedPurchase']>[0] | null = null
  lastReplacedPaymentPurchaseAllocations:
    | Parameters<FinanceRepository['replacePaymentPurchaseAllocations']>[0]
    | null = null
  addedPaymentRecords: Array<
    Parameters<FinanceRepository['addPaymentRecord']>[0] & { idempotencyKey?: string }
  > = []
  paymentPurchaseAllocations: readonly FinancePaymentPurchaseAllocationRecord[] = []

  repayments: import('@household/ports').MemberRepayment[] = []
  async listRepayments() {
    return this.repayments
  }
  async addRepayment(input: Omit<import('@household/ports').MemberRepayment, 'createdAt'>) {
    const record = { ...input, createdAt: '2026-09-15T00:00:00Z' }
    this.repayments.push(record)
    return record
  }
  async transitionRepayment(
    id: string,
    expected: import('@household/ports').MemberRepayment['status'],
    next: import('@household/ports').MemberRepayment['status']
  ) {
    const record = this.repayments.find((record) => record.id === id && record.status === expected)
    if (!record) return false
    record.status = next
    return true
  }
  contributions: import('@household/ports').UtilityContribution[] = []
  async listContributions() {
    return this.contributions
  }
  async addContribution(
    input: Omit<import('@household/ports').UtilityContribution, 'createdAt'>,
    expected?: import('@household/ports').ContributionExpectedState
  ) {
    const existing = this.contributions.find((record) => record.id === input.id)
    if (existing) return existing
    if (
      expected &&
      (this.utilityVendorPaymentFacts.filter((fact) => fact.cycleId === expected.cycleId).length !==
        expected.factIds.length ||
        this.contributions.filter((record) => record.period === input.period).length !==
          expected.contributionIds.length)
    )
      throw new FinanceWriteRefusedError('The bill changed meanwhile', 'state_changed')
    const record = { ...input, createdAt: '2026-03-20T00:00:00Z' }
    this.contributions.push(record)
    return record
  }
  async deleteContribution(id: string) {
    const before = this.contributions.length
    this.contributions = this.contributions.filter((record) => record.id !== id)
    return this.contributions.length < before
  }
  chipIns: import('@household/ports').PurchaseChipIn[] = []
  async getChipIn(purchaseId: string) {
    return this.chipIns.find((record) => record.purchaseId === purchaseId) ?? null
  }
  async listChipInPurchaseIds() {
    return this.chipIns.map((record) => record.purchaseId)
  }
  async startChipIn(input: { purchaseId: string; ask: import('@household/domain').ChipInAsk }) {
    if (this.chipIns.some((record) => record.purchaseId === input.purchaseId)) return false
    this.chipIns.push({ ...input, choices: [], createdAt: '2026-03-20T00:00:00Z' })
    return true
  }
  async setChipInAsk(input: { purchaseId: string; ask: import('@household/domain').ChipInAsk }) {
    this.chipIns = this.chipIns.map((record) =>
      record.purchaseId === input.purchaseId ? { ...record, ask: input.ask } : record
    )
  }
  async setChipInChoice(input: {
    purchaseId: string
    memberId: string
    choice: import('@household/domain').ChipInChoice | null
  }) {
    this.chipIns = this.chipIns.map((record) => {
      if (record.purchaseId !== input.purchaseId) return record
      const others = record.choices.filter((entry) => entry.memberId !== input.memberId)
      return {
        ...record,
        choices: input.choice
          ? [
              ...others,
              { memberId: input.memberId, choice: input.choice, updatedAt: '2026-03-20T00:00:00Z' }
            ]
          : others
      }
    })
  }
  async deleteChipIn(purchaseId: string) {
    const before = this.chipIns.length
    this.chipIns = this.chipIns.filter((record) => record.purchaseId !== purchaseId)
    return this.chipIns.length < before
  }
  async getMemberByTelegramUserId(): Promise<FinanceMemberRecord | null> {
    return this.member
  }

  async listMembers(): Promise<readonly FinanceMemberRecord[]> {
    return this.members
  }

  async listCycles(): Promise<readonly FinanceCycleRecord[]> {
    if (this.cycles.length > 0) {
      return this.cycles
    }

    return [this.openCycleRecord ?? this.cycleByPeriodRecord ?? this.latestCycleRecord].filter(
      (cycle): cycle is FinanceCycleRecord => Boolean(cycle)
    )
  }

  async getOpenCycle(): Promise<FinanceCycleRecord | null> {
    return this.openCycleRecord
  }

  async getCycleByPeriod(period: string): Promise<FinanceCycleRecord | null> {
    return (
      this.cycles.find((cycle) => cycle.period === period) ??
      (this.cycleByPeriodRecord?.period === period ? this.cycleByPeriodRecord : null) ??
      (this.openCycleRecord?.period === period ? this.openCycleRecord : null) ??
      (this.latestCycleRecord?.period === period ? this.latestCycleRecord : null)
    )
  }

  async getLatestCycle(): Promise<FinanceCycleRecord | null> {
    return this.latestCycleRecord
  }

  async openCycle(period: string, currency: 'USD' | 'GEL'): Promise<void> {
    const cycle = {
      id: 'opened-cycle',
      period,
      currency
    }
    this.openCycleRecord = cycle
    this.cycleByPeriodRecord = cycle
    this.latestCycleRecord = cycle
  }

  async closeCyclesBeforePeriod(period: string): Promise<readonly string[]> {
    const stale = (await this.listCycles()).filter(
      (cycle) => cycle.period < period && !this.closedCycleIds.includes(cycle.id)
    )
    for (const cycle of stale) {
      await this.closeCycle(cycle.id)
    }

    return stale.map((cycle) => cycle.id)
  }

  async closeCycle(cycleId: string): Promise<void> {
    if (this.settlementSnapshots.has(cycleId)) {
      this.snapshotCycleIdsObservedAtClose.push(cycleId)
    }
    this.closedCycleIds.push(cycleId)
    if (this.openCycleRecord?.id === cycleId) {
      this.openCycleRecord = null
    }
  }

  async saveRentRule(
    period: string,
    amountMinor: bigint,
    currency: 'USD' | 'GEL',
    options?: { overwriteExisting?: boolean }
  ): Promise<void> {
    this.lastSavedRentRule = {
      period,
      amountMinor,
      currency
    }

    if (options?.overwriteExisting === false && this.rentRulesByPeriod.has(period)) {
      return
    }

    this.rentRulesByPeriod.set(period, { amountMinor, currency })
  }

  async getCycleExchangeRate(
    cycleId: string,
    sourceCurrency: 'USD' | 'GEL',
    targetCurrency: 'USD' | 'GEL'
  ): Promise<FinanceCycleExchangeRateRecord | null> {
    return this.cycleExchangeRates.get(`${cycleId}:${sourceCurrency}:${targetCurrency}`) ?? null
  }

  async saveCycleExchangeRate(
    input: FinanceCycleExchangeRateRecord
  ): Promise<FinanceCycleExchangeRateRecord> {
    this.cycleExchangeRates.set(
      `${input.cycleId}:${input.sourceCurrency}:${input.targetCurrency}`,
      input
    )
    return input
  }

  async getLatestExchangeRate(
    sourceCurrency: 'USD' | 'GEL',
    targetCurrency: 'USD' | 'GEL'
  ): Promise<FinanceCycleExchangeRateRecord | null> {
    const matching = [...this.cycleExchangeRates.values()].filter(
      (rate) => rate.sourceCurrency === sourceCurrency && rate.targetCurrency === targetCurrency
    )

    return (
      matching.sort((left, right) => right.effectiveDate.localeCompare(left.effectiveDate))[0] ??
      null
    )
  }

  async addUtilityBill(input: {
    cycleId: string
    billName: string
    amountMinor: bigint
    currency: 'USD' | 'GEL'
    createdByMemberId: string
  }): Promise<void> {
    this.lastUtilityBill = input
    this.utilityBills = [
      ...this.utilityBills,
      {
        id: `utility-bill-${this.utilityBills.length + 1}`,
        cycleId: input.cycleId,
        billName: input.billName,
        amountMinor: input.amountMinor,
        currency: input.currency,
        createdByMemberId: input.createdByMemberId,
        createdAt: instantFromIso('2026-04-02T09:00:00.000Z')
      }
    ]
  }

  async addParsedPurchase(input: Parameters<FinanceRepository['addParsedPurchase']>[0]) {
    this.lastAddedPurchaseInput = input
    const created = {
      id: 'purchase-1',
      cycleId: input.cycleId,
      cyclePeriod: null,
      createdByMemberId: input.createdByMemberId,
      payerMemberId: input.payerMemberId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      description: input.description,
      occurredAt: input.occurredAt,
      splitMode: input.splitMode ?? 'equal',
      participants: (input.participants ?? []).map((p) => ({
        memberId: p.memberId,
        included: p.included ?? true,
        shareAmountMinor: p.shareAmountMinor
      }))
    }
    this.purchases = [...this.purchases, created]

    return purchaseRecord(created)
  }

  async updateUtilityBill() {
    return null
  }

  async deleteUtilityBill() {
    return false
  }

  async updateParsedPurchase(input: Parameters<FinanceRepository['updateParsedPurchase']>[0]) {
    this.lastUpdatedPurchaseInput = input
    const existing = this.purchases.find((purchase) => purchase.id === input.purchaseId)
    const updated = {
      id: input.purchaseId,
      cycleId: existing?.cycleId ?? null,
      cyclePeriod: existing?.cyclePeriod ?? null,
      createdByMemberId: existing?.createdByMemberId ?? existing?.payerMemberId ?? 'alice',
      payerMemberId: input.payerMemberId ?? existing?.payerMemberId ?? 'alice',
      amountMinor: input.amountMinor,
      currency: input.currency,
      description: input.description,
      occurredAt:
        input.occurredAt ?? existing?.occurredAt ?? instantFromIso('2026-03-12T11:00:00.000Z'),
      splitMode: input.splitMode ?? 'equal',
      ...(input.participants
        ? {
            participants: input.participants.map((participant, index) => ({
              id: `participant-${index + 1}`,
              memberId: participant.memberId,
              included: participant.included !== false,
              shareAmountMinor: participant.shareAmountMinor
            }))
          }
        : {})
    }
    this.purchases = this.purchases.map((purchase) =>
      purchase.id === input.purchaseId ? { ...purchase, ...updated } : purchase
    )

    return purchaseRecord({ ...existing, ...updated })
  }

  async deleteParsedPurchase(purchaseId: string) {
    const existed = this.purchases.some((purchase) => purchase.id === purchaseId)
    this.purchases = this.purchases.filter((purchase) => purchase.id !== purchaseId)
    return existed
  }

  async getParsedPurchase(purchaseId: string) {
    const purchase = this.purchases.find((purchase) => purchase.id === purchaseId)
    return purchase ? purchaseRecord(purchase) : null
  }

  async ensureEqualPurchaseParticipants(purchaseId: string) {
    return this.getParsedPurchase(purchaseId)
  }

  async setSavedPurchaseParticipation() {
    return { status: 'not_found' as const }
  }

  async getPurchaseTopicMessage() {
    return null
  }

  async upsertPurchaseTopicMessage(
    input: Parameters<FinanceRepository['upsertPurchaseTopicMessage']>[0]
  ) {
    return {
      purchaseMessageId: input.purchaseMessageId,
      householdId: this.householdId,
      telegramChatId: input.telegramChatId,
      telegramThreadId: input.telegramThreadId,
      telegramMessageId: input.telegramMessageId,
      status: input.status,
      lastError: input.lastError ?? null
    }
  }

  async addPaymentRecord(input: {
    cycleId: string
    memberId: string
    kind: 'rent' | 'utilities'
    amountMinor: bigint
    currency: 'USD' | 'GEL'
    recordedAt: Instant
  }) {
    this.addedPaymentRecords.push(input)

    return {
      id: `payment-record-${this.addedPaymentRecords.length}`,
      cycleId: input.cycleId,
      cyclePeriod:
        this.cycles.find((cycle) => cycle.id === input.cycleId)?.period ??
        this.openCycleRecord?.period ??
        null,
      memberId: input.memberId,
      kind: input.kind,
      amountMinor: input.amountMinor,
      currency: input.currency,
      recordedAt: input.recordedAt
    }
  }

  async addPaymentRecordIfNew(input: Parameters<FinanceRepository['addPaymentRecordIfNew']>[0]) {
    const existing = this.addedPaymentRecords.find(
      (record) => 'idempotencyKey' in record && record.idempotencyKey === input.idempotencyKey
    )
    if (existing) {
      return null
    }

    this.addedPaymentRecords.push(input)

    return {
      id: `payment-record-${this.addedPaymentRecords.length}`,
      cycleId: input.cycleId,
      cyclePeriod:
        this.cycles.find((cycle) => cycle.id === input.cycleId)?.period ??
        this.openCycleRecord?.period ??
        null,
      memberId: input.memberId,
      kind: input.kind,
      amountMinor: input.amountMinor,
      currency: input.currency,
      recordedAt: input.recordedAt
    }
  }

  async getPaymentRecordByConfirmationSource() {
    return null
  }
  async clearPaymentReconciliationPending() {}
  async getPaymentPricingRevision() {
    return 'test-pricing'
  }
  async listPendingPaymentReconciliations() {
    return []
  }
  async setPaymentFundingContextIfMissing(
    paymentId: string,
    context: Parameters<FinanceRepository['setPaymentFundingContextIfMissing']>[1]
  ) {
    this.paymentRecords = this.paymentRecords.map((p) =>
      p.id === paymentId ? { ...p, purchaseFundingContext: context } : p
    )
  }
  async getPaymentRecord(paymentId: string): ReturnType<FinanceRepository['getPaymentRecord']> {
    const saved = this.paymentRecords.find((p) => p.id === paymentId)
    if (saved) return saved
    return {
      id: paymentId,
      cycleId: this.openCycleRecord?.id ?? 'cycle-1',
      cyclePeriod: this.openCycleRecord?.period ?? '2026-03',
      memberId: 'alice',
      kind: 'utilities' as const,
      amountMinor: 0n,
      currency: 'GEL' as const,
      recordedAt: instantFromIso('2026-03-20T10:00:00.000Z')
    }
  }

  async replacePaymentPurchaseAllocations(
    input: Parameters<FinanceRepository['replacePaymentPurchaseAllocations']>[0]
  ) {
    this.lastReplacedPaymentPurchaseAllocations = input
    const recordedAt = instantFromIso('2026-04-03T12:00:00.000Z')
    this.paymentPurchaseAllocations = [
      ...this.paymentPurchaseAllocations.filter(
        (allocation) =>
          !(input.replaceRecordIds ?? [input.paymentRecordId]).includes(allocation.paymentRecordId)
      ),
      ...input.allocations.map((allocation, index) => ({
        id: `${input.paymentRecordId}-allocation-${index + 1}`,
        paymentRecordId: input.paymentRecordId,
        purchaseId: allocation.purchaseId,
        memberId: allocation.memberId,
        amountMinor: allocation.amountMinor,
        resolutionCycleId: input.cycleId,
        resolutionMethod: input.resolutionMethod,
        resolutionPlanId: input.resolutionPlanId ?? null,
        recordedAt
      }))
    ]
  }

  async createManualPurchaseAllocations() {
    // Stub implementation
  }

  async updatePaymentRecord() {
    return null
  }

  async deletePaymentRecord(paymentId: string) {
    const next = this.paymentRecords.filter((payment) => payment.id !== paymentId)
    const deleted = next.length !== this.paymentRecords.length
    this.paymentRecords = next
    // Stand in for the database cascade on payment_record_id.
    this.utilityVendorPaymentFacts = this.utilityVendorPaymentFacts.filter(
      (fact) => fact.paymentRecordId !== paymentId
    )
    return deleted
  }

  async getRentRuleForPeriod(period: string): Promise<FinanceRentRuleRecord | null> {
    return this.rentRulesByPeriod.get(period) ?? this.rentRule
  }

  async getRentRuleStartingAtPeriod(period: string): Promise<FinanceRentRuleRecord | null> {
    return this.rentRulesByPeriod.get(period) ?? this.rentRule
  }

  // Ranges that reproduce this stub's lookup: a per-period rule wins over the fallback
  // because the resolver picks the latest range that covers the period.
  async listRentRuleRanges(): Promise<readonly FinanceRentRuleRangeRecord[]> {
    const ranges = [...this.rentRulesByPeriod].map(([period, rule]) => ({
      ...rule,
      effectiveFromPeriod: period,
      effectiveToPeriod: period
    }))

    return this.rentRule
      ? [...ranges, { ...this.rentRule, effectiveFromPeriod: '0000-00', effectiveToPeriod: null }]
      : ranges
  }

  async getUtilityTotalForCycle(): Promise<bigint> {
    return this.utilityBills.reduce((sum, bill) => sum + bill.amountMinor, 0n)
  }

  async listUtilityBillsForCycle(cycleId: string) {
    return this.utilityBills.filter((bill) => !bill.cycleId || bill.cycleId === cycleId)
  }

  async listUtilityBillsForCycles(cycleIds: readonly string[]) {
    return await Promise.all(
      cycleIds.map(async (cycleId) => ({
        cycleId,
        bills: await this.listUtilityBillsForCycle(cycleId)
      }))
    )
  }

  async getActiveUtilityBillingPlan(cycleId: string) {
    const latest = [...this.utilityBillingPlans]
      .reverse()
      .find(
        (plan) =>
          plan.cycleId === cycleId && (plan.status === 'active' || plan.status === 'settled')
      )
    return latest
      ? {
          id: `utility-plan-${latest.version}`,
          householdId: this.householdId,
          cycleId,
          version: latest.version,
          status: latest.status,
          dueDate: latest.dueDate,
          currency: latest.currency,
          maxCategoriesPerMemberApplied: latest.maxCategoriesPerMemberApplied,
          updatedFromPlanId: latest.updatedFromPlanId,
          reason: latest.reason,
          payload: latest.payload,
          createdAt: instantFromIso('2026-03-01T00:00:00.000Z')
        }
      : null
  }

  async listUtilityBillingPlansForCycle(cycleId: string) {
    return this.utilityBillingPlans
      .filter((plan) => plan.cycleId === cycleId)
      .map((plan) => ({
        id: `utility-plan-${plan.version}`,
        householdId: this.householdId,
        cycleId,
        version: plan.version,
        status: plan.status,
        dueDate: plan.dueDate,
        currency: plan.currency,
        maxCategoriesPerMemberApplied: plan.maxCategoriesPerMemberApplied,
        updatedFromPlanId: plan.updatedFromPlanId,
        reason: plan.reason,
        payload: plan.payload,
        createdAt: instantFromIso('2026-03-01T00:00:00.000Z')
      }))
  }

  async listUtilityBillingPlansForCycles(cycleIds: readonly string[]) {
    const groups = await Promise.all(
      cycleIds.map((cycleId) => this.listUtilityBillingPlansForCycle(cycleId))
    )
    return groups.flat()
  }

  async saveUtilityBillingPlan(input: Parameters<FinanceRepository['saveUtilityBillingPlan']>[0]) {
    this.utilityBillingPlans = [...this.utilityBillingPlans, input]
    return {
      id: `utility-plan-${input.version}`,
      householdId: this.householdId,
      cycleId: input.cycleId,
      version: input.version,
      status: input.status,
      dueDate: input.dueDate,
      currency: input.currency,
      maxCategoriesPerMemberApplied: input.maxCategoriesPerMemberApplied,
      updatedFromPlanId: input.updatedFromPlanId,
      reason: input.reason,
      payload: input.payload,
      createdAt: instantFromIso('2026-03-01T00:00:00.000Z')
    }
  }

  async replaceCurrentUtilityBillingPlan(
    input: Parameters<FinanceRepository['replaceCurrentUtilityBillingPlan']>[0]
  ) {
    const current = [...this.utilityBillingPlans]
      .reverse()
      .find(
        (plan) =>
          plan.cycleId === input.cycleId && (plan.status === 'active' || plan.status === 'settled')
      )
    if (
      current &&
      current.status === input.status &&
      current.dueDate === input.dueDate &&
      current.currency === input.currency &&
      current.maxCategoriesPerMemberApplied === input.maxCategoriesPerMemberApplied &&
      JSON.stringify(current.payload) === JSON.stringify(input.payload)
    ) {
      return {
        id: `utility-plan-${current.version}`,
        householdId: this.householdId,
        cycleId: current.cycleId,
        version: current.version,
        status: current.status,
        dueDate: current.dueDate,
        currency: current.currency,
        maxCategoriesPerMemberApplied: current.maxCategoriesPerMemberApplied,
        updatedFromPlanId: current.updatedFromPlanId,
        reason: current.reason,
        payload: current.payload,
        createdAt: instantFromIso('2026-03-01T00:00:00.000Z')
      }
    }

    if (current && input.previousPlanReplacementStatus) {
      current.status = input.previousPlanReplacementStatus
    }
    const nextVersion =
      this.utilityBillingPlans.reduce((max, plan) => (plan.version > max ? plan.version : max), 0) +
      1
    return this.saveUtilityBillingPlan({
      cycleId: input.cycleId,
      version: nextVersion,
      status: input.status,
      dueDate: input.dueDate,
      currency: input.currency,
      maxCategoriesPerMemberApplied: input.maxCategoriesPerMemberApplied,
      updatedFromPlanId: current ? `utility-plan-${current.version}` : input.previousPlanId,
      reason: input.reason,
      payload: input.payload
    })
  }

  async markUtilityBillingPlanAnnounced() {
    return true
  }

  async updateUtilityBillingPlanStatus(
    planId: string,
    status: Parameters<FinanceRepository['updateUtilityBillingPlanStatus']>[1]
  ) {
    const version = Number(planId.split('-').at(-1) ?? '0')
    const plan = this.utilityBillingPlans.find((item) => item.version === version)
    if (!plan) {
      return null
    }

    plan.status = status
    return {
      id: planId,
      householdId: this.householdId,
      cycleId: plan.cycleId,
      version: plan.version,
      status: plan.status,
      dueDate: plan.dueDate,
      currency: plan.currency,
      maxCategoriesPerMemberApplied: plan.maxCategoriesPerMemberApplied,
      updatedFromPlanId: plan.updatedFromPlanId,
      reason: plan.reason,
      payload: plan.payload,
      createdAt: instantFromIso('2026-03-01T00:00:00.000Z')
    }
  }

  async listUtilityVendorPaymentFactsForCycle(cycleId: string) {
    return this.utilityVendorPaymentFacts.filter((fact) => fact.cycleId === cycleId)
  }

  async listUtilityVendorPaymentFactsForCycles(cycleIds: readonly string[]) {
    const ids = new Set(cycleIds)
    return this.utilityVendorPaymentFacts.filter((fact) => ids.has(fact.cycleId))
  }

  async getUtilityVendorPaymentFact(factId: string) {
    return this.utilityVendorPaymentFacts.find((fact) => fact.id === factId) ?? null
  }

  async deleteUtilityVendorPaymentFact(factId: string) {
    const next = this.utilityVendorPaymentFacts.filter((fact) => fact.id !== factId)
    const deleted = next.length !== this.utilityVendorPaymentFacts.length
    this.utilityVendorPaymentFacts = next
    // The database cascades to the gift saved with the payment.
    this.contributions = this.contributions.filter(
      (record) => record.vendorPaymentFactId !== factId
    )
    return deleted
  }

  async attachUtilityVendorPaymentFactsToPayment(
    input: Parameters<FinanceRepository['attachUtilityVendorPaymentFactsToPayment']>[0]
  ) {
    this.utilityVendorPaymentFacts = this.utilityVendorPaymentFacts.map((fact) =>
      input.factIds.includes(fact.id) ? { ...fact, paymentRecordId: input.paymentRecordId } : fact
    )
  }

  async addUtilityVendorPaymentFact(
    input: Parameters<FinanceRepository['addUtilityVendorPaymentFact']>[0]
  ) {
    const fact = {
      id: `utility-vendor-${this.utilityVendorPaymentFacts.length + 1}`,
      cycleId: input.cycleId,
      planId: input.planId ?? null,
      utilityBillId: input.utilityBillId ?? null,
      billName: input.billName,
      payerMemberId: input.payerMemberId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      plannedForMemberId: input.plannedForMemberId ?? null,
      planVersion: input.planVersion ?? null,
      matchedPlan: input.matchedPlan,
      recordedByMemberId: input.recordedByMemberId ?? null,
      paymentRecordId: input.paymentRecordId ?? null,
      recordedAt: input.recordedAt,
      createdAt: input.recordedAt
    }
    this.utilityVendorPaymentFacts = [...this.utilityVendorPaymentFacts, fact]
    return fact
  }

  async addUtilityVendorPaymentFactIfNew(
    input: Parameters<FinanceRepository['addUtilityVendorPaymentFactIfNew']>[0]
  ) {
    const existing = this.utilityVendorPaymentFacts.find(
      (fact) => 'idempotencyKey' in fact && fact.idempotencyKey === input.idempotencyKey
    )
    if (existing) {
      return null
    }
    if (input.expected) {
      const facts = this.utilityVendorPaymentFacts.filter((fact) => fact.cycleId === input.cycleId)
      const cycle = this.cycles.find((entry) => entry.id === input.cycleId)
      const contributions = this.contributions.filter((entry) => entry.period === cycle?.period)
      if (
        facts.length !== input.expected.factIds.length ||
        contributions.length !== input.expected.contributionIds.length
      )
        throw new FinanceWriteRefusedError('The month changed meanwhile', 'state_changed')
    }

    const fact = {
      id: `utility-vendor-${this.utilityVendorPaymentFacts.length + 1}`,
      cycleId: input.cycleId,
      planId: input.planId ?? null,
      utilityBillId: input.utilityBillId ?? null,
      billName: input.billName,
      payerMemberId: input.payerMemberId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      plannedForMemberId: input.plannedForMemberId ?? null,
      planVersion: input.planVersion ?? null,
      matchedPlan: input.matchedPlan,
      recordedByMemberId: input.recordedByMemberId ?? null,
      paymentRecordId: input.paymentRecordId ?? null,
      recordedAt: input.recordedAt,
      createdAt: input.recordedAt,
      idempotencyKey: input.idempotencyKey
    }
    this.utilityVendorPaymentFacts = [...this.utilityVendorPaymentFacts, fact]
    if (input.contribution)
      this.contributions.push({
        ...input.contribution,
        vendorPaymentFactId: fact.id,
        createdAt: '2026-04-10T00:00:00Z'
      })
    return fact
  }

  async listUtilityReimbursementFactsForCycle(cycleId: string) {
    return this.utilityReimbursementFacts.filter((fact) => fact.cycleId === cycleId)
  }

  async addUtilityReimbursementFact(
    input: Parameters<FinanceRepository['addUtilityReimbursementFact']>[0]
  ) {
    const fact = {
      id: `utility-reimbursement-${this.utilityReimbursementFacts.length + 1}`,
      cycleId: input.cycleId,
      fromMemberId: input.fromMemberId,
      toMemberId: input.toMemberId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      plannedFromMemberId: input.plannedFromMemberId ?? null,
      plannedToMemberId: input.plannedToMemberId ?? null,
      planVersion: input.planVersion ?? null,
      matchedPlan: input.matchedPlan,
      recordedByMemberId: input.recordedByMemberId ?? null,
      recordedAt: input.recordedAt,
      createdAt: input.recordedAt
    }
    this.utilityReimbursementFacts = [...this.utilityReimbursementFacts, fact]
    return fact
  }

  async listPaymentRecordsForCycle(cycleId: string) {
    return this.paymentRecords.filter((payment) => payment.cycleId === cycleId)
  }

  async listPaymentRecordsForCycles(cycleIds: readonly string[]) {
    const ids = new Set(cycleIds)
    return this.paymentRecords.filter((payment) => ids.has(payment.cycleId))
  }

  async listParsedPurchasesForRange(): Promise<readonly FinanceParsedPurchaseRecord[]> {
    return this.purchases.map(purchaseRecord)
  }

  async listParsedPurchases(): Promise<readonly FinanceParsedPurchaseRecord[]> {
    return this.purchases.map(purchaseRecord)
  }

  async setPurchaseBillingPeriodOverride(
    input: Parameters<FinanceRepository['setPurchaseBillingPeriodOverride']>[0]
  ) {
    if (this.openCycleRecord?.period !== input.openPeriod) return false
    const found = this.purchases.some((purchase) => purchase.id === input.purchaseId)
    this.purchases = this.purchases.map((purchase) =>
      purchase.id === input.purchaseId
        ? { ...purchase, billingPeriodOverride: input.billingPeriodOverride }
        : purchase
    )
    return found
  }

  async listPaymentPurchaseAllocations() {
    return this.paymentPurchaseAllocations
  }

  async getSettlementSnapshotLines(cycleId: string) {
    return this.settlementSnapshots.get(cycleId)?.lines ?? []
  }

  async getSettlementSnapshot(cycleId: string) {
    return this.settlementSnapshots.get(cycleId) ?? null
  }

  async listSettlementSnapshotsForCycles(cycleIds: readonly string[]) {
    const ids = new Set(cycleIds)
    return [...this.settlementSnapshots.values()].filter((snapshot) => ids.has(snapshot.cycleId))
  }

  async savePaymentConfirmation() {
    return {
      status: 'needs_review' as const,
      reviewReason: 'settlement_not_ready' as const
    }
  }

  async replaceSettlementSnapshot(snapshot: SettlementSnapshotRecord): Promise<void> {
    this.replacedSnapshot = snapshot
    this.settlementSnapshots.set(snapshot.cycleId, snapshot)
    this.replaceSnapshotCalls++
  }
}

const householdConfigurationRepository: Pick<
  HouseholdConfigurationRepository,
  | 'getHouseholdBillingSettings'
  | 'listHouseholdMembers'
  | 'listHouseholdMemberPresenceDays'
  | 'listHouseholdUtilityCategories'
> = {
  async getHouseholdBillingSettings(householdId) {
    const repository = financeRepositoryForHousehold(householdId)
    const defaults: HouseholdBillingSettingsRecord = {
      householdId,
      settlementCurrency: 'GEL',
      rentAmountMinor: 70000n,
      rentCurrency: 'USD',
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 4,
      utilitiesReminderDay: 3,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi',
      rentPaymentDestinations: null
    }

    return repository.billingSettingsOverride
      ? { ...defaults, ...repository.billingSettingsOverride }
      : defaults
  },
  async listHouseholdMembers(householdId) {
    const repository = financeRepositoryForHousehold(householdId)

    return repository.members.map((member) => ({
      id: member.id,
      householdId,
      telegramUserId: member.telegramUserId,
      displayName: member.displayName,
      status: repository.memberStatuses.get(member.id) ?? 'active',
      preferredLocale: null,
      householdDefaultLocale: 'en' as const,
      rentShareWeight: member.rentShareWeight,
      isAdmin: member.isAdmin
    }))
  },
  async listHouseholdMemberPresenceDays(householdId) {
    return financeRepositoryForHousehold(householdId).memberPresenceDays.map((entry) => ({
      householdId,
      memberId: entry.memberId,
      period: entry.period,
      daysPresent: entry.daysPresent
    }))
  },
  async listHouseholdUtilityCategories(householdId) {
    return financeRepositoryForHousehold(householdId).utilityCategories.map((category) => ({
      householdId,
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
  }
}

const financeRepositories = new Map<string, FinanceRepositoryStub>()

function financeRepositoryForHousehold(householdId: string): FinanceRepositoryStub {
  const repository = financeRepositories.get(householdId)
  if (!repository) {
    throw new Error(`Missing finance repository stub for ${householdId}`)
  }

  return repository
}

const exchangeRateProvider: ExchangeRateProvider = {
  async getRate(input) {
    if (input.baseCurrency === input.quoteCurrency) {
      return {
        baseCurrency: input.baseCurrency,
        quoteCurrency: input.quoteCurrency,
        rateMicros: 1_000_000n,
        effectiveDate: input.effectiveDate,
        source: 'nbg'
      }
    }

    if (input.baseCurrency === 'USD' && input.quoteCurrency === 'GEL') {
      return {
        baseCurrency: 'USD',
        quoteCurrency: 'GEL',
        rateMicros: 2_700_000n,
        effectiveDate: input.effectiveDate,
        source: 'nbg'
      }
    }

    return {
      baseCurrency: input.baseCurrency,
      quoteCurrency: input.quoteCurrency,
      rateMicros: 370_370n,
      effectiveDate: input.effectiveDate,
      source: 'nbg'
    }
  }
}

function exposePaymentWrites(repository: FinanceRepositoryStub): void {
  const add = repository.addPaymentRecord.bind(repository)
  const get = repository.getPaymentRecord.bind(repository)
  repository.addPaymentRecord = async (input) => {
    const payment = await add(input)
    repository.paymentRecords = [...repository.paymentRecords, payment]
    return payment
  }
  repository.getPaymentRecord = async (id) =>
    repository.paymentRecords.find((p) => p.id === id) ?? get(id)
}

/**
 * Every member's balance movements must add up to their purchase offset, and the
 * statement built from them must end there: the /bill picture and the mini app
 * statement both rely on it. Checked on every dashboard the tests build.
 */
function expectMovementsAddUp(dashboard: FinanceDashboard | null) {
  if (!dashboard) return
  const movements = dashboard.balanceMovements ?? []
  const statement = buildBalanceStatement(dashboard)
  for (const member of dashboard.members) {
    const sum = movements
      .filter((movement) => movement.memberId === member.memberId)
      .reduce((total, movement) => total + movement.amountMinor, 0n)
    expect({ member: member.memberId, sum }).toEqual({
      member: member.memberId,
      sum: member.purchaseOffset.amountMinor
    })
    const statementMember = statement.members.find((line) => line.memberId === member.memberId)
    expect(statementMember?.balanceMinor).toBe(member.purchaseOffset.amountMinor)
  }
}

function createService(repository: FinanceRepositoryStub) {
  financeRepositories.set(repository.householdId, repository)

  const service = createFinanceCommandService({
    householdId: repository.householdId,
    repository,
    householdConfigurationRepository,
    exchangeRateProvider
  })
  return new Proxy(service, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property !== 'generateDashboard' && property !== 'ensureDashboardMaterialized') {
        return value
      }
      return async (...args: unknown[]) => {
        const dashboard = await (
          value as (...input: unknown[]) => Promise<FinanceDashboard | null>
        )(...args)
        expectMovementsAddUp(dashboard)
        return dashboard
      }
    }
  })
}

function countRepositoryCalls<T extends object>(repository: T, calls: Map<string, number>): T {
  return new Proxy(repository, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== 'function' || typeof property !== 'string') return value
      return (...args: unknown[]) => {
        calls.set(property, (calls.get(property) ?? 0) + 1)
        return value.apply(target, args)
      }
    }
  })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('finance read budgets', () => {
  test('frozen history has a constant read budget and does not reload live purchases', async () => {
    const repository = new FinanceRepositoryStub()
    const period = BillingPeriod.fromString(expectedCurrentCyclePeriod('Asia/Tbilisi'))
    repository.openCycleRecord = { id: 'open', period: period.toString(), currency: 'GEL' }
    const cycles: FinanceCycleRecord[] = [repository.openCycleRecord]
    let previous = period.previous()
    for (let index = 0; index < 18; index++) {
      const cycle: FinanceCycleRecord = {
        id: `closed-${index}`,
        period: previous.toString(),
        currency: 'GEL',
        closedAt: instantFromIso(`${previous.next().toString()}-01T00:00:00Z`)
      }
      cycles.push(cycle)
      repository.settlementSnapshots.set(cycle.id, {
        cycleId: cycle.id,
        currency: 'GEL',
        inputHash: cycle.id,
        totalDueMinor: 100n,
        lines: [],
        metadata: {
          cycleHistoryArchive: {
            version: 1,
            period: cycle.period,
            totalDueMinor: '100',
            totalPaidMinor: '80',
            totalRemainingMinor: '20',
            rentTotalMinor: '100',
            utilityTotalMinor: '0',
            purchaseVolumeMinor: '0',
            purchaseCount: 0,
            members: [],
            purchaseContributors: []
          }
        }
      })
      previous = previous.previous()
    }
    repository.cycles = cycles
    financeRepositories.set(repository.householdId, repository)
    const calls = new Map<string, number>()
    const service = createFinanceCommandService({
      householdId: repository.householdId,
      repository: countRepositoryCalls(repository, calls),
      householdConfigurationRepository,
      exchangeRateProvider
    })

    const history = await service.listCycleHistory()

    expect(history).toHaveLength(18)
    expect(history.every((entry) => entry.source === 'frozen')).toBe(true)
    expect(history[0]?.totalRemaining.amountMinor).toBe(20n)
    expect([...calls.values()].reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(4)
    expect(calls.get('listSettlementSnapshotsForCycles')).toBe(1)
    expect(calls.get('getSettlementSnapshot')).toBeUndefined()
    expect(calls.get('listMembers')).toBeUndefined()
    expect(calls.get('listParsedPurchases')).toBeUndefined()
  })

  test('an unchanged default dashboard does not perform cycle or rent writes', async () => {
    const repository = new FinanceRepositoryStub()
    const period = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = { id: 'open', period, currency: 'GEL' }
    repository.cycles = [repository.openCycleRecord]
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.rentRule = { amountMinor: 10000n, currency: 'GEL' }
    repository.rentRulesByPeriod.set(period, repository.rentRule)
    repository.billingSettingsOverride = { rentAmountMinor: 10000n, rentCurrency: 'GEL' }
    financeRepositories.set(repository.householdId, repository)
    const calls = new Map<string, number>()
    const service = createFinanceCommandService({
      householdId: repository.householdId,
      repository: countRepositoryCalls(repository, calls),
      householdConfigurationRepository,
      exchangeRateProvider
    })
    const before = await service.generateDashboard()
    calls.clear()

    const after = await service.generateDashboard()

    expect(after).toEqual(before)
    expect(calls.get('closeCyclesBeforePeriod')).toBeUndefined()
    expect(calls.get('saveRentRule')).toBeUndefined()
    expect(calls.get('replaceSettlementSnapshot')).toBeUndefined()
    expect(calls.get('listPendingPaymentReconciliations')).toBe(1)
    expect(calls.get('getCycleByPeriod')).toBe(2)
    expect(calls.get('listCycles')).toBe(1)
    // 16: contributions are one more list the balance is counted from.
    expect([...calls.values()].reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(16)
  })

  test('rent-rule reads expire between dashboard operations', async () => {
    const repository = new FinanceRepositoryStub()
    repository.openCycleRecord = { id: 'open', period: '2026-03', currency: 'GEL' }
    repository.cycles = [repository.openCycleRecord]
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.rentRulesByPeriod.set('2026-03', { amountMinor: 10000n, currency: 'GEL' })
    const service = createService(repository)
    await service.generateDashboard('2026-03')
    await service.generateDashboard('2026-03')

    repository.rentRulesByPeriod.set('2026-03', { amountMinor: 20000n, currency: 'GEL' })

    expect((await service.generateDashboard('2026-03'))?.rentDisplayAmount.amountMinor).toBe(20000n)
  })

  test('overlapping dashboard operations keep their pending reads isolated', async () => {
    const repository = new FinanceRepositoryStub()
    const march = { id: 'march', period: '2026-03', currency: 'GEL' as const }
    const april = { id: 'april', period: '2026-04', currency: 'GEL' as const }
    repository.openCycleRecord = march
    repository.cycles = [march, april]
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.members = ['alice', 'bob', 'carol'].map((id, index) => ({
      id,
      telegramUserId: String(index),
      displayName: id,
      rentShareWeight: 1,
      isAdmin: index === 0
    }))
    financeRepositories.set(repository.householdId, repository)
    const memberEntries = [deferred(), deferred()]
    const memberGates = [deferred(), deferred()]
    const firstPurchaseRead = deferred()
    const secondBillsRead = deferred()
    const purchaseGate = deferred()
    let memberReads = 0
    let purchaseReads = 0
    repository.listParsedPurchases = async () => {
      const read = ++purchaseReads
      firstPurchaseRead.resolve()
      await purchaseGate.promise
      return [
        purchaseRecord({
          id: 'purchase',
          cycleId: march.id,
          cyclePeriod: march.period,
          payerMemberId: 'alice',
          amountMinor: BigInt(read) * 300n,
          currency: 'GEL',
          description: 'Concurrent purchase view',
          occurredAt: instantFromIso('2026-03-01T00:00:00Z')
        })
      ]
    }
    const listBills = repository.listUtilityBillsForCycles.bind(repository)
    repository.listUtilityBillsForCycles = async (cycleIds) => {
      if (cycleIds.includes(april.id)) secondBillsRead.resolve()
      return listBills(cycleIds)
    }
    const service = createFinanceCommandService({
      householdId: repository.householdId,
      repository,
      householdConfigurationRepository: {
        ...householdConfigurationRepository,
        async listHouseholdMembers(householdId) {
          const index = memberReads++
          memberEntries[index]!.resolve()
          await memberGates[index]!.promise
          return householdConfigurationRepository.listHouseholdMembers(householdId)
        }
      },
      exchangeRateProvider
    })
    const first = service.generateDashboard(march.period)
    await memberEntries[0]!.promise
    const second = service.generateDashboard(april.period)
    await memberEntries[1]!.promise
    memberGates[0]!.resolve()
    await firstPurchaseRead.promise
    memberGates[1]!.resolve()
    await secondBillsRead.promise
    purchaseGate.resolve()
    const [firstDashboard, secondDashboard] = await Promise.all([first, second])

    expect(purchaseReads).toBe(2)
    expect(
      firstDashboard?.ledger.find((entry) => entry.id === 'purchase')?.amount.amountMinor
    ).toBe(300n)
    expect(
      secondDashboard?.ledger.find((entry) => entry.id === 'purchase')?.amount.amountMinor
    ).toBe(600n)
  })

  test('purchase allocation work grows linearly with settled purchase history', async () => {
    const repository = new FinanceRepositoryStub()
    repository.openCycleRecord = { id: 'open', period: '2026-03', currency: 'GEL' }
    repository.cycles = [repository.openCycleRecord]
    repository.members = ['alice', 'bob', 'carol'].map((id, index) => ({
      id,
      telegramUserId: String(index),
      displayName: id,
      rentShareWeight: 1,
      isAdmin: index === 0
    }))
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    const recordedAt = instantFromIso('2026-03-01T00:00:00Z')
    repository.purchases = Array.from({ length: 250 }, (_, index) => ({
      id: `purchase-${index}`,
      cycleId: 'open',
      cyclePeriod: '2026-03',
      payerMemberId: 'alice',
      amountMinor: 300n,
      currency: 'GEL' as const,
      description: 'Settled purchase',
      occurredAt: recordedAt
    }))
    let allocationVisits = 0
    repository.paymentPurchaseAllocations = repository.purchases.flatMap((purchase) =>
      ['bob', 'carol'].map((memberId) => ({
        id: `${purchase.id}-${memberId}`,
        paymentRecordId: 'receipt',
        get purchaseId() {
          allocationVisits++
          return purchase.id
        },
        memberId,
        amountMinor: 100n,
        resolutionCycleId: 'open',
        resolutionMethod: 'manual' as const,
        resolutionPlanId: null,
        recordedAt
      }))
    )

    const dashboard = (await createService(repository).generateDashboard('2026-03'))!

    expect(dashboard.ledger.filter((entry) => entry.resolutionStatus === 'resolved')).toHaveLength(
      250
    )
    expect(dashboard.members.map((member) => member.purchaseOffset.amountMinor)).toEqual([
      0n,
      0n,
      0n
    ])
    expect(allocationVisits).toBeLessThanOrEqual(repository.paymentPurchaseAllocations.length * 4)
  })
})

function seedPurchaseMutationFixture(repository: FinanceRepositoryStub) {
  repository.members = [
    {
      id: 'alice',
      telegramUserId: '1',
      displayName: 'Alice',
      rentShareWeight: 1,
      isAdmin: true
    },
    {
      id: 'bob',
      telegramUserId: '2',
      displayName: 'Bob',
      rentShareWeight: 1,
      isAdmin: false
    },
    {
      id: 'carol',
      telegramUserId: '3',
      displayName: 'Carol',
      rentShareWeight: 1,
      isAdmin: false
    }
  ]
  repository.purchases = [
    {
      id: 'purchase-1',
      cycleId: 'cycle-2026-03',
      cyclePeriod: '2026-03',
      payerMemberId: 'alice',
      amountMinor: 3000n,
      currency: 'GEL',
      description: 'Kitchen towels',
      occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
      splitMode: 'equal',
      participants: []
    }
  ]
}

describe('createFinanceCommandService', () => {
  test('default billing period changes at local month boundaries, not rent deadlines', () => {
    const settings = { timezone: 'Asia/Tbilisi', rentDueDay: 20 }
    for (const [instant, period] of [
      ['2026-09-20T19:59:59Z', '2026-09'],
      ['2026-09-20T20:00:00Z', '2026-09'],
      ['2026-09-30T19:59:59Z', '2026-09'],
      ['2026-09-30T20:00:00Z', '2026-10'],
      ['2026-12-31T20:00:00Z', '2027-01']
    ] as const) {
      expect(expectedOpenCyclePeriod(settings, instantFromIso(instant)).toString()).toBe(period)
    }
  })

  test('September rent remains current after the due date with three unpaid members', async () => {
    const repository = new FinanceRepositoryStub()
    const cycle = { id: 'september', period: '2026-09', currency: 'GEL' as const }
    repository.cycles = [cycle]
    repository.openCycleRecord = cycle
    repository.rentRule = { amountMinor: 182800n, currency: 'GEL' }
    repository.billingSettingsOverride = { rentAmountMinor: 182800n, rentCurrency: 'GEL' }
    repository.members = ['stas', 'alisa', 'dima', 'ion'].map((id) => ({
      id,
      telegramUserId: id,
      displayName: id,
      rentShareWeight: 1,
      isAdmin: id === 'stas'
    }))
    repository.paymentRecords = [
      {
        id: 'ion-rent',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        memberId: 'ion',
        kind: 'rent',
        amountMinor: 45700n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-09-21T10:45:00Z')
      }
    ]
    const service = createService(repository)
    const selected = await service.ensureExpectedCycle(instantFromIso('2026-09-21T11:40:00Z'))
    expect(selected.period).toBe('2026-09')
    expect(repository.closedCycleIds).not.toContain(cycle.id)
    const dashboard = await service.generateDashboard(selected.period, {
      todayOverride: '2026-09-21'
    })
    expect(dashboard?.billingStage).toBe('rent')
    expect(
      dashboard?.rentBillingState.memberSummaries.filter(
        (member) => member.remaining.amountMinor > 0n
      )
    ).toHaveLength(3)
    expect(dashboard?.ledger.some((entry) => entry.id === 'ion-rent')).toBe(true)
  })

  test('preparing upcoming rent preserves the default cycle and period override', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    const nextPeriod = BillingPeriod.fromString(currentPeriod).next().toString()
    const currentCycle = { id: 'current', period: currentPeriod, currency: 'GEL' as const }
    repository.cycles = [currentCycle]
    repository.openCycle = async (period, currency) => {
      const cycle = { id: `cycle-${period}`, period, currency }
      repository.cycles = [...repository.cycles, cycle]
      repository.openCycleRecord = cycle
      repository.latestCycleRecord = cycle
    }
    repository.openCycleRecord = currentCycle
    repository.members = [
      { id: 'stas', telegramUserId: '123', displayName: 'Stas', rentShareWeight: 1, isAdmin: true }
    ]
    repository.rentRulesByPeriod.set(nextPeriod, { amountMinor: 80000n, currency: 'USD' })
    const service = createService(repository)

    const future = await service.preparePaymentPeriod(nextPeriod)
    expect(future?.period).toBe(nextPeriod)
    expect(future?.rentSourceAmount.amountMinor).toBe(80000n)
    expect(
      future?.paymentPeriods
        ?.find((period) => period.period === nextPeriod)
        ?.kinds.find((kind) => kind.kind === 'rent')?.totalRemaining.amountMinor
    ).toBeGreaterThan(0n)
    expect((await service.generateDashboard())?.period).toBe(currentPeriod)
    const confirmationService = createPaymentConfirmationService({
      householdId: repository.householdId,
      financeService: service,
      householdConfigurationRepository,
      exchangeRateProvider,
      repository: {
        getPaymentRecordByConfirmationSource: async () => null,
        getOpenCycle: () => repository.getOpenCycle(),
        getLatestCycle: () => repository.getLatestCycle(),
        getCycleByPeriod: (period) => repository.getCycleByPeriod(period),
        getCycleExchangeRate: (...args) => repository.getCycleExchangeRate(...args),
        saveCycleExchangeRate: (...args) => repository.saveCycleExchangeRate(...args),
        getLatestExchangeRate: (...args) => repository.getLatestExchangeRate(...args),
        savePaymentConfirmation: async (input) => {
          if (input.status !== 'recorded')
            return { status: 'needs_review', reviewReason: input.reviewReason }
          if (repository.paymentRecords.length > 0) return { status: 'duplicate' }
          const paymentRecord = await repository.addPaymentRecord(input)
          repository.paymentRecords = [...repository.paymentRecords, paymentRecord]
          return { status: 'recorded', paymentRecord }
        }
      }
    })
    const message = {
      period: nextPeriod,
      memberId: 'stas',
      senderTelegramUserId: '123',
      rawText: 'оплатил аренду 100 лари',
      telegramChatId: '-1001',
      telegramMessageId: '10',
      telegramThreadId: '4',
      telegramUpdateId: '200',
      attachmentCount: 0,
      messageSentAt: instantFromIso(`${currentPeriod}-11T09:00:00Z`)
    }
    expect((await confirmationService.submit(message)).status).toBe('recorded')
    expect((await confirmationService.submit(message)).status).toBe('duplicate')
    expect(repository.paymentRecords).toHaveLength(1)
    expect(repository.paymentRecords[0]?.cyclePeriod).toBe(nextPeriod)
    expect((await service.generateDashboard(currentPeriod))?.totalPaid.amountMinor).toBe(0n)
    expect((await service.generateDashboard(nextPeriod))?.totalPaid.amountMinor).toBe(10000n)
    expect((await service.getOpenCycle())?.period).toBe(currentPeriod)
    expect(repository.closedCycleIds).not.toContain(currentCycle.id)
    expect(
      await service.preparePaymentPeriod(BillingPeriod.fromString(nextPeriod).next().toString())
    ).toBeNull()
    expect((await service.generateDashboard())?.period).toBe(currentPeriod)
  })

  test('setRent falls back to the open cycle period when one is active', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-1',
      period: currentPeriod,
      currency: 'GEL'
    }

    const service = createService(repository)
    const result = await service.setRent('700', undefined, undefined)

    expect(result).not.toBeNull()
    expect(result?.period).toBe(currentPeriod)
    expect(result?.currency).toBe('USD')
    expect(result?.amount.amountMinor).toBe(70000n)
    expect(repository.lastSavedRentRule).toEqual({
      period: currentPeriod,
      amountMinor: 70000n,
      currency: 'USD'
    })
  })

  test('expected-cycle materialization preserves an explicit rent override', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-1',
      period: currentPeriod,
      currency: 'GEL'
    }

    const service = createService(repository)
    await service.setRent('800', 'USD', currentPeriod)
    await service.ensureExpectedCycle()

    expect(repository.rentRulesByPeriod.get(currentPeriod)).toEqual({
      amountMinor: 80000n,
      currency: 'USD'
    })
  })

  test('expected-cycle materialization creates the household default when rent is unset', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-1',
      period: currentPeriod,
      currency: 'GEL'
    }

    const service = createService(repository)
    await service.ensureExpectedCycle()

    expect(repository.rentRulesByPeriod.get(currentPeriod)).toEqual({
      amountMinor: 70000n,
      currency: 'USD'
    })
  })

  test('getAdminCycleState prefers the open cycle and returns rent plus utility bills', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-1',
      period: currentPeriod,
      currency: 'GEL'
    }
    repository.latestCycleRecord = {
      id: 'cycle-0',
      period: '2026-02',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.utilityBills = [
      {
        id: 'utility-1',
        billName: 'Electricity',
        amountMinor: 12000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const result = await service.getAdminCycleState()

    expect(result).toEqual({
      cycle: {
        id: 'cycle-1',
        period: currentPeriod,
        currency: 'GEL'
      },
      rentRule: {
        amountMinor: 70000n,
        currency: 'USD'
      },
      utilityBills: [
        {
          id: 'utility-1',
          billName: 'Electricity',
          amount: expect.objectContaining({
            amountMinor: 12000n,
            currency: 'GEL'
          }),
          currency: 'GEL',
          createdByMemberId: 'alice',
          createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
        }
      ]
    })
  })

  test('getAdminCycleState returns an explicit future rent rule without opening a cycle', async () => {
    const repository = new FinanceRepositoryStub()
    repository.rentRulesByPeriod.set('2026-08', {
      amountMinor: 80000n,
      currency: 'USD'
    })

    const service = createService(repository)
    const result = await service.getAdminCycleState('2026-08')

    expect(result).toEqual({
      cycle: null,
      rentRule: {
        amountMinor: 80000n,
        currency: 'USD'
      },
      utilityBills: []
    })
  })

  test('addUtilityBill auto-opens the expected cycle when none is active', async () => {
    const repository = new FinanceRepositoryStub()
    const service = createService(repository)

    const result = await service.addUtilityBill('Electricity', '55.20', 'member-1')
    const expectedPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')

    expect(result).not.toBeNull()
    expect(result?.period).toBe(expectedPeriod)
    expect(repository.lastUtilityBill).toEqual({
      cycleId: 'opened-cycle',
      billName: 'Electricity',
      amountMinor: 5520n,
      currency: 'GEL',
      createdByMemberId: 'member-1'
    })
  })

  test('addUtilityBill can target an explicit reminder period without using the current cycle', async () => {
    const repository = new FinanceRepositoryStub()
    repository.openCycleRecord = {
      id: 'cycle-current',
      period: '2026-07',
      currency: 'GEL'
    }
    repository.cycles = [
      repository.openCycleRecord,
      {
        id: 'cycle-june',
        period: '2026-06',
        currency: 'GEL'
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-june',
        version: 1,
        status: 'active',
        dueDate: '2026-06-05',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 0,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [],
          fairShareByMember: []
        }
      },
      {
        cycleId: 'cycle-current',
        version: 2,
        status: 'active',
        dueDate: '2026-07-05',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 0,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [],
          fairShareByMember: []
        }
      }
    ]
    const service = createService(repository)

    const result = await service.addUtilityBill(
      'Electricity',
      '55.20',
      'member-1',
      'GEL',
      '2026-06'
    )

    expect(result?.period).toBe('2026-06')
    expect(repository.lastUtilityBill).toEqual({
      cycleId: 'cycle-june',
      billName: 'Electricity',
      amountMinor: 5520n,
      currency: 'GEL',
      createdByMemberId: 'member-1'
    })
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'superseded',
      'active'
    ])
  })

  test('addUtilityBill invalidates an existing utility plan for the active cycle', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-current',
      period: currentPeriod,
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-current',
        version: 1,
        status: 'active',
        dueDate: `${currentPeriod}-04`,
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 0,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [],
          fairShareByMember: []
        }
      }
    ]

    const service = createService(repository)
    await service.addUtilityBill('Electricity', '55.20', 'member-1')

    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])
  })

  test('addUtilityBill invalidates an empty settled utility plan for the active cycle', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-current',
      period: currentPeriod,
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-current',
        version: 1,
        status: 'settled',
        dueDate: `${currentPeriod}-04`,
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 0,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [],
          fairShareByMember: []
        }
      }
    ]

    const service = createService(repository)
    await service.addUtilityBill('Electricity', '55.20', 'member-1')

    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])
  })

  test('generateStatement settles into cycle currency and persists snapshot', async () => {
    const repository = new FinanceRepositoryStub()
    repository.latestCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.openCycleRecord = repository.latestCycleRecord
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '200',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.utilityBills = [
      {
        id: 'utility-1',
        billName: 'Electricity',
        amountMinor: 12000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Soap',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z')
      }
    ]
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 50000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')
    const statement = await service.generateStatement('2026-03')

    expect(dashboard).not.toBeNull()
    expect(dashboard?.currency).toBe('GEL')
    expect(dashboard?.rentSourceAmount.toMajorString()).toBe('700.00')
    expect(dashboard?.rentDisplayAmount.toMajorString()).toBe('1890.00')
    expect(dashboard?.members.map((line) => line.netDue.amountMinor)).toEqual([99000n, 102000n])
    expect(dashboard?.ledger.map((entry) => entry.title)).toEqual(['rent', 'Electricity', 'Soap'])
    expect(dashboard?.ledger.map((entry) => entry.kind)).toEqual(['payment', 'utility', 'purchase'])
    expect(dashboard?.ledger.map((entry) => entry.currency)).toEqual(['GEL', 'GEL', 'GEL'])
    expect(dashboard?.ledger.map((entry) => entry.displayCurrency)).toEqual(['GEL', 'GEL', 'GEL'])
    expect(dashboard?.ledger.map((entry) => entry.paymentKind)).toEqual(['rent', null, null])
    expect(statement).toBe(
      [
        'Statement for 2026-03',
        'Rent: 700.00 USD (~1890.00 GEL)',
        '- Alice: due 990.00 GEL, paid 500.00 GEL, remaining 490.00 GEL',
        '- Bob: due 1020.00 GEL, paid 0.00 GEL, remaining 1020.00 GEL',
        'Total due: 2010.00 GEL',
        'Total paid: 500.00 GEL',
        'Total remaining: 1510.00 GEL'
      ].join('\n')
    )
    expect(repository.replacedSnapshot).not.toBeNull()
    expect(repository.replacedSnapshot?.cycleId).toBe('cycle-2026-03')
    expect(repository.replacedSnapshot?.currency).toBe('GEL')
    expect(repository.replacedSnapshot?.totalDueMinor).toBe(201000n)
    expect(repository.replacedSnapshot?.lines.map((line) => line.netDueMinor)).toEqual([
      99000n,
      102000n
    ])
  })

  test('generateDashboard stops rewriting the snapshot when nothing changed', async () => {
    const repository = new FinanceRepositoryStub()
    const cycle = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL' as const
    }
    repository.openCycleRecord = cycle
    repository.latestCycleRecord = cycle
    repository.cycles = [cycle]
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.rentRule = { amountMinor: 100_000n, currency: 'GEL' }

    const service = createService(repository)
    await service.generateDashboard('2026-03')
    const writesAfterFirstRead = repository.replaceSnapshotCalls
    expect(writesAfterFirstRead).toBe(1)

    // Reading the dashboard is not supposed to cost a write transaction every time.
    await service.generateDashboard('2026-03')
    expect(repository.replaceSnapshotCalls).toBe(writesAfterFirstRead)

    // A real change still lands.
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 40_000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-20T10:00:00.000Z')
      }
    ]
    await service.generateDashboard('2026-03')
    expect(repository.replaceSnapshotCalls).toBe(writesAfterFirstRead + 1)
  })

  test('generateDashboard converts utility bills booked outside the cycle currency', async () => {
    const repository = new FinanceRepositoryStub()
    const cycle = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL' as const
    }
    repository.openCycleRecord = cycle
    repository.latestCycleRecord = cycle
    repository.cycles = [cycle]
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.utilityBills = [
      {
        id: 'utility-gel',
        billName: 'Electricity',
        amountMinor: 12000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-02T09:00:00.000Z')
      },
      {
        id: 'utility-usd',
        billName: 'Internet',
        amountMinor: 1000n,
        currency: 'USD',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-03T09:00:00.000Z')
      }
    ]

    // A foreign-currency bill used to reach Money.add unconverted and throw
    // CURRENCY_MISMATCH, which took down the dashboard and every button built on it.
    const dashboard = await createService(repository).generateDashboard('2026-03')

    const period = dashboard?.paymentPeriods?.find((summary) => summary.period === '2026-03')
    expect(period?.utilityTotal.currency).toBe('GEL')
    // 120.00 GEL + 10.00 USD at 2.70 = 147.00 GEL
    expect(period?.utilityTotal.amountMinor).toBe(14700n)
  })

  test('generateDashboard prefers the open cycle over a later latest cycle', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'stas',
        telegramUserId: '100',
        displayName: 'Stas',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')

    expect(dashboard?.period).toBe('2026-03')
  })

  test('closeCycle freezes rich history before close and historical reads do not rewrite it', async () => {
    const repository = new FinanceRepositoryStub()
    const cycle = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL' as const
    }
    repository.openCycleRecord = cycle
    repository.latestCycleRecord = cycle
    repository.cycles = [cycle]
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '200',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.rentRule = {
      amountMinor: 100_000n,
      currency: 'GEL'
    }
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        payerMemberId: 'alice',
        amountMinor: 12_000n,
        currency: 'GEL',
        description: 'Kitchen supplies',
        occurredAt: instantFromIso('2026-03-10T10:00:00.000Z')
      }
    ]
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 50_000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-20T10:00:00.000Z')
      }
    ]

    const service = createService(repository)
    await service.closeCycle(cycle.period)

    expect(repository.snapshotCycleIdsObservedAtClose).toEqual([cycle.id])
    expect(repository.closedCycleIds).toEqual([cycle.id])
    expect(repository.replacedSnapshot?.metadata.cycleHistoryArchive).toMatchObject({
      version: 1,
      period: cycle.period,
      currency: 'GEL',
      purchaseVolumeMinor: '12000',
      purchaseCount: 1
    })

    const history = await service.listCycleHistory()
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      period: '2026-03',
      currency: 'GEL',
      source: 'frozen',
      purchaseCount: 1
    })
    expect(history[0]?.purchaseVolume.amountMinor).toBe(12_000n)
    expect(history[0]?.purchaseContributors).toEqual([
      {
        memberId: 'alice',
        displayName: 'Alice',
        amount: Money.fromMinor(12_000n, 'GEL'),
        purchaseCount: 1
      }
    ])

    const replaceCallsAfterClose = repository.replaceSnapshotCalls
    await service.generateDashboard(cycle.period)
    expect(repository.replaceSnapshotCalls).toBe(replaceCallsAfterClose)
  })

  test('listLedgerHistory reads closed months and puts purchases into their bill', async () => {
    const repository = new FinanceRepositoryStub()
    repository.cycles = [
      { id: 'closed', period: '2026-02', currency: 'GEL', closedAt: '2026-03-01T00:00:00Z' },
      { id: 'open', period: '2026-03', currency: 'GEL' }
    ] as never
    repository.paymentRecords = [
      {
        id: 'payment',
        cycleId: 'closed',
        memberId: 'nina',
        kind: 'rent',
        amountMinor: 45500n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-02-18T10:00:00Z')
      }
    ]
    repository.purchases = [
      {
        id: 'moved',
        payerMemberId: 'nina',
        amountMinor: 1200n,
        currency: 'GEL',
        description: 'Лампочки',
        occurredAt: instantFromIso('2026-02-20T10:00:00Z'),
        billingPeriodOverride: '2026-04'
      }
    ] as never

    const history = await createService(repository).listLedgerHistory({
      fromPeriod: '2026-01',
      toPeriod: '2026-02'
    })
    expect(history.periodsWithoutBilling).toEqual(['2026-01'])
    expect(history.entries.map((entry) => [entry.id, entry.billingPeriod])).toEqual([
      ['moved', '2026-04'],
      ['payment', '2026-02']
    ])
  })

  test('listCycleHistory exposes legacy snapshots and excludes the open cycle', async () => {
    const repository = new FinanceRepositoryStub()
    const closedCycle = {
      id: 'cycle-2026-02',
      period: '2026-02',
      currency: 'GEL' as const
    }
    const openCycle = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL' as const
    }
    repository.cycles = [closedCycle, openCycle]
    repository.openCycleRecord = openCycle
    repository.latestCycleRecord = openCycle
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.settlementSnapshots.set(closedCycle.id, {
      cycleId: closedCycle.id,
      inputHash: 'legacy',
      totalDueMinor: 70_000n,
      currency: 'GEL',
      metadata: {},
      lines: [
        {
          memberId: 'alice',
          rentShareMinor: 60_000n,
          utilityShareMinor: 10_000n,
          purchaseOffsetMinor: 0n,
          netDueMinor: 70_000n,
          explanations: []
        }
      ]
    })
    repository.paymentRecords = [
      {
        id: 'payment-legacy',
        cycleId: closedCycle.id,
        cyclePeriod: closedCycle.period,
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 65_000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-02-20T10:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-legacy',
        cycleId: closedCycle.id,
        cyclePeriod: closedCycle.period,
        payerMemberId: 'alice',
        amountMinor: 8_000n,
        currency: 'GEL',
        description: 'Legacy supplies',
        occurredAt: instantFromIso('2026-02-10T10:00:00.000Z')
      }
    ]

    const history = await createService(repository).listCycleHistory()

    expect(history.map((entry) => entry.period)).toEqual(['2026-02'])
    expect(history[0]).toMatchObject({
      source: 'legacy',
      purchaseCount: 1
    })
    expect(history[0]?.totalRemaining.amountMinor).toBe(5_000n)
    expect(history[0]?.purchaseVolume.amountMinor).toBe(8_000n)
  })

  test('ensureDashboardMaterialized preserves generateDashboard behavior', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'stas',
        telegramUserId: '100',
        displayName: 'Stas',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }

    const service = createService(repository)
    const generated = await service.generateDashboard('2026-03')
    const materialized = await service.ensureDashboardMaterialized('2026-03')

    expect(materialized?.period).toBe(generated?.period)
    expect(materialized?.currency).toBe(generated?.currency)
    expect(materialized?.members.map((member) => member.memberId)).toEqual(
      generated?.members.map((member) => member.memberId)
    )
  })

  test('generateDashboard marks current-cycle purchases separately from unresolved carryover', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '100',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '200',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.purchases = [
      {
        id: 'purchase-current',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'Current filters',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        splitMode: 'equal'
      },
      {
        id: 'purchase-prior-open',
        cycleId: 'cycle-2026-02',
        cyclePeriod: '2026-02',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Prior gas refill',
        occurredAt: instantFromIso('2026-02-12T11:00:00.000Z'),
        splitMode: 'equal'
      },
      {
        id: 'purchase-prior-resolved',
        cycleId: 'cycle-2026-02',
        cyclePeriod: '2026-02',
        payerMemberId: 'alice',
        amountMinor: 1000n,
        currency: 'GEL',
        description: 'Prior closed supplies',
        occurredAt: instantFromIso('2026-02-10T11:00:00.000Z'),
        splitMode: 'equal'
      }
    ]
    repository.paymentPurchaseAllocations = [
      {
        id: 'allocation-prior-resolved',
        paymentRecordId: 'payment-1',
        purchaseId: 'purchase-prior-resolved',
        memberId: 'bob',
        amountMinor: 500n,
        resolutionCycleId: 'cycle-2026-03',
        resolutionMethod: 'manual',
        resolutionPlanId: null,
        recordedAt: instantFromIso('2026-03-08T10:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')
    const purchaseRows = new Map(
      dashboard?.ledger
        .filter((entry) => entry.kind === 'purchase')
        .map((entry) => [entry.id, entry]) ?? []
    )

    expect(purchaseRows.get('purchase-current')?.billingPeriod).toBe('2026-03')
    expect(purchaseRows.get('purchase-current')?.resolutionStatus).toBe('unresolved')
    expect(purchaseRows.get('purchase-prior-open')?.billingPeriod).toBe('2026-02')
    expect(purchaseRows.get('purchase-prior-open')?.resolutionStatus).toBe('unresolved')
    expect(purchaseRows.get('purchase-prior-resolved')?.billingPeriod).toBe('2026-02')
    expect(purchaseRows.get('purchase-prior-resolved')?.resolutionStatus).toBe('resolved')
  })

  test('generateDashboard defaults utility days by status and prefers saved presence-day overrides', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'member-active',
        telegramUserId: '1',
        displayName: 'Active',
        rentShareWeight: 1,
        isAdmin: false
      },
      {
        id: 'member-away',
        telegramUserId: '2',
        displayName: 'Away',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.memberStatuses = new Map([
      ['member-active', 'active'],
      ['member-away', 'away']
    ])
    repository.cycleByPeriodRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.cycleByPeriodRecord!
    repository.cycles = [repository.cycleByPeriodRecord!]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.memberPresenceDays = [
      {
        memberId: 'member-away',
        period: '2026-03',
        daysPresent: 5
      }
    ]

    const service = createService(repository)

    const dashboard = await service.generateDashboard('2026-03')

    expect(
      dashboard?.members.find((member) => member.memberId === 'member-active')?.daysPresent
    ).toBe(31)
    expect(
      dashboard?.members.find((member) => member.memberId === 'member-away')?.daysPresent
    ).toBe(5)
  })

  test('generateDashboard excludes away members from default utility and purchase splits', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      },
      {
        id: 'carol',
        telegramUserId: '3',
        displayName: 'Carol',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.memberStatuses.set('carol', 'away')
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 90000n,
      currency: 'GEL'
    }
    repository.utilityBills = [
      {
        id: 'utility-1',
        billName: 'Gas',
        amountMinor: 12000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Kitchen towels',
        occurredAt: instantFromIso('2026-03-10T12:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard()

    expect(
      dashboard?.members.map((line) => ({
        memberId: line.memberId,
        utility: line.utilityShare.amountMinor,
        purchaseOffset: line.purchaseOffset.amountMinor
      }))
    ).toEqual([
      { memberId: 'alice', utility: 6000n, purchaseOffset: -1500n },
      { memberId: 'bob', utility: 6000n, purchaseOffset: 1500n },
      { memberId: 'carol', utility: 0n, purchaseOffset: 0n }
    ])
  })

  test('updatePurchase persists explicit participant splits', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    const service = createService(repository)

    const result = await service.updatePurchase('purchase-1', 'Kitchen towels', '30.00', 'GEL', {
      mode: 'custom_amounts',
      participants: [
        {
          memberId: 'alice',
          shareAmountMajor: '20.00'
        },
        {
          memberId: 'bob',
          shareAmountMajor: '10.00'
        }
      ]
    })

    expect(result).toMatchObject({
      purchaseId: 'purchase-1',
      currency: 'GEL'
    })
    expect(repository.lastUpdatedPurchaseInput).toEqual({
      purchaseId: 'purchase-1',
      amountMinor: 3000n,
      currency: 'GEL',
      description: 'Kitchen towels',
      splitMode: 'custom_amounts',
      participants: [
        {
          memberId: 'alice',
          included: true,
          shareAmountMinor: 2000n
        },
        {
          memberId: 'bob',
          included: true,
          shareAmountMinor: 1000n
        }
      ]
    })
  })

  test('updatePurchase allows excluded participants without explicit custom amounts', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    const service = createService(repository)

    const result = await service.updatePurchase('purchase-1', 'Kitchen towels', '30.00', 'GEL', {
      mode: 'custom_amounts',
      participants: [
        {
          memberId: 'alice',
          included: true,
          shareAmountMajor: '20.00'
        },
        {
          memberId: 'bob',
          included: false
        },
        {
          memberId: 'carol',
          included: true,
          shareAmountMajor: '10.00'
        }
      ]
    })

    expect(result).toMatchObject({
      purchaseId: 'purchase-1',
      currency: 'GEL'
    })
    expect(repository.lastUpdatedPurchaseInput).toEqual({
      purchaseId: 'purchase-1',
      amountMinor: 3000n,
      currency: 'GEL',
      description: 'Kitchen towels',
      splitMode: 'custom_amounts',
      participants: [
        {
          memberId: 'alice',
          included: true,
          shareAmountMinor: 2000n
        },
        {
          memberId: 'bob',
          included: false,
          shareAmountMinor: null
        },
        {
          memberId: 'carol',
          included: true,
          shareAmountMinor: 1000n
        }
      ]
    })
  })

  test('updatePurchase persists the edited occurred date', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    const service = createService(repository)

    await service.updatePurchase(
      'purchase-1',
      'Kitchen towels',
      '30.00',
      'GEL',
      undefined,
      undefined,
      '2026-03-14'
    )

    expect(repository.lastUpdatedPurchaseInput?.occurredAt?.toString()).toBe('2026-03-14T08:00:00Z')
  })

  test('addPurchase preserves the authenticated author separately from the payer', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    const service = createService(repository)

    await service.addPurchase(
      'Kitchen towels',
      '30.00',
      'alice',
      'GEL',
      undefined,
      undefined,
      'bob'
    )

    expect(repository.lastAddedPurchaseInput).toMatchObject({
      createdByMemberId: 'bob',
      payerMemberId: 'alice'
    })
  })

  test('updatePurchase rejects implicit amount changes for existing custom splits', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    repository.purchases = repository.purchases.map((purchase) => ({
      ...purchase,
      splitMode: 'custom_amounts' as const,
      participants: [
        {
          memberId: 'alice',
          included: true,
          shareAmountMinor: 2000n
        },
        {
          memberId: 'bob',
          included: true,
          shareAmountMinor: 1000n
        }
      ]
    }))
    const service = createService(repository)

    await expect(
      service.updatePurchase('purchase-1', 'Kitchen towels', '31.00', 'GEL')
    ).rejects.toThrow('Purchase custom split must be resubmitted when changing amount or currency')
    expect(repository.lastUpdatedPurchaseInput).toBeNull()
  })

  test('purchase mutations reject non-active or out-of-household split actors', async () => {
    const inactivePayerRepository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(inactivePayerRepository)
    inactivePayerRepository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    inactivePayerRepository.memberStatuses.set('alice', 'away')
    const inactivePayerService = createService(inactivePayerRepository)

    await expect(
      inactivePayerService.addPurchase('Snacks', '10.00', 'alice', 'GEL')
    ).rejects.toThrow('Purchase payer must be an active household member')
    expect(inactivePayerRepository.lastAddedPurchaseInput).toBeNull()

    const outsiderRepository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(outsiderRepository)
    const outsiderService = createService(outsiderRepository)

    await expect(
      outsiderService.updatePurchase('purchase-1', 'Snacks', '10.00', 'GEL', {
        mode: 'equal',
        participants: [
          { memberId: 'alice', included: true },
          { memberId: 'mallory', included: true }
        ]
      })
    ).rejects.toThrow('Purchase participant is not a household member: mallory')
    expect(outsiderRepository.lastUpdatedPurchaseInput).toBeNull()
  })

  test('purchase mutations reject ambiguous or impossible custom splits', async () => {
    const duplicateRepository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(duplicateRepository)
    const duplicateService = createService(duplicateRepository)

    await expect(
      duplicateService.updatePurchase('purchase-1', 'Snacks', '30.00', 'GEL', {
        mode: 'custom_amounts',
        participants: [
          { memberId: 'alice', shareAmountMajor: '20.00' },
          { memberId: 'alice', shareAmountMajor: '10.00' }
        ]
      })
    ).rejects.toThrow('Purchase split contains duplicate participant: alice')
    expect(duplicateRepository.lastUpdatedPurchaseInput).toBeNull()

    const negativeShareRepository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(negativeShareRepository)
    const negativeShareService = createService(negativeShareRepository)

    await expect(
      negativeShareService.updatePurchase('purchase-1', 'Snacks', '30.00', 'GEL', {
        mode: 'custom_amounts',
        participants: [
          { memberId: 'alice', shareAmountMajor: '40.00' },
          { memberId: 'bob', shareAmountMajor: '-10.00' }
        ]
      })
    ).rejects.toThrow('Purchase custom split shares must be positive')
    expect(negativeShareRepository.lastUpdatedPurchaseInput).toBeNull()

    const emptyRepository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(emptyRepository)
    const emptyService = createService(emptyRepository)

    await expect(
      emptyService.updatePurchase('purchase-1', 'Snacks', '30.00', 'GEL', {
        mode: 'equal',
        participants: [
          { memberId: 'alice', included: false },
          { memberId: 'bob', included: false }
        ]
      })
    ).rejects.toThrow('Purchase split must include at least one active participant')
    expect(emptyRepository.lastUpdatedPurchaseInput).toBeNull()

    const invalidModeRepository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(invalidModeRepository)
    const invalidModeService = createService(invalidModeRepository)
    const invalidModeSplit = {
      mode: 'weighted',
      participants: [{ memberId: 'alice', included: true }]
    } as unknown as Parameters<typeof invalidModeService.updatePurchase>[4]

    await expect(
      invalidModeService.updatePurchase('purchase-1', 'Snacks', '30.00', 'GEL', invalidModeSplit)
    ).rejects.toThrow('Purchase split mode is not supported')
    expect(invalidModeRepository.lastUpdatedPurchaseInput).toBeNull()
  })

  test('purchase mutations reject non-positive purchase amounts before persistence', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    const service = createService(repository)

    await expect(service.addPurchase('Free sample', '0.00', 'alice', 'GEL')).rejects.toThrow(
      'Purchase amount must be positive'
    )
    await expect(service.updatePurchase('purchase-1', 'Refund', '-1.00', 'GEL')).rejects.toThrow(
      'Purchase amount must be positive'
    )
    expect(repository.lastAddedPurchaseInput).toBeNull()
    expect(repository.lastUpdatedPurchaseInput).toBeNull()
  })

  test('purchase mutations supersede the current utility plan and regenerate it from latest purchases', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'Soap',
        occurredAt: instantFromIso('2026-04-01T10:00:00.000Z'),
        splitMode: 'equal',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 1000n
          },
          {
            memberId: 'bob',
            included: true,
            shareAmountMinor: 1000n
          }
        ]
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')

    expect(initialDashboard?.utilityBillingPlan?.version).toBe(1)
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['active'])

    await service.updatePurchase(
      'purchase-1',
      'Soap',
      '40.00',
      'GEL',
      {
        mode: 'equal',
        participants: [
          { memberId: 'alice', included: true },
          { memberId: 'bob', included: true }
        ]
      },
      'alice',
      '2026-04-01'
    )

    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])

    const refreshedDashboard = await service.generateDashboard('2026-04')

    expect(refreshedDashboard?.utilityBillingPlan?.version).toBe(2)
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'superseded',
      'active'
    ])
  })

  test('generateDashboard regenerates the utility plan when the preferred utility payer changes', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 5000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        billName: 'Gas',
        amountMinor: 5000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:05:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')

    expect(initialDashboard?.utilityBillingPlan?.version).toBe(1)
    expect(repository.utilityBillingPlans[0]?.payload.preferredUtilityPayerMemberId).toBeNull()

    repository.billingSettingsOverride = {
      preferredUtilityPayerMemberId: 'bob'
    }

    const refreshedDashboard = await service.generateDashboard('2026-04')

    expect(refreshedDashboard?.utilityBillingPlan?.version).toBe(2)
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'superseded',
      'active'
    ])
    expect(repository.utilityBillingPlans[1]?.payload.preferredUtilityPayerMemberId).toBe('bob')
  })

  test('generateCurrentBillPlan exposes purchase drivers and the exact rent conversion', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.purchases = [
      {
        id: 'purchase-groceries',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 9000n,
        currency: 'GEL',
        description: 'Groceries',
        occurredAt: instantFromIso('2026-04-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    const plan = await service.generateCurrentBillPlan('2026-04')

    expect(plan?.rentConversion).toEqual({
      sourceAmount: Money.fromMajor('700', 'USD'),
      settlementAmount: Money.fromMajor('1890', 'GEL'),
      rateMicros: 2_700_000n,
      effectiveDate: '2026-04-17'
    })

    expect(
      plan?.members?.map((member) => ({
        memberId: member.memberId,
        drivers: member.purchaseDrivers.map((driver) => ({
          title: driver.title,
          direction: driver.direction,
          amountMinor: driver.amount.amountMinor
        }))
      }))
    ).toEqual([
      {
        memberId: 'alice',
        drivers: [
          {
            title: 'Groceries',
            direction: 'credit',
            amountMinor: 4500n
          }
        ]
      },
      {
        memberId: 'bob',
        drivers: []
      }
    ])
  })

  test('generateDashboard exposes purchase participant splits in the ledger', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      },
      {
        id: 'carol',
        telegramUserId: '3',
        displayName: 'Carol',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 90000n,
      currency: 'GEL'
    }
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Kettle',
        occurredAt: instantFromIso('2026-03-10T12:00:00.000Z'),
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 2000n
          },
          {
            memberId: 'bob',
            included: true,
            shareAmountMinor: 1000n
          },
          {
            memberId: 'carol',
            included: false,
            shareAmountMinor: null
          }
        ]
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard()
    const purchaseEntry = dashboard?.ledger.find((entry) => entry.id === 'purchase-1')

    expect(purchaseEntry?.kind).toBe('purchase')
    expect(purchaseEntry?.purchaseSplitMode).toBe('custom_amounts')
    expect(purchaseEntry?.purchaseParticipants).toEqual([
      {
        memberId: 'alice',
        included: true,
        shareAmount: Money.fromMinor(2000n, 'GEL'),
        displayShareAmount: Money.fromMinor(2000n, 'GEL')
      },
      {
        memberId: 'bob',
        included: true,
        shareAmount: Money.fromMinor(1000n, 'GEL'),
        displayShareAmount: Money.fromMinor(1000n, 'GEL')
      },
      {
        memberId: 'carol',
        included: false,
        shareAmount: null,
        displayShareAmount: null
      }
    ])
  })

  test('generateDashboard should not 500 on legacy malformed custom split purchases (mixed null/explicit shares)', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.purchases = [
      {
        id: 'malformed-purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 1000n, // Total is 10.00 GEL
        currency: 'GEL',
        description: 'Legacy purchase',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 1000n // Explicitly Alice takes full 10.00 GEL
          },
          {
            memberId: 'bob',
            // Missing included: false, and shareAmountMinor is null
            // This is the malformed data that used to cause 500
            shareAmountMinor: null
          }
        ]
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard()

    expect(dashboard).not.toBeNull()
    const purchase = dashboard?.ledger.find((e) => e.id === 'malformed-purchase-1')
    expect(purchase?.purchaseSplitMode).toBe('custom_amounts')

    // Bob should be treated as excluded from the settlement calculation
    const bobLine = dashboard?.members.find((m) => m.memberId === 'bob')
    expect(bobLine?.purchaseOffset.amountMinor).toBe(0n)

    const aliceLine = dashboard?.members.find((m) => m.memberId === 'alice')
    // Alice paid 1000n and her share is 1000n -> offset 0n
    expect(aliceLine?.purchaseOffset.amountMinor).toBe(0n)
  })

  test('custom shares of a dollar purchase count in the bill currency', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = ['alice', 'bob', 'carol'].map((id, index) => ({
      id,
      telegramUserId: String(index + 1),
      displayName: id,
      rentShareWeight: 1,
      isAdmin: index === 0
    }))
    repository.openCycleRecord = { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
    repository.rentRule = { amountMinor: 90000n, currency: 'GEL' }
    const purchase = (id: string, aliceShare: bigint, bobShare: bigint | null) => ({
      id,
      cycleId: 'cycle-2026-03',
      cyclePeriod: '2026-03',
      payerMemberId: 'alice',
      amountMinor: 1001n,
      currency: 'USD' as const,
      description: id,
      occurredAt: instantFromIso('2026-03-10T12:00:00.000Z'),
      splitMode: 'custom_amounts' as const,
      participants: [
        { memberId: 'alice', included: true, shareAmountMinor: aliceShare },
        bobShare === null
          ? { memberId: 'bob', included: false, shareAmountMinor: null }
          : { memberId: 'bob', included: true, shareAmountMinor: bobShare },
        { memberId: 'carol', included: false, shareAmountMinor: null }
      ]
    })

    // A chip-in nobody answered yet: the payer covers $10.01, so nobody owes anything.
    repository.purchases = [purchase('chip-in', 1001n, null)]
    let dashboard = await createService(repository).generateDashboard()
    for (const line of dashboard!.members) expect(line.purchaseOffset.amountMinor).toBe(0n)

    // Bob chips in $5.00 of $10.01: ₾27.03 split the same way, ₾13.50 for Bob.
    repository.purchases = [purchase('chipped', 501n, 500n)]
    dashboard = await createService(repository).generateDashboard()
    const offset = (id: string) =>
      dashboard!.members.find((line) => line.memberId === id)!.purchaseOffset.amountMinor
    expect(offset('bob')).toBe(1350n)
    expect(offset('carol')).toBe(0n)
    expect(offset('alice')).toBe(-1350n)

    // Shown both ways: as entered, for editing, and as the bill counts it.
    const entry = dashboard!.ledger.find((item) => item.id === 'chipped')
    expect(entry?.purchaseParticipants?.slice(0, 2)).toEqual([
      {
        memberId: 'alice',
        included: true,
        shareAmount: Money.fromMinor(501n, 'USD'),
        displayShareAmount: Money.fromMinor(1353n, 'GEL')
      },
      {
        memberId: 'bob',
        included: true,
        shareAmount: Money.fromMinor(500n, 'USD'),
        displayShareAmount: Money.fromMinor(1350n, 'GEL')
      }
    ])
    // The bill's own line says the same: Alice is owed ₾13.50, not dollars as lari.
    repository.cycles = [{ id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }]
    const plan = await createService(repository).generateCurrentBillPlan('2026-03')
    const driversOf = (id: string) =>
      plan!
        .members!.find((member) => member.memberId === id)!
        .purchaseDrivers.map((driver) => [driver.direction, driver.amount.amountMinor])
    expect(driversOf('alice')).toEqual([['credit', 1350n]])
  })

  test('odd custom shares: kept as they are in the bill currency, converted otherwise', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = ['alice', 'bob'].map((id, index) => ({
      id,
      telegramUserId: String(index + 1),
      displayName: id,
      rentShareWeight: 1,
      isAdmin: index === 0
    }))
    repository.openCycleRecord = { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
    repository.rentRule = { amountMinor: 90000n, currency: 'GEL' }
    const purchase = (
      currency: 'GEL' | 'USD',
      amountMinor: bigint,
      alice: bigint | null,
      bob: bigint | null
    ) => ({
      id: 'odd',
      cycleId: 'cycle-2026-03',
      cyclePeriod: '2026-03',
      payerMemberId: 'alice',
      amountMinor,
      currency,
      description: 'odd',
      occurredAt: instantFromIso('2026-03-10T12:00:00.000Z'),
      splitMode: 'custom_amounts' as const,
      participants: [
        { memberId: 'alice', included: true, shareAmountMinor: alice },
        { memberId: 'bob', included: true, shareAmountMinor: bob }
      ]
    })
    const bobOwes = async () => {
      const dashboard = await createService(repository).generateDashboard()
      return dashboard!.members.find((line) => line.memberId === 'bob')!.purchaseOffset.amountMinor
    }

    // Shares short of the price, from before amounts were checked: unchanged in lari.
    repository.purchases = [purchase('GEL', 1000n, 200n, 300n)]
    expect(await bobOwes()).toBe(300n)
    // In dollars: $3.00 of $10.01 is ₾8.10 of ₾27.03, the uncovered rest stays unassigned.
    repository.purchases = [purchase('USD', 1001n, 200n, 300n)]
    expect(await bobOwes()).toBe(810n)
    // The bill's line agrees with the balance: the payer is owed what Bob owes, not the
    // price less their own share (₾21.63). Only the payer's purchases are listed there.
    repository.cycles = [{ id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }]
    const plan = await createService(repository).generateCurrentBillPlan('2026-03')
    expect(
      plan!.members!.map((member) => [
        member.memberId,
        member.purchaseDrivers.map((driver) => [driver.direction, driver.amount.amountMinor])
      ])
    ).toEqual([
      ['alice', [['credit', 810n]]],
      ['bob', []]
    ])
    // Nothing on anyone: nobody owes, never an even split.
    repository.purchases = [purchase('USD', 1001n, 0n, 0n)]
    expect(await bobOwes()).toBe(0n)
    // Someone included without a share of their own is shown owing nothing, as counted.
    repository.purchases = [purchase('USD', 1001n, 1001n, null)]
    expect(await bobOwes()).toBe(0n)
    const dashboard = await createService(repository).generateDashboard()
    expect(dashboard!.ledger.find((item) => item.id === 'odd')?.purchaseParticipants?.[1]).toEqual({
      memberId: 'bob',
      included: true,
      shareAmount: null,
      displayShareAmount: Money.zero('GEL')
    })
  })

  test('generateDashboard succeeds even if rent rule is missing', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }

    // Simulate missing rent rule
    repository.rentRule = null

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')

    expect(dashboard).not.toBeNull()
    expect(dashboard?.period).toBe('2026-03')
    expect(dashboard?.rentSourceAmount.amountMinor).toBe(0n)
    expect(dashboard?.rentDisplayAmount.amountMinor).toBe(0n)
    expect(dashboard?.totalDue.amountMinor).toBe(0n)
  })

  test('generateDashboard carries unresolved purchases from prior cycles into the current cycle', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 0n,
      currency: 'GEL'
    }
    repository.utilityBills = [
      {
        id: 'utility-1',
        billName: 'Electricity',
        amountMinor: 5000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-05T12:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Soap',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 1500n
          },
          {
            memberId: 'bob',
            included: true,
            shareAmountMinor: 1500n
          }
        ]
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard()
    const bobLine = dashboard?.members.find((member) => member.memberId === 'bob')
    const purchaseEntry = dashboard?.ledger.find((entry) => entry.id === 'purchase-1')

    expect(bobLine?.purchaseOffset.amountMinor).toBe(1500n)
    expect(bobLine?.utilityShare.amountMinor).toBe(2500n)
    expect(purchaseEntry?.kind).toBe('purchase')
    expect(purchaseEntry?.originPeriod).toBe('2026-03')
    expect(purchaseEntry?.resolutionStatus).toBe('unresolved')
    expect(purchaseEntry?.outstandingByMember).toEqual([
      {
        memberId: 'bob',
        amount: Money.fromMinor(1500n, 'GEL')
      }
    ])
  })

  test('generateDashboard zeroes purchase offsets for fully resolved current-cycle purchases', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 0n,
      currency: 'GEL'
    }
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Soap',
        occurredAt: instantFromIso('2026-04-07T11:00:00.000Z'),
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 1500n
          },
          {
            memberId: 'bob',
            included: true,
            shareAmountMinor: 1500n
          }
        ]
      }
    ]
    repository.paymentPurchaseAllocations = [
      {
        id: 'allocation-1',
        paymentRecordId: 'payment-1',
        purchaseId: 'purchase-1',
        memberId: 'bob',
        amountMinor: 1500n,
        resolutionCycleId: 'cycle-2026-04',
        resolutionMethod: 'manual',
        resolutionPlanId: null,
        recordedAt: instantFromIso('2026-04-08T10:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-04')
    const purchaseEntry = dashboard?.ledger.find((entry) => entry.id === 'purchase-1')

    expect(purchaseEntry?.resolutionStatus).toBe('resolved')
    expect(purchaseEntry?.outstandingByMember).toEqual([])
    expect(
      dashboard?.members.map((member) => ({
        memberId: member.memberId,
        purchaseOffset: member.purchaseOffset.amountMinor
      }))
    ).toEqual([
      { memberId: 'alice', purchaseOffset: 0n },
      { memberId: 'bob', purchaseOffset: 0n }
    ])
  })

  test('addPayment allocates utilities overage to the oldest unresolved purchase balance', async () => {
    const repository = new FinanceRepositoryStub()
    exposePaymentWrites(repository)
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.rentRule = {
      amountMinor: 0n,
      currency: 'GEL'
    }
    repository.utilityBills = [
      {
        id: 'utility-1',
        billName: 'Electricity',
        amountMinor: 5000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-05T12:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-oldest',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Old soap',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 1500n
          },
          {
            memberId: 'bob',
            included: true,
            shareAmountMinor: 1500n
          }
        ]
      },
      {
        id: 'purchase-newer',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'New sponge',
        occurredAt: instantFromIso('2026-04-07T11:00:00.000Z'),
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'alice',
            included: true,
            shareAmountMinor: 1000n
          },
          {
            memberId: 'bob',
            included: true,
            shareAmountMinor: 1000n
          }
        ]
      }
    ]

    const service = createService(repository)
    await service.addPayment('bob', 'utilities', '40.00', 'GEL', '2026-04')

    expect(repository.lastReplacedPaymentPurchaseAllocations).toMatchObject({
      paymentRecordId: 'payment-record-1',
      cycleId: 'cycle-2026-04',
      resolutionMethod: 'utilities_plan',
      resolutionPlanId: 'utility-plan-1',
      allocations: [
        {
          purchaseId: 'purchase-oldest',
          memberId: 'bob',
          amountMinor: 1500n
        }
      ]
    })
  })

  test('generateDashboard aggregates overdue payments by kind across unresolved past cycles', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [
      { id: 'cycle-2026-01', period: '2026-01', currency: 'GEL' },
      { id: 'cycle-2026-02', period: '2026-02', currency: 'GEL' },
      { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
    ]
    repository.openCycleRecord = repository.cycles[2]!
    repository.latestCycleRecord = repository.cycles[2]!
    repository.rentRule = {
      amountMinor: 2000n,
      currency: 'GEL'
    }
    repository.utilityBills = [
      {
        id: 'utility-2026-02',
        cycleId: 'cycle-2026-02',
        billName: 'Electricity',
        amountMinor: 600n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-02-10T12:00:00.000Z')
      }
    ]
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        memberId: 'bob',
        kind: 'rent',
        amountMinor: 1000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard()
    const bobLine = dashboard?.members.find((member) => member.memberId === 'bob')

    expect(bobLine?.overduePayments).toEqual([
      {
        kind: 'rent',
        amountMinor: 2000n,
        periods: ['2026-01', '2026-02']
      },
      {
        kind: 'utilities',
        amountMinor: 300n,
        periods: ['2026-02']
      }
    ])
  })

  test('generateDashboard closes prior utility payment queues from settled utility plans', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'stas',
        telegramUserId: '2',
        displayName: 'Stas',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [
      { id: 'cycle-2026-05', period: '2026-05', currency: 'GEL' },
      { id: 'cycle-2026-06', period: '2026-06', currency: 'GEL' }
    ]
    repository.openCycleRecord = repository.cycles[1]!
    repository.latestCycleRecord = repository.cycles[1]!
    repository.rentRule = {
      amountMinor: 0n,
      currency: 'GEL'
    }
    repository.utilityBills = [
      {
        id: 'bill-may-gas',
        cycleId: 'cycle-2026-05',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:00:00.000Z')
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-05',
        version: 1,
        status: 'settled',
        dueDate: '2026-05-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 1,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [
            {
              utilityBillId: 'bill-may-gas',
              billName: 'Gas',
              billTotalMinor: '10000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'alice',
              paidAmountMinor: '0',
              isFullAssignment: true,
              splitGroupId: null
            }
          ],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'stas',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '10000' },
            { memberId: 'stas', amountMinor: '0' }
          ],
          preferredUtilityPayerMemberId: null
        }
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-06', {
      todayOverride: '2026-06-01'
    })
    const mayUtilities = dashboard?.paymentPeriods
      ?.find((period) => period.period === '2026-05')
      ?.kinds.find((kind) => kind.kind === 'utilities')

    expect(mayUtilities?.totalRemaining.amountMinor).toBe(0n)
    expect(mayUtilities?.unresolvedMembers).toEqual([])
    expect(
      dashboard?.members
        .find((member) => member.memberId === 'stas')
        ?.overduePayments.find((payment) => payment.kind === 'utilities')
    ).toBeUndefined()
  })

  test('generateDashboard keeps current rent out of the payment queue before rent warning day', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-06',
      period: '2026-06',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 46700n,
      currency: 'GEL'
    }
    repository.billingSettingsOverride = {
      rentWarningDay: 15,
      rentDueDay: 20
    }

    const service = createService(repository)
    const earlyDashboard = await service.generateDashboard('2026-06', {
      todayOverride: '2026-06-01'
    })
    const earlyRent = earlyDashboard?.paymentPeriods?.[0]?.kinds.find(
      (kind) => kind.kind === 'rent'
    )
    expect(earlyRent?.totalRemaining.amountMinor).toBe(46700n)
    expect(earlyRent?.unresolvedMembers).toEqual([])

    const warningDashboard = await service.generateDashboard('2026-06', {
      todayOverride: '2026-06-15'
    })
    const warningRent = warningDashboard?.paymentPeriods?.[0]?.kinds.find(
      (kind) => kind.kind === 'rent'
    )
    expect(warningRent?.unresolvedMembers.map((member) => member.memberId)).toEqual(['alice'])
  })

  test('addPayment without explicit period applies overdue payments oldest-first across cycles', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [
      { id: 'cycle-2026-01', period: '2026-01', currency: 'GEL' },
      { id: 'cycle-2026-02', period: '2026-02', currency: 'GEL' },
      { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
    ]
    repository.openCycleRecord = repository.cycles[2]!
    repository.latestCycleRecord = repository.cycles[2]!
    repository.rentRule = {
      amountMinor: 2000n,
      currency: 'GEL'
    }

    const service = createService(repository)
    await service.addPayment('bob', 'rent', '15.00', 'GEL')

    expect(repository.addedPaymentRecords).toMatchObject([
      {
        cycleId: 'cycle-2026-01',
        memberId: 'bob',
        kind: 'rent',
        amountMinor: 1000n,
        currency: 'GEL',
        recordedAt: repository.addedPaymentRecords[0]!.recordedAt
      },
      {
        cycleId: 'cycle-2026-02',
        memberId: 'bob',
        kind: 'rent',
        amountMinor: 500n,
        currency: 'GEL',
        recordedAt: repository.addedPaymentRecords[1]!.recordedAt
      }
    ])
  })

  test('generateDashboard rounds rent suggestions in payment period summaries', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 47256n,
      currency: 'GEL'
    }

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')
    const rentSummary = dashboard?.paymentPeriods?.[0]?.kinds.find((kind) => kind.kind === 'rent')

    expect(rentSummary?.unresolvedMembers[0]?.suggestedAmount.toMajorString()).toBe('473.00')
  })

  test('addPayment rejects duplicate explicit payments when the period is already effectively settled', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 47256n,
      currency: 'GEL'
    }
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 47200n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
      }
    ]

    const service = createService(repository)

    await expect(service.addPayment('alice', 'rent', '10.00', 'GEL', '2026-03')).rejects.toThrow(
      'Payment period is already settled'
    )
  })

  test('closePaymentPeriod records planned remaining rent for unresolved members', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 10000n,
      currency: 'GEL'
    }
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 5000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const quote = (await service.generateDashboard('2026-03'))?.paymentPeriods?.[0]?.kinds.find(
      (k) => k.kind === 'rent'
    )?.revision
    expect(quote).toHaveLength(8)
    await expect(
      service.closePaymentPeriod({
        periodArg: '2026-03',
        kind: 'rent',
        actorMemberId: 'alice',
        allMembers: true,
        expectedRevision: 'outdated'
      })
    ).rejects.toMatchObject({ reason: 'state_changed' })
    expect(repository.addedPaymentRecords).toHaveLength(0)
    const result = await service.closePaymentPeriod({
      expectedRevision: quote!,
      periodArg: '2026-03',
      kind: 'rent',
      actorMemberId: 'alice',
      allMembers: true
    })

    expect(result?.closedMembers).toEqual([
      {
        memberId: 'bob',
        displayName: 'Bob',
        amount: Money.fromMajor('50.00', 'GEL')
      }
    ])
    expect(repository.addedPaymentRecords).toMatchObject([
      {
        cycleId: 'cycle-2026-03',
        memberId: 'bob',
        kind: 'rent',
        amountMinor: 5000n,
        currency: 'GEL'
      }
    ])
  })

  test('closePaymentPeriod takes rent before its window opens, with the price it was paid at', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      { id: 'alice', telegramUserId: '1', displayName: 'Alice', rentShareWeight: 1, isAdmin: true },
      { id: 'bob', telegramUserId: '2', displayName: 'Bob', rentShareWeight: 1, isAdmin: false }
    ]
    // Far enough ahead that the rent window has not opened yet.
    repository.openCycleRecord = { id: 'cycle-2099-04', period: '2099-04', currency: 'GEL' }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 10000n, currency: 'GEL' }

    const service = createService(repository)
    const before = await service.generateDashboard('2099-04')
    expect(
      before?.paymentPeriods
        ?.find((entry) => entry.period === '2099-04')
        ?.kinds.find((kind) => kind.kind === 'rent')?.unresolvedMembers
    ).toEqual([])

    const result = await service.closePaymentPeriod({
      periodArg: '2099-04',
      kind: 'rent',
      actorMemberId: 'bob',
      memberIds: ['bob']
    })

    expect(result?.closedMembers).toEqual([
      { memberId: 'bob', displayName: 'Bob', amount: Money.fromMajor('50.00', 'GEL') }
    ])
    expect(result?.skippedMembers).toEqual([])
    expect(repository.addedPaymentRecords).toMatchObject([
      {
        memberId: 'bob',
        kind: 'rent',
        amountMinor: 5000n,
        purchaseFundingContext: { baseMinor: '5000' },
        idempotencyKey: 'close-payment-period:household-1:cycle-2099-04:rent:bob:0'
      }
    ])

    // Rent went up after that: closing again records the rest instead of a no-op.
    repository.paymentRecords = [
      {
        id: 'rent-bob',
        cycleId: 'cycle-2099-04',
        cyclePeriod: '2099-04',
        memberId: 'bob',
        kind: 'rent',
        amountMinor: 5000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-12-01T12:00:00.000Z')
      }
    ]
    repository.rentRule = { amountMinor: 12000n, currency: 'GEL' }
    const again = await service.closePaymentPeriod({
      periodArg: '2099-04',
      kind: 'rent',
      actorMemberId: 'bob',
      memberIds: ['bob']
    })
    expect(again?.closedMembers).toEqual([
      { memberId: 'bob', displayName: 'Bob', amount: Money.fromMajor('10.00', 'GEL') }
    ])
    expect(repository.addedPaymentRecords.at(-1)?.idempotencyKey).toBe(
      'close-payment-period:household-1:cycle-2099-04:rent:bob:5000'
    )
  })

  test('after the rent window, a settled month closes nobody', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      { id: 'alice', telegramUserId: '1', displayName: 'Alice', rentShareWeight: 1, isAdmin: true }
    ]
    repository.openCycleRecord = { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 10000n, currency: 'GEL' }
    repository.paymentRecords = [
      {
        id: 'rent-alice',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        memberId: 'alice',
        kind: 'rent',
        amountMinor: 10000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
      }
    ]

    const result = await createService(repository).closePaymentPeriod({
      periodArg: '2026-03',
      kind: 'rent',
      actorMemberId: 'alice',
      allMembers: true
    })
    expect(result?.closedMembers).toEqual([])
    expect(repository.addedPaymentRecords).toEqual([])
  })

  test('closePaymentPeriod is idempotent for repeated rent closes before payment records refresh', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 10000n,
      currency: 'GEL'
    }

    const service = createService(repository)
    const first = await service.closePaymentPeriod({
      periodArg: '2026-03',
      kind: 'rent',
      actorMemberId: 'alice',
      memberIds: ['alice']
    })
    const second = await service.closePaymentPeriod({
      periodArg: '2026-03',
      kind: 'rent',
      actorMemberId: 'alice',
      memberIds: ['alice']
    })

    expect(first?.closedMembers).toHaveLength(1)
    expect(second?.closedMembers).toEqual([])
    expect(second?.skippedMembers).toEqual([
      {
        memberId: 'alice',
        displayName: 'Alice',
        reason: 'already_settled'
      }
    ])
    expect(repository.addedPaymentRecords).toHaveLength(1)
    expect(repository.addedPaymentRecords[0]?.idempotencyKey).toBe(
      'close-payment-period:household-1:cycle-2026-03:rent:alice:0'
    )
  })

  test('closePaymentPeriod is idempotent for repeated utilities closes before records refresh', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 10000n, currency: 'GEL' }
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const first = await service.closePaymentPeriod({
      periodArg: '2026-04',
      kind: 'utilities',
      actorMemberId: 'alice',
      memberIds: ['alice']
    })
    const second = await service.closePaymentPeriod({
      periodArg: '2026-04',
      kind: 'utilities',
      actorMemberId: 'alice',
      memberIds: ['alice']
    })

    expect(first?.closedMembers).toHaveLength(1)
    expect(second?.closedMembers).toEqual([])
    expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    expect(repository.addedPaymentRecords).toHaveLength(1)
    expect(repository.utilityVendorPaymentFacts[0]).toMatchObject({
      utilityBillId: 'bill-gas',
      payerMemberId: 'alice',
      matchedPlan: true
    })
  })

  test('generateDashboard applies purchase balance through utilities mode', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities'
    }
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'Shared food',
        occurredAt: instantFromIso('2026-03-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')

    expect(
      dashboard?.utilityBillingPlan?.memberSummaries.map((summary) => ({
        memberId: summary.memberId,
        fairShareMinor: summary.fairShare.amountMinor
      }))
    ).toEqual([
      { memberId: 'alice', fairShareMinor: 4000n },
      { memberId: 'bob', fairShareMinor: 6000n }
    ])
    expect(
      dashboard?.paymentPeriods?.[0]?.kinds
        .find((kind) => kind.kind === 'utilities')
        ?.unresolvedMembers.map((member) => ({
          memberId: member.memberId,
          baseDueMinor: member.baseDue.amountMinor
        }))
    ).toEqual([
      { memberId: 'alice', baseDueMinor: 4000n },
      { memberId: 'bob', baseDueMinor: 6000n }
    ])
  })

  test('generateDashboard routes purchase balance through rent mode instead of utility targets', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'rent'
    }
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'Shared food',
        occurredAt: instantFromIso('2026-03-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')

    expect(
      dashboard?.utilityBillingPlan?.memberSummaries.map((summary) => ({
        memberId: summary.memberId,
        fairShareMinor: summary.fairShare.amountMinor
      }))
    ).toEqual([
      { memberId: 'alice', fairShareMinor: 5000n },
      { memberId: 'bob', fairShareMinor: 5000n }
    ])
    expect(
      dashboard?.utilityBillingPlan?.categories.every((category) => category.isFullAssignment)
    ).toBe(true)
    expect(dashboard?.rentBillingState.memberSummaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memberId: 'alice',
          due: expect.objectContaining({ amountMinor: 93500n })
        }),
        expect.objectContaining({
          memberId: 'bob',
          due: expect.objectContaining({ amountMinor: 95500n })
        })
      ])
    )
  })

  test('generateDashboard keeps both payment kinds raw in manual mode', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'separate'
    }
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'Shared food',
        occurredAt: instantFromIso('2026-03-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-03')

    expect(
      dashboard?.rentBillingState.memberSummaries.map((summary) => summary.due.amountMinor)
    ).toEqual([94500n, 94500n])
    expect(
      dashboard?.paymentPeriods?.[0]?.kinds
        .find((kind) => kind.kind === 'utilities')
        ?.unresolvedMembers.map((member) => member.baseDue.amountMinor)
    ).toEqual([5000n, 5000n])
  })

  test('generateBillingAuditExport returns json-safe audit data with descriptions', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = {
      amountMinor: 70000n,
      currency: 'USD'
    }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'rent'
    }
    repository.utilityCategories = [
      {
        id: 'cat-1',
        slug: 'gas',
        name: 'Gas',
        sortOrder: 1,
        isActive: true,
        providerName: 'Tbilisi Gas',
        customerNumber: 'ACC-1'
      },
      {
        id: 'cat-2',
        slug: 'internet',
        name: 'Internet',
        sortOrder: 2,
        isActive: true
      }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const audit = await service.generateBillingAuditExport('2026-03')

    expect(audit?.meta.adjustmentPolicy).toBe('rent')
    expect(audit?.descriptions.adjustmentPolicies.separate).toContain('Manual mode')
    expect(audit?.descriptions.snapshotSemantics.settlementSnapshotLines).toContain(
      'frozen historical'
    )
    expect(audit?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'ACTIVE_UTILITY_CATEGORY_WITHOUT_BILL',
          severity: 'warning'
        }),
        expect.objectContaining({
          code: 'RENT_MODE_DEFERS_BALANCE_ADJUSTMENT_TO_RENT',
          severity: 'info'
        })
      ])
    )
    expect(audit?.settings.utilityCategories[0]).toEqual(
      expect.objectContaining({
        name: 'Gas',
        providerName: 'Tbilisi Gas',
        customerNumber: 'ACC-1'
      })
    )
    expect(audit?.rawInputs.utilityBills[0]?.amount).toEqual(
      expect.objectContaining({
        amountMinor: '10000',
        amountMajor: '100.00',
        currency: 'GEL',
        display: '100.00 ₾'
      })
    )
    expect(audit?.rawInputs.settlementSnapshot).toEqual(
      expect.objectContaining({
        isFrozenHistoricalSnapshot: true
      })
    )
    expect(audit?.utilityPlan.fieldSemantics.planPayloadFairShareByMember).toContain(
      'fair-share input passed into that plan version'
    )
    expect(audit?.utilityPlan.explanation).toContain('deferred to rent')
    expect(audit?.dashboard.snapshot).toEqual(
      expect.objectContaining({
        period: '2026-03',
        rentSourceAmount: expect.objectContaining({
          currency: 'USD'
        })
      })
    )
    expect(() => JSON.stringify(audit)).not.toThrow()
  })

  test('recordUtilityVendorPayment marks the previous plan diverged and rebalances the remainder', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:01:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialPlan = await service.generateCurrentBillPlan('2026-04')

    expect(initialPlan?.utilityBillingPlan?.version).toBe(1)
    expect(
      initialPlan?.utilityBillingPlan?.categories.map((category) => ({
        bill: category.billName,
        assigned: category.assignedMemberId
      }))
    ).toEqual([
      {
        bill: 'Electricity',
        assigned: 'alice'
      },
      {
        bill: 'Gas',
        assigned: 'bob'
      }
    ])

    const result = await service.recordUtilityVendorPayment({
      utilityBillId: 'bill-gas',
      payerMemberId: 'alice',
      actorMemberId: 'alice',
      periodArg: '2026-04'
    })

    expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    expect(repository.utilityVendorPaymentFacts[0]).toMatchObject({
      utilityBillId: 'bill-gas',
      payerMemberId: 'alice',
      matchedPlan: false,
      plannedForMemberId: null,
      planVersion: 1
    })
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'diverged',
      'active'
    ])
    expect(result?.plan?.version).toBe(2)
    expect(result?.plan?.reason).toBe('rebalanced_after_off_plan_change')
    expect(
      result?.plan?.categories.map((category) => ({
        bill: category.billName,
        assigned: category.assignedMemberId,
        amountMinor: category.assignedAmount.amountMinor
      }))
    ).toEqual([
      // Alice's off-plan payment stays in the plan as hers, so the card can still
      // show who covered Gas instead of dropping it once it is no longer owed.
      {
        bill: 'Gas',
        assigned: 'alice',
        amountMinor: 10000n
      },
      {
        bill: 'Electricity',
        assigned: 'bob',
        amountMinor: 10000n
      }
    ])
    expect(
      result?.plan?.memberSummaries.every(
        (summary) => summary.projectedDeltaAfterPlan.amountMinor === 0n
      )
    ).toBe(true)
  })

  test('recordUtilityVendorPayment settles the plan when the last assigned share is paid', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:01:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialPlan = await service.generateCurrentBillPlan('2026-04')
    const assignmentByBill = new Map(
      (initialPlan?.utilityBillingPlan?.categories ?? []).map((category) => [
        category.utilityBillId,
        category.assignedMemberId
      ])
    )

    const firstPayment = await service.recordUtilityVendorPayment({
      utilityBillId: 'bill-electricity',
      payerMemberId: assignmentByBill.get('bill-electricity')!,
      periodArg: '2026-04'
    })
    expect(firstPayment?.settledJustNow).toBe(false)
    expect(repository.utilityBillingPlans.every((plan) => plan.status !== 'settled')).toBe(true)

    const secondPayment = await service.recordUtilityVendorPayment({
      utilityBillId: 'bill-gas',
      payerMemberId: assignmentByBill.get('bill-gas')!,
      periodArg: '2026-04'
    })
    expect(secondPayment?.settledJustNow).toBe(true)
    expect(secondPayment?.plan?.status).toBe('settled')
  })

  test('resolveUtilityBillAsPlanned shows correct vendorPaid and projectedDelta on dashboard', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)

    // Materialize initial plan
    const initialDashboard = await service.generateDashboard('2026-04')
    expect(initialDashboard?.utilityBillingPlan?.version).toBe(1)
    expect(
      initialDashboard?.utilityBillingPlan?.memberSummaries.every(
        (s) => s.projectedDeltaAfterPlan.amountMinor === 0n
      )
    ).toBe(true)

    // Resolve alice's planned bills
    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })
    expect(result).not.toBeNull()
    expect(result?.resolvedBillIds).toContain('bill-gas')
    expect(result?.resolvedAssignments).toContainEqual(
      expect.objectContaining({
        memberId: 'alice',
        displayName: 'Alice',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        amount: expect.objectContaining({ amountMinor: 10000n })
      })
    )

    // Verify vendor facts created with matchedPlan
    expect(repository.utilityVendorPaymentFacts.length).toBeGreaterThan(0)
    expect(repository.utilityVendorPaymentFacts.every((f) => f.matchedPlan)).toBe(true)
    expect(repository.utilityVendorPaymentFacts.every((f) => f.payerMemberId === 'alice')).toBe(
      true
    )

    // Verify payment record created
    expect(repository.addedPaymentRecords).toHaveLength(1)
    expect(repository.addedPaymentRecords[0]).toMatchObject({
      memberId: 'alice',
      kind: 'utilities'
    })

    // Bridge stub gap: make payment records visible to listPaymentRecordsForCycle
    repository.paymentRecords = repository.addedPaymentRecords.map((r, i) => ({
      id: `payment-record-${i + 1}`,
      cycleId: r.cycleId,
      cyclePeriod: '2026-04',
      memberId: r.memberId,
      kind: r.kind,
      amountMinor: r.amountMinor,
      currency: r.currency,
      recordedAt: r.recordedAt
    }))

    // Generate dashboard after resolve
    const afterDashboard = await service.generateDashboard('2026-04')
    const summaries = afterDashboard?.utilityBillingPlan?.memberSummaries ?? []
    const aliceSummary = summaries.find((s) => s.memberId === 'alice')
    const bobSummary = summaries.find((s) => s.memberId === 'bob')

    // Alice: already paid her share, assigned remaining should be 0
    expect(aliceSummary?.vendorPaid.amountMinor).toBe(
      repository.addedPaymentRecords[0]!.amountMinor
    )
    expect(aliceSummary?.assignedThisCycle.amountMinor).toBe(0n)
    expect(aliceSummary?.projectedDeltaAfterPlan.amountMinor).toBe(0n)

    // Bob: hasn't paid, assigned should still be his full share
    expect(bobSummary?.vendorPaid.amountMinor).toBe(0n)
    expect(bobSummary?.assignedThisCycle.amountMinor).toBeGreaterThan(0n)
    expect(bobSummary?.projectedDeltaAfterPlan.amountMinor).toBe(0n)

    // Plan version should not have changed (on-plan payment doesn't rebalance)
    expect(afterDashboard?.utilityBillingPlan?.version).toBe(1)

    // Plan should NOT be settled yet (bob hasn't resolved)
    expect(afterDashboard?.utilityBillingPlan?.status).toBe('active')

    // Now resolve bob too
    await service.resolveUtilityBillAsPlanned({
      memberId: 'bob',
      periodArg: '2026-04'
    })

    // Bridge bob's payment record
    repository.paymentRecords = repository.addedPaymentRecords.map((r, i) => ({
      id: `payment-record-${i + 1}`,
      cycleId: r.cycleId,
      cyclePeriod: '2026-04',
      memberId: r.memberId,
      kind: r.kind,
      amountMinor: r.amountMinor,
      currency: r.currency,
      recordedAt: r.recordedAt
    }))

    const settledDashboard = await service.generateDashboard('2026-04')

    // Plan should now be settled since all members resolved
    expect(settledDashboard?.utilityBillingPlan?.status).toBe('settled')

    // Both members should show 0 remaining assignment
    const settledSummaries = settledDashboard?.utilityBillingPlan?.memberSummaries ?? []
    expect(settledSummaries.every((s) => s.assignedThisCycle.amountMinor === 0n)).toBe(true)
    expect(settledSummaries.every((s) => s.projectedDeltaAfterPlan.amountMinor === 0n)).toBe(true)
  })

  test('resolveUtilityBillAsPlanned is idempotent after the member already paid planned utilities', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')
    const aliceAssignedMinor =
      initialDashboard?.utilityBillingPlan?.categories
        .filter((category) => category.assignedMemberId === 'alice')
        .reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n) ?? 0n

    const secondResult = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })
    repository.paymentRecords = repository.addedPaymentRecords.map((r, i) => ({
      id: `payment-record-${i + 1}`,
      cycleId: r.cycleId,
      cyclePeriod: '2026-04',
      memberId: r.memberId,
      kind: r.kind,
      amountMinor: r.amountMinor,
      currency: r.currency,
      recordedAt: r.recordedAt
    }))
    await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    expect(repository.utilityVendorPaymentFacts[0]).toMatchObject({
      utilityBillId: 'bill-gas',
      payerMemberId: 'alice',
      amountMinor: aliceAssignedMinor,
      matchedPlan: true
    })
    expect(repository.addedPaymentRecords).toHaveLength(1)
    expect(repository.utilityBillingPlans).toHaveLength(1)
    expect(
      secondResult?.plan?.categories.find((category) => category.assignedMemberId === 'alice')
        ?.paidAmount.amountMinor
    ).toBe(aliceAssignedMinor)
  })

  test('resolveUtilityBillAsPlanned takes provider payments already made into the close record', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')
    const aliceAssignedMinor =
      initialDashboard?.utilityBillingPlan?.categories
        .filter((category) => category.assignedMemberId === 'alice')
        .reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n) ?? 0n

    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-2026-04',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: aliceAssignedMinor,
        currency: 'GEL',
        plannedForMemberId: 'alice',
        planVersion: 1,
        matchedPlan: true,
        paymentRecordId: null,
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z'),
        createdAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]

    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    // The record takes the payment in, so it still counts once.
    expect(repository.addedPaymentRecords).toHaveLength(1)
    expect(repository.addedPaymentRecords[0]).toMatchObject({
      memberId: 'alice',
      kind: 'utilities',
      amountMinor: aliceAssignedMinor
    })
    expect(repository.utilityVendorPaymentFacts[0]?.paymentRecordId).toBe('payment-record-1')
    expect(repository.utilityBillingPlans).toHaveLength(1)
    expect(result?.plan?.version).toBe(1)
  })

  test('resolveUtilityBillAsPlanned closing the rest after a payment off the plan counts each payment once', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    await service.generateDashboard('2026-04')

    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-2026-04',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        plannedForMemberId: null,
        planVersion: null,
        matchedPlan: false,
        paymentRecordId: null,
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z'),
        createdAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]

    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    // Paid to the provider: the 30 lari before, and whatever closing it just added.
    const paidToProvider = repository.utilityVendorPaymentFacts
      .filter((fact) => fact.payerMemberId === 'alice')
      .reduce((sum, fact) => sum + fact.amountMinor, 0n)
    expect(paidToProvider).toBeGreaterThan(3000n)
    // Records and the provider payments outside them are separate money: together
    // they are what was paid, with nothing counted twice.
    const recordedMinor = repository.addedPaymentRecords
      .filter((record) => record.memberId === 'alice' && record.kind === 'utilities')
      .reduce((sum, record) => sum + record.amountMinor, 0n)
    const unlinkedMinor = repository.utilityVendorPaymentFacts
      .filter((fact) => fact.payerMemberId === 'alice' && !fact.paymentRecordId)
      .reduce((sum, fact) => sum + fact.amountMinor, 0n)
    expect(recordedMinor + unlinkedMinor).toBe(paidToProvider)
    // The payment off the plan stays on its own, so its payer can still take it back.
    expect(unlinkedMinor).toBe(3000n)
    expect(result?.plan).toBeTruthy()
  })

  test('resolveUtilityBillAsPlanned closing the rest counts a payment record made first', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    await service.generateDashboard('2026-04')

    // Paid 40 by transfer first: a record with no provider payment behind it.
    repository.paymentRecords = [
      {
        id: 'payment-transfer',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: 4000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]

    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    // The close paid the rest of the share to the provider; the record it adds covers
    // only what the transfer did not.
    const paidToProvider = repository.utilityVendorPaymentFacts
      .filter((fact) => fact.payerMemberId === 'alice')
      .reduce((sum, fact) => sum + fact.amountMinor, 0n)
    expect(paidToProvider).toBeGreaterThan(4000n)
    expect(repository.addedPaymentRecords).toHaveLength(1)
    expect(repository.addedPaymentRecords[0]?.amountMinor).toBe(paidToProvider - 4000n)
    expect(
      repository.utilityVendorPaymentFacts.every((fact) => fact.paymentRecordId !== null)
    ).toBe(true)
    expect(result?.plan).toBeTruthy()
  })

  test('resolveUtilityBillAsPlanned closing the rest puts its payment into the record that already covers it', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')
    const aliceAssignedMinor =
      initialDashboard?.utilityBillingPlan?.categories
        .filter((category) => category.assignedMemberId === 'alice')
        .reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n) ?? 0n

    // A plain record that already covers the share, then a confirmed provider payment
    // with its own record, and a payment off the plan.
    repository.paymentRecords = [
      {
        id: 'payment-plain',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: aliceAssignedMinor,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-04-02T09:00:00.000Z')
      },
      {
        id: 'payment-confirmation',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: 3000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]
    const fact = (id: string, amountMinor: bigint, matched: boolean, record: string | null) => ({
      id,
      cycleId: 'cycle-2026-04',
      utilityBillId: 'bill-gas',
      billName: 'Gas',
      payerMemberId: 'alice',
      amountMinor,
      currency: 'GEL' as const,
      plannedForMemberId: matched ? 'alice' : null,
      planVersion: matched ? 1 : null,
      matchedPlan: matched,
      paymentRecordId: record,
      recordedByMemberId: 'alice',
      recordedAt: instantFromIso('2026-04-03T09:00:00.000Z'),
      createdAt: instantFromIso('2026-04-03T09:00:00.000Z')
    })
    repository.utilityVendorPaymentFacts = [
      fact('fact-confirmed', 3000n, true, 'payment-confirmation'),
      fact('fact-off-plan', 1000n, false, null)
    ]

    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    // The plain record already covers the rest: no new record, and the close's
    // payment goes into it, not into the confirmation, which holds its own payment.
    expect(repository.addedPaymentRecords).toHaveLength(0)
    const inserted = repository.utilityVendorPaymentFacts.filter(
      (entry) => entry.id !== 'fact-confirmed' && entry.id !== 'fact-off-plan'
    )
    expect(inserted.length).toBeGreaterThan(0)
    expect(inserted.every((entry) => entry.paymentRecordId === 'payment-plain')).toBe(true)
    // The payment off the plan stays on its own.
    expect(
      repository.utilityVendorPaymentFacts.find((entry) => entry.id === 'fact-off-plan')
        ?.paymentRecordId
    ).toBeNull()
    expect(result?.plan).toBeTruthy()
  })

  test('resolveUtilityBillAsPlanned closing the rest keeps a plan payment made beside a plain record', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')
    const aliceAssignedMinor =
      initialDashboard?.utilityBillingPlan?.categories
        .filter((category) => category.assignedMemberId === 'alice')
        .reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n) ?? 0n

    // Paid the whole share by transfer, and 30 to the provider on the plan as well.
    repository.paymentRecords = [
      {
        id: 'payment-plain',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: aliceAssignedMinor,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-04-02T09:00:00.000Z')
      }
    ]
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-on-plan',
        cycleId: 'cycle-2026-04',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: 3000n,
        currency: 'GEL',
        plannedForMemberId: 'alice',
        planVersion: 1,
        matchedPlan: true,
        paymentRecordId: null,
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z'),
        createdAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]
    const counted = () =>
      [...repository.paymentRecords, ...repository.addedPaymentRecords]
        .filter((record) => record.memberId === 'alice' && record.kind === 'utilities')
        .reduce((sum, record) => sum + record.amountMinor, 0n) +
      repository.utilityVendorPaymentFacts
        .filter((entry) => entry.payerMemberId === 'alice' && !entry.paymentRecordId)
        .reduce((sum, entry) => sum + entry.amountMinor, 0n)
    const before = counted()

    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    // The transfer pays for the rest; the 30 stays counted, now inside a record.
    expect(counted()).toBe(before)
    expect(repository.addedPaymentRecords.map((record) => record.amountMinor)).toEqual([3000n])
    expect(repository.utilityVendorPaymentFacts.every((entry) => entry.paymentRecordId)).toBe(true)
    expect(result?.plan).toBeTruthy()
  })

  test('resolveUtilityBillAsPlanned closing the rest again after a failed close counts its payments once', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')
    const aliceAssignedMinor =
      initialDashboard?.utilityBillingPlan?.categories
        .filter((category) => category.assignedMemberId === 'alice')
        .reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n) ?? 0n

    // Paid the whole share by transfer.
    repository.paymentRecords = [
      {
        id: 'payment-plain',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: aliceAssignedMinor,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-04-02T09:00:00.000Z')
      }
    ]
    repository.utilityVendorPaymentFacts = []
    const counted = () =>
      [...repository.paymentRecords, ...repository.addedPaymentRecords]
        .filter((record) => record.memberId === 'alice' && record.kind === 'utilities')
        .reduce((sum, record) => sum + record.amountMinor, 0n) +
      repository.utilityVendorPaymentFacts
        .filter((entry) => entry.payerMemberId === 'alice' && !entry.paymentRecordId)
        .reduce((sum, entry) => sum + entry.amountMinor, 0n)
    const before = counted()

    // The first close saves its provider payments, then fails before linking them.
    const attach = repository.attachUtilityVendorPaymentFactsToPayment.bind(repository)
    let failOnce = true
    repository.attachUtilityVendorPaymentFactsToPayment = async (input) => {
      if (failOnce) {
        failOnce = false
        throw new Error('connection lost')
      }
      return attach(input)
    }
    await expect(
      service.resolveUtilityBillAsPlanned({ memberId: 'alice', periodArg: '2026-04' })
    ).rejects.toThrow('connection lost')
    expect(repository.utilityVendorPaymentFacts.length).toBeGreaterThan(0)

    const result = await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    // The retry finds them: the transfer covers them, nothing is added.
    expect(counted()).toBe(before)
    expect(repository.addedPaymentRecords).toEqual([])
    expect(
      repository.utilityVendorPaymentFacts.every(
        (entry) => entry.paymentRecordId === 'payment-plain'
      )
    ).toBe(true)
    expect(result?.plan).toBeTruthy()
  })

  test('resolveUtilityBillAsPlanned repairs purchase allocations for an existing planned payment', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities',
      preferredUtilityPayerMemberId: 'alice'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-alice',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 6000n,
        currency: 'GEL',
        description: 'Alice supplies',
        occurredAt: instantFromIso('2026-04-02T09:00:00.000Z'),
        splitMode: 'equal'
      },
      {
        id: 'purchase-bob',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'bob',
        amountMinor: 6000n,
        currency: 'GEL',
        description: 'Bob supplies',
        occurredAt: instantFromIso('2026-04-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-04')
    const plan = dashboard?.utilityBillingPlan
    const aliceAssignedMinor =
      plan?.categories
        .filter((category) => category.assignedMemberId === 'alice')
        .reduce((sum, category) => sum + category.assignedAmount.amountMinor, 0n) ?? 0n
    expect(aliceAssignedMinor).toBeGreaterThan(0n)

    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-2026-04',
        planId: plan?.id ?? null,
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: aliceAssignedMinor,
        currency: 'GEL',
        plannedForMemberId: 'alice',
        planVersion: plan?.version ?? null,
        matchedPlan: true,
        // The record covers this payment: it is linked to it.
        paymentRecordId: 'payment-existing',
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z'),
        createdAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]
    repository.paymentRecords = [
      {
        id: 'payment-existing',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: aliceAssignedMinor,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-04-03T09:05:00.000Z')
      }
    ]

    await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    expect(repository.addedPaymentRecords).toHaveLength(0)
    expect(repository.lastReplacedPaymentPurchaseAllocations?.paymentRecordId).toBe(
      'payment-existing'
    )
    expect(repository.lastReplacedPaymentPurchaseAllocations?.allocations).toContainEqual({
      purchaseId: 'purchase-bob',
      memberId: 'alice',
      amountMinor: 3000n
    })
  })

  test('resolveUtilityBillAsPlanned can resolve the full utility plan in one idempotent action', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities',
      preferredUtilityPayerMemberId: 'alice'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-bob',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'bob',
        amountMinor: 6000n,
        currency: 'GEL',
        description: 'Bob supplies',
        occurredAt: instantFromIso('2026-04-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    await service.generateDashboard('2026-04')
    const result = await service.resolveUtilityBillAsPlanned({
      allMembers: true,
      actorMemberId: 'alice',
      periodArg: '2026-04'
    })
    const paymentRecordCount = repository.addedPaymentRecords.length
    const vendorFactCount = repository.utilityVendorPaymentFacts.length

    repository.paymentRecords = repository.addedPaymentRecords.map((payment, index) => ({
      id: `payment-record-${index + 1}`,
      cycleId: payment.cycleId,
      cyclePeriod: '2026-04',
      memberId: payment.memberId,
      kind: payment.kind,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      recordedAt: payment.recordedAt
    }))
    await service.resolveUtilityBillAsPlanned({
      allMembers: true,
      actorMemberId: 'alice',
      periodArg: '2026-04'
    })

    expect(result?.plan?.status).toBe('settled')
    expect(repository.addedPaymentRecords).toHaveLength(paymentRecordCount)
    expect(repository.utilityVendorPaymentFacts).toHaveLength(vendorFactCount)
    expect(
      repository.paymentPurchaseAllocations.some(
        (allocation) =>
          allocation.amountMinor === 3000n &&
          allocation.resolutionMethod === 'utilities_plan' &&
          allocation.resolutionPlanId === 'utility-plan-1'
      )
    ).toBe(true)
  })

  test('resolveUtilityBillAsPlanned full plan closes purchases for members covered by balance', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      },
      {
        id: 'stas',
        telegramUserId: '3',
        displayName: 'Stas',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [
      { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' },
      { id: 'cycle-2026-05', period: '2026-05', currency: 'GEL' }
    ]
    repository.openCycleRecord = repository.cycles[1]!
    repository.latestCycleRecord = repository.cycles[1]!
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-05', daysPresent: 31 },
      { memberId: 'bob', period: '2026-05', daysPresent: 31 },
      { memberId: 'stas', period: '2026-05', daysPresent: 31 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-05',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-april',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 1200n,
        currency: 'GEL',
        description: 'April supplies',
        occurredAt: instantFromIso('2026-04-27T09:00:00.000Z'),
        splitMode: 'equal'
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-05',
        version: 1,
        status: 'active',
        dueDate: '2026-05-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 3,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [
            {
              utilityBillId: 'bill-gas',
              billName: 'Gas',
              billTotalMinor: '20000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'alice',
              paidAmountMinor: '0',
              isFullAssignment: false,
              splitGroupId: 'bill-gas'
            },
            {
              utilityBillId: 'bill-gas',
              billName: 'Gas',
              billTotalMinor: '20000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'bob',
              paidAmountMinor: '0',
              isFullAssignment: false,
              splitGroupId: 'bill-gas'
            }
          ],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'bob',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'stas',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '10000' },
            { memberId: 'bob', amountMinor: '10000' },
            { memberId: 'stas', amountMinor: '0' }
          ],
          preferredUtilityPayerMemberId: null
        }
      }
    ]

    const service = createService(repository)
    await service.resolveUtilityBillAsPlanned({
      allMembers: true,
      actorMemberId: 'alice',
      periodArg: '2026-05'
    })

    expect(repository.addedPaymentRecords).toContainEqual(
      expect.objectContaining({
        memberId: 'stas',
        kind: 'utilities',
        amountMinor: 0n
      })
    )
    expect(repository.paymentPurchaseAllocations).toContainEqual(
      expect.objectContaining({
        purchaseId: 'purchase-april',
        memberId: 'stas',
        amountMinor: 400n,
        resolutionMethod: 'utilities_plan',
        resolutionPlanId: 'utility-plan-1'
      })
    )
    expect(repository.utilityBillingPlans[0]?.status).toBe('settled')
  })

  test('addPayment does not auto-resolve a same-cycle purchase logged after the plan', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [{ id: 'cycle-2026-05', period: '2026-05', currency: 'GEL' }]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.cycles[0]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-05', daysPresent: 31 },
      { memberId: 'bob', period: '2026-05', daysPresent: 31 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-05',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:00:00.000Z')
      }
    ]
    // Purchase belongs to the SAME cycle as the plan, but was logged after the plan
    // was materialized, so it is absent from the plan's purchaseIds and was never
    // priced into anyone's fair share. Paying the (un-rebalanced) plan must not
    // silently close it for free.
    repository.purchases = [
      {
        id: 'purchase-late',
        cycleId: 'cycle-2026-05',
        cyclePeriod: '2026-05',
        payerMemberId: 'alice',
        amountMinor: 1200n,
        currency: 'GEL',
        description: 'Late supplies',
        occurredAt: instantFromIso('2026-05-20T09:00:00.000Z'),
        splitMode: 'equal'
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-05',
        version: 1,
        status: 'settled',
        dueDate: '2026-05-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 3,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [
            {
              utilityBillId: 'bill-gas',
              billName: 'Gas',
              billTotalMinor: '20000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'alice',
              paidAmountMinor: '0',
              isFullAssignment: false,
              splitGroupId: 'bill-gas'
            },
            {
              utilityBillId: 'bill-gas',
              billName: 'Gas',
              billTotalMinor: '20000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'bob',
              paidAmountMinor: '0',
              isFullAssignment: false,
              splitGroupId: 'bill-gas'
            }
          ],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'bob',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '10000' },
            { memberId: 'bob', amountMinor: '10000' }
          ],
          preferredUtilityPayerMemberId: null
        }
      }
    ]

    const service = createService(repository)
    // Bob pays above his planned utilities share, triggering the overage sweep.
    await service.addPayment('bob', 'utilities', '110.00', 'GEL', '2026-05')

    const allocations = repository.lastReplacedPaymentPurchaseAllocations
    expect(
      (allocations?.allocations ?? []).some(
        (allocation) => allocation.purchaseId === 'purchase-late'
      )
    ).toBe(false)
  })

  test('resolveUtilityBillAsPlanned re-resolve keeps a member already-resolved purchase allocation', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [
      { id: 'cycle-2026-05', period: '2026-05', currency: 'GEL' },
      { id: 'cycle-2026-06', period: '2026-06', currency: 'GEL' }
    ]
    repository.openCycleRecord = repository.cycles[1]!
    repository.latestCycleRecord = repository.cycles[1]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-06', daysPresent: 30 },
      { memberId: 'bob', period: '2026-06', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-06',
        billName: 'Gas',
        amountMinor: 1000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-06-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        // Carried from the prior cycle, already resolved for Bob below.
        id: 'purchase-carried',
        cycleId: 'cycle-2026-05',
        cyclePeriod: '2026-05',
        payerMemberId: 'alice',
        amountMinor: 1000n,
        currency: 'GEL',
        description: 'Carried supplies',
        occurredAt: instantFromIso('2026-05-20T09:00:00.000Z'),
        splitMode: 'equal'
      },
      {
        // New current-cycle purchase Bob still owes on.
        id: 'purchase-new',
        cycleId: 'cycle-2026-06',
        cyclePeriod: '2026-06',
        payerMemberId: 'alice',
        amountMinor: 1000n,
        currency: 'GEL',
        description: 'New supplies',
        occurredAt: instantFromIso('2026-06-10T09:00:00.000Z'),
        splitMode: 'equal'
      }
    ]
    // Bob already has a utilities payment for June (far above his share) and his
    // carried-purchase share is already resolved against it.
    repository.paymentRecords = [
      {
        id: 'payment-bob',
        cycleId: 'cycle-2026-06',
        cyclePeriod: '2026-06',
        memberId: 'bob',
        kind: 'utilities',
        amountMinor: 20000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-06-02T10:00:00.000Z')
      }
    ]
    repository.paymentPurchaseAllocations = [
      {
        id: 'alloc-carried',
        paymentRecordId: 'payment-bob',
        purchaseId: 'purchase-carried',
        memberId: 'bob',
        amountMinor: 500n,
        resolutionCycleId: 'cycle-2026-06',
        resolutionMethod: 'utilities_plan',
        resolutionPlanId: null,
        recordedAt: instantFromIso('2026-06-02T10:00:00.000Z')
      }
    ]

    const service = createService(repository)
    // Re-resolving the cycle must not wipe Bob's already-resolved carried purchase
    // just because a newer purchase showed up.
    await service.resolveUtilityBillAsPlanned({
      allMembers: true,
      actorMemberId: 'alice',
      periodArg: '2026-06'
    })

    expect(
      repository.paymentPurchaseAllocations.some(
        (allocation) =>
          allocation.purchaseId === 'purchase-carried' && allocation.memberId === 'bob'
      )
    ).toBe(true)
  })

  test('a settled bill stays with its payer once no plan is active', async () => {
    // The state a deleted payment leaves behind: the cycle's plan has been
    // superseded, while somebody else's payment for another bill is untouched.
    const repository = new FinanceRepositoryStub()
    repository.members = [
      { id: 'alisa', telegramUserId: '1', displayName: 'Alisa', rentShareWeight: 1, isAdmin: true },
      { id: 'dima', telegramUserId: '2', displayName: 'Dima', rentShareWeight: 1, isAdmin: false }
    ]
    repository.cycles = [{ id: 'cycle-2026-08', period: '2026-08', currency: 'GEL' }]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.openCycleRecord
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'utilities' }
    repository.memberPresenceDays = [
      { memberId: 'alisa', period: '2026-08', daysPresent: 31 },
      { memberId: 'dima', period: '2026-08', daysPresent: 31 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-a',
        cycleId: 'cycle-2026-08',
        billName: 'Electricity',
        amountMinor: 4000n,
        currency: 'GEL',
        createdByMemberId: 'alisa',
        createdAt: instantFromIso('2026-08-01T09:00:00.000Z')
      },
      {
        id: 'bill-b',
        cycleId: 'cycle-2026-08',
        billName: 'Gas',
        amountMinor: 2000n,
        currency: 'GEL',
        createdByMemberId: 'alisa',
        createdAt: instantFromIso('2026-08-01T09:00:01.000Z')
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-08',
        version: 1,
        status: 'superseded',
        dueDate: '2026-08-05',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 2,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [],
          fairShareByMember: []
        }
      }
    ]
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-electricity',
        cycleId: 'cycle-2026-08',
        utilityBillId: 'bill-a',
        billName: 'Electricity',
        payerMemberId: 'alisa',
        amountMinor: 4000n,
        currency: 'GEL',
        plannedForMemberId: 'alisa',
        planVersion: 1,
        matchedPlan: true,
        paymentRecordId: null,
        recordedByMemberId: 'alisa',
        recordedAt: instantFromIso('2026-08-03T09:00:00.000Z'),
        createdAt: instantFromIso('2026-08-03T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-08')
    const categories = dashboard?.utilityBillingPlan?.categories ?? []

    // Electricity is paid. Drawing a fresh plan must leave it with Alisa rather
    // than read it as open and hand it to whoever still owes.
    expect(
      categories
        .filter((category) => category.billName === 'Electricity')
        .map((category) => category.assignedMemberId)
    ).toEqual(['alisa'])
    expect(
      categories
        .filter((category) => category.billName === 'Gas')
        .map((category) => category.assignedMemberId)
    ).toEqual(['dima'])
  })

  test('refreshUtilityBillingPlan redraws around what has already been paid', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      { id: 'alisa', telegramUserId: '1', displayName: 'Alisa', rentShareWeight: 1, isAdmin: true },
      { id: 'dima', telegramUserId: '2', displayName: 'Dima', rentShareWeight: 1, isAdmin: false }
    ]
    repository.cycles = [{ id: 'cycle-2026-08', period: '2026-08', currency: 'GEL' }]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.cycles[0]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'utilities' }
    repository.memberPresenceDays = [
      { memberId: 'alisa', period: '2026-08', daysPresent: 31 },
      { memberId: 'dima', period: '2026-08', daysPresent: 31 }
    ]
    // 60.00 of bills, 30.00 each. The purchase tilts Alisa to 40.00 and Dima to 20.00.
    repository.utilityBills = [
      {
        id: 'bill-a',
        cycleId: 'cycle-2026-08',
        billName: 'Electricity',
        amountMinor: 4000n,
        currency: 'GEL',
        createdByMemberId: 'alisa',
        createdAt: instantFromIso('2026-08-01T09:00:00.000Z')
      },
      {
        id: 'bill-b',
        cycleId: 'cycle-2026-08',
        billName: 'Gas',
        amountMinor: 2000n,
        currency: 'GEL',
        createdByMemberId: 'alisa',
        createdAt: instantFromIso('2026-08-01T09:00:01.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-for-alisa',
        cycleId: 'cycle-2026-08',
        cyclePeriod: '2026-08',
        payerMemberId: 'dima',
        amountMinor: 1000n,
        currency: 'GEL',
        description: 'Covered for Alisa',
        occurredAt: instantFromIso('2026-08-01T10:00:00.000Z'),
        splitMode: 'equal',
        participants: [
          { memberId: 'alisa', included: true, shareAmountMinor: null },
          { memberId: 'dima', included: false, shareAmountMinor: null }
        ]
      }
    ]

    const service = createService(repository)
    const planned = await service.generateDashboard('2026-08')
    expect(
      planned?.utilityBillingPlan?.categories.map((category) => [
        category.billName,
        category.assignedMemberId
      ])
    ).toEqual([
      ['Electricity', 'alisa'],
      ['Gas', 'dima']
    ])

    // Alisa pays her bill, which freezes the plan.
    await service.resolveUtilityBillAsPlanned({ memberId: 'alisa', periodArg: '2026-08' })

    // The purchase is settled outside the app and removed, so Dima is no longer
    // owed and the published split no longer matches what the two of them owe.
    repository.purchases = []

    const stale = await service.generateDashboard('2026-08')
    expect(
      stale?.utilityBillingPlan?.categories.map((category) => [
        category.billName,
        category.assignedMemberId
      ])
    ).toEqual([
      ['Electricity', 'alisa'],
      ['Gas', 'dima']
    ])

    const refreshed = await service.refreshUtilityBillingPlan('2026-08')

    // Electricity is paid, so it is not handed to anyone a second time. It stays
    // in the plan as Alisa's, or she would look like she had contributed nothing.
    expect(
      refreshed?.utilityBillingPlan?.categories.map((category) => [
        category.billName,
        category.assignedMemberId
      ])
    ).toEqual([
      ['Electricity', 'alisa'],
      ['Gas', 'dima']
    ])
    const alisaAfter = refreshed?.utilityBillingPlan?.memberSummaries.find(
      (summary) => summary.memberId === 'alisa'
    )
    expect(alisaAfter?.assignedThisCycle.amountMinor).toBe(0n)
    // A redraw must not count the same paid fact once in the calculation and again in progress.
    expect(alisaAfter?.vendorPaid.amountMinor).toBe(4000n)

    // The redraw supersedes the plan her payment was recorded against, which
    // leaves that payment attached to a plan nobody is on any more. The next
    // input change re-plans, and it still has to see the bill as covered — or it
    // hands one she already settled to whoever still owes.
    repository.utilityBills = [
      ...repository.utilityBills,
      {
        id: 'bill-c',
        cycleId: 'cycle-2026-08',
        billName: 'Cleaning',
        amountMinor: 500n,
        currency: 'GEL',
        createdByMemberId: 'alisa',
        createdAt: instantFromIso('2026-08-02T09:00:00.000Z')
      }
    ]

    const rebuilt = await service.generateDashboard('2026-08')
    const electricity = rebuilt?.utilityBillingPlan?.categories.filter(
      (category) => category.billName === 'Electricity'
    )
    expect(electricity?.map((category) => category.assignedMemberId)).toEqual(['alisa'])
    expect(electricity?.[0]?.paidAmount.amountMinor).toBe(4000n)
    expect(refreshed?.utilityBillingPlan?.version).toBeGreaterThan(
      planned?.utilityBillingPlan?.version ?? 0
    )
  })

  test('late internet preserves Ion payments and records only his new top-up', async () => {
    for (const includesPurchase of [false, true]) {
      const firstPaidMinor = includesPurchase ? 4000n : 3000n
      const period = expectedCurrentCyclePeriod('Asia/Tbilisi')
      const repository = new FinanceRepositoryStub()
      repository.members = [
        { id: 'ion', telegramUserId: '1', displayName: 'Ion', rentShareWeight: 1, isAdmin: false },
        { id: 'stas', telegramUserId: '2', displayName: 'Stas', rentShareWeight: 1, isAdmin: true }
      ]
      repository.cycles = [{ id: 'late-cycle', period: period, currency: 'GEL' }]
      repository.openCycleRecord = repository.cycles[0]!
      repository.latestCycleRecord = repository.cycles[0]!
      repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
      repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'utilities' }
      repository.memberPresenceDays = repository.members.map((member) => ({
        memberId: member.id,
        period: period,
        daysPresent: 31
      }))
      repository.utilityBills = ['Electricity', 'Gas'].map((billName, i) => ({
        id: `original-${i}`,
        cycleId: 'late-cycle',
        billName,
        amountMinor: 3000n,
        currency: 'GEL',
        createdByMemberId: 'stas',
        createdAt: instantFromIso('2026-08-01T09:00:00Z')
      }))
      if (includesPurchase)
        repository.purchases = [
          {
            id: 'purchase-covered-for-ion',
            cycleId: 'late-cycle',
            cyclePeriod: period,
            payerMemberId: 'stas',
            amountMinor: 1000n,
            currency: 'GEL',
            description: 'Covered for Ion',
            occurredAt: instantFromIso(`${period}-01T08:00:00Z`),
            splitMode: 'equal',
            participants: [
              { memberId: 'ion', included: true, shareAmountMinor: null },
              { memberId: 'stas', included: false, shareAmountMinor: null }
            ]
          }
        ]
      // This regression needs read-after-write payment history, like the real DB adapter.
      const paymentHistory = () =>
        repository.addedPaymentRecords.map((payment, i) => ({
          ...payment,
          id: `payment-record-${i + 1}`,
          cyclePeriod: period
        }))
      repository.listPaymentRecordsForCycle = async (cycleId) =>
        paymentHistory().filter((payment) => payment.cycleId === cycleId)
      repository.listPaymentRecordsForCycles = async (cycleIds) =>
        paymentHistory().filter((payment) => cycleIds.includes(payment.cycleId))
      const service = createService(repository)
      await service.generateDashboard(period)
      const first = await service.closePaymentPeriod({
        kind: 'utilities',
        memberIds: ['ion'],
        actorMemberId: 'ion',
        periodArg: period
      })
      expect(
        first?.closedMembers.find((member) => member.memberId === 'ion')?.amount.amountMinor
      ).toBe(firstPaidMinor)
      const paidBefore = await service.generateDashboard(period)
      expect(
        paidBefore?.utilityBillingPlan?.memberSummaries.find((member) => member.memberId === 'ion')
          ?.assignedThisCycle.amountMinor
      ).toBe(0n)
      await service.addUtilityBill('Internet', '20.00', 'stas', 'GEL', period)
      const updated = await service.generateDashboard(period)
      const ion = updated?.utilityBillingPlan?.memberSummaries.find(
        (member) => member.memberId === 'ion'
      )
      expect(ion?.vendorPaid.amountMinor).toBe(firstPaidMinor)
      expect(ion?.assignedThisCycle.amountMinor).toBe(1000n)
      expect(updated?.members.find((member) => member.memberId === 'ion')?.netDue.amountMinor).toBe(
        firstPaidMinor + 1000n
      )
      // His purchase debt is part of this month's target, paid or not; it is settled
      // by this month's money once the month is over, so the offset stays put meanwhile.
      if (includesPurchase)
        expect(
          updated?.members.find((member) => member.memberId === 'ion')?.purchaseOffset.amountMinor
        ).toBe(1000n)
      expect(
        updated?.paymentPeriods
          ?.find((summary) => summary.period === period)
          ?.kinds.find((kind) => kind.kind === 'utilities')
          ?.unresolvedMembers.find((member) => member.memberId === 'ion')?.remaining.amountMinor
      ).toBe(1000n)
      const second = await service.closePaymentPeriod({
        kind: 'utilities',
        memberIds: ['ion'],
        actorMemberId: 'ion',
        periodArg: period
      })
      expect(
        second?.closedMembers.find((member) => member.memberId === 'ion')?.amount.amountMinor
      ).toBe(1000n)
      const final = await service.generateDashboard(period)
      expect(
        final?.utilityBillingPlan?.memberSummaries.find((member) => member.memberId === 'ion')
          ?.vendorPaid.amountMinor
      ).toBe(firstPaidMinor + 1000n)
      if (includesPurchase)
        expect(
          repository.paymentPurchaseAllocations
            .filter((allocation) => allocation.purchaseId === 'purchase-covered-for-ion')
            .reduce((sum, allocation) => sum + allocation.amountMinor, 0n)
        ).toBe(1000n)
      expect(
        final?.utilityBillingPlan?.memberSummaries.find((member) => member.memberId === 'ion')
          ?.assignedThisCycle.amountMinor
      ).toBe(0n)
      const records = repository.addedPaymentRecords
      expect(
        records
          .filter((payment) => payment.memberId === 'ion')
          .reduce((sum, payment) => sum + payment.amountMinor, 0n)
      ).toBe(firstPaidMinor + 1000n)
      await service.closePaymentPeriod({
        kind: 'utilities',
        memberIds: ['ion'],
        actorMemberId: 'ion',
        periodArg: period
      })
      expect(
        repository.addedPaymentRecords
          .filter((payment) => payment.memberId === 'ion')
          .reduce((sum, payment) => sum + payment.amountMinor, 0n)
      ).toBe(firstPaidMinor + 1000n)
    }
  })

  test('paying a redrawn bill on behalf defaults to its remainder rather than historic contributions', async () => {
    for (const payerId of ['alice', 'bob']) {
      const repository = new FinanceRepositoryStub()
      const period = expectedCurrentCyclePeriod('Asia/Tbilisi')
      repository.members = [
        {
          id: 'alice',
          telegramUserId: '1',
          displayName: 'Alice',
          rentShareWeight: 1,
          isAdmin: true
        },
        { id: 'bob', telegramUserId: '2', displayName: 'Bob', rentShareWeight: 1, isAdmin: false }
      ]
      repository.memberStatuses.set('bob', 'away')
      repository.memberPresenceDays = [
        { memberId: 'alice', period, daysPresent: 31 },
        { memberId: 'bob', period, daysPresent: 0 }
      ]
      repository.cycles = [{ id: 'on-behalf-cycle', period, currency: 'GEL' }]
      repository.openCycleRecord = repository.cycles[0]!
      repository.latestCycleRecord = repository.cycles[0]!
      repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
      repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'utilities' }
      repository.utilityBills = [
        {
          id: 'gas',
          cycleId: 'on-behalf-cycle',
          billName: 'Gas',
          amountMinor: 10000n,
          currency: 'GEL',
          createdByMemberId: 'alice',
          createdAt: instantFromIso(`${period}-01T00:00:00Z`)
        }
      ]
      const service = createService(repository)
      await service.generateDashboard(period)
      await service.recordUtilityVendorPayment({
        utilityBillId: 'gas',
        payerMemberId: 'alice',
        amountArg: '30.00',
        periodArg: period
      })
      const redrawn = await service.refreshUtilityBillingPlan(period)
      expect(redrawn?.utilityBillingPlan?.categories[0]?.assignedAmount.amountMinor).toBe(10000n)
      expect(redrawn?.utilityBillingPlan?.categories[0]?.remainingAmount.amountMinor).toBe(7000n)
      await service.recordUtilityVendorPayment({
        utilityBillId: 'gas',
        payerMemberId: payerId,
        periodArg: period
      })
      expect(repository.utilityVendorPaymentFacts.at(-1)?.amountMinor).toBe(7000n)
      expect(
        repository.utilityVendorPaymentFacts.reduce((sum, fact) => sum + fact.amountMinor, 0n)
      ).toBe(10000n)
      const after = await service.generateDashboard(period)
      expect(after?.utilityBillingPlan?.status).toBe('settled')
      expect(after?.totalPaid.amountMinor).toBe(10000n)
      await expect(
        service.recordUtilityVendorPayment({
          utilityBillId: 'gas',
          payerMemberId: payerId,
          amountArg: '70.00',
          periodArg: period
        })
      ).rejects.toThrow('already covered')
      expect(
        repository.utilityVendorPaymentFacts.reduce((sum, fact) => sum + fact.amountMinor, 0n)
      ).toBe(10000n)
    }
  })
  test('retrying a partial vendor payment cannot turn it into a duplicate advance', async () => {
    const repository = new FinanceRepositoryStub()
    const period = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.members = [
      { id: 'ion', telegramUserId: '1', displayName: 'Ion', rentShareWeight: 1, isAdmin: true }
    ]
    repository.cycles = [{ id: 'retry-cycle', period, currency: 'GEL' }]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.cycles[0]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.utilityBills = [
      {
        id: 'gas',
        cycleId: 'retry-cycle',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'ion',
        createdAt: instantFromIso(`${period}-01T00:00:00Z`)
      }
    ]
    const service = createService(repository)
    const input = {
      utilityBillId: 'gas',
      payerMemberId: 'ion',
      amountArg: '95.00',
      periodArg: period
    }
    await service.recordUtilityVendorPayment(input)
    await expect(service.recordUtilityVendorPayment(input)).rejects.toThrow('cannot exceed')
    expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    expect(repository.utilityVendorPaymentFacts[0]?.amountMinor).toBe(9500n)
  })

  test('full off-plan coverage keeps only actual payer contributions rather than marking an unpaid assignee paid', async () => {
    const repository = new FinanceRepositoryStub()
    const period = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.members = [
      { id: 'alice', telegramUserId: '1', displayName: 'Alice', rentShareWeight: 1, isAdmin: true },
      { id: 'bob', telegramUserId: '2', displayName: 'Bob', rentShareWeight: 1, isAdmin: false }
    ]
    repository.memberPresenceDays = repository.members.map((member) => ({
      memberId: member.id,
      period,
      daysPresent: 31
    }))
    repository.cycles = [{ id: 'full-off-plan', period, currency: 'GEL' }]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.cycles[0]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'utilities' }
    repository.utilityBills = [
      {
        id: 'gas',
        cycleId: 'full-off-plan',
        billName: 'Gas',
        amountMinor: 6000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso(`${period}-01T00:00:00Z`)
      }
    ]
    const service = createService(repository)
    await service.generateDashboard(period)
    await service.recordUtilityVendorPayment({
      utilityBillId: 'gas',
      payerMemberId: 'alice',
      amountArg: '30.00',
      periodArg: period
    })
    await service.recordUtilityVendorPayment({
      utilityBillId: 'gas',
      payerMemberId: 'alice',
      amountArg: '30.00',
      periodArg: period
    })
    const updated = await service.generateDashboard(period)
    expect(
      updated?.utilityBillingPlan?.categories.map((category) => [
        category.assignedMemberId,
        category.assignedAmount.amountMinor,
        category.remainingAmount.amountMinor
      ])
    ).toEqual([['alice', 6000n, 0n]])
    expect(
      updated?.utilityBillingPlan?.memberSummaries.find((member) => member.memberId === 'bob')
        ?.vendorPaid.amountMinor
    ).toBe(0n)
    expect(updated?.totalPaid.amountMinor).toBe(6000n)
  })

  test('resolveUtilityBillAsPlanned only funds purchase debt with money actually paid', async () => {
    // Regression for the 2026-08 over-allocation: the cycle's bills were smaller than
    // Alisa's adjusted target, so paying her single assigned bill cleared her whole
    // gross purchase debt for free. Target 71.82, bills routable to her 37.04, raw
    // utility share 18.57 -> only 18.47 of purchase debt is funded, not the gross 64.25.
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alisa',
        telegramUserId: '1',
        displayName: 'Alisa',
        rentShareWeight: 1,
        isAdmin: false
      },
      { id: 'dima', telegramUserId: '2', displayName: 'Dima', rentShareWeight: 1, isAdmin: false },
      { id: 'ion', telegramUserId: '3', displayName: 'Ion', rentShareWeight: 1, isAdmin: false },
      { id: 'stas', telegramUserId: '4', displayName: 'Stas', rentShareWeight: 1, isAdmin: true }
    ]
    repository.cycles = [{ id: 'cycle-2026-08', period: '2026-08', currency: 'GEL' }]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.cycles[0]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities',
      preferredUtilityPayerMemberId: 'dima'
    }
    repository.memberPresenceDays = ['alisa', 'dima', 'ion', 'stas'].map((memberId) => ({
      memberId,
      period: '2026-08',
      daysPresent: 31
    }))
    // 74.27 of bills over four members -> raw shares 18.57 / 18.57 / 18.57 / 18.56.
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        cycleId: 'cycle-2026-08',
        billName: 'Electricity',
        amountMinor: 3704n,
        currency: 'GEL',
        createdByMemberId: 'stas',
        createdAt: instantFromIso('2026-08-02T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-08',
        billName: 'Gas',
        amountMinor: 3473n,
        currency: 'GEL',
        createdByMemberId: 'stas',
        createdAt: instantFromIso('2026-08-02T09:00:01.000Z')
      },
      {
        id: 'bill-cleaning',
        cycleId: 'cycle-2026-08',
        billName: 'Cleaning',
        amountMinor: 250n,
        currency: 'GEL',
        createdByMemberId: 'stas',
        createdAt: instantFromIso('2026-08-02T09:00:02.000Z')
      }
    ]
    // Purchase offsets: alisa +53.25, dima +0.25, ion +11.25, stas -64.75.
    repository.purchases = [
      {
        id: 'purchase-shared',
        cycleId: 'cycle-2026-08',
        cyclePeriod: '2026-08',
        payerMemberId: 'stas',
        amountMinor: 12900n,
        currency: 'GEL',
        description: 'Household supplies',
        occurredAt: instantFromIso('2026-08-01T10:00:00.000Z'),
        splitMode: 'equal'
      },
      {
        id: 'purchase-for-alisa',
        cycleId: 'cycle-2026-08',
        cyclePeriod: '2026-08',
        payerMemberId: 'dima',
        amountMinor: 3200n,
        currency: 'GEL',
        description: 'Utilities covered for Alisa',
        occurredAt: instantFromIso('2026-08-01T11:00:00.000Z'),
        splitMode: 'equal',
        participants: [
          { memberId: 'alisa', included: true, shareAmountMinor: null },
          { memberId: 'dima', included: false, shareAmountMinor: null },
          { memberId: 'ion', included: false, shareAmountMinor: null },
          { memberId: 'stas', included: false, shareAmountMinor: null }
        ]
      },
      {
        id: 'purchase-by-ion',
        cycleId: 'cycle-2026-08',
        cyclePeriod: '2026-08',
        payerMemberId: 'ion',
        amountMinor: 2100n,
        currency: 'GEL',
        description: 'Detergent',
        occurredAt: instantFromIso('2026-08-01T12:00:00.000Z'),
        splitMode: 'equal',
        participants: [
          { memberId: 'alisa', included: false, shareAmountMinor: null },
          { memberId: 'dima', included: false, shareAmountMinor: null },
          { memberId: 'ion', included: false, shareAmountMinor: null },
          { memberId: 'stas', included: true, shareAmountMinor: null }
        ]
      },
      {
        id: 'purchase-by-alisa',
        cycleId: 'cycle-2026-08',
        cyclePeriod: '2026-08',
        payerMemberId: 'alisa',
        amountMinor: 1100n,
        currency: 'GEL',
        description: 'Window cleaner',
        occurredAt: instantFromIso('2026-08-01T13:00:00.000Z'),
        splitMode: 'equal',
        participants: [
          { memberId: 'alisa', included: false, shareAmountMinor: null },
          { memberId: 'dima', included: false, shareAmountMinor: null },
          { memberId: 'ion', included: false, shareAmountMinor: null },
          { memberId: 'stas', included: true, shareAmountMinor: null }
        ]
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-08')
    const alisaPlan = dashboard?.utilityBillingPlan?.memberSummaries.find(
      (summary) => summary.memberId === 'alisa'
    )
    const alisaLine = dashboard?.members.find((member) => member.memberId === 'alisa')

    // Premise: target well above what the bill set can route to her.
    expect(alisaLine?.utilityShare.amountMinor).toBe(1857n)
    expect(alisaLine?.purchaseOffset.amountMinor).toBe(5325n)
    expect(alisaPlan?.fairShare.amountMinor).toBe(7182n)
    expect(alisaPlan?.assignedThisCycle.amountMinor).toBe(3704n)

    await service.resolveUtilityBillAsPlanned({
      memberId: 'alisa',
      periodArg: '2026-08'
    })

    const alisaAllocatedMinor = repository.paymentPurchaseAllocations
      .filter((allocation) => allocation.memberId === 'alisa')
      .reduce((sum, allocation) => sum + allocation.amountMinor, 0n)

    expect(alisaAllocatedMinor).toBe(1847n)
    // Her gross debt was 64.25 (32.25 shared + 32.00 covered for her); most of it stays.
    expect(alisaAllocatedMinor).not.toBe(6425n)
  })

  test('resolveUtilityBillAsPlanned carries the unresolved purchase remainder into the next cycle', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.cycles = [
      { id: 'cycle-2026-05', period: '2026-05', currency: 'GEL' },
      { id: 'cycle-2026-06', period: '2026-06', currency: 'GEL' }
    ]
    repository.openCycleRecord = repository.cycles[0]!
    repository.latestCycleRecord = repository.cycles[0]!
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities',
      preferredUtilityPayerMemberId: 'bob'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-05', daysPresent: 31 },
      { memberId: 'bob', period: '2026-05', daysPresent: 31 },
      { memberId: 'alice', period: '2026-06', daysPresent: 30 },
      { memberId: 'bob', period: '2026-06', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-may',
        cycleId: 'cycle-2026-05',
        billName: 'May utilities',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:00:00.000Z')
      },
      {
        id: 'bill-june',
        cycleId: 'cycle-2026-06',
        billName: 'June utilities',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-06-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-may',
        cycleId: 'cycle-2026-05',
        cyclePeriod: '2026-05',
        payerMemberId: 'alice',
        amountMinor: 30000n,
        currency: 'GEL',
        description: 'May shared supplies',
        occurredAt: instantFromIso('2026-05-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)
    const mayDashboard = await service.generateDashboard('2026-05')
    const aliceMayPlan = mayDashboard?.utilityBillingPlan?.memberSummaries.find(
      (summary) => summary.memberId === 'alice'
    )

    // Alice overspent on purchases, so her utility target clamps to zero. The residual
    // claim is NOT minted as a ledger credit — it stays as Bob's unresolved purchase
    // share, which is what carries it forward.
    expect(aliceMayPlan?.fairShare.amountMinor).toBe(0n)

    await service.resolveUtilityBillAsPlanned({
      allMembers: true,
      actorMemberId: 'alice',
      periodArg: '2026-05'
    })
    await service.resolveUtilityBillAsPlanned({
      allMembers: true,
      actorMemberId: 'alice',
      periodArg: '2026-05'
    })

    // Bob's target was 250.00 but only 200.00 of bills exist to route, so his payment
    // funds 100.00 of purchase debt (200.00 paid less his own 100.00 utility share).
    // Repeating the resolution must not allocate a second time.
    expect(
      repository.paymentPurchaseAllocations
        .filter(
          (allocation) => allocation.purchaseId === 'purchase-may' && allocation.memberId === 'bob'
        )
        .reduce((sum, allocation) => sum + allocation.amountMinor, 0n)
    ).toBe(10000n)

    const settledMayDashboard = await service.generateDashboard('2026-05')
    const aliceSettledLine = settledMayDashboard?.members.find(
      (member) => member.memberId === 'alice'
    )
    // Still May: the 100.00 Bob paid towards the 150.00 counts once May is behind us.
    expect(aliceSettledLine?.purchaseOffset.amountMinor).toBe(-15000n)

    repository.openCycleRecord = repository.cycles[1]!
    repository.latestCycleRecord = repository.cycles[1]!
    const juneDashboard = await service.generateDashboard('2026-06')

    expect(
      juneDashboard?.utilityBillingPlan?.memberSummaries.map((summary) => ({
        memberId: summary.memberId,
        fairShareMinor: summary.fairShare.amountMinor
      }))
      // June bill is 100.00 and raw shares are 50.00 each. Alice's 50.00 receivable zeroes
      // her target and lands on Bob, so the targets now sum to the bill exactly. Under the
      // credit model Bob was targeted 50.00 and half the June bill went unassigned.
    ).toEqual([
      { memberId: 'alice', fairShareMinor: 0n },
      { memberId: 'bob', fairShareMinor: 10000n }
    ])
  })

  test('generateDashboard does not show overdue utilities when the current plan covered them', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'stas',
        telegramUserId: '2',
        displayName: 'Stas',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-05',
      period: '2026-05',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-05', daysPresent: 31 },
      { memberId: 'stas', period: '2026-05', daysPresent: 31 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-05',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:00:00.000Z')
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-05',
        version: 1,
        status: 'active',
        dueDate: '2026-05-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 3,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [
            {
              utilityBillId: 'bill-gas',
              billName: 'Gas',
              billTotalMinor: '20000',
              assignedAmountMinor: '20000',
              assignedMemberId: 'alice',
              paidAmountMinor: '0',
              isFullAssignment: true,
              splitGroupId: null
            }
          ],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '20000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '20000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'stas',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '20000' },
            { memberId: 'stas', amountMinor: '0' }
          ],
          preferredUtilityPayerMemberId: null
        }
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-05')
    const stas = dashboard?.members.find((member) => member.memberId === 'stas')

    expect(stas?.utilityShare.amountMinor).toBeGreaterThan(0n)
    expect(stas?.overduePayments.find((payment) => payment.kind === 'utilities')).toBeUndefined()
  })

  test('new purchases and utility bills do not replan after a planned utility payment', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const initialDashboard = await service.generateDashboard('2026-04')
    const initialCategories = initialDashboard?.utilityBillingPlan?.categories.map((category) => ({
      utilityBillId: category.utilityBillId,
      assignedMemberId: category.assignedMemberId,
      amountMinor: category.assignedAmount.amountMinor
    }))

    await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })
    await service.addPurchase('Snacks', '10.00', 'alice', 'GEL')
    await service.addUtilityBill('Electricity', '50.00', 'alice', 'GEL')

    const afterDashboard = await service.generateDashboard('2026-04')

    expect(repository.utilityBillingPlans).toHaveLength(1)
    expect(afterDashboard?.utilityBillingPlan?.version).toBe(1)
    expect(
      afterDashboard?.utilityBillingPlan?.categories.map((category) => ({
        utilityBillId: category.utilityBillId,
        assignedMemberId: category.assignedMemberId,
        amountMinor: category.assignedAmount.amountMinor
      }))
    ).toEqual(initialCategories)
  })

  test('orphan matched utility facts do not recreate a deleted plan as settled', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-2026-04',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: 20000n,
        currency: 'GEL',
        plannedForMemberId: 'alice',
        planVersion: 1,
        matchedPlan: true,
        paymentRecordId: null,
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-04-03T09:00:00.000Z'),
        createdAt: instantFromIso('2026-04-03T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-04')

    expect(repository.utilityBillingPlans).toHaveLength(1)
    expect(repository.utilityBillingPlans[0]?.status).toBe('active')
    expect(dashboard?.utilityBillingPlan?.status).toBe('active')
    expect(dashboard?.utilityBillingPlan?.categories.length).toBeGreaterThan(0)
  })

  test('generateDashboard does not mint duplicate utility plan versions after off-plan utility facts', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        cycleId: 'cycle-2026-04',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:01:00.000Z')
      }
    ]

    const service = createService(repository)
    await service.generateCurrentBillPlan('2026-04')
    await service.recordUtilityVendorPayment({
      utilityBillId: 'bill-gas',
      payerMemberId: 'alice',
      actorMemberId: 'alice',
      periodArg: '2026-04'
    })

    await Promise.all([
      service.generateDashboard('2026-04'),
      service.generateDashboard('2026-04'),
      service.generateDashboard('2026-04'),
      service.generateDashboard('2026-04')
    ])

    expect(repository.utilityBillingPlans).toHaveLength(2)
    expect(repository.utilityBillingPlans.map((plan) => plan.version)).toEqual([1, 2])
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'diverged',
      'active'
    ])
  })

  test('generateDashboard does not rebalance again when the active plan is newer than old off-plan facts', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        cycleId: 'cycle-2026-04',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:01:00.000Z')
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-04',
        version: 1,
        status: 'diverged',
        dueDate: '2026-04-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 1,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [
            {
              utilityBillId: 'bill-electricity',
              billName: 'Electricity',
              billTotalMinor: '10000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'alice',
              paidAmountMinor: '0',
              isFullAssignment: true,
              splitGroupId: null
            }
          ],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'bob',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '-10000'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '10000' },
            { memberId: 'bob', amountMinor: '10000' }
          ],
          preferredUtilityPayerMemberId: null
        }
      },
      {
        cycleId: 'cycle-2026-04',
        version: 2,
        status: 'active',
        dueDate: '2026-04-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 1,
        updatedFromPlanId: 'utility-plan-1',
        reason: 'rebalanced_after_off_plan_change',
        payload: {
          categories: [
            {
              utilityBillId: 'bill-electricity',
              billName: 'Electricity',
              billTotalMinor: '10000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'alice',
              paidAmountMinor: '0',
              isFullAssignment: true,
              splitGroupId: null
            },
            {
              utilityBillId: 'bill-gas',
              billName: 'Gas',
              billTotalMinor: '10000',
              assignedAmountMinor: '10000',
              assignedMemberId: 'bob',
              paidAmountMinor: '10000',
              isFullAssignment: true,
              splitGroupId: null
            }
          ],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '10000',
              vendorPaidMinor: '10000',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'bob',
              fairShareMinor: '10000',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '10000',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '10000' },
            { memberId: 'bob', amountMinor: '10000' }
          ],
          preferredUtilityPayerMemberId: null
        }
      }
    ]
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-2026-04',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: 10000n,
        currency: 'GEL',
        plannedForMemberId: null,
        planVersion: 1,
        matchedPlan: false,
        paymentRecordId: null,
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-04-02T09:00:00.000Z'),
        createdAt: instantFromIso('2026-04-02T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    await service.generateDashboard('2026-04')

    expect(repository.utilityBillingPlans).toHaveLength(2)
    expect(repository.utilityBillingPlans.map((plan) => plan.version)).toEqual([1, 2])
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'diverged',
      'active'
    ])
  })

  test('generateDashboard bootstraps an active plan when only legacy off-plan vendor facts exist', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-05',
      period: '2026-05',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-05', daysPresent: 31 },
      { memberId: 'bob', period: '2026-05', daysPresent: 31 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        cycleId: 'cycle-2026-05',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:00:00.000Z')
      },
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-05',
        billName: 'Gas',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-01T09:01:00.000Z')
      }
    ]
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-2026-05',
        utilityBillId: 'bill-gas',
        billName: 'Gas',
        payerMemberId: 'alice',
        amountMinor: 10000n,
        currency: 'GEL',
        plannedForMemberId: null,
        planVersion: null,
        matchedPlan: false,
        paymentRecordId: null,
        recordedByMemberId: 'alice',
        recordedAt: instantFromIso('2026-02-01T09:00:00.000Z'),
        createdAt: instantFromIso('2026-02-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-05')

    expect(repository.utilityBillingPlans).toHaveLength(1)
    expect(repository.utilityBillingPlans[0]?.status).toBe('active')
    expect(dashboard?.utilityBillingPlan?.version).toBe(1)
    expect(dashboard?.utilityBillingPlan?.status).toBe('active')
    expect(dashboard?.utilityBillingPlan?.categories).toHaveLength(2)
  })

  test('generateDashboard keeps utilities stage after rent warning while planned utilities remain unpaid', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-04', {
      todayOverride: '2026-04-18'
    })

    expect(dashboard?.utilityBillingPlan?.status).toBe('active')
    expect(dashboard?.billingStage).toBe('utilities')
  })

  test('generateDashboard replaces an empty settled utility plan when utility bills were added later', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-05',
      period: '2026-05',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-05', daysPresent: 31 },
      { memberId: 'bob', period: '2026-05', daysPresent: 31 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-electricity',
        cycleId: 'cycle-2026-05',
        billName: 'Electricity',
        amountMinor: 10000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-05-02T10:21:00.000Z')
      }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-05',
        version: 1,
        status: 'settled',
        dueDate: '2026-05-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 0,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'bob',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '0' },
            { memberId: 'bob', amountMinor: '0' }
          ]
        }
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-05', {
      todayOverride: '2026-05-04'
    })

    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
      'superseded',
      'active'
    ])
    expect(dashboard?.utilityBillingPlan?.version).toBe(2)
    expect(dashboard?.utilityBillingPlan?.categories.length).toBeGreaterThan(0)
    expect(dashboard?.billingStage).toBe('utilities')
  })

  test('generateDashboard does not materialize an empty utility plan before bills exist', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-06',
      period: '2026-06',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-06', daysPresent: 30 },
      { memberId: 'bob', period: '2026-06', daysPresent: 30 }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-06', {
      todayOverride: '2026-06-01'
    })

    expect(repository.utilityBillingPlans).toHaveLength(0)
    expect(dashboard?.utilityBillingPlan).toBeNull()
  })

  test('generateDashboard ignores an existing empty settled utility plan before bills exist', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-06',
      period: '2026-06',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-06', daysPresent: 30 },
      { memberId: 'bob', period: '2026-06', daysPresent: 30 }
    ]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-2026-06',
        version: 1,
        status: 'settled',
        dueDate: '2026-06-05',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 0,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: [
            {
              memberId: 'alice',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            },
            {
              memberId: 'bob',
              fairShareMinor: '0',
              vendorPaidMinor: '0',
              assignedThisCycleMinor: '0',
              projectedDeltaAfterPlanMinor: '0'
            }
          ],
          fairShareByMember: [
            { memberId: 'alice', amountMinor: '0' },
            { memberId: 'bob', amountMinor: '0' }
          ]
        }
      }
    ]

    const service = createService(repository)
    const dashboard = await service.generateDashboard('2026-06', {
      todayOverride: '2026-06-01'
    })

    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['settled'])
    expect(dashboard?.utilityBillingPlan).toBeNull()
  })

  test('resolveUtilityBillAsPlanned resolves purchases when policy is utilities', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]
    repository.purchases = [
      {
        id: 'purchase-1',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 2000n,
        currency: 'GEL',
        description: 'Shared supplies',
        occurredAt: instantFromIso('2026-04-02T10:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)

    // Materialize initial plan (includes purchase offset)
    await service.generateDashboard('2026-04')

    // Resolve bob's planned bills (bob owes on the purchase, so his payment triggers allocation)
    await service.resolveUtilityBillAsPlanned({
      memberId: 'bob',
      periodArg: '2026-04'
    })

    // Verify purchase allocations were created
    const allocations = repository.lastReplacedPaymentPurchaseAllocations
    expect(allocations).not.toBeNull()
    expect(allocations?.resolutionMethod).toBe('utilities_plan')
    expect((allocations?.allocations?.length ?? 0) > 0).toBe(true)
  })

  test('resolveUtilityBillAsPlanned resolves purchases even when purchaseOffset nets to zero', async () => {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    repository.openCycleRecord = {
      id: 'cycle-2026-04',
      period: '2026-04',
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.rentRule = { amountMinor: 70000n, currency: 'USD' }
    repository.billingSettingsOverride = {
      paymentBalanceAdjustmentPolicy: 'utilities'
    }
    repository.memberPresenceDays = [
      { memberId: 'alice', period: '2026-04', daysPresent: 30 },
      { memberId: 'bob', period: '2026-04', daysPresent: 30 }
    ]
    repository.utilityBills = [
      {
        id: 'bill-gas',
        cycleId: 'cycle-2026-04',
        billName: 'Gas',
        amountMinor: 20000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T09:00:00.000Z')
      }
    ]
    // Two symmetric purchases: alice paid 6000 shared equally, bob paid 6000 shared equally
    // Net offset for both members is 0 (they owe each other the same amount)
    repository.purchases = [
      {
        id: 'purchase-alice',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'alice',
        amountMinor: 6000n,
        currency: 'GEL',
        description: 'Alice supplies',
        occurredAt: instantFromIso('2026-04-02T10:00:00.000Z'),
        splitMode: 'equal'
      },
      {
        id: 'purchase-bob',
        cycleId: 'cycle-2026-04',
        cyclePeriod: '2026-04',
        payerMemberId: 'bob',
        amountMinor: 6000n,
        currency: 'GEL',
        description: 'Bob supplies',
        occurredAt: instantFromIso('2026-04-02T11:00:00.000Z'),
        splitMode: 'equal'
      }
    ]

    const service = createService(repository)

    // Materialize initial plan (purchase offsets should net to 0)
    const initialDashboard = await service.generateDashboard('2026-04')
    const aliceLine = initialDashboard?.members.find((m) => m.memberId === 'alice')
    expect(aliceLine?.purchaseOffset.amountMinor).toBe(0n)

    // Resolve alice's planned bills
    await service.resolveUtilityBillAsPlanned({
      memberId: 'alice',
      periodArg: '2026-04'
    })

    // Despite zero net offset, alice owes 3000 on bob's purchase
    // The allocation should still resolve that debt
    const allocations = repository.lastReplacedPaymentPurchaseAllocations
    expect(allocations).not.toBeNull()
    expect(allocations?.resolutionMethod).toBe('utilities_plan')
    expect(allocations?.allocations?.length).toBeGreaterThan(0)

    const aliceAllocation = allocations?.allocations?.find(
      (a) => a.purchaseId === 'purchase-bob' && a.memberId === 'alice'
    )
    expect(aliceAllocation).toBeDefined()
    expect(aliceAllocation?.amountMinor).toBe(3000n)
  })
})

describe('reverting utility payment state', () => {
  function planFixture(repository: FinanceRepositoryStub, status: 'active' | 'settled') {
    repository.openCycleRecord = {
      id: 'cycle-current',
      period: expectedCurrentCyclePeriod('Asia/Tbilisi'),
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [repository.openCycleRecord]
    repository.utilityBillingPlans = [
      {
        cycleId: 'cycle-current',
        version: 1,
        status,
        dueDate: `${repository.openCycleRecord.period}-04`,
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 1,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [
            {
              utilityBillId: 'bill-1',
              billName: 'Electricity',
              billTotalMinor: '3704',
              assignedAmountMinor: '3704',
              assignedMemberId: 'alice',
              paidAmountMinor: '3704',
              isFullAssignment: true,
              splitGroupId: null
            }
          ],
          purchaseIds: [],
          memberSummaries: [],
          fairShareByMember: []
        }
      }
    ]
  }

  test('deleting a payment drops the vendor facts it created and reopens the plan', async () => {
    const repository = new FinanceRepositoryStub()
    planFixture(repository, 'settled')
    repository.members = [
      { id: 'alice', telegramUserId: '1', displayName: 'Alice', rentShareWeight: 1, isAdmin: true }
    ]
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: 'cycle-current',
        cyclePeriod: repository.openCycleRecord!.period,
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: 3704n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-08-05T10:15:31.000Z')
      }
    ]
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-current',
        planId: 'utility-plan-1',
        utilityBillId: 'bill-1',
        billName: 'Electricity',
        payerMemberId: 'alice',
        amountMinor: 3704n,
        currency: 'GEL',
        plannedForMemberId: 'alice',
        planVersion: 1,
        matchedPlan: true,
        recordedByMemberId: 'alice',
        paymentRecordId: 'payment-1',
        recordedAt: instantFromIso('2026-08-05T10:15:31.000Z'),
        createdAt: instantFromIso('2026-08-05T10:15:31.000Z')
      }
    ]

    const service = createService(repository)
    const deleted = await service.deletePayment('payment-1')

    expect(deleted).toBe(true)
    expect(repository.utilityVendorPaymentFacts).toEqual([])
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])
  })

  test('a closed month keeps its payment records', async () => {
    const repository = new FinanceRepositoryStub()
    planFixture(repository, 'settled')
    repository.cycles = repository.cycles.map((cycle) => ({
      ...cycle,
      closedAt: instantFromIso('2026-09-01T00:00:00Z')
    }))
    repository.paymentRecords = [
      {
        id: 'payment-1',
        cycleId: 'cycle-current',
        cyclePeriod: repository.openCycleRecord!.period,
        memberId: 'alice',
        kind: 'utilities',
        amountMinor: 3704n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-08-05T10:15:31.000Z')
      }
    ]

    const service = createService(repository)
    await expect(service.deletePayment('payment-1')).rejects.toThrow('That month is closed')
    expect(repository.paymentRecords).toHaveLength(1)
  })

  test('deleting a vendor payment mark removes it and reopens the plan', async () => {
    const repository = new FinanceRepositoryStub()
    planFixture(repository, 'settled')
    repository.utilityVendorPaymentFacts = [
      {
        id: 'fact-1',
        cycleId: 'cycle-current',
        planId: 'utility-plan-1',
        utilityBillId: 'bill-1',
        billName: 'Electricity',
        payerMemberId: 'alice',
        amountMinor: 3704n,
        currency: 'GEL',
        plannedForMemberId: 'alice',
        planVersion: 1,
        matchedPlan: true,
        recordedByMemberId: 'alice',
        paymentRecordId: null,
        recordedAt: instantFromIso('2026-08-05T10:15:31.000Z'),
        createdAt: instantFromIso('2026-08-05T10:15:31.000Z')
      }
    ]

    const service = createService(repository)
    const deleted = await service.deleteUtilityVendorPaymentFact('fact-1')

    expect(deleted).toBe(true)
    expect(repository.utilityVendorPaymentFacts).toEqual([])
    expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])
  })

  test('ensuring the expected cycle closes every stale open cycle, not just the newest', async () => {
    const repository = new FinanceRepositoryStub()
    const currentPeriod = expectedCurrentCyclePeriod('Asia/Tbilisi')
    repository.openCycleRecord = {
      id: 'cycle-current',
      period: currentPeriod,
      currency: 'GEL'
    }
    repository.latestCycleRecord = repository.openCycleRecord
    repository.cycles = [
      repository.openCycleRecord,
      { id: 'cycle-old-1', period: '2026-04', currency: 'GEL' },
      { id: 'cycle-old-2', period: '2026-05', currency: 'GEL' }
    ]

    const service = createService(repository)
    await service.ensureExpectedCycle()

    expect([...repository.closedCycleIds].sort()).toEqual(['cycle-old-1', 'cycle-old-2'])
  })
})

describe('per-cycle read batching', () => {
  function countingRepository(repository: FinanceRepositoryStub, counts: Map<string, number>) {
    return new Proxy(repository, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (typeof value !== 'function' || typeof property !== 'string') {
          return value
        }

        return (...args: unknown[]) => {
          counts.set(property, (counts.get(property) ?? 0) + 1)
          return (value as (...callArgs: unknown[]) => unknown).apply(target, args)
        }
      }
    })
  }

  function seedCycles(cycleCount: number) {
    const repository = new FinanceRepositoryStub()
    repository.members = [
      {
        id: 'alice',
        telegramUserId: '1',
        displayName: 'Alice',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'bob',
        telegramUserId: '2',
        displayName: 'Bob',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
    const cycles = Array.from({ length: cycleCount }, (_, index) => ({
      id: `cycle-${index}`,
      period: `2025-${String(index + 1).padStart(2, '0')}`,
      currency: 'GEL' as const
    }))
    repository.cycles = cycles
    repository.openCycleRecord = cycles[cycles.length - 1]!
    repository.latestCycleRecord = cycles[cycles.length - 1]!
    repository.cycleByPeriodRecord = cycles[cycles.length - 1]!
    repository.rentRule = { amountMinor: 200000n, currency: 'GEL' }

    return { repository, cycles }
  }

  async function countDashboardReads(cycleCount: number) {
    const counts = new Map<string, number>()
    const { repository } = seedCycles(cycleCount)
    const service = createService(
      countingRepository(repository, counts) as unknown as FinanceRepositoryStub
    )
    await service.generateDashboard()

    return counts
  }

  test('a dashboard costs the same number of reads no matter how many cycles exist', async () => {
    const [threeCycles, nineCycles] = await Promise.all([
      countDashboardReads(3),
      countDashboardReads(9)
    ])

    const total = (counts: Map<string, number>) =>
      [...counts.values()].reduce((sum, value) => sum + value, 0)

    expect(total(nineCycles)).toBe(total(threeCycles))
    // The per-cycle reads are answered in batches, so the one-cycle-at-a-time entry
    // points never reach the repository.
    expect(nineCycles.get('listUtilityBillsForCycle') ?? 0).toBe(0)
    expect(nineCycles.get('listPaymentRecordsForCycle') ?? 0).toBe(0)
    expect(nineCycles.get('listUtilityBillingPlansForCycle') ?? 0).toBe(0)
    expect(nineCycles.get('listUtilityVendorPaymentFactsForCycle') ?? 0).toBe(0)
    expect(nineCycles.get('getRentRuleForPeriod') ?? 0).toBe(0)
  })
})

describe('member repayment accounting', () => {
  function repaymentFixture(amountMinor = 20000n) {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    repository.openCycleRecord = { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
    repository.cycleByPeriodRecord = repository.openCycleRecord
    repository.latestCycleRecord = repository.openCycleRecord
    repository.purchases = [
      {
        id: 'large-purchase',
        cycleId: 'cycle-2026-03',
        cyclePeriod: '2026-03',
        payerMemberId: 'alice',
        amountMinor: 135000n,
        currency: 'GEL',
        description: 'Appliance',
        occurredAt: instantFromIso('2026-03-01T00:00:00Z'),
        splitMode: 'equal',
        participants: ['alice', 'bob', 'carol'].map((memberId) => ({
          memberId,
          shareAmountMinor: null
        }))
      }
    ]
    repository.repayments = [
      {
        id: '00000000-0000-4000-8000-000000000002',
        kind: 'transfer',
        fromMemberId: 'bob',
        toMemberId: 'alice',
        amountMinor,
        currency: 'GEL',
        occurredOn: '2026-03-05',
        status: 'pending',
        requestId: null,
        createdAt: '2026-03-05T00:00:00Z'
      }
    ]
    return { repository, service: createService(repository) }
  }
  const offsets = (
    dashboard: NonNullable<Awaited<ReturnType<FinanceCommandService['generateDashboard']>>>
  ) =>
    Object.fromEntries(
      dashboard.members.map((member) => [member.memberId, member.purchaseOffset.amountMinor])
    )

  test('real billing payments allocate only the remaining debt and preserve transfer source references', async () => {
    const { repository, service } = repaymentFixture()
    exposePaymentWrites(repository)
    repository.repayments[0]!.status = 'confirmed'
    repository.utilityBills = [
      {
        id: 'bill',
        billName: 'Electricity',
        amountMinor: 30000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T00:00:00Z')
      }
    ]
    await service.addPayment('bob', 'utilities', '350', 'GEL', '2026-03')
    expect(repository.lastReplacedPaymentPurchaseAllocations?.allocations).toEqual([
      { purchaseId: 'large-purchase', memberId: 'bob', amountMinor: 25000n }
    ])
    const excess = repaymentFixture(100000n)
    exposePaymentWrites(excess.repository)
    excess.repository.repayments[0]!.status = 'confirmed'
    excess.repository.utilityBills = repository.utilityBills
    await excess.service.addPayment('alice', 'utilities', '200', 'GEL', '2026-03')
    expect(excess.repository.lastReplacedPaymentPurchaseAllocations?.allocations).toEqual([
      {
        purchaseId: excess.repository.repayments[0]!.id,
        sourceKind: 'transfer',
        memberId: 'alice',
        amountMinor: 55000n
      }
    ])
  })

  test('confirming a backdated transfer updates the current balance without changing the closed archive', async () => {
    const { repository, service } = repaymentFixture()
    const march = repository.openCycleRecord!
    await service.generateDashboard('2026-03')
    await repository.closeCycle(march.id)
    const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
    repository.cycles = [march, april]
    repository.openCycleRecord = april
    repository.latestCycleRecord = april
    const archiveBefore = await service.listCycleHistory()
    const snapshotBefore = await repository.getSettlementSnapshot(march.id)
    expect(archiveBefore).toHaveLength(1)

    await service.repayments.execute('alice', {
      action: 'confirm',
      id: repository.repayments[0]!.id
    })
    // Historical dashboard queries are live accounting views; they must never
    // rewrite the separate, frozen archive displayed in billing-cycle history.
    await service.generateDashboard('2026-03')
    expect(await repository.getSettlementSnapshot(march.id)).toEqual(snapshotBefore)
    expect(await service.listCycleHistory()).toEqual(archiveBefore)
    expect(offsets((await service.generateDashboard('2026-04'))!)).toEqual({
      alice: -70000n,
      bob: 25000n,
      carol: 45000n
    })
  })

  test('partial receipt moves only sender and recipient balances without changing spending', async () => {
    const { repository, service } = repaymentFixture()
    const before = (await service.generateDashboard('2026-03'))!
    expect(offsets(before)).toEqual({ alice: -90000n, bob: 45000n, carol: 45000n })
    repository.repayments[0]!.status = 'confirmed'
    const after = (await service.generateDashboard('2026-03'))!
    expect(offsets(after)).toEqual({ alice: -70000n, bob: 25000n, carol: 45000n })
    expect(after.totalDue.amountMinor).toBe(before.totalDue.amountMinor)
    expect(
      after.ledger
        .filter((entry) => entry.kind === 'purchase')
        .map((entry) => entry.amount.amountMinor)
    ).toEqual([135000n])
    expect(
      after.ledger
        .find((entry) => entry.id === 'large-purchase')
        ?.outstandingByMember?.find((member) => member.memberId === 'bob')?.amount.amountMinor
    ).toBe(25000n)
  })
  // Purchase debt is settled by paying a bigger share of the bills (and the member who
  // is owed paying a smaller one). That money counts from the month after, whatever
  // per-purchase marks were written for it.
  function marchPaid(
    repository: FinanceRepositoryStub,
    paidMinor: Record<'alice' | 'bob' | 'carol', bigint>
  ) {
    const march = repository.openCycleRecord!
    const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
    repository.cycles = [march, april]
    repository.utilityBills = [
      {
        id: 'march-gas',
        cycleId: march.id,
        billName: 'Gas',
        amountMinor: 90000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T00:00:00Z')
      }
    ]
    repository.paymentRecords = Object.entries(paidMinor).map(([memberId, amountMinor]) => ({
      id: `march-utilities-${memberId}`,
      cycleId: march.id,
      cyclePeriod: march.period,
      memberId,
      kind: 'utilities' as const,
      amountMinor,
      currency: 'GEL' as const,
      recordedAt: instantFromIso('2026-03-10T00:00:00Z')
    }))
    // March's plan asked each member for exactly what they paid, and it was settled.
    repository.utilityBillingPlans = [
      {
        cycleId: march.id,
        version: 1,
        status: 'settled',
        dueDate: '2026-03-04',
        currency: 'GEL',
        maxCategoriesPerMemberApplied: 3,
        updatedFromPlanId: null,
        reason: null,
        payload: {
          categories: [],
          purchaseIds: [],
          memberSummaries: Object.entries(paidMinor).map(([memberId, amountMinor]) => ({
            memberId,
            fairShareMinor: amountMinor.toString(),
            vendorPaidMinor: '0',
            assignedThisCycleMinor: amountMinor.toString(),
            projectedDeltaAfterPlanMinor: '0'
          })),
          fairShareByMember: Object.entries(paidMinor).map(([memberId, amountMinor]) => ({
            memberId,
            amountMinor: amountMinor.toString()
          })),
          preferredUtilityPayerMemberId: null
        }
      }
    ]
    repository.openCycleRecord = april
    repository.cycleByPeriodRecord = april
    repository.latestCycleRecord = april
  }

  test('a later billing overpayment clears only the remainder and does not resurrect transferred debt', async () => {
    const { repository, service } = repaymentFixture()
    repository.repayments[0]!.status = 'confirmed'
    expect(offsets((await service.generateDashboard('2026-03'))!)).toEqual({
      alice: -70000n,
      bob: 25000n,
      carol: 45000n
    })
    // Gas 900 is 300 each. Bob pays his 250 on top; Alice, who is owed, pays 250 less.
    marchPaid(repository, { alice: 5000n, bob: 55000n, carol: 30000n })
    expect(offsets((await service.generateDashboard('2026-04'))!)).toEqual({
      alice: -45000n,
      bob: 0n,
      carol: 45000n
    })
  })

  test('credit the current bill already pays out cannot be requested again directly', async () => {
    const { repository, service } = repaymentFixture()
    repository.repayments = []
    repository.utilityBills = [
      {
        id: 'march-gas',
        billName: 'Gas',
        amountMinor: 90000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-03-01T00:00:00Z')
      }
    ]
    // Alice is owed 900; the month's gas asks her 300 less, so only 600 is left to ask for.
    // (No cycle on the bill: credit() reads whichever month is current.)
    const request = (amountMajor: string) =>
      service.repayments.execute('alice', {
        action: 'request',
        id: crypto.randomUUID(),
        amountMajor
      })
    await expect(request('600.01')).rejects.toThrow('exceeds your outstanding credit')
    await request('600')
  })

  test('an excess transfer becomes sender credit and is resolved by a later payment', async () => {
    const { repository, service } = repaymentFixture(50000n)
    repository.repayments[0]!.status = 'confirmed'
    expect(offsets((await service.generateDashboard('2026-03'))!)).toEqual({
      alice: -40000n,
      bob: -5000n,
      carol: 45000n
    })
    marchPaid(repository, { alice: 35000n, bob: 25000n, carol: 30000n })
    expect(offsets((await service.generateDashboard('2026-04'))!)).toEqual({
      alice: -45000n,
      bob: 0n,
      carol: 45000n
    })
  })
})

test('dashboard purchase balances remain identical when persisted participants are returned in a different order', async () => {
  const repository = new FinanceRepositoryStub()
  repository.members = ['alice', 'bob', 'carol'].map((id, index) => ({
    id,
    telegramUserId: String(index + 1),
    displayName: id,
    rentShareWeight: 1,
    isAdmin: index === 0
  }))
  repository.openCycleRecord = { id: 'cycle-1', period: '2026-03', currency: 'GEL' }
  repository.latestCycleRecord = repository.openCycleRecord
  const service = createService(repository)
  for (const order of [
    ['alice', 'bob', 'carol'],
    ['bob', 'alice', 'carol'],
    ['carol', 'bob', 'alice']
  ]) {
    repository.purchases = [
      {
        id: 'uneven',
        cycleId: 'cycle-1',
        cyclePeriod: '2026-03',
        createdByMemberId: 'alice',
        payerMemberId: 'alice',
        amountMinor: 1000n,
        currency: 'GEL',
        description: 'Uneven shared purchase',
        occurredAt: instantFromIso('2026-03-12T12:00:00Z'),
        splitMode: 'equal',
        participants: order.map((memberId) => ({
          memberId,
          included: true,
          shareAmountMinor: null
        }))
      }
    ]
    const dashboard = (await service.generateDashboard('2026-03'))!
    expect(
      Object.fromEntries(dashboard.members.map((m) => [m.memberId, m.purchaseOffset.amountMinor]))
    ).toEqual({ alice: -666n, bob: 333n, carol: 333n })
  }
})

test('purchase balances follow the money, not per-purchase settled marks', async () => {
  const repository = new FinanceRepositoryStub()
  seedPurchaseMutationFixture(repository)
  repository.members = repository.members.filter((member) => member.id !== 'carol')
  const march: FinanceCycleRecord = { id: 'cycle-2026-03', period: '2026-03', currency: 'GEL' }
  const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.cycles = [march, april]
  repository.openCycleRecord = april
  repository.cycleByPeriodRecord = april
  repository.latestCycleRecord = april
  repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
  repository.purchases = [
    {
      id: 'groceries',
      cycleId: march.id,
      cyclePeriod: march.period,
      payerMemberId: 'alice',
      amountMinor: 10000n,
      currency: 'GEL',
      description: 'Groceries',
      occurredAt: instantFromIso('2026-03-02T10:00:00Z'),
      splitMode: 'equal',
      participants: []
    }
  ]
  repository.utilityBills = [
    {
      id: 'march-gas',
      cycleId: march.id,
      billName: 'Gas',
      amountMinor: 20000n,
      currency: 'GEL',
      createdByMemberId: 'alice',
      createdAt: instantFromIso('2026-03-01T00:00:00Z')
    }
  ]
  // March was paid at the raw shares, so Bob's 50 for the groceries is still owed...
  repository.paymentRecords = ['alice', 'bob'].map((memberId) => ({
    id: `march-${memberId}`,
    cycleId: march.id,
    cyclePeriod: march.period,
    memberId,
    kind: 'utilities' as const,
    amountMinor: 10000n,
    currency: 'GEL' as const,
    recordedAt: instantFromIso('2026-03-04T00:00:00Z')
  }))
  // ...even though a mark says his payment cleared it. Marks like this one, written
  // without the money behind them, are how balances drifted by 31 lari in production.
  repository.paymentPurchaseAllocations = [
    {
      id: 'stale-mark',
      paymentRecordId: 'march-bob',
      purchaseId: 'groceries',
      memberId: 'bob',
      amountMinor: 5000n,
      resolutionCycleId: march.id,
      resolutionMethod: 'utilities_plan',
      resolutionPlanId: null,
      recordedAt: instantFromIso('2026-03-04T00:00:00Z')
    }
  ]

  const dashboard = await createService(repository).generateDashboard('2026-04')
  expect(
    Object.fromEntries(
      dashboard!.members.map((member) => [member.memberId, member.purchaseOffset.amountMinor])
    )
  ).toEqual({ alice: -5000n, bob: 5000n })
})

test('a closed month keeps the shares it closed with when a member later goes away or leaves', async () => {
  const repository = new FinanceRepositoryStub()
  seedPurchaseMutationFixture(repository)
  repository.purchases = []
  repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
  const march: FinanceCycleRecord = {
    id: 'cycle-2026-03',
    period: '2026-03',
    currency: 'GEL',
    closedAt: instantFromIso('2026-04-01T00:00:00Z')
  }
  const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.cycles = [march, april]
  repository.openCycleRecord = april
  repository.cycleByPeriodRecord = april
  repository.latestCycleRecord = april
  repository.utilityBills = [
    {
      id: 'march-gas',
      cycleId: march.id,
      billName: 'Gas',
      amountMinor: 30000n,
      currency: 'GEL',
      createdByMemberId: 'alice',
      createdAt: instantFromIso('2026-03-01T00:00:00Z')
    }
  ]
  const members = ['alice', 'bob', 'carol']
  repository.paymentRecords = members.map((memberId) => ({
    id: `march-${memberId}`,
    cycleId: march.id,
    cyclePeriod: march.period,
    memberId,
    kind: 'utilities' as const,
    amountMinor: 10000n,
    currency: 'GEL' as const,
    recordedAt: instantFromIso('2026-03-04T00:00:00Z')
  }))
  repository.utilityBillingPlans = [
    {
      cycleId: march.id,
      version: 1,
      status: 'settled',
      dueDate: '2026-03-04',
      currency: 'GEL',
      maxCategoriesPerMemberApplied: 3,
      updatedFromPlanId: null,
      reason: null,
      payload: {
        categories: [],
        purchaseIds: [],
        memberSummaries: members.map((memberId) => ({
          memberId,
          fairShareMinor: '10000',
          vendorPaidMinor: '0',
          assignedThisCycleMinor: '10000',
          projectedDeltaAfterPlanMinor: '0'
        })),
        fairShareByMember: members.map((memberId) => ({ memberId, amountMinor: '10000' })),
        preferredUtilityPayerMemberId: null
      }
    }
  ]
  repository.settlementSnapshots.set(march.id, {
    cycleId: march.id,
    inputHash: 'march',
    totalDueMinor: 30000n,
    currency: 'GEL',
    metadata: {},
    lines: members.map((memberId) => ({
      memberId,
      rentShareMinor: 0n,
      utilityShareMinor: 10000n,
      purchaseOffsetMinor: 0n,
      netDueMinor: 10000n,
      explanations: []
    }))
  })
  const offsets = async () =>
    Object.fromEntries(
      (await createService(repository).generateDashboard('2026-04'))!.members.map((member) => [
        member.memberId,
        member.purchaseOffset.amountMinor
      ])
    )

  repository.memberStatuses.set('carol', 'away')
  expect(await offsets()).toEqual({ alice: 0n, bob: 0n, carol: 0n })
  repository.memberStatuses.set('carol', 'left')
  expect(await offsets()).toEqual({ alice: 0n, bob: 0n })
})

test('a purchase recorded after the bill closed waits for the next one, unless an admin pulls it in', async () => {
  const repository = new FinanceRepositoryStub()
  seedPurchaseMutationFixture(repository)
  repository.members = repository.members.filter((member) => member.id !== 'carol')
  const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.cycles = [april]
  repository.openCycleRecord = april
  repository.cycleByPeriodRecord = april
  repository.latestCycleRecord = april
  repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
  // Bills close on the 3rd (household time).
  const purchase = (id: string, recordedAt: string, billingPeriod: string) => ({
    id,
    cycleId: null,
    cyclePeriod: null,
    payerMemberId: 'alice',
    amountMinor: 1000n,
    currency: 'GEL' as const,
    description: id,
    occurredAt: instantFromIso(recordedAt),
    recordedAt: instantFromIso(recordedAt),
    billingPeriod,
    billingPeriodOverride: null,
    splitMode: 'equal' as const,
    participants: []
  })
  repository.purchases = [
    purchase('before-close', '2026-03-20T10:00:00Z', '2026-04'),
    purchase('after-close', '2026-04-05T10:00:00Z', '2026-05')
  ]
  const service = createService(repository)
  const read = async () => {
    const dashboard = (await service.generateDashboard('2026-04'))!
    return {
      offsets: Object.fromEntries(
        dashboard.members.map((member) => [member.memberId, member.purchaseOffset.amountMinor])
      ),
      bills: Object.fromEntries(
        dashboard.ledger
          .filter((entry) => entry.kind === 'purchase')
          .map((entry) => [entry.id, [entry.billingPeriod, entry.billingPeriodOverridden]])
      )
    }
  }

  expect(await read()).toEqual({
    offsets: { alice: -500n, bob: 500n },
    bills: { 'before-close': ['2026-04', false], 'after-close': ['2026-05', false] }
  })
  expect(await service.setPurchaseBill({ purchaseId: 'before-close', intoOpenBill: true })).toEqual(
    { status: 'not_movable' }
  )

  const moved = await service.setPurchaseBill({ purchaseId: 'after-close', intoOpenBill: true })
  expect(moved.status === 'moved' && moved.billingPeriod).toBe('2026-04')
  expect(await read()).toEqual({
    offsets: { alice: -1000n, bob: 1000n },
    bills: { 'before-close': ['2026-04', false], 'after-close': ['2026-04', true] }
  })

  // Asking again redraws again: a retry after a failed redraw.
  expect(
    (await service.setPurchaseBill({ purchaseId: 'after-close', intoOpenBill: true })).status
  ).toBe('moved')

  // Once a payment has funded it there, it stays in this bill.
  repository.paymentPurchaseAllocations = [
    {
      id: 'funded',
      paymentRecordId: 'april-bob',
      purchaseId: 'after-close',
      memberId: 'bob',
      amountMinor: 500n,
      resolutionCycleId: april.id,
      resolutionMethod: 'utilities_plan',
      resolutionPlanId: null,
      recordedAt: instantFromIso('2026-04-06T00:00:00Z')
    }
  ]
  expect(
    (await service.setPurchaseBill({ purchaseId: 'after-close', intoOpenBill: false })).status
  ).toBe('not_movable')
  repository.paymentPurchaseAllocations = []

  const back = await service.setPurchaseBill({ purchaseId: 'after-close', intoOpenBill: false })
  expect(back.status === 'moved' && back.billingPeriod).toBe('2026-05')
  expect((await read()).offsets).toEqual({ alice: -500n, bob: 500n })
})

test('a payment never funds a purchase that waits for a later bill', async () => {
  const repository = new FinanceRepositoryStub()
  exposePaymentWrites(repository)
  repository.members = [
    { id: 'alice', telegramUserId: '1', displayName: 'Alice', rentShareWeight: 1, isAdmin: true },
    { id: 'bob', telegramUserId: '2', displayName: 'Bob', rentShareWeight: 1, isAdmin: false }
  ]
  repository.openCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.cycles = [repository.openCycleRecord]
  // Purchases settle through rent: no utilities plan stands between the payment and
  // the purchases, only the bill each purchase belongs to.
  repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'rent' }
  repository.rentRule = { amountMinor: 10000n, currency: 'GEL' }
  repository.utilityBills = []
  const purchase = (id: string, billingPeriod: string, recordedAt: string) => ({
    id,
    cycleId: 'cycle-2026-04',
    cyclePeriod: '2026-04',
    payerMemberId: 'alice',
    amountMinor: 3000n,
    currency: 'GEL' as const,
    description: id,
    occurredAt: instantFromIso(recordedAt),
    recordedAt: instantFromIso(recordedAt),
    billingPeriod,
    billingPeriodOverride: null,
    splitMode: 'custom_amounts' as const,
    participants: [
      { memberId: 'alice', included: true, shareAmountMinor: 1500n },
      { memberId: 'bob', included: true, shareAmountMinor: 1500n }
    ]
  })
  repository.purchases = [
    purchase('in-this-bill', '2026-04', '2026-03-20T11:00:00.000Z'),
    // Recorded after April's bill closed: it belongs to May.
    purchase('waits-for-may', '2026-05', '2026-04-10T11:00:00.000Z')
  ]

  const service = createService(repository)
  // Far more than Bob's April rent and purchase share: the extra must not reach May's
  // purchase before May's bill opens.
  await service.addPayment('bob', 'rent', '200.00', 'GEL', '2026-04')

  const allocations = repository.lastReplacedPaymentPurchaseAllocations?.allocations ?? []
  expect(allocations.map((allocation) => allocation.purchaseId)).toEqual(['in-this-bill'])
})

test('changing a purchase that waits for a later bill leaves the open plan alone', async () => {
  const repository = new FinanceRepositoryStub()
  repository.openCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.latestCycleRecord = repository.openCycleRecord
  repository.cycles = [repository.openCycleRecord]
  repository.utilityBillingPlans = [
    {
      cycleId: 'cycle-2026-04',
      version: 1,
      status: 'active',
      dueDate: '2026-04-05',
      currency: 'GEL',
      maxCategoriesPerMemberApplied: 0,
      updatedFromPlanId: null,
      reason: null,
      payload: { categories: [], purchaseIds: [], memberSummaries: [], fairShareByMember: [] }
    }
  ]
  const purchase = (id: string, billingPeriod: string) => ({
    id,
    cycleId: 'cycle-2026-04',
    cyclePeriod: '2026-04',
    payerMemberId: 'alice',
    amountMinor: 3000n,
    currency: 'GEL' as const,
    description: id,
    occurredAt: instantFromIso('2026-04-10T11:00:00.000Z'),
    recordedAt: instantFromIso('2026-04-10T11:00:00.000Z'),
    billingPeriod,
    billingPeriodOverride: null
  })
  repository.purchases = [purchase('waits-for-may', '2026-05'), purchase('in-this-bill', '2026-04')]
  const service = createService(repository)

  await service.deletePurchase('waits-for-may')
  expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['active'])

  await service.deletePurchase('in-this-bill')
  expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])
})

test('changing a purchase of an earlier unclosed bill redraws that bill and the open one', async () => {
  const repository = new FinanceRepositoryStub()
  const april = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' as const }
  repository.openCycleRecord = { id: 'cycle-2026-05', period: '2026-05', currency: 'GEL' }
  repository.latestCycleRecord = repository.openCycleRecord
  repository.cycles = [april, repository.openCycleRecord]
  const plan = (cycleId: string, version: number) => ({
    cycleId,
    version,
    status: 'active' as const,
    dueDate: '2026-04-05',
    currency: 'GEL' as const,
    maxCategoriesPerMemberApplied: 0,
    updatedFromPlanId: null,
    reason: null,
    payload: { categories: [], purchaseIds: [], memberSummaries: [], fairShareByMember: [] }
  })
  repository.utilityBillingPlans = [plan('cycle-2026-04', 1), plan('cycle-2026-05', 2)]
  repository.purchases = [
    {
      id: 'april-purchase',
      cycleId: 'cycle-2026-04',
      cyclePeriod: '2026-04',
      payerMemberId: 'alice',
      amountMinor: 3000n,
      currency: 'GEL' as const,
      description: 'april',
      occurredAt: instantFromIso('2026-03-10T11:00:00.000Z'),
      recordedAt: instantFromIso('2026-03-10T11:00:00.000Z'),
      billingPeriod: '2026-04',
      billingPeriodOverride: null
    }
  ]

  await createService(repository).deletePurchase('april-purchase')
  expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual([
    'superseded',
    'superseded'
  ])
})

test('editing a purchase pulled into the open bill redraws the open plan', async () => {
  const repository = new FinanceRepositoryStub()
  repository.members = [
    { id: 'alice', telegramUserId: '1', displayName: 'Alice', rentShareWeight: 1, isAdmin: true }
  ]
  repository.openCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.latestCycleRecord = repository.openCycleRecord
  repository.cycles = [repository.openCycleRecord]
  repository.utilityBillingPlans = [
    {
      cycleId: 'cycle-2026-04',
      version: 1,
      status: 'active',
      dueDate: '2026-04-05',
      currency: 'GEL',
      maxCategoriesPerMemberApplied: 0,
      updatedFromPlanId: null,
      reason: null,
      payload: { categories: [], purchaseIds: [], memberSummaries: [], fairShareByMember: [] }
    }
  ]
  repository.purchases = [
    {
      id: 'pulled-in',
      cycleId: 'cycle-2026-04',
      cyclePeriod: '2026-04',
      payerMemberId: 'alice',
      amountMinor: 3000n,
      currency: 'GEL' as const,
      description: 'pulled in',
      occurredAt: instantFromIso('2026-04-10T11:00:00.000Z'),
      recordedAt: instantFromIso('2026-04-10T11:00:00.000Z'),
      billingPeriod: '2026-05',
      billingPeriodOverride: '2026-04'
    }
  ]

  await createService(repository).updatePurchase('pulled-in', 'pulled in', '40.00', 'GEL')
  expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['superseded'])
})

test('with no open bill a purchase change touches no plan', async () => {
  const repository = new FinanceRepositoryStub()
  repository.openCycleRecord = null
  repository.latestCycleRecord = {
    id: 'cycle-2026-04',
    period: '2026-04',
    currency: 'GEL',
    closedAt: instantFromIso('2026-05-01T00:00:00.000Z')
  }
  repository.cycles = [repository.latestCycleRecord]
  repository.utilityBillingPlans = [
    {
      cycleId: 'cycle-2026-04',
      version: 1,
      status: 'active',
      dueDate: '2026-04-05',
      currency: 'GEL',
      maxCategoriesPerMemberApplied: 0,
      updatedFromPlanId: null,
      reason: null,
      payload: { categories: [], purchaseIds: [], memberSummaries: [], fairShareByMember: [] }
    }
  ]
  repository.purchases = [
    {
      id: 'april-purchase',
      cycleId: 'cycle-2026-04',
      cyclePeriod: '2026-04',
      payerMemberId: 'alice',
      amountMinor: 3000n,
      currency: 'GEL' as const,
      description: 'april',
      occurredAt: instantFromIso('2026-03-10T11:00:00.000Z'),
      recordedAt: instantFromIso('2026-03-10T11:00:00.000Z'),
      billingPeriod: '2026-04',
      billingPeriodOverride: null
    }
  ]

  await createService(repository).deletePurchase('april-purchase')
  expect(repository.utilityBillingPlans.map((plan) => plan.status)).toEqual(['active'])
})

test('a transfer counted now is not netted away by a purchase that waits for a later bill', async () => {
  const repository = new FinanceRepositoryStub()
  seedPurchaseMutationFixture(repository)
  repository.members = repository.members.filter((member) => member.id !== 'carol')
  const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
  repository.cycles = [april]
  repository.openCycleRecord = april
  repository.cycleByPeriodRecord = april
  repository.latestCycleRecord = april
  repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
  repository.purchases = [
    {
      id: 'waiting',
      cycleId: null,
      cyclePeriod: null,
      payerMemberId: 'alice',
      amountMinor: 1000n,
      currency: 'GEL',
      description: 'Waiting',
      occurredAt: instantFromIso('2026-04-05T10:00:00Z'),
      recordedAt: instantFromIso('2026-04-05T10:00:00Z'),
      billingPeriod: '2026-05',
      splitMode: 'equal',
      participants: []
    }
  ]
  // Bob hands Alice 5 now, ahead of the purchase reaching his bill.
  repository.repayments = [
    {
      id: '00000000-0000-4000-8000-000000000009',
      kind: 'transfer',
      fromMemberId: 'bob',
      toMemberId: 'alice',
      amountMinor: 500n,
      currency: 'GEL',
      occurredOn: '2026-04-06',
      status: 'confirmed',
      requestId: null,
      createdAt: '2026-04-06T00:00:00Z'
    }
  ]

  const dashboard = (await createService(repository).generateDashboard('2026-04'))!
  expect(
    Object.fromEntries(dashboard.members.map((m) => [m.memberId, m.purchaseOffset.amountMinor]))
  ).toEqual({ alice: 500n, bob: -500n })
  const outstanding = (id: string) =>
    dashboard.ledger
      .find((entry) => entry.id === id)
      ?.outstandingByMember?.map((item) => [item.memberId, item.amount.amountMinor])
  expect(outstanding('00000000-0000-4000-8000-000000000009')).toEqual([['alice', 500n]])
  expect(outstanding('waiting')).toEqual([['bob', 500n]])
})

describe('contributions', () => {
  function seedApril() {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
    repository.cycles = [april]
    repository.openCycleRecord = april
    repository.cycleByPeriodRecord = april
    repository.latestCycleRecord = april
    repository.rentRule = { amountMinor: 0n, currency: 'GEL' }
    repository.purchases = []
    repository.utilityBills = [
      {
        id: 'gas',
        billName: 'Gas',
        amountMinor: 30000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T12:00:00.000Z')
      }
    ]
    return repository
  }
  const id = '00000000-0000-4000-8000-0000000000c1'
  const offsets = (dashboard: FinanceDashboard) =>
    Object.fromEntries(dashboard.members.map((m) => [m.memberId, m.purchaseOffset.amountMinor]))
  const planAmounts = (dashboard: FinanceDashboard) =>
    Object.fromEntries(
      dashboard.utilityBillingPlan!.memberSummaries.map((summary) => [
        summary.memberId,
        summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor
      ])
    )

  test('raises the contributor’s bill and lowers the others’ by an even split', async () => {
    const repository = seedApril()
    const service = createService(repository)
    expect(planAmounts((await service.generateDashboard('2026-04'))!)).toEqual({
      alice: 10000n,
      bob: 10000n,
      carol: 10000n
    })

    const list = await service.contributions.execute('bob', {
      action: 'add',
      id,
      amountMajor: '30.01',
      period: '2026-04',
      note: ' газ '
    })
    expect(list.periods).toEqual(['2026-04'])
    expect(list.contributions).toMatchObject([
      {
        memberId: 'bob',
        amountMinor: 3001n,
        note: 'газ',
        canDelete: true,
        shares: [
          { memberId: 'alice', amountMinor: 1501n },
          { memberId: 'carol', amountMinor: 1500n }
        ]
      }
    ])

    const dashboard = (await service.generateDashboard('2026-04'))!
    expect(offsets(dashboard)).toEqual({ alice: -1501n, bob: 3001n, carol: -1500n })
    // Whole lari: Alice and Bob are a tetri off their exact 84.99 and 130.01.
    expect(planAmounts(dashboard)).toEqual({ alice: 8500n, bob: 13000n, carol: 8500n })
    expect(
      Object.fromEntries(dashboard.members.map((m) => [m.memberId, m.remaining.amountMinor]))
    ).toEqual({ alice: 8500n, bob: 13000n, carol: 8500n })
    expect(findBalanceInconsistencies(dashboard)).toEqual([])
    const bob = buildBalanceStatement(dashboard).members.find((m) => m.memberId === 'bob')!
    expect(bob.months.at(-1)!.items).toEqual([
      {
        kind: 'contribution',
        sourceId: id,
        title: 'газ',
        amountMinor: 3001n,
        purchaseAmountMinor: 3001n,
        payerMemberId: 'bob',
        payerDisplayName: 'Bob',
        occurredAt: '2026-03-20T00:00:00Z'
      }
    ])
    expect(bob.months.at(-1)!.contributionsMinor).toBe(3001n)
  })

  test('checks a contribution against every one saved, even before the plan is redrawn', async () => {
    const repository = seedApril()
    const service = createService(repository)
    await service.generateDashboard('2026-04')
    // A payment locks the plan: it is redrawn only when told to.
    await service.recordUtilityVendorPayment({
      utilityBillId: 'gas',
      payerMemberId: 'alice',
      actorMemberId: 'alice',
      amountArg: '100.00',
      periodArg: '2026-04',
      requestId: '00000000-0000-4000-8000-0000000000e0'
    })
    // Saved a moment ago by another request, which has not redrawn the plan yet.
    repository.contributions.push({
      id: '00000000-0000-4000-8000-0000000000e1',
      memberId: 'bob',
      amountMinor: 12000n,
      currency: 'GEL',
      period: '2026-04',
      note: null,
      shares: [
        { memberId: 'alice', amountMinor: 6000n },
        { memberId: 'carol', amountMinor: 6000n }
      ],
      vendorPaymentFactId: null,
      createdAt: '2026-03-20T00:00:00Z'
    })

    await expect(
      service.contributions.execute('bob', {
        action: 'add',
        id: '00000000-0000-4000-8000-0000000000e2',
        amountMajor: '120.00',
        period: '2026-04',
        note: null
      })
    ).rejects.toThrow('That is more than the others pay in this bill')
    expect(repository.contributions).toHaveLength(1)
  })

  test('an admin recording a payment sees what the member paid the provider themselves', async () => {
    const repository = seedApril()
    const service = createService(repository)
    await service.generateDashboard('2026-04')
    await service.recordUtilityVendorPayment({
      utilityBillId: 'gas',
      payerMemberId: 'bob',
      actorMemberId: 'bob',
      amountArg: '100.00',
      periodArg: '2026-04',
      requestId: '00000000-0000-4000-8000-0000000000f0'
    })

    await expect(
      service.addPayment('bob', 'utilities', '100.00', 'GEL', '2026-04')
    ).rejects.toThrow('Payment period is already settled')
    expect(repository.addedPaymentRecords).toEqual([])
  })

  describe('paying a bill beyond one’s share', () => {
    const requestId = '00000000-0000-4000-8000-0000000000d1'
    const pay = (
      service: ReturnType<typeof createService>,
      input: Partial<Parameters<FinanceCommandService['recordUtilityVendorPayment']>[0]> = {}
    ) =>
      service.recordUtilityVendorPayment({
        utilityBillId: 'gas',
        payerMemberId: 'bob',
        actorMemberId: 'bob',
        amountArg: '150.00',
        periodArg: '2026-04',
        requestId,
        ...input
      })
    const owed = (dashboard: FinanceDashboard, memberId: string) =>
      dashboard.paymentPeriods
        ?.find((entry) => entry.period === '2026-04')
        ?.kinds.find((kind) => kind.kind === 'utilities')
        ?.unresolvedMembers.find((member) => member.memberId === memberId)?.remaining.amountMinor ??
      0n

    test('the part beyond one’s share becomes a gift, saved with the payment', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')

      await expect(pay(service)).rejects.toMatchObject({ code: 'choose_beyond' })
      await expect(
        pay(service, { beyondShare: 'gift', expectedBeyondMinor: 4000n })
      ).rejects.toMatchObject({ code: 'plan_changed' })
      expect(repository.utilityVendorPaymentFacts).toEqual([])

      const result = await pay(service, { beyondShare: 'gift', expectedBeyondMinor: 5000n })
      expect(result).toMatchObject({ beyondMinor: 5000n, giftMinor: 5000n })
      const fact = repository.utilityVendorPaymentFacts.at(-1)!
      expect(fact).toMatchObject({
        utilityBillId: 'gas',
        payerMemberId: 'bob',
        amountMinor: 15000n
      })
      expect(repository.contributions).toMatchObject([
        {
          id: requestId,
          memberId: 'bob',
          amountMinor: 5000n,
          note: 'Gas',
          vendorPaymentFactId: fact.id,
          shares: [
            { memberId: 'alice', amountMinor: 2500n },
            { memberId: 'carol', amountMinor: 2500n }
          ]
        }
      ])

      const dashboard = (await service.generateDashboard('2026-04'))!
      expect(planAmounts(dashboard)).toEqual({ alice: 7500n, bob: 15000n, carol: 7500n })
      expect(owed(dashboard, 'bob')).toBe(0n)
      expect(
        dashboard
          .utilityBillingPlan!.categories.filter((category) => category.utilityBillId === 'gas')
          .reduce((sum, category) => sum + category.remainingAmount.amountMinor, 0n)
      ).toBe(15000n)
      expect(findBalanceInconsistencies(dashboard)).toEqual([])

      // A retry finds it saved, even though the figures moved since.
      expect(await pay(service, { beyondShare: 'gift', expectedBeyondMinor: 5000n })).toMatchObject(
        { giftMinor: 5000n }
      )
      expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
      expect(repository.contributions).toHaveLength(1)

      // Taking the payment back takes the gift with it.
      expect(await service.deleteUtilityVendorPaymentFact(fact.id)).toBe(true)
      expect(repository.contributions).toEqual([])
      expect(planAmounts((await service.generateDashboard('2026-04'))!)).toEqual({
        alice: 10000n,
        bob: 10000n,
        carol: 10000n
      })
    })

    test('or stays owed back: no gift, the others keep their amounts', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')

      const result = await pay(service, { beyondShare: 'refund', expectedBeyondMinor: 5000n })
      expect(result).toMatchObject({ beyondMinor: 5000n, giftMinor: 0n })
      expect(repository.contributions).toEqual([])
      const dashboard = (await service.generateDashboard('2026-04'))!
      expect(owed(dashboard, 'bob')).toBe(0n)
      expect(findBalanceInconsistencies(dashboard)).toEqual([])
    })

    test('a gift that pays the bill off settles the plan', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')

      const result = await pay(service, {
        amountArg: '300.00',
        beyondShare: 'gift',
        expectedBeyondMinor: 20000n
      })
      expect(result).toMatchObject({ giftMinor: 20000n, settledJustNow: true })
      expect(result?.plan?.status).toBe('settled')
      const dashboard = (await service.generateDashboard('2026-04'))!
      expect(planAmounts(dashboard)).toEqual({ alice: 0n, bob: 30000n, carol: 0n })
      expect(findBalanceInconsistencies(dashboard)).toEqual([])
    })

    test('a closed month takes no more bill payments', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      repository.cycles = repository.cycles.map((cycle) => ({
        ...cycle,
        closedAt: instantFromIso('2026-05-01T00:00:00Z')
      }))

      await expect(pay(service, { amountArg: '100.00' })).rejects.toMatchObject({
        code: 'closed'
      })
      expect(repository.utilityVendorPaymentFacts).toEqual([])
    })

    test('only who paid takes a payment back; an admin may too', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      await pay(service, { beyondShare: 'gift', expectedBeyondMinor: 5000n })
      const factId = repository.utilityVendorPaymentFacts.at(-1)!.id

      await expect(
        service.deleteUtilityVendorPaymentFact(factId, { memberId: 'carol', isAdmin: false })
      ).rejects.toMatchObject({ code: 'forbidden' })
      expect(
        await service.deleteUtilityVendorPaymentFact(factId, { memberId: 'bob', isAdmin: false })
      ).toBe(true)
      expect(repository.contributions).toEqual([])
    })

    test('taking a payment back redraws the plan even when another payment stays', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      await pay(service, {
        payerMemberId: 'alice',
        actorMemberId: 'alice',
        amountArg: '30.00',
        requestId: '00000000-0000-4000-8000-0000000000a1',
        expectedBeyondMinor: 0n
      })
      const before = (await service.generateDashboard('2026-04'))!
      const bobOwed = owed(before, 'bob')
      await pay(service, { beyondShare: 'gift', expectedBeyondMinor: 15000n - bobOwed })
      expect(repository.contributions).toHaveLength(1)
      const bobFact = repository.utilityVendorPaymentFacts.at(-1)!

      expect(
        await service.deleteUtilityVendorPaymentFact(bobFact.id, {
          memberId: 'bob',
          isAdmin: false
        })
      ).toBe(true)
      expect(repository.contributions).toEqual([])
      const after = (await service.generateDashboard('2026-04'))!
      expect([owed(after, 'alice'), owed(after, 'bob'), owed(after, 'carol')]).toEqual([
        7000n,
        10000n,
        10000n
      ])
      expect(findBalanceInconsistencies(after)).toEqual([])
    })

    test('a request id reused for another payment is refused', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      await pay(service, { beyondShare: 'refund', expectedBeyondMinor: 5000n })

      await expect(
        pay(service, { amountArg: '250.00', beyondShare: 'refund', expectedBeyondMinor: 15000n })
      ).rejects.toMatchObject({ code: 'invalid' })
      expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    })

    test('a payment saved meanwhile refuses the write as a changed plan', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      const add = repository.addUtilityVendorPaymentFactIfNew.bind(repository)
      let raced = false
      repository.addUtilityVendorPaymentFactIfNew = async (input) => {
        if (!raced) {
          raced = true
          const { expected: _expected, contribution: _contribution, ...plain } = input
          await add({ ...plain, idempotencyKey: 'other' })
        }
        return add(input)
      }

      await expect(
        pay(service, { amountArg: '80.00', expectedBeyondMinor: 0n })
      ).rejects.toMatchObject({ code: 'plan_changed' })
      expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    })

    test('a gift made with a payment goes only with that payment', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      await pay(service, { beyondShare: 'gift', expectedBeyondMinor: 5000n })

      await expect(
        service.contributions.execute('bob', { action: 'delete', id: requestId })
      ).rejects.toThrow('Take back the bill payment')
      const list = await service.contributions.execute('bob', { action: 'list' })
      expect(list.contributions[0]).toMatchObject({ canDelete: false })
    })

    test('a payment record and a provider payment outside it are both money paid', async () => {
      const repository = seedApril()
      exposePaymentWrites(repository)
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      await service.addPayment('bob', 'utilities', '40.00', 'GEL', '2026-04')
      expect(owed((await service.generateDashboard('2026-04'))!, 'bob')).toBe(6000n)

      await pay(service, { amountArg: '60.00', expectedBeyondMinor: 0n })
      const dashboard = (await service.generateDashboard('2026-04'))!
      expect(owed(dashboard, 'bob')).toBe(0n)
      expect(findBalanceInconsistencies(dashboard)).toEqual([])
    })

    test('a contribution checked before a payment saved meanwhile is refused', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      const add = repository.addContribution.bind(repository)
      repository.addContribution = async (input, expected) => {
        await pay(service, { amountArg: '10.00', expectedBeyondMinor: 0n })
        return add(input, expected)
      }

      await expect(
        service.contributions.execute('bob', {
          action: 'add',
          id: '00000000-0000-4000-8000-0000000000c1',
          amountMajor: '20.00',
          period: '2026-04',
          note: null
        })
      ).rejects.toThrow('changed meanwhile')
      expect(repository.contributions).toEqual([])
    })

    test('a closed month keeps its payments, even for an admin', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')
      await pay(service, { beyondShare: 'refund', expectedBeyondMinor: 5000n })
      const factId = repository.utilityVendorPaymentFacts.at(-1)!.id
      repository.cycles = repository.cycles.map((cycle) =>
        cycle.period === '2026-04'
          ? { ...cycle, closedAt: instantFromIso('2026-05-01T00:00:00Z') }
          : cycle
      )

      await expect(
        service.deleteUtilityVendorPaymentFact(factId, { memberId: 'alice', isAdmin: true })
      ).rejects.toMatchObject({ code: 'closed' })
      expect(repository.utilityVendorPaymentFacts).toHaveLength(1)
    })

    test('paying no more than one owes needs no answer', async () => {
      const repository = seedApril()
      const service = createService(repository)
      await service.generateDashboard('2026-04')

      expect(await pay(service, { amountArg: '60.00', expectedBeyondMinor: 0n })).toMatchObject({
        beyondMinor: 0n,
        giftMinor: 0n
      })
      expect(owed((await service.generateDashboard('2026-04'))!, 'bob')).toBe(4000n)
    })
  })

  test('redraws a plan already paid against, and only its maker takes it back', async () => {
    const repository = seedApril()
    repository.utilityBills = [
      ...repository.utilityBills,
      {
        id: 'power',
        billName: 'Power',
        amountMinor: 30000n,
        currency: 'GEL',
        createdByMemberId: 'alice',
        createdAt: instantFromIso('2026-04-01T12:01:00.000Z')
      }
    ]
    const service = createService(repository)
    const before = planAmounts((await service.generateDashboard('2026-04'))!)
    const firstBill = (await service.generateDashboard('2026-04'))!.utilityBillingPlan!
      .categories[0]!
    await service.recordUtilityVendorPayment({
      utilityBillId: firstBill.utilityBillId,
      payerMemberId: firstBill.assignedMemberId!,
      actorMemberId: firstBill.assignedMemberId!,
      periodArg: '2026-04'
    })
    const paid = (await service.generateDashboard('2026-04'))!.utilityBillingPlan!.version

    await service.contributions.execute('bob', {
      action: 'add',
      id,
      amountMajor: '30',
      period: '2026-04',
      note: null
    })
    const after = (await service.generateDashboard('2026-04'))!
    expect(after.utilityBillingPlan!.version).toBeGreaterThan(paid)
    expect(planAmounts(after)).toEqual({
      alice: before.alice! - 1500n,
      bob: before.bob! + 3000n,
      carol: before.carol! - 1500n
    })
    expect(findBalanceInconsistencies(after)).toEqual([])

    await expect(service.contributions.execute('alice', { action: 'delete', id })).rejects.toThrow(
      'Only the member who made it can take it back'
    )
    const list = await service.contributions.execute('bob', { action: 'delete', id })
    expect(list.contributions).toEqual([])
    expect(planAmounts((await service.generateDashboard('2026-04'))!)).toEqual(before)
  })

  test('a retry returns the saved contribution as it was, even after the household changed', async () => {
    const repository = seedApril()
    const service = createService(repository)
    const add = () =>
      service.contributions.execute('bob', {
        action: 'add',
        id,
        amountMajor: '30',
        period: '2026-04',
        note: 'газ'
      })
    await add()
    repository.members = repository.members.filter((member) => member.id !== 'carol')
    const retried = await add()
    expect(retried.contributions).toHaveLength(1)
    expect(retried.contributions[0]!.shares).toEqual([
      { memberId: 'alice', amountMinor: 1500n },
      { memberId: 'carol', amountMinor: 1500n }
    ])
    await expect(
      service.contributions.execute('bob', {
        action: 'add',
        id,
        amountMajor: '31',
        period: '2026-04',
        note: 'газ'
      })
    ).rejects.toThrow('Contribution identifier already used')
  })

  test('refuses another bill, amounts that are not positive or more than the others pay', async () => {
    const service = createService(seedApril())
    const add = (period: string, amountMajor: string) =>
      service.contributions.execute('bob', { action: 'add', id, amountMajor, period, note: null })
    await expect(add('2026-03', '10')).rejects.toThrow('Choose the open bill')
    await expect(add('2026-05', '10')).rejects.toThrow('Choose the open bill')
    await expect(add('2026-04', '0')).rejects.toThrow('Amount must be positive')
    // Each of the two others pays 100; a 200.02 contribution would take them below zero.
    await expect(add('2026-04', '200.02')).rejects.toThrow(
      'That is more than the others pay in this bill'
    )
    expect((await add('2026-04', '200')).contributions).toHaveLength(1)
  })

  test('refuses when purchases do not adjust utilities', async () => {
    const repository = seedApril()
    repository.billingSettingsOverride = { paymentBalanceAdjustmentPolicy: 'separate' }
    const service = createService(repository)
    const list = await service.contributions.execute('bob', { action: 'list' })
    expect(list.periods).toEqual([])
    await expect(
      service.contributions.execute('bob', {
        action: 'add',
        id,
        amountMajor: '10',
        period: '2026-04',
        note: null
      })
    ).rejects.toThrow('Contributions need purchases to adjust utilities')
  })
})

describe('rent paid before the rate is fixed', () => {
  test('a full early payment stays paid; a partial one owes the rest at the fixed rate', async () => {
    const repository = new FinanceRepositoryStub()
    seedPurchaseMutationFixture(repository)
    const april: FinanceCycleRecord = { id: 'cycle-2026-04', period: '2026-04', currency: 'GEL' }
    repository.cycles = [april]
    repository.openCycleRecord = april
    repository.cycleByPeriodRecord = april
    repository.latestCycleRecord = april
    repository.purchases = []
    repository.utilityBills = []
    // 300 USD of rent; fixed on the 15th at 2.75, so 275 GEL each.
    repository.rentRule = { amountMinor: 30000n, currency: 'USD' }
    await repository.saveCycleExchangeRate({
      cycleId: april.id,
      sourceCurrency: 'USD',
      targetCurrency: 'GEL',
      rateMicros: 2_750_000n,
      effectiveDate: '2026-04-15',
      source: 'nbg'
    } as FinanceCycleExchangeRateRecord)
    const early = (memberId: string, amountMinor: bigint, shownMinor: string) => ({
      id: `rent-${memberId}`,
      cycleId: april.id,
      memberId,
      kind: 'rent' as const,
      amountMinor,
      currency: 'GEL' as const,
      // Before the rate was fixed the bot showed 270 GEL.
      recordedAt: instantFromIso('2026-04-06T18:00:00.000Z'),
      purchaseFundingContext: {
        policy: 'utilities',
        currency: 'GEL',
        rateMicros: '1000000',
        baseMinor: shownMinor,
        targetMinor: null,
        planId: null,
        debts: []
      } as never
    })
    repository.paymentRecords = [early('alice', 27000n, '27000'), early('bob', 20000n, '27000')]

    const dashboard = (await createService(repository).generateDashboard('2026-04'))!
    const rent = (memberId: string) => {
      const member = dashboard.members.find((m) => m.memberId === memberId)!
      return [member.rentShare.amountMinor, member.remaining.amountMinor]
    }
    expect(rent('alice')).toEqual([27000n, 0n])
    expect(rent('bob')).toEqual([27500n, 7500n])
    expect(rent('carol')).toEqual([27500n, 27500n])
    expect(dashboard.totalDue.amountMinor).toBe(82000n)
    const unresolved = dashboard.paymentPeriods
      ?.find((entry) => entry.period === '2026-04')
      ?.kinds.find((kind) => kind.kind === 'rent')
      ?.unresolvedMembers.map((member) => [member.memberId, member.remaining.amountMinor])
    expect(unresolved).toEqual([
      ['bob', 7500n],
      ['carol', 27500n]
    ])

    // Paying more than the fixed share stays an overpayment.
    repository.paymentRecords = [early('alice', 30000n, '27000'), early('bob', 20000n, '27000')]
    const overpaid = (await createService(repository).generateDashboard('2026-04'))!
    expect(overpaid.members.find((m) => m.memberId === 'alice')!.remaining.amountMinor).toBe(-2500n)

    // Rent set in lari moves only when someone changes it: no rate, nothing covered.
    repository.rentRule = { amountMinor: 82500n, currency: 'GEL' }
    const lari = (await createService(repository).generateDashboard('2026-04'))!
    expect(lari.members.find((m) => m.memberId === 'bob')!.rentShare.amountMinor).toBe(27500n)
    repository.rentRule = { amountMinor: 30000n, currency: 'USD' }
    repository.paymentRecords = [early('alice', 27000n, '27000'), early('bob', 20000n, '27000')]

    // Whole-lari rounding can leave a full payment up to a lari short; still paid.
    repository.paymentRecords = [early('alice', 26950n, '27000'), early('bob', 26899n, '27000')]
    const rounded = (await createService(repository).generateDashboard('2026-04'))!
    expect(rounded.members.find((m) => m.memberId === 'alice')!.remaining.amountMinor).toBe(0n)
    expect(rounded.members.find((m) => m.memberId === 'bob')!.remaining.amountMinor).toBe(601n)
    repository.paymentRecords = [early('alice', 27000n, '27000'), early('bob', 20000n, '27000')]

    // Taking the early payment back reopens the rent at the fixed rate.
    repository.paymentRecords = repository.paymentRecords.filter((p) => p.memberId !== 'alice')
    const reopened = (await createService(repository).generateDashboard('2026-04'))!
    expect(reopened.members.find((m) => m.memberId === 'alice')!.remaining.amountMinor).toBe(27500n)
  })
})

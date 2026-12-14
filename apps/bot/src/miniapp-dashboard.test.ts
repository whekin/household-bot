import { describe, expect, test } from 'bun:test'

import {
  type AdHocNotificationService,
  type FinanceCommandService,
  createFinanceCommandService,
  createHouseholdOnboardingService
} from '@household/application'
import { Money, instantFromIso } from '@household/domain'
import type {
  ExchangeRateProvider,
  FinanceRepository,
  HouseholdConfigurationRepository,
  HouseholdTopicBindingRecord
} from '@household/ports'

import { purchaseReviewsOff } from './purchase-review-test-desk'
import { createMiniAppDashboardHandler, loadMiniAppDashboardPayload } from './miniapp-dashboard'
import { buildMiniAppInitData } from './telegram-miniapp-test-helpers'

function repository(
  member: Awaited<ReturnType<FinanceRepository['getMemberByTelegramUserId']>>
): FinanceRepository {
  let cycle: Awaited<ReturnType<FinanceRepository['getOpenCycle']>> extends infer T
    ? Exclude<T, null>
    : never = {
    id: 'cycle-1',
    period: '2026-03',
    currency: 'GEL' as const
  }
  let latestUtilityPlan: Awaited<ReturnType<FinanceRepository['getActiveUtilityBillingPlan']>> =
    null

  return {
    listRepayments: async () => [],
    listContributions: async () => [],
    addContribution: async () => {
      throw new Error('not used')
    },
    deleteContribution: async () => false,
    getChipIn: async () => null,
    listChipInPurchaseIds: async () => [],
    startChipIn: async () => false,
    setChipInAsk: async () => {},
    setChipInChoice: async () => {},
    deleteChipIn: async () => false,
    addRepayment: async (input) => ({ ...input, createdAt: '2026-09-15T00:00:00Z' }),
    transitionRepayment: async () => false,
    getMemberByTelegramUserId: async () => member,
    listMembers: async () => [
      member ?? {
        id: 'member-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        rentShareWeight: 1,
        isAdmin: true
      }
    ],
    listCycles: async () => [cycle],
    getOpenCycle: async () => cycle,
    getCycleByPeriod: async (period) => (period === cycle.period ? cycle : null),
    getLatestCycle: async () => cycle,
    openCycle: async (period, currency) => {
      cycle = {
        id: 'opened-cycle',
        period,
        currency
      }
    },
    closeCycle: async () => {},
    saveRentRule: async () => {},
    getCycleExchangeRate: async () => null,
    saveCycleExchangeRate: async (input) => input,
    getLatestExchangeRate: async () => null,
    addUtilityBill: async () => {},
    updateParsedPurchase: async () => null,
    setPurchaseBillingPeriodOverride: async () => false,
    addParsedPurchase: async (input) => ({
      id: 'purchase-new',
      cycleId: input.cycleId,
      cyclePeriod: null,
      createdByMemberId: input.createdByMemberId,
      payerMemberId: input.payerMemberId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      description: input.description,
      occurredAt: input.occurredAt,
      recordedAt: input.occurredAt,
      billingPeriod: null,
      billingPeriodOverride: null,
      coreVersion: 1,
      splitMode: input.splitMode ?? 'equal',
      participants:
        input.participants?.map((p) => ({
          memberId: p.memberId,
          included: p.included ?? true,
          shareAmountMinor: p.shareAmountMinor ?? null
        })) ?? []
    }),
    deleteParsedPurchase: async () => false,
    getParsedPurchase: async () => null,
    ensureEqualPurchaseParticipants: async () => null,
    setSavedPurchaseParticipation: async () => ({ status: 'not_found' }),
    getPurchaseTopicMessage: async () => null,
    upsertPurchaseTopicMessage: async (input) => ({
      purchaseMessageId: input.purchaseMessageId,
      householdId: 'household-1',
      telegramChatId: input.telegramChatId,
      telegramThreadId: input.telegramThreadId,
      telegramMessageId: input.telegramMessageId,
      status: input.status,
      lastError: input.lastError ?? null
    }),
    updateUtilityBill: async () => null,
    deleteUtilityBill: async () => false,
    addPaymentRecord: async (input) => ({
      id: 'payment-new',
      cycleId: input.cycleId,
      cyclePeriod: null,
      memberId: input.memberId,
      kind: input.kind,
      amountMinor: input.amountMinor,
      currency: input.currency,
      recordedAt: input.recordedAt
    }),
    addPaymentRecordIfNew: async (input) => ({
      id: 'payment-new',
      cycleId: input.cycleId,
      cyclePeriod: null,
      memberId: input.memberId,
      kind: input.kind,
      amountMinor: input.amountMinor,
      currency: input.currency,
      recordedAt: input.recordedAt
    }),
    updatePaymentRecord: async () => null,
    getPaymentRecordByConfirmationSource: async () => null,
    clearPaymentReconciliationPending: async () => {},
    getPaymentPricingRevision: async () => 'test-pricing',
    listPendingPaymentReconciliations: async () => [],
    setPaymentFundingContextIfMissing: async () => {},
    getPaymentRecord: async () => null,
    replacePaymentPurchaseAllocations: async () => {},
    deletePaymentRecord: async () => false,
    getRentRuleForPeriod: async () => ({
      amountMinor: 70000n,
      currency: 'USD'
    }),
    getRentRuleStartingAtPeriod: async () => ({
      amountMinor: 70000n,
      currency: 'USD'
    }),
    listRentRuleRanges: async () => [
      {
        amountMinor: 70000n,
        currency: 'USD',
        effectiveFromPeriod: '0000-00',
        effectiveToPeriod: null
      }
    ],
    getUtilityTotalForCycle: async () => 12000n,
    listUtilityBillsForCycle: async () => [
      {
        id: 'utility-1',
        billName: 'Electricity',
        amountMinor: 12000n,
        currency: 'GEL',
        createdByMemberId: member?.id ?? 'member-1',
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }
    ],
    listUtilityBillsForCycles: async (cycleIds) =>
      cycleIds.map((cycleId) => ({
        cycleId,
        bills: [
          {
            id: 'utility-1',
            billName: 'Electricity',
            amountMinor: 12000n,
            currency: 'GEL' as const,
            createdByMemberId: member?.id ?? 'member-1',
            createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
          }
        ]
      })),
    listPaymentRecordsForCycle: async () => [
      {
        id: 'payment-1',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        memberId: member?.id ?? 'member-1',
        kind: 'rent',
        amountMinor: 50000n,
        currency: 'GEL',
        recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
      }
    ],
    listPaymentRecordsForCycles: async (cycleIds) =>
      cycleIds.includes(cycle.id)
        ? [
            {
              id: 'payment-1',
              cycleId: cycle.id,
              cyclePeriod: cycle.period,
              memberId: member?.id ?? 'member-1',
              kind: 'rent' as const,
              amountMinor: 50000n,
              currency: 'GEL' as const,
              recordedAt: instantFromIso('2026-03-18T12:00:00.000Z')
            }
          ]
        : [],
    listParsedPurchasesForRange: async () => [
      {
        id: 'purchase-1',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        createdByMemberId: member?.id ?? 'member-1',
        payerMemberId: member?.id ?? 'member-1',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Soap',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        recordedAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        billingPeriod: cycle.period,
        billingPeriodOverride: null,
        coreVersion: 1
      }
    ],
    listParsedPurchases: async () => [
      {
        id: 'purchase-1',
        cycleId: cycle.id,
        cyclePeriod: cycle.period,
        createdByMemberId: member?.id ?? 'member-1',
        payerMemberId: member?.id ?? 'member-1',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Soap',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        recordedAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        billingPeriod: cycle.period,
        billingPeriodOverride: null,
        coreVersion: 1
      }
    ],
    listPaymentPurchaseAllocations: async () => [],
    createManualPurchaseAllocations: async () => {},
    getActiveUtilityBillingPlan: async () => latestUtilityPlan,
    listUtilityBillingPlansForCycle: async () => (latestUtilityPlan ? [latestUtilityPlan] : []),
    listUtilityBillingPlansForCycles: async () => (latestUtilityPlan ? [latestUtilityPlan] : []),
    saveUtilityBillingPlan: async (input) => {
      latestUtilityPlan = {
        id: 'utility-plan-1',
        householdId: 'household-1',
        cycleId: input.cycleId,
        version: input.version,
        status: input.status,
        dueDate: input.dueDate,
        currency: input.currency,
        maxCategoriesPerMemberApplied: input.maxCategoriesPerMemberApplied,
        updatedFromPlanId: input.updatedFromPlanId,
        reason: input.reason,
        payload: input.payload,
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }

      return latestUtilityPlan
    },
    replaceCurrentUtilityBillingPlan: async (input) => {
      latestUtilityPlan = {
        id: latestUtilityPlan?.id ?? 'utility-plan-1',
        householdId: 'household-1',
        cycleId: input.cycleId,
        version: (latestUtilityPlan?.version ?? 0) + 1,
        status: input.status,
        dueDate: input.dueDate,
        currency: input.currency,
        maxCategoriesPerMemberApplied: input.maxCategoriesPerMemberApplied,
        updatedFromPlanId: input.previousPlanId,
        reason: input.reason,
        payload: input.payload,
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }

      return latestUtilityPlan
    },
    markUtilityBillingPlanAnnounced: async () => true,
    updateUtilityBillingPlanStatus: async (planId, status) => {
      if (!latestUtilityPlan || latestUtilityPlan.id !== planId) {
        return null
      }

      latestUtilityPlan = {
        ...latestUtilityPlan,
        status
      }

      return latestUtilityPlan
    },
    listUtilityVendorPaymentFactsForCycle: async () => [],
    listUtilityVendorPaymentFactsForCycles: async () => [],
    getUtilityVendorPaymentFact: async () => null,
    deleteUtilityVendorPaymentFact: async () => true,
    attachUtilityVendorPaymentFactsToPayment: async () => {},
    closeCyclesBeforePeriod: async () => [],
    addUtilityVendorPaymentFact: async (input) => ({
      id: 'utility-vendor-payment-1',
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
      createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
    }),
    addUtilityVendorPaymentFactIfNew: async (input) => ({
      id: 'utility-vendor-payment-1',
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
      createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
    }),
    listUtilityReimbursementFactsForCycle: async () => [],
    addUtilityReimbursementFact: async (input) => ({
      id: 'utility-reimbursement-1',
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
      createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
    }),
    getSettlementSnapshotLines: async () => [],
    getSettlementSnapshot: async () => null,
    listSettlementSnapshotsForCycles: async () => [],
    savePaymentConfirmation: async () =>
      ({
        status: 'needs_review',
        reviewReason: 'settlement_not_ready'
      }) as const,
    replaceSettlementSnapshot: async () => {}
  }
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

    return {
      baseCurrency: input.baseCurrency,
      quoteCurrency: input.quoteCurrency,
      rateMicros: 2_700_000n,
      effectiveDate: input.effectiveDate,
      source: 'nbg'
    }
  }
}

function onboardingRepository(): HouseholdConfigurationRepository {
  const household = {
    householdId: 'household-1',
    householdName: 'Kojori House',
    telegramChatId: '-100123',
    telegramChatType: 'supergroup',
    title: 'Kojori House',
    defaultLocale: 'ru' as const
  }

  return {
    registerTelegramHouseholdChat: async () => ({
      status: 'existing',
      household
    }),
    getTelegramHouseholdChat: async () => household,
    getHouseholdChatByHouseholdId: async () => household,
    bindHouseholdTopic: async (input) =>
      ({
        householdId: input.householdId,
        role: input.role,
        telegramThreadId: input.telegramThreadId,
        topicName: input.topicName?.trim() || null
      }) satisfies HouseholdTopicBindingRecord,
    getHouseholdTopicBinding: async () => null,
    findHouseholdTopicByTelegramContext: async () => null,
    listPendingTopicRenames: async () => [],
    settleTopicRename: async () => {},
    listHouseholdTopicBindings: async () => [],
    clearHouseholdTopicBindings: async () => {},
    listHouseholdTargets: async () => [],
    upsertHouseholdJoinToken: async (input) => ({
      householdId: household.householdId,
      householdName: household.householdName,
      token: input.token,
      createdByTelegramUserId: input.createdByTelegramUserId ?? null
    }),
    getHouseholdJoinToken: async () => null,
    getHouseholdByJoinToken: async () => null,
    upsertPendingHouseholdMember: async (input) => ({
      householdId: household.householdId,
      householdName: household.householdName,
      telegramUserId: input.telegramUserId,
      displayName: input.displayName,
      username: input.username?.trim() || null,
      languageCode: input.languageCode?.trim() || null,
      householdDefaultLocale: household.defaultLocale
    }),
    getPendingHouseholdMember: async () => null,
    findPendingHouseholdMemberByTelegramUserId: async () => null,
    ensureHouseholdMember: async (input) => ({
      id: `member-${input.telegramUserId}`,
      householdId: household.householdId,
      telegramUserId: input.telegramUserId,
      displayName: input.displayName,
      status: input.status ?? 'active',
      preferredLocale: input.preferredLocale ?? null,
      householdDefaultLocale: household.defaultLocale,
      rentShareWeight: 1,
      isAdmin: input.isAdmin === true
    }),
    getHouseholdMember: async () => null,
    listHouseholdMembers: async () => [
      {
        id: 'member-1',
        householdId: household.householdId,
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: household.defaultLocale,
        rentShareWeight: 1,
        isAdmin: true
      }
    ],
    listHouseholdMembersByTelegramUserId: async () => [],
    listPendingHouseholdMembers: async () => [],
    approvePendingHouseholdMember: async () => null,
    rejectPendingHouseholdMember: async () => false,
    updateHouseholdDefaultLocale: async (_householdId, locale) => ({
      ...household,
      defaultLocale: locale
    }),
    updateMemberPreferredLocale: async () => null,
    updateHouseholdMemberDisplayName: async () => null,
    getHouseholdBillingSettings: async (householdId) => ({
      householdId,
      settlementCurrency: 'GEL',
      rentAmountMinor: null,
      rentCurrency: 'USD',
      rentDueDay: 20,
      rentWarningDay: 17,
      utilitiesDueDay: 4,
      utilitiesReminderDay: 3,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi',
      rentPaymentDestinations: null
    }),
    updateHouseholdBillingSettings: async (input) => ({
      householdId: input.householdId,
      settlementCurrency: input.settlementCurrency ?? 'GEL',
      rentAmountMinor: input.rentAmountMinor ?? null,
      rentCurrency: input.rentCurrency ?? 'USD',
      rentDueDay: input.rentDueDay ?? 20,
      rentWarningDay: input.rentWarningDay ?? 17,
      utilitiesDueDay: input.utilitiesDueDay ?? 4,
      utilitiesReminderDay: input.utilitiesReminderDay ?? 3,
      preferredUtilityPayerMemberId: input.preferredUtilityPayerMemberId ?? null,
      timezone: input.timezone ?? 'Asia/Tbilisi',
      rentPaymentDestinations: input.rentPaymentDestinations ?? null
    }),
    listHouseholdUtilityCategories: async () => [],
    upsertHouseholdUtilityCategory: async (input) => ({
      id: input.slug ?? 'utility-category-1',
      householdId: input.householdId,
      slug: input.slug ?? 'custom',
      name: input.name,
      sortOrder: input.sortOrder,
      isActive: input.isActive
    }),
    promoteHouseholdAdmin: async () => null,
    demoteHouseholdAdmin: async () => null,
    updateHouseholdMemberRentShareWeight: async () => null,
    updateHouseholdMemberStatus: async () => null
  }
}

function notificationService(
  items: Awaited<ReturnType<AdHocNotificationService['listUpcomingNotifications']>> = []
): AdHocNotificationService {
  return {
    scheduleNotification: async () => {
      throw new Error('not implemented')
    },
    listUpcomingNotifications: async () => items,
    cancelNotification: async () => ({ status: 'not_found' }),
    updateNotification: async () => ({ status: 'not_found' }),
    listDueNotifications: async () => [],
    claimDueNotification: async () => false,
    releaseDueNotification: async () => {},
    markNotificationSent: async () => null
  }
}

describe('createMiniAppDashboardHandler', () => {
  test('overlaps independent reads but loads history after dashboard materialization', async () => {
    const financeService = createFinanceCommandService({
      householdId: 'household-1',
      repository: repository(null),
      householdConfigurationRepository: onboardingRepository(),
      exchangeRateProvider
    })
    const generateDashboard = financeService.generateDashboard.bind(financeService)
    const gate = Promise.withResolvers<void>()
    const events: string[] = []
    const pending = loadMiniAppDashboardPayload({
      householdId: 'household-1',
      viewerMemberId: 'member-1',
      financeService: {
        ...financeService,
        generateDashboard: async (...args) => {
          events.push('dashboard:start')
          await gate.promise
          const dashboard = await generateDashboard(...args)
          events.push('dashboard:done')
          return dashboard
        },
        listCycleHistory: async () => {
          events.push('history')
          expect(events).toContain('dashboard:done')
          return []
        }
      },
      adHocNotificationService: {
        ...notificationService(),
        listUpcomingNotifications: async () => {
          events.push('notifications')
          return []
        }
      },
      householdConfigurationRepository: {
        listHouseholdUtilityCategories: async () => {
          events.push('categories')
          return []
        }
      },
      periodOverride: '2026-03'
    })
    try {
      await Promise.resolve()
      expect(events).toEqual(['dashboard:start', 'notifications', 'categories'])
    } finally {
      gate.resolve()
      await pending
    }
    expect(events).toEqual([
      'dashboard:start',
      'notifications',
      'categories',
      'dashboard:done',
      'history'
    ])
  })

  test('forwards QA period and today overrides to dashboard generation', async () => {
    const authDate = Math.floor(Date.now() / 1000)
    const householdRepository = onboardingRepository()
    let capturedPeriodArg: string | undefined
    let capturedTodayOverride: string | undefined
    const financeService = {
      purchaseReviews: purchaseReviewsOff(),
      listCycleHistory: async () => [
        {
          period: '2026-03',
          currency: 'GEL' as const,
          source: 'frozen' as const,
          totalDue: Money.fromMinor(100_000n, 'GEL'),
          totalPaid: Money.fromMinor(100_000n, 'GEL'),
          totalRemaining: Money.zero('GEL'),
          rentTotal: Money.fromMinor(70_000n, 'GEL'),
          utilityTotal: Money.fromMinor(20_000n, 'GEL'),
          purchaseVolume: Money.fromMinor(10_000n, 'GEL'),
          purchaseCount: 2,
          members: [
            {
              memberId: 'member-1',
              displayName: 'Stan',
              rentShare: Money.fromMinor(70_000n, 'GEL'),
              utilityShare: Money.fromMinor(20_000n, 'GEL'),
              purchaseOffset: Money.fromMinor(10_000n, 'GEL'),
              netDue: Money.fromMinor(100_000n, 'GEL'),
              paid: Money.fromMinor(100_000n, 'GEL'),
              remaining: Money.zero('GEL')
            }
          ],
          purchaseContributors: [
            {
              memberId: 'member-1',
              displayName: 'Stan',
              amount: Money.fromMinor(10_000n, 'GEL'),
              purchaseCount: 2
            }
          ]
        }
      ],
      generateDashboard: async (periodArg?: string, options?: { todayOverride?: string }) => {
        capturedPeriodArg = periodArg
        capturedTodayOverride = options?.todayOverride
        return {
          period: '2026-04',
          currency: 'GEL',
          timezone: 'Asia/Tbilisi',
          rentWarningDay: 17,
          rentDueDay: 20,
          utilitiesReminderDay: 3,
          preferredUtilityPayerMemberId: null,
          utilitiesDueDay: 4,
          paymentBalanceAdjustmentPolicy: 'utilities',
          rentPaymentDestinations: null,
          totalDue: Money.zero('GEL'),
          totalPaid: Money.zero('GEL'),
          totalRemaining: Money.zero('GEL'),
          billingStage: 'utilities' as const,
          rentSourceAmount: Money.zero('GEL'),
          rentDisplayAmount: Money.zero('GEL'),
          rentFxRateMicros: null,
          rentFxEffectiveDate: null,
          utilityBillingPlan: {
            id: 'utility-plan-1',
            version: 1,
            status: 'active' as const,
            dueDate: '2026-04-04',
            updatedFromVersion: null,
            reason: null,
            categories: [],
            memberSummaries: []
          },
          rentBillingState: {
            dueDate: '2026-04-20',
            memberSummaries: [],
            paymentDestinations: null
          },
          members: [],
          paymentPeriods: [],
          ledger: []
        }
      }
    } satisfies Pick<
      FinanceCommandService,
      'generateDashboard' | 'listCycleHistory' | 'purchaseReviews'
    >

    householdRepository.listHouseholdMembersByTelegramUserId = async () => [
      {
        id: 'member-1',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]

    const dashboard = createMiniAppDashboardHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      financeServiceForHousehold: () => financeService as unknown as FinanceCommandService,
      adHocNotificationService: notificationService(),
      onboardingService: createHouseholdOnboardingService({
        repository: householdRepository
      })
    })

    const response = await dashboard.handler(
      new Request('http://localhost/api/miniapp/dashboard', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: buildMiniAppInitData('test-bot-token', authDate, {
            id: 123456,
            first_name: 'Stan',
            username: 'stanislav',
            language_code: 'ru'
          }),
          periodOverride: '2026-04',
          todayOverride: '2026-04-03'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(capturedPeriodArg).toBe('2026-04')
    expect(capturedTodayOverride).toBe('2026-04-03')
    const payload = (await response.json()) as any
    expect(payload.dashboard.cycleHistory).toEqual([
      {
        period: '2026-03',
        currency: 'GEL',
        source: 'frozen',
        totalDueMajor: '1000.00',
        totalPaidMajor: '1000.00',
        totalRemainingMajor: '0.00',
        rentTotalMajor: '700.00',
        utilityTotalMajor: '200.00',
        purchaseVolumeMajor: '100.00',
        purchaseCount: 2,
        members: [
          {
            memberId: 'member-1',
            displayName: 'Stan',
            rentShareMajor: '700.00',
            utilityShareMajor: '200.00',
            purchaseOffsetMajor: '100.00',
            netDueMajor: '1000.00',
            paidMajor: '1000.00',
            remainingMajor: '0.00'
          }
        ],
        purchaseContributors: [
          {
            memberId: 'member-1',
            displayName: 'Stan',
            amountMajor: '100.00',
            purchaseCount: 2
          }
        ]
      }
    ])
  })

  test('returns a dashboard for an authenticated household member', async () => {
    const authDate = Math.floor(Date.now() / 1000)
    const householdRepository = onboardingRepository()
    const financeService = createFinanceCommandService({
      householdId: 'household-1',
      repository: repository({
        id: 'member-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        rentShareWeight: 1,
        isAdmin: true
      }),
      householdConfigurationRepository: householdRepository,
      exchangeRateProvider
    })

    householdRepository.listHouseholdMembersByTelegramUserId = async () => [
      {
        id: 'member-1',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    const adHocNotificationService = notificationService([
      {
        id: 'notification-1',
        creatorMemberId: 'member-1',
        creatorDisplayName: 'Stan',
        assigneeMemberId: null,
        assigneeDisplayName: null,
        notificationText: 'Stan, breakfast time.',
        scheduledFor: instantFromIso('2026-03-25T06:00:00.000Z'),
        deliveryMode: 'topic',
        dmRecipientMemberIds: [],
        dmRecipientDisplayNames: [],
        status: 'scheduled',
        canCancel: true,
        canEdit: true
      }
    ])
    const dashboard = createMiniAppDashboardHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      financeServiceForHousehold: () => financeService,
      adHocNotificationService,
      onboardingService: createHouseholdOnboardingService({
        repository: householdRepository
      })
    })

    const response = await dashboard.handler(
      new Request('http://localhost/api/miniapp/dashboard', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: buildMiniAppInitData('test-bot-token', authDate, {
            id: 123456,
            first_name: 'Stan',
            username: 'stanislav',
            language_code: 'ru'
          }),
          periodOverride: '2026-03',
          todayOverride: '2026-03-05'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: {
        period: '2026-03',
        currency: 'GEL',
        paymentBalanceAdjustmentPolicy: 'utilities',
        totalDueMajor: '2010.00',
        totalPaidMajor: '500.00',
        totalRemainingMajor: '1510.00',
        rentSourceAmountMajor: '700.00',
        rentSourceCurrency: 'USD',
        rentDisplayAmountMajor: '1890.00',
        members: [
          {
            displayName: 'Stan',
            netDueMajor: '2010.00',
            overduePayments: expect.arrayContaining([
              {
                amountMajor: '120.00',
                kind: 'utilities',
                periods: ['2026-03']
              }
            ]),
            paidMajor: '500.00',
            remainingMajor: '1510.00',
            rentShareMajor: '1890.00',
            utilityShareMajor: '120.00',
            purchaseOffsetMajor: '0.00'
          }
        ],
        ledger: [
          {
            kind: 'payment',
            title: 'rent',
            currency: 'GEL',
            displayCurrency: 'GEL',
            paymentKind: 'rent'
          },
          {
            title: 'Electricity',
            currency: 'GEL',
            displayCurrency: 'GEL'
          },
          {
            title: 'Soap',
            currency: 'GEL',
            displayCurrency: 'GEL'
          }
        ],
        notifications: [
          {
            id: 'notification-1',
            summaryText: 'Stan, breakfast time.',
            deliveryMode: 'topic',
            dmRecipientMemberIds: [],
            creatorDisplayName: 'Stan',
            canCancel: true,
            canEdit: true
          }
        ]
      }
    })
  })

  test('serializes purchase split details into the mini app dashboard', async () => {
    const authDate = Math.floor(Date.now() / 1000)
    const householdRepository = onboardingRepository()
    const financeRepository = repository({
      id: 'member-1',
      telegramUserId: '123456',
      displayName: 'Stan',
      rentShareWeight: 1,
      isAdmin: true
    })

    financeRepository.listParsedPurchasesForRange = async () => [
      {
        id: 'purchase-1',
        cycleId: 'cycle-1',
        cyclePeriod: '2026-03',
        createdByMemberId: 'member-1',
        payerMemberId: 'member-1',
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Kettle',
        occurredAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        recordedAt: instantFromIso('2026-03-12T11:00:00.000Z'),
        billingPeriod: '2026-03',
        billingPeriodOverride: null,
        coreVersion: 1,
        splitMode: 'custom_amounts',
        participants: [
          {
            memberId: 'member-1',
            included: true,
            shareAmountMinor: 2000n
          },
          {
            memberId: 'member-2',
            included: false,
            shareAmountMinor: null
          },
          {
            memberId: 'member-3',
            included: true,
            shareAmountMinor: 1000n
          }
        ]
      }
    ]
    financeRepository.listParsedPurchases = async () =>
      financeRepository.listParsedPurchasesForRange(
        instantFromIso('2026-03-01T00:00:00.000Z'),
        instantFromIso('2026-04-01T00:00:00.000Z')
      )
    financeRepository.listMembers = async () => [
      {
        id: 'member-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'member-2',
        telegramUserId: '456789',
        displayName: 'Dima',
        rentShareWeight: 1,
        isAdmin: false
      },
      {
        id: 'member-3',
        telegramUserId: '789123',
        displayName: 'Chorbanaut',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]

    const financeService = createFinanceCommandService({
      householdId: 'household-1',
      repository: financeRepository,
      householdConfigurationRepository: householdRepository,
      exchangeRateProvider
    })

    householdRepository.listHouseholdMembersByTelegramUserId = async () => [
      {
        id: 'member-1',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]
    householdRepository.listHouseholdMembers = async () => [
      {
        id: 'member-1',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      },
      {
        id: 'member-2',
        householdId: 'household-1',
        telegramUserId: '456789',
        displayName: 'Dima',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      },
      {
        id: 'member-3',
        householdId: 'household-1',
        telegramUserId: '789123',
        displayName: 'Chorbanaut',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]

    const dashboard = createMiniAppDashboardHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      financeServiceForHousehold: () => financeService,
      adHocNotificationService: notificationService(),
      onboardingService: createHouseholdOnboardingService({
        repository: householdRepository
      })
    })

    const response = await dashboard.handler(
      new Request('http://localhost/api/miniapp/dashboard', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: buildMiniAppInitData('test-bot-token', authDate, {
            id: 123456,
            first_name: 'Stan',
            username: 'stanislav',
            language_code: 'ru'
          })
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: {
        ledger: [
          {
            kind: 'payment'
          },
          {
            title: 'Electricity'
          },
          {
            id: 'purchase-1',
            createdByMemberId: 'member-1',
            payerMemberId: 'member-1',
            billingPeriod: '2026-03',
            hasRecordedAllocations: false,
            purchaseSplitMode: 'custom_amounts',
            purchaseParticipants: [
              {
                memberId: 'member-1',
                included: true,
                shareAmountMajor: '20.00'
              },
              {
                memberId: 'member-2',
                included: false,
                shareAmountMajor: null
              },
              {
                memberId: 'member-3',
                included: true,
                shareAmountMajor: '10.00'
              }
            ]
          }
        ]
      }
    })
  })

  test('returns 400 for malformed JSON bodies', async () => {
    const householdRepository = onboardingRepository()
    const financeService = createFinanceCommandService({
      householdId: 'household-1',
      repository: repository({
        id: 'member-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        rentShareWeight: 1,
        isAdmin: true
      }),
      householdConfigurationRepository: householdRepository,
      exchangeRateProvider
    })

    householdRepository.listHouseholdMembersByTelegramUserId = async () => [
      {
        id: 'member-1',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]

    const dashboard = createMiniAppDashboardHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      financeServiceForHousehold: () => financeService,
      adHocNotificationService: notificationService(),
      onboardingService: createHouseholdOnboardingService({
        repository: householdRepository
      })
    })

    const response = await dashboard.handler(
      new Request('http://localhost/api/miniapp/dashboard', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: '{"initData":'
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Invalid JSON body'
    })
  })

  test('returns a dashboard even if rent rule is missing', async () => {
    const authDate = Math.floor(Date.now() / 1000)
    const householdRepository = onboardingRepository()
    const financeRepository = repository({
      id: 'member-1',
      telegramUserId: '123456',
      displayName: 'Stan',
      rentShareWeight: 1,
      isAdmin: true
    })

    // Simulate missing rent rule: no rule for the period, and no rule range covering it.
    financeRepository.getRentRuleForPeriod = async () => null
    financeRepository.listRentRuleRanges = async () => []

    const financeService = createFinanceCommandService({
      householdId: 'household-1',
      repository: financeRepository,
      householdConfigurationRepository: householdRepository,
      exchangeRateProvider
    })

    householdRepository.listHouseholdMembersByTelegramUserId = async () => [
      {
        id: 'member-1',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    ]

    const dashboard = createMiniAppDashboardHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      financeServiceForHousehold: () => financeService,
      adHocNotificationService: notificationService(),
      onboardingService: createHouseholdOnboardingService({
        repository: householdRepository
      })
    })

    const response = await dashboard.handler(
      new Request('http://localhost/api/miniapp/dashboard', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: buildMiniAppInitData('test-bot-token', authDate, {
            id: 123456,
            first_name: 'Stan',
            username: 'stanislav',
            language_code: 'ru'
          })
        })
      })
    )

    expect(response.status).toBe(200)
    const data = (await response.json()) as any
    expect(data.ok).toBe(true)
    expect(data.dashboard.rentSourceAmountMajor).toBe('0.00')
    expect(data.dashboard.rentDisplayAmountMajor).toBe('0.00')
  })
})

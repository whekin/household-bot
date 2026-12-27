import { describe, expect, test } from 'bun:test'

import type {
  AdHocNotificationService,
  FinanceCommandService,
  HouseholdAuditNotificationService
} from '@household/application'
import { BillPaymentError, createHouseholdOnboardingService } from '@household/application'
import { DOMAIN_ERROR_CODE, DomainError, instantFromIso, Money } from '@household/domain'
import type {
  FinanceParsedPurchaseRecord,
  HouseholdConfigurationRepository,
  HouseholdTopicBindingRecord
} from '@household/ports'

import {
  createMiniAppAddPaymentHandler,
  createMiniAppContributionsHandler,
  createMiniAppRepaymentsHandler,
  createMiniAppAddPurchaseHandler,
  createMiniAppAddUtilityBillHandler,
  createMiniAppBillingCycleHandler,
  createMiniAppClosePaymentPeriodHandler,
  createMiniAppRefreshUtilityPlanHandler,
  createMiniAppDeletePurchaseHandler,
  createMiniAppDeleteUtilityBillHandler,
  createMiniAppOpenCycleHandler,
  createMiniAppDeleteUtilityVendorPaymentHandler,
  createMiniAppRecordUtilityVendorPaymentHandler,
  createMiniAppRentUpdateHandler,
  createMiniAppResolveUtilityPlanHandler,
  createMiniAppUpdatePurchaseHandler,
  createMiniAppUpdateUtilityBillHandler
} from './miniapp-billing'
import type { LivePaymentCardService } from './live-payment-cards'
import type { PurchaseTopicNoticeService } from './purchase-topic-notices'
import { buildMiniAppInitData } from './telegram-miniapp-test-helpers'
import { purchaseReviewsOff } from './purchase-review-test-desk'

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
    listHouseholdMembers: async () => [],
    getHouseholdBillingSettings: async (householdId) => ({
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
    }),
    updateHouseholdBillingSettings: async (input) => ({
      householdId: input.householdId,
      settlementCurrency: 'GEL',
      rentAmountMinor: input.rentAmountMinor ?? 70000n,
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
    listHouseholdMembersByTelegramUserId: async () => [
      {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: true
      }
    ],
    listPendingHouseholdMembers: async () => [],
    approvePendingHouseholdMember: async () => null,
    rejectPendingHouseholdMember: async () => false,
    updateHouseholdDefaultLocale: async (_householdId, locale) => ({
      ...household,
      defaultLocale: locale
    }),
    updateMemberPreferredLocale: async () => null,
    updateHouseholdMemberDisplayName: async () => null,
    promoteHouseholdAdmin: async () => null,
    demoteHouseholdAdmin: async () => null,
    updateHouseholdMemberRentShareWeight: async () => null,
    updateHouseholdMemberStatus: async () => null
  }
}

const adHocNotificationService = {
  listUpcomingNotifications: async () => []
} as unknown as AdHocNotificationService

function createAuditNotificationServiceStub() {
  const events: Parameters<HouseholdAuditNotificationService['recordEvent']>[0][] = []
  const service: HouseholdAuditNotificationService = {
    recordEvent: async (input) => {
      events.push(input)
      return {
        id: `audit-${events.length}`,
        householdId: input.householdId,
        actorMemberId: input.actorMemberId ?? null,
        actorDisplayName: input.actorDisplayName,
        eventType: input.eventType,
        category: input.category,
        summaryText: input.summaryText,
        metadata: input.metadata ?? {},
        deliveryStatus: 'pending',
        deliveredTelegramChatId: null,
        deliveredTelegramThreadId: null,
        deliveredTelegramMessageId: null,
        deliveryError: null,
        createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
      }
    }
  }
  return { service, events }
}

function createLivePaymentCardServiceStub() {
  const refreshes: Array<Parameters<LivePaymentCardService['refresh']>[0]> = []
  const service: LivePaymentCardService = {
    register: async () => {},
    freeze: async () => {},
    refresh: async (input) => {
      refreshes.push(input)
      return []
    }
  }

  return { refreshes, service }
}

function createPurchaseTopicNoticeServiceStub(input?: {
  fail?: boolean
}): PurchaseTopicNoticeService & {
  calls: Array<{ action: 'publish' | 'sync' | 'delete'; householdId: string; purchaseId: string }>
} {
  const calls: Array<{
    action: 'publish' | 'sync' | 'delete'
    householdId: string
    purchaseId: string
  }> = []
  const maybeFail = () => {
    if (input?.fail) {
      throw new Error('Telegram failed')
    }
  }

  return {
    calls,
    publishPurchase: async (call) => {
      calls.push({ action: 'publish', ...call })
      maybeFail()
    },
    syncPurchase: async (call) => {
      calls.push({ action: 'sync', ...call })
      maybeFail()
      return true
    },
    markPurchaseDeleted: async (call) => {
      calls.push({ action: 'delete', ...call })
      maybeFail()
    },
    replaceExistingPurchaseMessage: async () => true
  }
}

function createDashboardStub() {
  return {
    period: '2026-03',
    currency: 'GEL' as const,
    timezone: 'Asia/Tbilisi',
    rentWarningDay: 17,
    rentDueDay: 20,
    utilitiesReminderDay: 3,
    preferredUtilityPayerMemberId: null,
    utilitiesDueDay: 4,
    paymentBalanceAdjustmentPolicy: 'utilities' as const,
    rentPaymentDestinations: null,
    totalDue: Money.fromMinor(3000n, 'GEL'),
    totalPaid: Money.fromMinor(0n, 'GEL'),
    totalRemaining: Money.fromMinor(3000n, 'GEL'),
    billingStage: 'utilities' as const,
    rentSourceAmount: Money.fromMinor(70000n, 'USD'),
    rentDisplayAmount: Money.fromMinor(188958n, 'GEL'),
    rentFxRateMicros: null,
    rentFxEffectiveDate: null,
    utilityBillingPlan: null,
    rentBillingState: {
      dueDate: '2026-03-20',
      paymentDestinations: null,
      memberSummaries: []
    },
    members: [
      {
        memberId: 'member-123456',
        displayName: 'Stan',
        predictedUtilityShare: null,
        rentShare: Money.fromMinor(0n, 'GEL'),
        utilityShare: Money.fromMinor(0n, 'GEL'),
        purchaseOffset: Money.fromMinor(0n, 'GEL'),
        netDue: Money.fromMinor(0n, 'GEL'),
        paid: Money.fromMinor(0n, 'GEL'),
        remaining: Money.fromMinor(0n, 'GEL'),
        overduePayments: [],
        explanations: []
      }
    ],
    paymentPeriods: [],
    ledger: []
  }
}

function activeResidentRepository(): HouseholdConfigurationRepository {
  return {
    ...onboardingRepository(),
    listHouseholdMembersByTelegramUserId: async () => [
      {
        id: 'member-123456',
        householdId: 'household-1',
        telegramUserId: '123456',
        displayName: 'Stan',
        status: 'active',
        preferredLocale: null,
        householdDefaultLocale: 'ru',
        rentShareWeight: 1,
        isAdmin: false
      }
    ]
  }
}

function purchaseRecord(
  input: Partial<FinanceParsedPurchaseRecord> = {}
): FinanceParsedPurchaseRecord {
  return {
    id: input.id ?? 'purchase-1',
    cycleId: input.cycleId ?? 'cycle-2026-03',
    cyclePeriod: input.cyclePeriod ?? '2026-03',
    createdByMemberId: input.createdByMemberId ?? 'member-123456',
    payerMemberId: input.payerMemberId ?? 'member-123456',
    amountMinor: input.amountMinor ?? 3000n,
    currency: input.currency ?? 'GEL',
    description: input.description ?? 'Kettle',
    occurredAt: input.occurredAt ?? instantFromIso('2026-03-12T12:00:00.000Z'),
    recordedAt: input.recordedAt ?? instantFromIso('2026-03-12T12:00:00.000Z'),
    billingPeriod: input.billingPeriod ?? '2026-03',
    billingPeriodOverride: input.billingPeriodOverride ?? null,
    coreVersion: input.coreVersion ?? 1,
    splitMode: input.splitMode ?? 'equal',
    participants: input.participants ?? []
  }
}

function dashboardWithPurchase(input?: {
  createdByMemberId?: string
  hasRecordedAllocations?: boolean
  billingPeriod?: string
}) {
  return {
    ...createDashboardStub(),
    ledger: [
      {
        id: 'purchase-1',
        kind: 'purchase' as const,
        title: 'Kettle',
        memberId: 'member-123456',
        amount: Money.fromMinor(3000n, 'GEL'),
        currency: 'GEL' as const,
        displayAmount: Money.fromMinor(3000n, 'GEL'),
        displayCurrency: 'GEL' as const,
        fxRateMicros: null,
        fxEffectiveDate: null,
        actorDisplayName: 'Stan',
        occurredAt: '2026-03-12T12:00:00.000Z',
        paymentKind: null,
        createdByMemberId: input?.createdByMemberId ?? 'member-123456',
        payerMemberId: 'member-123456',
        purchaseSplitMode: 'equal' as const,
        billingPeriod: input?.billingPeriod ?? '2026-03',
        hasRecordedAllocations: input?.hasRecordedAllocations ?? false,
        resolutionStatus: 'unresolved' as const,
        outstandingByMember: []
      }
    ]
  }
}

function createFinanceServiceStub(): FinanceCommandService & {
  deletedVendorPaymentFactIds: string[]
  resolvedUtilityPlans: Array<Parameters<FinanceCommandService['resolveUtilityBillAsPlanned']>[0]>
  utilityVendorPayments: Array<{
    utilityBillId: string
    payerMemberId: string
    actorMemberId?: string
    amountArg?: string
    currencyArg?: string
    periodArg?: string
    requestId?: string
    beyondShare?: 'gift' | 'refund'
    expectedBeyondMinor?: bigint
  }>
} {
  const deletedVendorPaymentFactIds: string[] = []

  return {
    deletedVendorPaymentFactIds,
    resolvedUtilityPlans: [],
    utilityVendorPayments: [],
    purchaseReviews: purchaseReviewsOff(),
    previewPurchasePosition: async () => {
      throw new Error('Unexpected purchase review')
    },
    changePurchasePosition: async () => {
      throw new Error('Unexpected purchase review')
    },
    capturePaymentFundingContext: async () => undefined,
    reconcilePaymentPurchaseAllocations: async () => {},
    repayments: { execute: async () => [] },
    contributions: {
      prepare: async () => {
        throw new Error('unused')
      },
      execute: async () => ({ contributions: [], periods: [] })
    },
    chipIns: { view: async () => null, canStart: async () => false, execute: async () => null },
    getMemberByTelegramUserId: async () => null,
    listMembers: async () => [],
    listCycleHistory: async () => [],
    listLedgerHistory: async () => ({ periods: [], periodsWithoutBilling: [], entries: [] }),
    preparePaymentPeriod: async () => null,
    ensureExpectedCycle: async () => ({
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'USD'
    }),
    getOpenCycle: async () => ({
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'USD'
    }),
    getAdminCycleState: async () => ({
      cycle: {
        id: 'cycle-2026-03',
        period: '2026-03',
        currency: 'USD'
      },
      rentRule: {
        amountMinor: 70000n,
        currency: 'USD'
      },
      utilityBills: [
        {
          id: 'utility-1',
          billName: 'Electricity',
          amount: Money.fromMinor(12000n, 'USD'),
          currency: 'USD',
          createdByMemberId: 'member-123456',
          createdAt: instantFromIso('2026-03-12T12:00:00.000Z')
        }
      ]
    }),
    openCycle: async () => ({
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'USD'
    }),
    closeCycle: async () => ({
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'USD'
    }),
    setRent: async () => ({
      amount: Money.fromMinor(75000n, 'USD'),
      currency: 'USD',
      period: '2026-03'
    }),
    addUtilityBill: async () => ({
      amount: Money.fromMinor(4500n, 'USD'),
      currency: 'USD',
      period: '2026-03'
    }),
    addUtilityBills: async (entries) => ({
      entries: entries.map((entry) => ({
        billName: entry.billName,
        amount: Money.fromMinor(4500n, 'USD')
      })),
      currency: 'USD',
      period: '2026-03'
    }),
    updateUtilityBill: async () => ({
      billId: 'utility-1',
      amount: Money.fromMinor(4500n, 'USD'),
      currency: 'USD'
    }),
    deleteUtilityBill: async () => true,
    updatePurchase: async () => ({
      purchaseId: 'purchase-1',
      amount: Money.fromMinor(3000n, 'USD'),
      currency: 'USD'
    }),
    deletePurchase: async () => true,
    addPayment: async () => ({
      paymentId: 'payment-1',
      amount: Money.fromMinor(10000n, 'USD'),
      currency: 'USD',
      period: '2026-03'
    }),
    closePaymentPeriod: async (input) => ({
      period: input.periodArg,
      kind: input.kind,
      closedMembers: [
        {
          memberId: input.memberIds?.[0] ?? 'member-123456',
          displayName: 'Stan',
          amount: Money.fromMinor(3000n, 'GEL')
        }
      ],
      skippedMembers: [],
      dashboard: createDashboardStub()
    }),
    addPurchase: async () => ({
      purchaseId: 'test-purchase',
      amount: Money.fromMinor(0n, 'GEL'),
      currency: 'GEL'
    }),
    updatePayment: async () => ({
      paymentId: 'payment-1',
      amount: Money.fromMinor(10000n, 'USD'),
      currency: 'USD'
    }),
    deleteUtilityVendorPaymentFact: async (factId: string) => {
      deletedVendorPaymentFactIds.push(factId)
      return factId !== 'missing-fact'
    },
    deletePayment: async () => true,
    getPayment: async () => null,
    getPurchase: async () => purchaseRecord(),
    generateCurrentBillPlan: async () => null,
    resolveUtilityBillAsPlanned: async function (input) {
      this.resolvedUtilityPlans.push(input)
      return {
        period: input.periodArg ?? '2026-03',
        resolvedBillIds: ['utility-1'],
        resolvedAssignments: [
          {
            memberId: input.memberId ?? 'member-123456',
            displayName: 'Stan',
            utilityBillId: 'utility-1',
            billName: 'Electricity',
            amount: Money.fromMinor(12000n, 'GEL')
          }
        ],
        settledJustNow: false,
        plan: null
      }
    },
    recordUtilityVendorPayment: async function (input) {
      this.utilityVendorPayments.push(input)
      return {
        period: input.periodArg ?? '2026-03',
        settledJustNow: false,
        plan: null,
        beyondMinor: 0n,
        giftMinor: 0n,
        replayed: false
      }
    },
    recordUtilityReimbursement: async () => ({
      period: '2026-03',
      plan: null
    }),
    rebalanceUtilityPlan: async () => null,
    generateDashboard: async () => createDashboardStub(),
    ensureDashboardMaterialized: async () => null,
    refreshUtilityBillingPlan: async () => null,
    setPurchaseBill: async () => ({ status: 'not_found' as const }),
    previewUtilityBillingPlanRefresh: async () => null,
    generateBillingAuditExport: async () => null,
    generateStatement: async () => null,
    manuallyResolvePurchase: async () => ({
      purchaseId: 'test-purchase',
      resolvedAmount: Money.fromMajor('0.00', 'GEL')
    })
  }
}

const authDate = Math.floor(Date.now() / 1000)

function initData() {
  return buildMiniAppInitData('test-bot-token', authDate, {
    id: 123456,
    first_name: 'Stan',
    username: 'stanislav',
    language_code: 'ru'
  })
}

describe('createMiniAppBillingCycleHandler', () => {
  test('returns the current cycle state for an authenticated admin', async () => {
    const repository = onboardingRepository()
    const handler = createMiniAppBillingCycleHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => createFinanceServiceStub()
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/billing-cycle', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData()
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      authorized: true,
      cycleState: {
        cycle: {
          id: 'cycle-2026-03',
          period: '2026-03',
          currency: 'USD'
        },
        rentRule: {
          amountMinor: '70000',
          currency: 'USD'
        },
        utilityBills: [
          {
            id: 'utility-1',
            billName: 'Electricity',
            amountMinor: '12000',
            currency: 'USD',
            createdByMemberId: 'member-123456',
            createdAt: '2026-03-12T12:00:00Z'
          }
        ]
      }
    })
  })

  test('passes an explicitly requested future period to the finance service', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    let requestedPeriod: string | undefined
    financeService.getAdminCycleState = async (period) => {
      requestedPeriod = period
      return { cycle: null, rentRule: null, utilityBills: [] }
    }
    const handler = createMiniAppBillingCycleHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/billing-cycle', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({ initData: initData(), period: '2026-08' })
      })
    )

    expect(response.status).toBe(200)
    expect(requestedPeriod).toBe('2026-08')
  })
})

test('createMiniAppUpdateUtilityBillHandler updates a utility bill for the current cycle', async () => {
  const repository = onboardingRepository()
  const handler = createMiniAppUpdateUtilityBillHandler({
    allowedOrigins: ['http://localhost:5173'],
    botToken: 'test-bot-token',
    onboardingService: createHouseholdOnboardingService({
      repository
    }),
    financeServiceForHousehold: () => createFinanceServiceStub()
  })

  const response = await handler.handler(
    new Request('http://localhost/api/miniapp/admin/utility-bills/update', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:5173',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        initData: initData(),
        billId: 'utility-1',
        billName: 'Electricity',
        amountMajor: '45.00',
        currency: 'GEL'
      })
    })
  )

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    ok: true,
    authorized: true,
    cycleState: {
      utilityBills: [
        {
          id: 'utility-1'
        }
      ]
    }
  })
})

test('createMiniAppDeleteUtilityBillHandler deletes a utility bill for the current cycle', async () => {
  const repository = onboardingRepository()
  const handler = createMiniAppDeleteUtilityBillHandler({
    allowedOrigins: ['http://localhost:5173'],
    botToken: 'test-bot-token',
    onboardingService: createHouseholdOnboardingService({
      repository
    }),
    financeServiceForHousehold: () => createFinanceServiceStub()
  })

  const response = await handler.handler(
    new Request('http://localhost/api/miniapp/admin/utility-bills/delete', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:5173',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        initData: initData(),
        billId: 'utility-1'
      })
    })
  )

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    ok: true,
    authorized: true,
    cycleState: {
      utilityBills: [
        {
          id: 'utility-1'
        }
      ]
    }
  })
})

describe('createMiniAppOpenCycleHandler', () => {
  test('opens a billing cycle for an authenticated admin', async () => {
    const repository = onboardingRepository()
    const audit = createAuditNotificationServiceStub()
    const handler = createMiniAppOpenCycleHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => createFinanceServiceStub(),
      auditNotificationService: audit.service
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/billing-cycle/open', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          period: '2026-03',
          currency: 'USD'
        })
      })
    )

    expect(response.status).toBe(200)
    const payload = (await response.json()) as { cycleState: { cycle: unknown } }

    expect(payload.cycleState.cycle).toEqual({
      id: 'cycle-2026-03',
      period: '2026-03',
      currency: 'USD'
    })
    expect(audit.events).toMatchObject([
      {
        householdId: 'household-1',
        actorMemberId: 'member-123456',
        actorDisplayName: 'Stan',
        category: 'period_events',
        eventType: 'cycle.opened',
        summaryText: 'Stan opened period 2026-03'
      }
    ])
  })
})

describe('createMiniAppRentUpdateHandler', () => {
  test('updates rent for the current billing cycle', async () => {
    const repository = onboardingRepository()
    const handler = createMiniAppRentUpdateHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => createFinanceServiceStub()
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/rent/update', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          amountMajor: '750',
          currency: 'USD'
        })
      })
    )

    expect(response.status).toBe(200)
    const payload = (await response.json()) as { cycleState: { rentRule: unknown } }

    expect(payload.cycleState.rentRule).toEqual({
      amountMinor: '70000',
      currency: 'USD'
    })
  })
})

describe('createMiniAppAddUtilityBillHandler', () => {
  test('adds a utility bill for the current billing cycle', async () => {
    const repository = onboardingRepository()
    const handler = createMiniAppAddUtilityBillHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => createFinanceServiceStub()
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/utility-bills/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          billName: 'Internet',
          amountMajor: '45',
          currency: 'USD'
        })
      })
    )

    expect(response.status).toBe(200)
    const payload = (await response.json()) as { cycleState: { utilityBills: unknown[] } }

    expect(payload.cycleState.utilityBills).toHaveLength(1)
  })
})

describe('createMiniAppUpdatePurchaseHandler', () => {
  test('forwards purchase split edits to the finance service', async () => {
    const repository = onboardingRepository()
    let capturedSplit: Parameters<FinanceCommandService['updatePurchase']>[4] | undefined
    const purchaseTopicNoticeService = createPurchaseTopicNoticeServiceStub()

    const handler = createMiniAppUpdatePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      purchaseTopicNoticeService,
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        updatePurchase: async (_purchaseId, _description, _amountArg, _currencyArg, split) => {
          capturedSplit = split
          return {
            purchaseId: 'purchase-1',
            amount: Money.fromMinor(3000n, 'GEL'),
            currency: 'GEL'
          }
        }
      })
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/update', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1',
          description: 'Kettle',
          amountMajor: '30',
          currency: 'GEL',
          split: {
            mode: 'custom_amounts',
            participants: [
              {
                memberId: 'member-123456',
                included: true,
                shareAmountMajor: '20'
              },
              {
                memberId: 'member-999',
                included: false
              },
              {
                memberId: 'member-888',
                included: true,
                shareAmountMajor: '10'
              }
            ]
          }
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: {
        period: '2026-03'
      }
    })
    expect(capturedSplit).toEqual({
      mode: 'custom_amounts',
      participants: [
        {
          memberId: 'member-123456',
          included: true,
          shareAmountMajor: '20'
        },
        {
          memberId: 'member-999',
          included: false
        },
        {
          memberId: 'member-888',
          included: true,
          shareAmountMajor: '10'
        }
      ]
    })
    expect(purchaseTopicNoticeService.calls).toEqual([
      {
        action: 'sync',
        householdId: 'household-1',
        purchaseId: 'purchase-1'
      }
    ])
  })

  test('lets a resident update their own current unallocated purchase', async () => {
    let updateCalled = false
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () => dashboardWithPurchase(),
      updatePurchase: async () => {
        updateCalled = true
        return {
          purchaseId: 'purchase-1',
          amount: Money.fromMinor(3200n, 'GEL'),
          currency: 'GEL' as const
        }
      }
    }
    const handler = createMiniAppUpdatePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository: activeResidentRepository()
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/update', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1',
          description: 'Kettle and filters',
          amountMajor: '32',
          currency: 'GEL',
          payerMemberId: 'member-123456'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(updateCalled).toBe(true)
  })

  test('rejects a resident updating another member purchase', async () => {
    let updateCalled = false
    const financeService = {
      ...createFinanceServiceStub(),
      getPurchase: async () => purchaseRecord({ createdByMemberId: 'member-other' }),
      updatePurchase: async () => {
        updateCalled = true
        return null
      }
    }
    const handler = createMiniAppUpdatePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository: activeResidentRepository()
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/update', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1',
          description: 'Kettle',
          amountMajor: '30',
          currency: 'GEL'
        })
      })
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'You can only change purchases you added'
    })
    expect(updateCalled).toBe(false)
  })

  test('rejects a resident changing the payer of their purchase', async () => {
    let updateCalled = false
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () => dashboardWithPurchase(),
      updatePurchase: async () => {
        updateCalled = true
        return null
      }
    }
    const handler = createMiniAppUpdatePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository: activeResidentRepository()
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/update', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1',
          description: 'Kettle',
          amountMajor: '30',
          currency: 'GEL',
          payerMemberId: 'member-other'
        })
      })
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Members cannot change the purchase payer'
    })
    expect(updateCalled).toBe(false)
  })
})

describe('createMiniAppAddPurchaseHandler', () => {
  test('rejects inactive members before purchase creation', async () => {
    const repository = {
      ...onboardingRepository(),
      listHouseholdMembersByTelegramUserId: async () => [
        {
          id: 'member-123456',
          householdId: 'household-1',
          telegramUserId: '123456',
          displayName: 'Stan',
          status: 'away' as const,
          preferredLocale: null,
          householdDefaultLocale: 'ru' as const,
          rentShareWeight: 1,
          isAdmin: true
        }
      ]
    } satisfies HouseholdConfigurationRepository
    let serviceCalled = false

    const handler = createMiniAppAddPurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        addPurchase: async () => {
          serviceCalled = true
          throw new Error('should not be called')
        }
      })
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          description: 'Pizza',
          amountMajor: '30',
          currency: 'GEL'
        })
      })
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      ok: false,
      error: 'Access limited to active household members'
    })
    expect(serviceCalled).toBe(false)
  })

  test('lets an active non-admin member create a purchase with a split', async () => {
    const repository = {
      ...onboardingRepository(),
      listHouseholdMembersByTelegramUserId: async () => [
        {
          id: 'member-123456',
          householdId: 'household-1',
          telegramUserId: '123456',
          displayName: 'Stan',
          status: 'active' as const,
          preferredLocale: null,
          householdDefaultLocale: 'ru' as const,
          rentShareWeight: 1,
          isAdmin: false
        }
      ]
    } satisfies HouseholdConfigurationRepository
    let capturedArgs: any = null
    const audit = createAuditNotificationServiceStub()
    const purchaseTopicNoticeService = createPurchaseTopicNoticeServiceStub()

    const handler = createMiniAppAddPurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      auditNotificationService: audit.service,
      purchaseTopicNoticeService,
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        addPurchase: async (
          description: string,
          amountArg: string,
          payerMemberId: string,
          currencyArg?: string,
          split?: any,
          occurredOnArg?: string,
          createdByMemberId?: string
        ) => {
          capturedArgs = {
            description,
            amountArg,
            payerMemberId,
            currencyArg,
            split,
            occurredOnArg,
            createdByMemberId
          }
          return {
            purchaseId: 'new-purchase-1',
            amount: Money.fromMinor(3000n, 'GEL'),
            currency: 'GEL' as const
          }
        }
      })
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          description: 'Pizza',
          amountMajor: '30',
          currency: 'GEL',
          split: {
            mode: 'equal',
            participants: [
              { memberId: 'member-123456', included: true },
              { memberId: 'member-999', included: true }
            ]
          }
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: {
        period: '2026-03'
      }
    })
    expect(capturedArgs).toEqual({
      description: 'Pizza',
      amountArg: '30',
      payerMemberId: 'member-123456',
      currencyArg: 'GEL',
      occurredOnArg: undefined,
      createdByMemberId: 'member-123456',
      split: {
        mode: 'equal',
        participants: [
          { memberId: 'member-123456', included: true },
          { memberId: 'member-999', included: true }
        ]
      }
    })
    expect(audit.events).toMatchObject([
      {
        householdId: 'household-1',
        actorMemberId: 'member-123456',
        actorDisplayName: 'Stan',
        category: 'purchase_events',
        eventType: 'purchase.added',
        summaryText: 'Stan added purchase: Pizza 30 ₾',
        metadata: {
          purchaseId: 'new-purchase-1',
          description: 'Pizza',
          amountMinor: '3000',
          currency: 'GEL',
          payerMemberId: 'member-123456',
          payerDisplayName: 'Stan',
          splitMode: 'equal',
          participants: [
            { memberId: 'member-123456', included: true, shareAmountMajor: null },
            { memberId: 'member-999', included: true, shareAmountMajor: null }
          ]
        }
      }
    ])
    expect(purchaseTopicNoticeService.calls).toEqual([
      {
        action: 'publish',
        householdId: 'household-1',
        purchaseId: 'new-purchase-1'
      }
    ])
  })

  test('rejects a resident recording a purchase for another payer', async () => {
    let serviceCalled = false
    const handler = createMiniAppAddPurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository: activeResidentRepository()
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        addPurchase: async () => {
          serviceCalled = true
          return {
            purchaseId: 'purchase-1',
            amount: Money.fromMinor(3000n, 'GEL'),
            currency: 'GEL'
          }
        }
      })
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          description: 'Pizza',
          amountMajor: '30',
          currency: 'GEL',
          payerMemberId: 'member-other'
        })
      })
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Members can only record purchases they paid for'
    })
    expect(serviceCalled).toBe(false)
  })

  test('returns 400 for purchase mutation validation errors before dashboard refresh', async () => {
    const repository = onboardingRepository()
    const logEntries: { payload: unknown; message: string }[] = []
    let dashboardLoaded = false

    const handler = createMiniAppAddPurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      logger: {
        error: (payload: unknown, message: string) => {
          logEntries.push({ payload, message })
        }
      } as never,
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        addPurchase: async () => {
          throw new DomainError(
            DOMAIN_ERROR_CODE.INVALID_SETTLEMENT_INPUT,
            'Purchase participant must be an active household member: member-away'
          )
        },
        generateDashboard: async () => {
          dashboardLoaded = true
          return createDashboardStub()
        }
      })
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          description: 'Pizza',
          amountMajor: '30',
          currency: 'GEL'
        })
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Purchase participant must be an active household member: member-away'
    })
    expect(dashboardLoaded).toBe(false)
    expect(logEntries).toEqual([])
  })

  test('does not fail purchase creation when topic notice delivery fails', async () => {
    const repository = onboardingRepository()
    const purchaseTopicNoticeService = createPurchaseTopicNoticeServiceStub({ fail: true })

    const handler = createMiniAppAddPurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      purchaseTopicNoticeService,
      financeServiceForHousehold: () => createFinanceServiceStub()
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          description: 'Pizza',
          amountMajor: '30',
          currency: 'GEL'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(purchaseTopicNoticeService.calls).toEqual([
      {
        action: 'publish',
        householdId: 'household-1',
        purchaseId: 'test-purchase'
      }
    ])
  })

  test('accepts excluded participants without explicit share amounts in custom splits', async () => {
    const repository = onboardingRepository()
    let capturedArgs: any = null

    const handler = createMiniAppAddPurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        addPurchase: async (
          description: string,
          amountArg: string,
          payerMemberId: string,
          currencyArg?: string,
          split?: any
        ) => {
          capturedArgs = { description, amountArg, payerMemberId, currencyArg, split }
          return {
            purchaseId: 'new-purchase-1',
            amount: Money.fromMinor(3000n, 'GEL'),
            currency: 'GEL' as const
          }
        }
      })
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          description: 'Pizza',
          amountMajor: '30',
          currency: 'GEL',
          split: {
            mode: 'custom_amounts',
            participants: [
              {
                memberId: 'member-123456',
                included: true,
                shareAmountMajor: '20'
              },
              {
                memberId: 'member-999',
                included: false
              },
              {
                memberId: 'member-888',
                included: true,
                shareAmountMajor: '10'
              }
            ]
          }
        })
      })
    )

    expect(response.status).toBe(200)
    expect(capturedArgs?.split).toEqual({
      mode: 'custom_amounts',
      participants: [
        {
          memberId: 'member-123456',
          included: true,
          shareAmountMajor: '20'
        },
        {
          memberId: 'member-999',
          included: false
        },
        {
          memberId: 'member-888',
          included: true,
          shareAmountMajor: '10'
        }
      ]
    })
  })
})

describe('createMiniAppDeletePurchaseHandler', () => {
  test('returns a refreshed dashboard after deleting a purchase', async () => {
    const repository = onboardingRepository()
    const purchaseTopicNoticeService = createPurchaseTopicNoticeServiceStub()
    const handler = createMiniAppDeletePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      adHocNotificationService,
      purchaseTopicNoticeService,
      financeServiceForHousehold: () => createFinanceServiceStub()
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/delete', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: {
        period: '2026-03'
      }
    })
    expect(purchaseTopicNoticeService.calls).toEqual([
      {
        action: 'delete',
        householdId: 'household-1',
        purchaseId: 'purchase-1'
      }
    ])
  })

  test('lets a resident delete their own current unallocated purchase', async () => {
    let deleteCalled = false
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () => dashboardWithPurchase(),
      deletePurchase: async () => {
        deleteCalled = true
        return true
      }
    }
    const handler = createMiniAppDeletePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository: activeResidentRepository()
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/delete', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(deleteCalled).toBe(true)
  })

  test('locks resident deletion after a purchase has recorded allocations', async () => {
    let deleteCalled = false
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () =>
        dashboardWithPurchase({
          hasRecordedAllocations: true
        }),
      deletePurchase: async () => {
        deleteCalled = true
        return true
      }
    }
    const handler = createMiniAppDeletePurchaseHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository: activeResidentRepository()
      }),
      adHocNotificationService,
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/purchases/delete', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          purchaseId: 'purchase-1'
        })
      })
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'This purchase can no longer be changed'
    })
    expect(deleteCalled).toBe(false)
  })
})

describe('utility billing action handlers', () => {
  test('add payment returns the rebuilt dashboard and hands it to the card refresh', async () => {
    const repository = onboardingRepository()
    let dashboardBuilds = 0
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () => {
        dashboardBuilds += 1
        return createDashboardStub()
      }
    }
    const refreshCalls: Parameters<LivePaymentCardService['refresh']>[0][] = []
    const handler = createMiniAppAddPaymentHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService,
      adHocNotificationService,
      livePaymentCardService: {
        register: async () => {},
        freeze: async () => {},
        refresh: async (input) => {
          refreshCalls.push(input)
          return []
        }
      }
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/admin/payments/add', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          memberId: 'member-123456',
          kind: 'rent',
          amountMajor: '100.00',
          currency: 'USD'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: { period: '2026-03' }
    })
    // The card refresh reuses the dashboard rather than building a second one, and the
    // response carries it so the client does not have to ask for a third.
    expect(refreshCalls).toHaveLength(1)
    expect(refreshCalls[0]?.dashboard).toBeDefined()
    expect(dashboardBuilds).toBe(1)
  })

  test('close payment period records a resident self close and returns refreshed dashboard', async () => {
    const repository = onboardingRepository()
    const calls: Parameters<FinanceCommandService['closePaymentPeriod']>[0][] = []
    const financeService = {
      ...createFinanceServiceStub(),
      closePaymentPeriod: async (
        input: Parameters<FinanceCommandService['closePaymentPeriod']>[0]
      ) => {
        calls.push(input)
        return {
          period: input.periodArg,
          kind: input.kind,
          closedMembers: [
            {
              memberId: 'member-123456',
              displayName: 'Stan',
              amount: Money.fromMinor(3000n, 'GEL')
            }
          ],
          skippedMembers: [],
          dashboard: createDashboardStub()
        }
      }
    }
    const handler = createMiniAppClosePaymentPeriodHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService,
      adHocNotificationService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/periods/close', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          expectedRevision: 'snapshot',
          period: '2026-03',
          kind: 'rent',
          memberIds: ['member-123456']
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      authorized: true,
      dashboard: {
        period: '2026-03'
      },
      closeSummary: {
        period: '2026-03',
        kind: 'rent',
        closedMembers: [
          {
            memberId: 'member-123456',
            displayName: 'Stan',
            amountMajor: '30.00',
            currency: 'GEL'
          }
        ]
      }
    })
    expect(calls).toEqual([
      {
        periodArg: '2026-03',
        expectedRevision: 'snapshot',
        kind: 'rent',
        actorMemberId: 'member-123456',
        memberIds: ['member-123456']
      }
    ])
  })

  test('close payment period rejects resident attempts to close another member', async () => {
    const repository = {
      ...onboardingRepository(),
      listHouseholdMembersByTelegramUserId: async () => [
        {
          id: 'member-123456',
          householdId: 'household-1',
          telegramUserId: '123456',
          displayName: 'Stan',
          status: 'active' as const,
          preferredLocale: null,
          householdDefaultLocale: 'ru' as const,
          rentShareWeight: 1,
          isAdmin: false
        }
      ]
    }
    const handler = createMiniAppClosePaymentPeriodHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => createFinanceServiceStub(),
      adHocNotificationService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/periods/close', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          expectedRevision: 'snapshot',
          period: '2026-03',
          kind: 'rent',
          memberIds: ['member-other']
        })
      })
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ ok: false, error: 'Admin access required' })
  })

  test('close payment period supports admin all-members close', async () => {
    const repository = onboardingRepository()
    const audit = createAuditNotificationServiceStub()
    const calls: Parameters<FinanceCommandService['closePaymentPeriod']>[0][] = []
    const financeService = {
      ...createFinanceServiceStub(),
      closePaymentPeriod: async (
        input: Parameters<FinanceCommandService['closePaymentPeriod']>[0]
      ) => {
        calls.push(input)
        return {
          period: input.periodArg,
          kind: input.kind,
          closedMembers: [],
          skippedMembers: [],
          dashboard: createDashboardStub()
        }
      }
    }
    const handler = createMiniAppClosePaymentPeriodHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService,
      adHocNotificationService,
      auditNotificationService: audit.service
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/periods/close', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          expectedRevision: 'snapshot',
          period: '2026-03',
          kind: 'utilities',
          allMembers: true
        })
      })
    )

    expect(response.status).toBe(200)
    expect(calls).toEqual([
      {
        periodArg: '2026-03',
        expectedRevision: 'snapshot',
        kind: 'utilities',
        actorMemberId: 'member-123456',
        allMembers: true
      }
    ])
    expect(audit.events).toEqual([])
  })

  test('resolve planned utility payment records the selected member action', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const audit = createAuditNotificationServiceStub()
    const liveCards = createLivePaymentCardServiceStub()
    const handler = createMiniAppResolveUtilityPlanHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => financeService,
      auditNotificationService: audit.service,
      livePaymentCardService: liveCards.service
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/resolve-planned', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          memberId: 'member-123456',
          period: '2026-03'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, authorized: true })
    expect(financeService.resolvedUtilityPlans).toEqual([
      {
        memberId: 'member-123456',
        actorMemberId: 'member-123456',
        periodArg: '2026-03'
      }
    ])
    expect(audit.events).toMatchObject([
      {
        householdId: 'household-1',
        actorMemberId: 'member-123456',
        actorDisplayName: 'Stan',
        category: 'plan_events',
        eventType: 'utility_plan.resolved',
        // Fallback only: the Notifications line is rendered from the metadata below.
        summaryText: 'Stan marked planned utilities paid (2026-03)',
        metadata: {
          period: '2026-03',
          memberId: 'member-123456',
          resolvedAssignments: [
            {
              memberId: 'member-123456',
              displayName: 'Stan',
              utilityBillId: 'utility-1',
              billName: 'Electricity',
              amountMinor: '12000',
              currency: 'GEL'
            }
          ]
        }
      }
    ])
    expect(liveCards.refreshes).toEqual([
      {
        householdId: 'household-1',
        kind: 'utilities',
        period: '2026-03'
      }
    ])
  })

  test('resolve planned utility payment supports an admin full-plan action', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const handler = createMiniAppResolveUtilityPlanHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/resolve-planned', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          allMembers: true,
          period: '2026-03'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, authorized: true })
    expect(financeService.resolvedUtilityPlans).toEqual([
      {
        allMembers: true,
        actorMemberId: 'member-123456',
        periodArg: '2026-03'
      }
    ])
  })

  test('resolve planned utility payment returns 409 when no active plan exists', async () => {
    const repository = onboardingRepository()
    const audit = createAuditNotificationServiceStub()
    const financeService = {
      ...createFinanceServiceStub(),
      resolveUtilityBillAsPlanned: async function (
        input: Parameters<FinanceCommandService['resolveUtilityBillAsPlanned']>[0]
      ) {
        this.resolvedUtilityPlans.push(input)
        return null
      }
    }
    const handler = createMiniAppResolveUtilityPlanHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => financeService,
      auditNotificationService: audit.service
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/resolve-planned', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          memberId: 'member-123456',
          period: '2026-03'
        })
      })
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      ok: false,
      authorized: true,
      error: 'No active utility plan is available for this member'
    })
    expect(financeService.resolvedUtilityPlans).toEqual([
      {
        memberId: 'member-123456',
        actorMemberId: 'member-123456',
        periodArg: '2026-03'
      }
    ])
    expect(audit.events).toEqual([])
  })

  test('an admin can remove a vendor payment mark', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const handler = createMiniAppDeleteUtilityVendorPaymentHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/vendor-payment/delete', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          vendorPaymentId: 'fact-1'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, authorized: true })
    expect(financeService.deletedVendorPaymentFactIds).toContain('fact-1')
  })

  test('removing an unknown vendor payment mark reports not found', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const handler = createMiniAppDeleteUtilityVendorPaymentHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/vendor-payment/delete', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          vendorPaymentId: 'missing-fact'
        })
      })
    )

    expect(response.status).toBe(404)
  })

  test('a bill payment passes its answer through, and a refusal says why', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const handler = createMiniAppRecordUtilityVendorPaymentHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService
    })
    const post = (body: Record<string, unknown>) =>
      handler.handler(
        new Request('http://localhost/api/miniapp/billing/utilities/vendor-payment', {
          method: 'POST',
          headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
          body: JSON.stringify({ initData: initData(), utilityBillId: 'utility-1', ...body })
        })
      )
    const requestId = '00000000-0000-4000-8000-0000000000d1'

    expect(
      (
        await post({
          amountMajor: '80.66',
          requestId,
          beyondShare: 'gift',
          expectedBeyondMinor: '7830'
        })
      ).status
    ).toBe(200)
    expect(financeService.utilityVendorPayments.at(-1)).toMatchObject({
      requestId,
      beyondShare: 'gift',
      expectedBeyondMinor: 7830n
    })

    financeService.recordUtilityVendorPayment = async () => {
      throw new BillPaymentError('The plan changed; check the new figures', 'plan_changed')
    }
    const refused = await post({ amountMajor: '80.66', requestId, expectedBeyondMinor: '0' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ ok: false, reason: 'plan_changed' })
    expect((await post({ requestId: 'not-a-uuid', expectedBeyondMinor: '0' })).status).toBe(400)
    // Without an attempt id or the figure it was shown, nothing gets through.
    expect((await post({ amountMajor: '80.66', expectedBeyondMinor: '0' })).status).toBe(400)
    expect((await post({ amountMajor: '80.66', requestId })).status).toBe(400)
  })

  test('a bill payment tells the household which bill, how much and what is left', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const audit = createAuditNotificationServiceStub()
    financeService.recordUtilityVendorPayment = async () => ({
      period: '2026-03',
      settledJustNow: false,
      plan: null,
      beyondMinor: 7830n,
      giftMinor: 7830n,
      replayed: false,
      saved: {
        billName: 'Gas',
        amount: Money.fromMinor(8066n, 'GEL'),
        billLeft: Money.fromMinor(20000n, 'GEL')
      }
    })
    const handler = createMiniAppRecordUtilityVendorPaymentHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService,
      auditNotificationService: audit.service
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/vendor-payment', {
        method: 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
        body: JSON.stringify({
          initData: initData(),
          utilityBillId: 'utility-1',
          amountMajor: '80.66',
          requestId: '00000000-0000-4000-8000-0000000000d2',
          beyondShare: 'gift',
          expectedBeyondMinor: '7830'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(audit.events).toHaveLength(1)
    expect(audit.events[0]).toMatchObject({
      eventType: 'utility_vendor_payment.recorded',
      metadata: {
        billName: 'Gas',
        amountMinor: '8066',
        currency: 'GEL',
        billLeftMinor: '20000',
        giftMinor: '7830',
        period: '2026-03',
        payerDisplayName: expect.any(String)
      }
    })
  })

  test('custom vendor payment supports admin acting for another member', async () => {
    const repository = onboardingRepository()
    const financeService = createFinanceServiceStub()
    const liveCards = createLivePaymentCardServiceStub()
    const handler = createMiniAppRecordUtilityVendorPaymentHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({
        repository
      }),
      financeServiceForHousehold: () => financeService,
      livePaymentCardService: liveCards.service
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/vendor-payment', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          initData: initData(),
          utilityBillId: 'utility-1',
          payerMemberId: 'member-999',
          amountMajor: '45.50',
          currency: 'GEL',
          period: '2026-03',
          requestId: '00000000-0000-4000-8000-0000000000d2',
          expectedBeyondMinor: '0'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      authorized: true,
      beyondMinor: '0',
      giftMinor: '0'
    })
    expect(financeService.utilityVendorPayments).toEqual([
      {
        utilityBillId: 'utility-1',
        payerMemberId: 'member-999',
        actorMemberId: 'member-123456',
        amountArg: '45.50',
        currencyArg: 'GEL',
        periodArg: '2026-03',
        requestId: '00000000-0000-4000-8000-0000000000d2',
        expectedBeyondMinor: 0n
      }
    ])
    expect(liveCards.refreshes).toEqual([
      {
        householdId: 'household-1',
        kind: 'utilities',
        period: '2026-03'
      }
    ])
  })

  test('previews a utility plan redraw without applying it', async () => {
    const repository = onboardingRepository()
    const calls: string[] = []
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () => {
        calls.push('generate')
        return createDashboardStub()
      },
      previewUtilityBillingPlanRefresh: async () => {
        calls.push('preview')
        return createDashboardStub()
      },
      refreshUtilityBillingPlan: async () => {
        calls.push('apply')
        return createDashboardStub()
      }
    } as unknown as FinanceCommandService
    const handler = createMiniAppRefreshUtilityPlanHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/refresh-plan', {
        method: 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
        body: JSON.stringify({ initData: initData(), period: '2026-03' })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, authorized: true, applied: false })
    // Looking at a redraw must not be the thing that performs it.
    expect(calls).toEqual(['generate', 'preview'])
  })

  test('applies a utility plan redraw only when asked to', async () => {
    const repository = onboardingRepository()
    const calls: string[] = []
    const financeService = {
      ...createFinanceServiceStub(),
      generateDashboard: async () => createDashboardStub(),
      previewUtilityBillingPlanRefresh: async () => createDashboardStub(),
      refreshUtilityBillingPlan: async () => {
        calls.push('apply')
        return createDashboardStub()
      }
    } as unknown as FinanceCommandService
    const handler = createMiniAppRefreshUtilityPlanHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: () => financeService
    })

    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/billing/utilities/refresh-plan', {
        method: 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
        body: JSON.stringify({ initData: initData(), period: '2026-03', apply: true })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, applied: true })
    expect(calls).toEqual(['apply'])
  })
})

describe('mini app contributions', () => {
  test('adds as the signed-in member and names everyone in the reply', async () => {
    const calls: unknown[] = []
    const handler = createMiniAppContributionsHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository: onboardingRepository() }),
      financeServiceForHousehold: () => ({
        ...createFinanceServiceStub(),
        listMembers: async () =>
          [
            { id: 'member-123456', displayName: 'Стас' },
            { id: 'member-2', displayName: 'Алиса' }
          ] as never,
        contributions: {
          prepare: async () => {
            throw new Error('unused')
          },
          execute: async (actor, command) => {
            calls.push({ actor, command })
            return {
              periods: ['2026-12', '2027-01'],
              contributions: [
                {
                  id: '00000000-0000-4000-8000-0000000000c1',
                  memberId: 'member-123456',
                  amountMinor: 3000n,
                  currency: 'GEL',
                  period: '2026-12',
                  note: 'газ',
                  shares: [{ memberId: 'member-2', amountMinor: 3000n }],
                  createdAt: '2026-12-07T12:00:00.000Z',
                  canDelete: true
                }
              ]
            }
          }
        }
      })
    })
    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/contributions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          initData: initData(),
          action: 'add',
          id: '00000000-0000-4000-8000-0000000000c1',
          memberId: 'someone-else',
          amountMajor: '30',
          period: '2026-12',
          note: 'газ'
        })
      })
    )

    expect(response.status).toBe(200)
    expect(calls).toEqual([
      {
        actor: 'member-123456',
        command: {
          action: 'add',
          id: '00000000-0000-4000-8000-0000000000c1',
          amountMajor: '30',
          period: '2026-12',
          note: 'газ'
        }
      }
    ])
    expect(await response.json()).toMatchObject({
      ok: true,
      periods: ['2026-12', '2027-01'],
      contributions: [
        {
          displayName: 'Стас',
          amountMinor: '3000',
          shares: [{ memberId: 'member-2', displayName: 'Алиса', amountMinor: '3000' }]
        }
      ]
    })
  })

  test('refuses a malformed command before touching finance', async () => {
    let executed = false
    const handler = createMiniAppContributionsHandler({
      allowedOrigins: [],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository: onboardingRepository() }),
      financeServiceForHousehold: () => {
        executed = true
        return createFinanceServiceStub()
      }
    })
    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/contributions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ initData: initData(), action: 'add', id: 'x', amountMajor: 30 })
      })
    )
    expect(response.status).toBe(400)
    expect(executed).toBe(false)
  })
})

describe('mini app repayments', () => {
  test('takes household and actor from the authenticated session, ignoring client impersonation fields', async () => {
    const repository = onboardingRepository()
    const original = repository.listHouseholdMembersByTelegramUserId
    repository.listHouseholdMembersByTelegramUserId = async (id) =>
      (await original(id)).map((member) => ({ ...member, isAdmin: false }))
    const calls: unknown[] = []
    const handler = createMiniAppRepaymentsHandler({
      allowedOrigins: ['http://localhost:5173'],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository }),
      financeServiceForHousehold: (householdId) => {
        calls.push(householdId)
        return {
          ...createFinanceServiceStub(),
          repayments: {
            execute: async (actor, command) => {
              calls.push({ actor, command })
              return []
            }
          }
        }
      }
    })
    const response = await handler.handler(
      new Request('http://localhost/api/miniapp/repayments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          initData: initData(),
          action: 'transfer',
          id: '00000000-0000-4000-8000-000000000002',
          fromMemberId: 'someone-else',
          householdId: 'foreign-house',
          toMemberId: 'member-2',
          amountMajor: '50',
          occurredOn: '2026-01-01'
        })
      })
    )
    expect(response.status).toBe(200)
    expect(calls).toEqual([
      'household-1',
      {
        actor: 'member-123456',
        command: {
          action: 'transfer',
          id: '00000000-0000-4000-8000-000000000002',
          toMemberId: 'member-2',
          amountMajor: '50',
          occurredOn: '2026-01-01'
        }
      }
    ])
  })
  test('rejects unauthenticated requests and malformed commands before executing finance actions', async () => {
    let executed = false
    const handler = createMiniAppRepaymentsHandler({
      allowedOrigins: [],
      botToken: 'test-bot-token',
      onboardingService: createHouseholdOnboardingService({ repository: onboardingRepository() }),
      financeServiceForHousehold: () => {
        executed = true
        return createFinanceServiceStub()
      }
    })
    for (const body of [
      { action: 'list' },
      { initData: 'invalid', action: 'list' },
      { initData: initData(), action: 'transfer', id: 'x', amountMajor: 50 }
    ]) {
      const response = await handler.handler(
        new Request('http://localhost/api/miniapp/repayments', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
      )
      expect(response.status).toBeGreaterThanOrEqual(400)
    }
    expect(executed).toBe(false)
  })
})

import type {
  AdHocNotificationService,
  FinanceCommandService,
  FinanceDashboard,
  HouseholdOnboardingService
} from '@household/application'
import { Money } from '@household/domain'
import type { Logger } from '@household/observability'
import type { HouseholdConfigurationRepository } from '@household/ports'

import {
  allowedMiniAppOrigin,
  createMiniAppSessionService,
  miniAppErrorResponse,
  miniAppJsonResponse,
  readMiniAppRequestPayload
} from './miniapp-auth'
import { serializePurchaseReviewSummary } from './miniapp-purchase-review'

export function createMiniAppDashboardHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  adHocNotificationService: AdHocNotificationService
  onboardingService: HouseholdOnboardingService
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
        const payload = await readMiniAppRequestPayload(request)
        if (!payload.initData) {
          return miniAppJsonResponse({ ok: false, error: 'Missing initData' }, 400, origin)
        }

        const session = await sessionService.authenticate(payload)
        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (!session.authorized) {
          return miniAppJsonResponse(
            {
              ok: true,
              authorized: false,
              onboarding: session.onboarding
            },
            403,
            origin
          )
        }

        if (!session.member) {
          return miniAppJsonResponse(
            { ok: false, error: 'Authenticated session is missing member context' },
            500,
            origin
          )
        }

        const dashboard = await loadMiniAppDashboardPayload({
          householdId: session.member.householdId,
          viewerMemberId: session.member.id,
          financeService: options.financeServiceForHousehold(session.member.householdId),
          adHocNotificationService: options.adHocNotificationService,
          ...(options.householdConfigurationRepository
            ? {
                householdConfigurationRepository: options.householdConfigurationRepository
              }
            : {}),
          ...(payload.periodOverride ? { periodOverride: payload.periodOverride } : {}),
          ...(payload.todayOverride ? { todayOverride: payload.todayOverride } : {})
        })

        if (!dashboard) {
          return miniAppJsonResponse(
            { ok: false, error: 'No billing cycle available' },
            404,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            dashboard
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

export async function loadMiniAppDashboardPayload(input: {
  householdId: string
  viewerMemberId: string
  financeService: FinanceCommandService
  adHocNotificationService: AdHocNotificationService
  householdConfigurationRepository?: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdUtilityCategories'
  >
  periodOverride?: string
  todayOverride?: string
  // A mutation that already produced a dashboard for this period passes it here rather
  // than paying for a second build; the dashboard is the most expensive read in the app.
  prebuiltDashboard?: FinanceDashboard | undefined
}) {
  const dashboardPromise = input.prebuiltDashboard
    ? Promise.resolve(input.prebuiltDashboard)
    : input.financeService.generateDashboard(
        input.periodOverride,
        input.todayOverride ? { todayOverride: input.todayOverride } : {}
      )
  const [dashboard, notifications, utilityCategories, cycleHistory, purchaseReviews] =
    await Promise.all([
      dashboardPromise,
      input.adHocNotificationService.listUpcomingNotifications({
        audience: 'personal',
        householdId: input.householdId,
        viewerMemberId: input.viewerMemberId
      }),
      input.householdConfigurationRepository
        ? input.householdConfigurationRepository.listHouseholdUtilityCategories(input.householdId)
        : Promise.resolve([]),
      // Generation can open/close a cycle and materialize snapshots. History must see
      // that completed state, while notifications/categories can load independently.
      dashboardPromise.then((generated) =>
        generated ? input.financeService.listCycleHistory() : []
      ),
      // After generation too: reading a bill can release it, and then it is not reviewed.
      dashboardPromise.then((generated) =>
        generated ? input.financeService.purchaseReviews.overview(input.viewerMemberId) : []
      )
    ])
  if (!dashboard) {
    return null
  }

  const nameOf = (memberId: string) =>
    dashboard.members.find((member) => member.memberId === memberId)?.displayName ?? '—'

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
    totalDueMajor: dashboard.totalDue.toMajorString(),
    totalPaidMajor: dashboard.totalPaid.toMajorString(),
    totalRemainingMajor: dashboard.totalRemaining.toMajorString(),
    billingStage: dashboard.billingStage,
    ...(dashboard.purchaseReview
      ? {
          purchaseReview: {
            kind: dashboard.purchaseReview.kind,
            period: dashboard.purchaseReview.billingPeriod
          }
        }
      : {}),
    // Every bill under review, not only this month's: one still held from last month,
    // and the next one, whose purchases can be checked as they come in.
    purchaseReviews: purchaseReviews.map((summary) =>
      serializePurchaseReviewSummary(summary, nameOf)
    ),
    balanceUpdatePending: dashboard.balanceUpdatePending ?? false,
    rentSourceAmountMajor: dashboard.rentSourceAmount.toMajorString(),
    rentSourceCurrency: dashboard.rentSourceAmount.currency,
    rentDisplayAmountMajor: dashboard.rentDisplayAmount.toMajorString(),
    rentFxRateMicros: dashboard.rentFxRateMicros?.toString() ?? null,
    rentFxEffectiveDate: dashboard.rentFxEffectiveDate,
    utilityBillingPlan: dashboard.utilityBillingPlan
      ? {
          version: dashboard.utilityBillingPlan.version,
          status: dashboard.utilityBillingPlan.status,
          dueDate: dashboard.utilityBillingPlan.dueDate,
          updatedFromVersion: dashboard.utilityBillingPlan.updatedFromVersion,
          reason: dashboard.utilityBillingPlan.reason,
          categories: dashboard.utilityBillingPlan.categories.map((category) => ({
            utilityBillId: category.utilityBillId,
            billName: category.billName,
            billTotalMajor: category.billTotal.toMajorString(),
            assignedAmountMajor: category.assignedAmount.toMajorString(),
            remainingAmountMajor: category.remainingAmount.toMajorString(),
            assignedMemberId: category.assignedMemberId,
            assignedDisplayName: category.assignedDisplayName,
            paidAmountMajor: category.paidAmount.toMajorString(),
            isFullAssignment: category.isFullAssignment,
            splitGroupId: category.splitGroupId
          })),
          memberSummaries: dashboard.utilityBillingPlan.memberSummaries.map((summary) => ({
            memberId: summary.memberId,
            displayName: summary.displayName,
            fairShareMajor: summary.fairShare.toMajorString(),
            vendorPaidMajor: summary.vendorPaid.toMajorString(),
            assignedThisCycleMajor: summary.assignedThisCycle.toMajorString(),
            projectedDeltaAfterPlanMajor: summary.projectedDeltaAfterPlan.toMajorString(),
            roundingMajor: summary.rounding?.toMajorString() ?? '0.00'
          })),
          vendorPayments: (dashboard.utilityBillingPlan.vendorPayments ?? []).map((payment) => ({
            id: payment.id,
            utilityBillId: payment.utilityBillId,
            billName: payment.billName,
            payerMemberId: payment.payerMemberId,
            payerDisplayName: payment.payerDisplayName,
            amountMajor: payment.amount.toMajorString(),
            giftMajor: payment.gift.toMajorString(),
            recordedByMemberId: payment.recordedByMemberId,
            fromPaymentRecord: payment.fromPaymentRecord,
            matchedPlan: payment.matchedPlan,
            recordedAt: payment.recordedAt.toString()
          }))
        }
      : null,
    rentBillingState: {
      dueDate: dashboard.rentBillingState.dueDate,
      paymentDestinations: dashboard.rentBillingState.paymentDestinations,
      memberSummaries: dashboard.rentBillingState.memberSummaries.map((summary) => ({
        memberId: summary.memberId,
        displayName: summary.displayName,
        dueMajor: summary.due.toMajorString(),
        paidMajor: summary.paid.toMajorString(),
        remainingMajor: summary.remaining.toMajorString()
      }))
    },
    utilityCategories: utilityCategories
      .filter((category) => category.isActive)
      .sort((left, right) => left.sortOrder - right.sortOrder)
      .map((category) => ({
        slug: category.slug,
        name: category.name,
        providerName: category.providerName,
        customerNumber: category.customerNumber,
        paymentLink: category.paymentLink,
        note: category.note
      })),
    members: dashboard.members.map((line) => ({
      memberId: line.memberId,
      displayName: line.displayName,
      status: line.status,
      daysPresent: line.daysPresent ?? 0,
      predictedUtilityShareMajor: line.predictedUtilityShare?.toMajorString() ?? null,
      rentShareMajor: line.rentShare.toMajorString(),
      utilityShareMajor: line.utilityShare.toMajorString(),
      purchaseOffsetMajor: line.purchaseOffset.toMajorString(),
      netDueMajor: line.netDue.toMajorString(),
      paidMajor: line.paid.toMajorString(),
      remainingMajor: line.remaining.toMajorString(),
      overduePayments: line.overduePayments.map((overdue) => ({
        kind: overdue.kind,
        amountMajor: Money.fromMinor(overdue.amountMinor, dashboard.currency).toMajorString(),
        periods: overdue.periods
      })),
      explanations: line.explanations
    })),
    paymentPeriods: (dashboard.paymentPeriods ?? []).map((period) => ({
      period: period.period,
      utilityTotalMajor: period.utilityTotal.toMajorString(),
      hasOverdueBalance: period.hasOverdueBalance,
      isCurrentPeriod: period.isCurrentPeriod,
      kinds: period.kinds.map((kind) => ({
        kind: kind.kind,
        revision: kind.revision,
        totalDueMajor: kind.totalDue.toMajorString(),
        totalPaidMajor: kind.totalPaid.toMajorString(),
        totalRemainingMajor: kind.totalRemaining.toMajorString(),
        unresolvedMembers: kind.unresolvedMembers.map((member) => ({
          memberId: member.memberId,
          displayName: member.displayName,
          suggestedAmountMajor: member.suggestedAmount.toMajorString(),
          baseDueMajor: member.baseDue.toMajorString(),
          paidMajor: member.paid.toMajorString(),
          remainingMajor: member.remaining.toMajorString(),
          effectivelySettled: member.effectivelySettled
        }))
      }))
    })),
    cycleHistory: cycleHistory.map((cycle) => ({
      period: cycle.period,
      currency: cycle.currency,
      source: cycle.source,
      totalDueMajor: cycle.totalDue.toMajorString(),
      totalPaidMajor: cycle.totalPaid.toMajorString(),
      totalRemainingMajor: cycle.totalRemaining.toMajorString(),
      rentTotalMajor: cycle.rentTotal.toMajorString(),
      utilityTotalMajor: cycle.utilityTotal.toMajorString(),
      purchaseVolumeMajor: cycle.purchaseVolume.toMajorString(),
      purchaseCount: cycle.purchaseCount,
      members: cycle.members.map((member) => ({
        memberId: member.memberId,
        displayName: member.displayName,
        rentShareMajor: member.rentShare.toMajorString(),
        utilityShareMajor: member.utilityShare.toMajorString(),
        purchaseOffsetMajor: member.purchaseOffset.toMajorString(),
        netDueMajor: member.netDue.toMajorString(),
        paidMajor: member.paid.toMajorString(),
        remainingMajor: member.remaining.toMajorString()
      })),
      purchaseContributors: cycle.purchaseContributors.map((contributor) => ({
        memberId: contributor.memberId,
        displayName: contributor.displayName,
        amountMajor: contributor.amount.toMajorString(),
        purchaseCount: contributor.purchaseCount
      }))
    })),
    ledger: dashboard.ledger
      .filter((entry) => entry.kind !== 'transfer')
      .map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        memberId: entry.memberId,
        paymentKind: entry.paymentKind,
        isRoundingAdjustment: entry.isRoundingAdjustment ?? false,
        amountMajor: entry.amount.toMajorString(),
        currency: entry.currency,
        displayAmountMajor: entry.displayAmount.toMajorString(),
        displayCurrency: entry.displayCurrency,
        fxRateMicros: entry.fxRateMicros?.toString() ?? null,
        fxEffectiveDate: entry.fxEffectiveDate,
        actorDisplayName: entry.actorDisplayName,
        occurredAt: entry.occurredAt,
        ...(entry.kind === 'purchase'
          ? {
              payerMemberId: entry.payerMemberId ?? undefined,
              createdByMemberId: entry.createdByMemberId ?? null,
              purchaseSplitMode: entry.purchaseSplitMode ?? 'equal',
              ...(entry.billingPeriod ? { billingPeriod: entry.billingPeriod } : {}),
              ...(entry.billingPeriodOverridden ? { billingPeriodOverridden: true } : {}),
              hasRecordedAllocations: entry.hasRecordedAllocations ?? false,
              resolutionStatus: entry.resolutionStatus ?? 'unresolved',
              resolvedAt: entry.resolvedAt ?? null,
              outstandingByMember:
                entry.outstandingByMember?.map((outstanding) => ({
                  memberId: outstanding.memberId,
                  amountMajor: outstanding.amount.toMajorString()
                })) ?? [],
              purchaseParticipants:
                entry.purchaseParticipants?.map((participant) => ({
                  memberId: participant.memberId,
                  included: participant.included,
                  shareAmountMajor: participant.shareAmount?.toMajorString() ?? null,
                  displayShareAmountMajor: participant.displayShareAmount?.toMajorString() ?? null
                })) ?? []
            }
          : {})
      })),
    notifications: notifications.map((notification) => ({
      id: notification.id,
      summaryText: notification.notificationText,
      scheduledFor: notification.scheduledFor.toString(),
      status: notification.status,
      deliveryMode: notification.deliveryMode,
      dmRecipientMemberIds: notification.dmRecipientMemberIds,
      dmRecipientDisplayNames: notification.dmRecipientDisplayNames,
      creatorMemberId: notification.creatorMemberId,
      creatorDisplayName: notification.creatorDisplayName,
      assigneeMemberId: notification.assigneeMemberId,
      assigneeDisplayName: notification.assigneeDisplayName,
      canCancel: notification.canCancel,
      canEdit: notification.canEdit
    }))
  }
}

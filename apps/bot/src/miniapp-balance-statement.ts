import {
  buildBalanceStatement,
  type FinanceBalanceStatement,
  type FinanceCommandService,
  type HouseholdOnboardingService
} from '@household/application'
import { Money } from '@household/domain'
import type { Logger } from '@household/observability'

import {
  allowedMiniAppOrigin,
  createMiniAppSessionService,
  miniAppErrorResponse,
  miniAppJsonResponse,
  readMiniAppRequestPayload
} from './miniapp-auth'

function major(minor: bigint): string {
  return Money.fromMinor(minor, 'GEL').toMajorString()
}

/** The statement in the mini app's wire format: amounts as signed major strings. */
export function serializeBalanceStatement(statement: FinanceBalanceStatement) {
  return {
    period: statement.period,
    currency: statement.currency,
    policy: statement.policy,
    members: statement.members.map((member) => ({
      memberId: member.memberId,
      displayName: member.displayName,
      balanceMajor: major(member.balanceMinor),
      months: member.months.map((month) => ({
        period: month.period,
        openingMajor: major(month.openingMinor),
        closingMajor: major(month.closingMinor),
        purchasesMajor: major(month.purchasesMinor),
        transfersMajor: major(month.transfersMinor),
        settledOutsideMajor: major(month.settledOutsideMinor),
        contributionsMajor: major(month.contributionsMinor),
        settled: month.settled
          ? {
              kind: month.settled.kind,
              shareMajor: major(month.settled.shareMinor),
              paidMajor: major(month.settled.paidMinor),
              remainingMajor: major(month.settled.remainingMinor),
              amountMajor: major(month.settled.amountMinor)
            }
          : null,
        items: month.items.map((item) => ({
          kind: item.kind,
          sourceId: item.sourceId,
          title: item.title,
          amountMajor: major(item.amountMinor),
          purchaseAmountMajor:
            item.purchaseAmountMinor === null ? null : major(item.purchaseAmountMinor),
          payerMemberId: item.payerMemberId,
          payerDisplayName: item.payerDisplayName,
          occurredAt: item.occurredAt
        }))
      }))
    }))
  }
}

/**
 * Every member's purchase balance, month by month, for whoever in the household asks:
 * the numbers on /bill are shared, so is how they came about.
 */
export function createMiniAppBalanceStatementHandler(options: {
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
        if (!session.authorized || !session.member) {
          return miniAppJsonResponse({ ok: false, error: 'Access limited' }, 403, origin)
        }

        const dashboard = await options
          .financeServiceForHousehold(session.member.householdId)
          .generateDashboard()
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
            statement: serializeBalanceStatement(buildBalanceStatement(dashboard))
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

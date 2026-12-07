import type { FinanceDashboard } from '@household/application'
import { Money } from '@household/domain'

export const gel = (major: string) => Money.fromMajor(major, 'GEL')
const zero = Money.zero('GEL')

type LedgerEntry = FinanceDashboard['ledger'][number]

function purchase(input: {
  id: string
  title: string
  amount: string
  payer: string
  // The other members' shares; the payer keeps the rest.
  others: Record<string, string>
  billingPeriod?: string
  occurredAt: string
}): LedgerEntry {
  return {
    id: input.id,
    kind: 'purchase',
    title: input.title,
    memberId: input.payer,
    payerMemberId: input.payer,
    amount: gel(input.amount),
    currency: 'GEL',
    displayAmount: gel(input.amount),
    displayCurrency: 'GEL',
    fxRateMicros: null,
    fxEffectiveDate: null,
    actorDisplayName: null,
    occurredAt: input.occurredAt,
    paymentKind: null,
    billingPeriod: input.billingPeriod ?? '2026-12',
    originalShareByMember: Object.entries(input.others).map(([memberId, amount]) => ({
      memberId,
      amount: gel(amount)
    }))
  }
}

/**
 * A December utilities bill, shared by the /bill photo and the scheduled reminder tests.
 *
 * Three members, 100 ₾ utilities share each. This bill's purchases: soap 30 ₾ by C
 * split three ways, a shower head 14 ₾ by C with B, Georgian-titled soap 9 ₾ by A split
 * three ways. A carries −1 from before and C +1. C has paid already.
 */
export function utilitiesDashboard(
  overrides: { policy?: FinanceDashboard['paymentBalanceAdjustmentPolicy'] } = {}
) {
  const summary = (memberId: string, displayName: string, fair: string, paid = false) => ({
    memberId,
    displayName,
    fairShare: gel(fair),
    vendorPaid: paid ? gel(fair) : zero,
    assignedThisCycle: paid ? zero : gel(fair),
    projectedDeltaAfterPlan: zero
  })
  const member = (memberId: string, displayName: string, offset: string) =>
    ({
      memberId,
      displayName,
      utilityShare: gel('100'),
      purchaseOffset: gel(offset)
    }) as FinanceDashboard['members'][number]

  return {
    period: '2026-12',
    currency: 'GEL',
    paymentBalanceAdjustmentPolicy: overrides.policy ?? 'utilities',
    billingStage: 'utilities',
    utilityBillingPlan: {
      id: 'plan-1',
      version: 1,
      status: 'active',
      dueDate: '2026-12-05',
      updatedFromVersion: null,
      reason: null,
      categories: [
        {
          utilityBillId: 'gas',
          billName: 'Gas',
          billTotal: gel('300'),
          assignedAmount: gel('223'),
          remainingAmount: gel('223'),
          assignedMemberId: 'a',
          assignedDisplayName: 'Алиса',
          paidAmount: zero,
          isFullAssignment: false,
          splitGroupId: null
        }
      ],
      memberSummaries: [
        summary('a', 'Алиса', '103'),
        summary('b', 'Борис', '120'),
        summary('c', 'Вера', '77', true)
      ]
    },
    members: [member('a', 'Алиса', '3'), member('b', 'Борис', '20'), member('c', 'Вера', '-23')],
    paymentPeriods: [
      {
        period: '2026-12',
        utilityTotal: gel('300'),
        hasOverdueBalance: false,
        isCurrentPeriod: true,
        kinds: [
          {
            kind: 'utilities',
            totalDue: gel('300'),
            totalPaid: gel('77'),
            totalRemaining: gel('223'),
            unresolvedMembers: [
              {
                memberId: 'a',
                displayName: 'Алиса',
                suggestedAmount: gel('103'),
                baseDue: gel('103'),
                paid: zero,
                remaining: gel('103'),
                effectivelySettled: false
              },
              {
                memberId: 'b',
                displayName: 'Борис',
                suggestedAmount: gel('120'),
                baseDue: gel('120'),
                paid: zero,
                remaining: gel('120'),
                effectivelySettled: false
              }
            ]
          }
        ]
      }
    ],
    ledger: [
      purchase({
        id: 'p1',
        title: 'Мыло',
        amount: '30',
        payer: 'c',
        others: { a: '10', b: '10' },
        occurredAt: '2026-11-03T10:00:00Z'
      }),
      purchase({
        id: 'p2',
        title: 'Насадка на душ',
        amount: '14',
        payer: 'c',
        others: { b: '7' },
        occurredAt: '2026-11-04T10:00:00Z'
      }),
      purchase({
        id: 'p3',
        title: 'საპონი',
        amount: '9',
        payer: 'a',
        others: { b: '3', c: '3' },
        occurredAt: '2026-11-05T10:00:00Z'
      }),
      // Recorded after the bill closed: it waits for January.
      purchase({
        id: 'p4',
        title: 'Лампочка',
        amount: '8',
        payer: 'b',
        others: { a: '2.67', c: '2.66' },
        billingPeriod: '2027-01',
        occurredAt: '2026-12-02T10:00:00Z'
      })
    ]
  } as unknown as FinanceDashboard
}

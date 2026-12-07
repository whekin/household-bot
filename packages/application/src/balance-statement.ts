import type { FinanceBalanceMovement, FinanceDashboard } from './finance-command-service'

/** One purchase, transfer, outside repayment or contribution as it moved one member's balance. */
export interface FinanceBalanceStatementItem {
  kind: 'purchase' | 'transfer' | 'settled_outside' | 'contribution'
  sourceId: string | null
  title: string | null
  /** Plus raises what the member pays, minus lowers it. */
  amountMinor: bigint
  /**
   * The whole purchase and who paid it, when the ledger still lists it; for a
   * contribution, the whole contribution and who made it.
   */
  purchaseAmountMinor: bigint | null
  payerMemberId: string | null
  payerDisplayName: string | null
  occurredAt: string | null
}

export interface FinanceBalanceStatementMonth {
  period: string
  openingMinor: bigint
  closingMinor: bigint
  items: readonly FinanceBalanceStatementItem[]
  /** Shares in others' purchases (+) and what others owed for the member's own (−). */
  purchasesMinor: bigint
  transfersMinor: bigint
  settledOutsideMinor: bigint
  contributionsMinor: bigint
  /** The closed month's payment against the member's own base share. */
  settled: {
    kind: NonNullable<FinanceBalanceMovement['month']>['kind']
    shareMinor: bigint
    paidMinor: bigint
    remainingMinor: bigint
    amountMinor: bigint
  } | null
}

export interface FinanceBalanceStatementMember {
  memberId: string
  displayName: string
  /** Equals the member's `purchaseOffset` on the dashboard. */
  balanceMinor: bigint
  /** Oldest first. The last month is the open bill. */
  months: readonly FinanceBalanceStatementMonth[]
}

export interface FinanceBalanceStatement {
  period: string
  currency: FinanceDashboard['currency']
  policy: FinanceDashboard['paymentBalanceAdjustmentPolicy']
  members: readonly FinanceBalanceStatementMember[]
}

/**
 * Each member's purchase balance month by month, from the movements the dashboard
 * counted it from: what each bill's purchases added, what paying that month took off,
 * and the purchases behind every figure. It adds up to `purchaseOffset` by construction.
 */
export function buildBalanceStatement(dashboard: FinanceDashboard): FinanceBalanceStatement {
  const ledgerById = new Map(dashboard.ledger.map((entry) => [entry.id, entry]))
  const nameById = new Map(dashboard.members.map((member) => [member.memberId, member.displayName]))
  const movements = dashboard.balanceMovements ?? []

  const members = dashboard.members.map((member): FinanceBalanceStatementMember => {
    const byPeriod = new Map<string, FinanceBalanceMovement[]>()
    for (const movement of movements) {
      if (movement.memberId !== member.memberId) continue
      byPeriod.set(movement.period, [...(byPeriod.get(movement.period) ?? []), movement])
    }

    // The open bill always ends the statement, even a quiet one.
    if (!byPeriod.has(dashboard.period)) byPeriod.set(dashboard.period, [])
    let running = 0n
    const months = [...byPeriod.keys()]
      .toSorted((left, right) => left.localeCompare(right))
      .map((period): FinanceBalanceStatementMonth => {
        const list = byPeriod.get(period) ?? []
        const total = (kind: FinanceBalanceMovement['kind']) =>
          list
            .filter((movement) => movement.kind === kind)
            .reduce((sum, movement) => sum + movement.amountMinor, 0n)
        const settledMovement = list.find((movement) => movement.kind === 'month_settled')
        // The payer gets one movement per other member; the statement shows one line.
        const merged = new Map<
          string,
          FinanceBalanceMovement & {
            kind: FinanceBalanceStatementItem['kind']
          }
        >()
        for (const movement of list) {
          if (movement.kind === 'month_settled') continue
          const key = `${movement.kind}:${movement.sourceId ?? ''}`
          const seen = merged.get(key)
          merged.set(
            key,
            seen
              ? { ...seen, amountMinor: seen.amountMinor + movement.amountMinor }
              : { ...movement, kind: movement.kind }
          )
        }
        const items = [...merged.values()]
          .filter((movement) => movement.amountMinor !== 0n)
          .map((movement): FinanceBalanceStatementItem => {
            const entry = movement.sourceId ? ledgerById.get(movement.sourceId) : undefined
            const payerMemberId =
              movement.byMemberId ?? entry?.payerMemberId ?? entry?.memberId ?? null
            return {
              kind: movement.kind,
              sourceId: movement.sourceId,
              title: movement.title,
              amountMinor: movement.amountMinor,
              purchaseAmountMinor:
                movement.sourceAmountMinor ?? entry?.displayAmount.amountMinor ?? null,
              payerMemberId,
              payerDisplayName: payerMemberId
                ? (nameById.get(payerMemberId) ?? entry?.actorDisplayName ?? null)
                : null,
              occurredAt: movement.occurredAt ?? entry?.occurredAt ?? null
            }
          })
          .toSorted((left, right) => (left.occurredAt ?? '').localeCompare(right.occurredAt ?? ''))

        const openingMinor = running
        running += list.reduce((sum, movement) => sum + movement.amountMinor, 0n)
        return {
          period,
          openingMinor,
          closingMinor: running,
          items,
          purchasesMinor: total('purchase'),
          transfersMinor: total('transfer'),
          settledOutsideMinor: total('settled_outside'),
          contributionsMinor: total('contribution'),
          settled: settledMovement?.month
            ? { ...settledMovement.month, amountMinor: settledMovement.amountMinor }
            : null
        }
      })

    return {
      memberId: member.memberId,
      displayName: member.displayName,
      balanceMinor: running,
      months
    }
  })

  return {
    period: dashboard.period,
    currency: dashboard.currency,
    policy: dashboard.paymentBalanceAdjustmentPolicy,
    members
  }
}

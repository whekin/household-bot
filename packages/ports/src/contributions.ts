import type { CurrencyCode } from '@household/domain'

/**
 * Money a member adds to a month's bill beyond their own share, with no refund: their
 * amount for that bill goes up by it, the others' go down by the split saved with it.
 */
export interface UtilityContribution {
  id: string
  memberId: string
  amountMinor: bigint
  currency: CurrencyCode
  /** The bill it goes into, YYYY-MM. */
  period: string
  note: string | null
  /** How much each other member's amount goes down; adds up to amountMinor. */
  shares: readonly { memberId: string; amountMinor: bigint }[]
  /** The bill payment it came out of (what was paid beyond one's share), if any. */
  vendorPaymentFactId?: string | null
  createdAt: string
}

/** What a contribution was checked against: the open month's payments and contributions. */
export interface ContributionExpectedState {
  cycleId: string
  factIds: readonly string[]
  contributionIds: readonly string[]
}

export interface ContributionRepository {
  listContributions(): Promise<readonly UtilityContribution[]>
  /**
   * Idempotent on id: the same details again return the stored record. With
   * `expected`, a new one is saved only if the month's provider payments and
   * contributions are still the ones it was checked against.
   */
  addContribution(
    input: Omit<UtilityContribution, 'createdAt'>,
    expected?: ContributionExpectedState
  ): Promise<UtilityContribution>
  deleteContribution(id: string): Promise<boolean>
}

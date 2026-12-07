import type { MiniAppContribution, MiniAppDashboard } from '@/api'

/**
 * What the form shows before saving: the contributor's amount goes up by the whole
 * contribution, the others' go down by an equal part. Only a preview; the server's
 * split is the one that counts.
 */
export type ContributionPreview = {
  amountMinor: bigint
  others: number
  /** The smallest and largest part one other member's amount goes down by. */
  eachMinMinor: bigint
  eachMaxMinor: bigint
}

/** Members who share the bill with the contributor: everyone else still living there. */
export function contributionPeers(
  dashboard: Pick<MiniAppDashboard, 'members'>,
  memberId: string
): MiniAppDashboard['members'] {
  return dashboard.members.filter(
    (member) => member.memberId !== memberId && (member.status ?? 'active') === 'active'
  )
}

export function contributionPreview(
  amountMinor: bigint,
  others: number
): ContributionPreview | null {
  if (amountMinor <= 0n || others <= 0) return null
  const count = BigInt(others)
  const base = amountMinor / count
  return {
    amountMinor,
    others,
    eachMinMinor: base,
    eachMaxMinor: amountMinor % count === 0n ? base : base + 1n
  }
}

/** Newest first, so what was just added sits on top. */
export function sortContributions(
  contributions: readonly MiniAppContribution[]
): MiniAppContribution[] {
  return contributions.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
}

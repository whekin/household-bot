import type { Copy } from '@/i18n'

export type MemberStatus = 'active' | 'away' | 'left'

export function daysInPeriod(period: string | null | undefined): number {
  const match = period?.match(/^(\d{4})-(\d{2})$/)
  if (!match) return 31
  const year = Number(match[1])
  const month = Number(match[2])
  return new Date(year, month, 0).getDate()
}

export function defaultPresenceDaysForStatus(
  status: MemberStatus,
  period: string | null | undefined
): number {
  return status === 'active' ? daysInPeriod(period) : 0
}

export function memberStatusLabel(status: MemberStatus, copy: Copy): string {
  if (status === 'active') return copy.memberStatusActive
  if (status === 'away') return copy.memberStatusAway
  return copy.memberStatusLeft
}

/** Millionths of a dollar to cents, rounded up so that any spend shows. */
export function microUsdToCents(microUsd: bigint): bigint {
  return (microUsd + 9_999n) / 10_000n
}

export type FactDraft = {
  key: string
  title: string
  body: string
}

/**
 * What the sheet has to save, against the facts it opened with: a fact added or edited
 * elsewhere since then is not this sheet's to delete or overwrite.
 */
export function factChanges(opened: readonly FactDraft[], drafts: readonly FactDraft[]) {
  const kept = new Set(drafts.map((draft) => draft.key.trim()))
  return {
    removedKeys: opened.map((fact) => fact.key).filter((key) => !kept.has(key)),
    changed: drafts
      .map((draft) => ({
        key: draft.key.trim(),
        title: draft.title.trim(),
        body: draft.body.trim()
      }))
      .filter(
        (draft) =>
          draft.title &&
          draft.body &&
          !opened.some(
            (fact) =>
              fact.key === draft.key && fact.title === draft.title && fact.body === draft.body
          )
      )
      .map(({ key, ...draft }) => (key ? { key, ...draft } : draft))
  }
}

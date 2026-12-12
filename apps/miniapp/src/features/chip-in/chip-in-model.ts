import { chipInCapMinor, chipInShares, type ChipInChoice, type ChipInAsk } from '@household/domain'

import type { MiniAppChipIn, MiniAppChipInAsk } from '@/api'
import { majorStringToMinor, minorToMajorString } from '@/lib/money'

export const FRACTION_GLYPHS: Record<number, string> = { 2: '½', 3: '⅓', 4: '¼', 5: '⅕', 6: '⅙' }

function domainAsk(ask: MiniAppChipInAsk): ChipInAsk {
  return ask.kind === 'amount'
    ? { kind: 'amount', amountMinor: majorStringToMinor(ask.amountMajor) }
    : ask
}

export type AskOption = {
  key: 'none' | 'third' | 'quarter' | 'amount'
  ask: MiniAppChipInAsk | null
  /** The ask may only go down: options that would raise it are off. */
  allowed: boolean
}

/** The payer's ask choices, each marked whether it would lower the current ask. */
export function askOptions(chipIn: MiniAppChipIn): AskOption[] {
  const total = majorStringToMinor(chipIn.amountMajor)
  const current = chipIn.capMajor === null ? null : majorStringToMinor(chipIn.capMajor)
  const fits = (ask: MiniAppChipInAsk) => {
    const cap = chipInCapMinor(total, domainAsk(ask))
    return current === null || (cap !== null && cap <= current)
  }
  const none: MiniAppChipInAsk = { kind: 'none' }
  const third: MiniAppChipInAsk = { kind: 'fraction', denominator: 3 }
  const quarter: MiniAppChipInAsk = { kind: 'fraction', denominator: 4 }
  return [
    { key: 'none', ask: none, allowed: fits(none) },
    { key: 'third', ask: third, allowed: fits(third) },
    { key: 'quarter', ask: quarter, allowed: fits(quarter) },
    { key: 'amount', ask: null, allowed: true }
  ]
}

export function currentAskKey(chipIn: MiniAppChipIn): AskOption['key'] {
  if (chipIn.ask.kind === 'none') return 'none'
  if (chipIn.ask.kind === 'amount') return 'amount'
  if (chipIn.ask.denominator === 3) return 'third'
  if (chipIn.ask.denominator === 4) return 'quarter'
  return 'amount'
}

/** The viewer's place in it: their answer, what they pay, and how far a own amount may go. */
export function viewerState(chipIn: MiniAppChipIn, memberId: string) {
  const me = chipIn.members.find((member) => member.memberId === memberId) ?? null
  // The generic "one more joins" amount still includes my old fixed answer.
  let equalMajor = me?.answer === 'equal' ? me.shareMajor : chipIn.equalNextMajor
  if (!chipIn.replacement && me?.answer === 'amount') {
    const choices = new Map<string, ChipInChoice>()
    for (const member of chipIn.members) {
      if (member.answer === 'equal' || member.memberId === memberId)
        choices.set(member.memberId, { kind: 'equal' })
      else if (member.answer === 'amount')
        choices.set(member.memberId, {
          kind: 'amount',
          amountMinor: majorStringToMinor(member.shareMajor)
        })
    }
    equalMajor = minorToMajorString(
      chipInShares({
        totalMinor: majorStringToMinor(chipIn.amountMajor),
        payerId: chipIn.payerMemberId,
        ask: domainAsk(chipIn.ask),
        choices
      }).get(memberId)!
    )
  }
  const othersFixedMinor = chipIn.members
    .filter((member) => member.memberId !== memberId && member.answer === 'amount')
    .reduce((sum, member) => sum + majorStringToMinor(member.shareMajor), 0n)
  const totalMinor = majorStringToMinor(chipIn.amountMajor)
  return {
    isPayer: chipIn.payerMemberId === memberId,
    answer: me?.answer ?? 'pending',
    shareMajor: me?.shareMajor ?? '0.00',
    equalMajor: chipIn.replacement?.equalMajor ?? equalMajor,
    maxOwnMajor:
      chipIn.replacement?.maxOwnMajor ?? minorToMajorString(totalMinor - othersFixedMinor)
  }
}

/** How much of the price is covered by the others, 0 to 1. */
export function collectedRatio(chipIn: MiniAppChipIn): number {
  const total = majorStringToMinor(chipIn.amountMajor)
  if (total <= 0n) return 0
  return Number((majorStringToMinor(chipIn.collectedMajor) * 1000n) / total) / 1000
}

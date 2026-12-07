import { formatMoneyDisplay } from '@household/domain'

import type { BotLocale } from './i18n'

// How a utilities amount comes about, as one equation: share, then this bill's
// purchases, then what carries over, then rounding to whole lari. The /bill picture and the unpaid digest both say
// it in these words, so the same number reads the same everywhere.

const words = {
  ru: {
    // What a member paid toward the others' part, by choice.
    treat: 'простава',
    rounding: 'округление',
    share: 'Доля',
    utilitiesShare: 'Коммуналка: доля',
    purchases: 'покупки',
    carry: 'перенос',
    paid: 'оплачено'
  },
  en: {
    treat: 'treat',
    rounding: 'rounding',
    share: 'Share',
    utilitiesShare: 'Utilities: share',
    purchases: 'purchases',
    carry: 'carried',
    paid: 'paid'
  }
} satisfies Record<BotLocale, Record<string, string>>

export function formatAmountBreakdown(input: {
  locale: BotLocale
  currency: Parameters<typeof formatMoneyDisplay>[1]
  shareMinor: bigint
  purchasesMinor: bigint
  /** What the member paid toward the others' part (+); the others' shares already hold theirs. */
  ownContributionMinor?: bigint
  carryMinor: bigint
  /** Rounding the amount to whole lari: up (+) or down (−). */
  roundingMinor?: bigint
  /** Already paid toward the amount; left out when zero. */
  paidMinor?: bigint
  /** Names the bill, for when the line sits next to other kinds of payment. */
  named?: boolean
}): string {
  const t = words[input.locale]
  const money = (minor: bigint) =>
    formatMoneyDisplay(minor, input.currency, input.locale).replaceAll(' ', '\u00a0')
  // Non-breaking inside a term, so a wrapped line never ends on a bare sign.
  const term = (label: string, minor: bigint) =>
    minor === 0n
      ? []
      : [`${minor < 0n ? '−' : '+'}\u00a0${label}\u00a0${money(minor < 0n ? -minor : minor)}`]
  const equation = [
    `${input.named ? t.utilitiesShare : t.share} ${money(input.shareMinor)}`,
    ...term(t.purchases, input.purchasesMinor),
    ...term(t.treat, input.ownContributionMinor ?? 0n),
    ...term(t.carry, input.carryMinor),
    ...term(t.rounding, input.roundingMinor ?? 0n)
  ].join(' ')
  const paid = input.paidMinor ?? 0n
  return paid > 0n ? `${equation} · ${t.paid} ${money(paid)}` : equation
}

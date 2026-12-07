import { DOMAIN_ERROR_CODE, DomainError } from './errors'

/**
 * A purchase the payer bought without asking: the others chip in if they want to.
 *
 * The payer covers what nobody takes. Each other member either chips in "equal" (the
 * same as the payer, but never more than the payer's ask), a fixed amount of their
 * own, or declines. Fixed amounts come off first; what is left is split evenly
 * between the payer and everyone on "equal", capped at the ask. The payer keeps the
 * tetri that do not divide, so everyone else sees a round share.
 */

/** How much the payer asks of each member at most: nothing, a part of the price, or an amount. */
export type ChipInAsk =
  | { kind: 'none' }
  | { kind: 'fraction'; denominator: number }
  | { kind: 'amount'; amountMinor: bigint }

export type ChipInChoice =
  | { kind: 'equal' }
  | { kind: 'amount'; amountMinor: bigint }
  | { kind: 'declined' }

export const CHIP_IN_FRACTIONS: readonly number[] = [2, 3, 4, 5, 6]

function invalid(message: string): never {
  throw new DomainError(DOMAIN_ERROR_CODE.INVALID_SETTLEMENT_INPUT, message)
}

/** The most one member is asked for; null when there is no limit. */
export function chipInCapMinor(totalMinor: bigint, ask: ChipInAsk): bigint | null {
  if (ask.kind === 'none') return null
  if (ask.kind === 'fraction') {
    if (!CHIP_IN_FRACTIONS.includes(ask.denominator)) invalid('Unsupported chip-in fraction')
    return totalMinor / BigInt(ask.denominator)
  }
  if (ask.amountMinor <= 0n) invalid('Chip-in ask must be positive')
  return ask.amountMinor < totalMinor ? ask.amountMinor : totalMinor
}

/** Whether `next` asks no more of anyone than `current`: the ask may only go down. */
export function chipInAskIsLower(totalMinor: bigint, current: ChipInAsk, next: ChipInAsk): boolean {
  const currentCap = chipInCapMinor(totalMinor, current)
  const nextCap = chipInCapMinor(totalMinor, next)
  if (currentCap === null) return true
  return nextCap !== null && nextCap <= currentCap
}

/**
 * What each one pays: the payer always, plus everyone who chipped in. Members who
 * declined or have not answered are left out. Adds up to `totalMinor`.
 */
export function chipInShares(input: {
  totalMinor: bigint
  payerId: string
  ask: ChipInAsk
  choices: ReadonlyMap<string, ChipInChoice>
}): Map<string, bigint> {
  if (input.totalMinor <= 0n) invalid('Chip-in purchase must have a positive amount')
  const others = [...input.choices].filter(([memberId]) => memberId !== input.payerId)

  let fixedMinor = 0n
  for (const [, choice] of others) {
    if (choice.kind !== 'amount') continue
    if (choice.amountMinor <= 0n) invalid('Chip-in amount must be positive')
    fixedMinor += choice.amountMinor
  }
  if (fixedMinor > input.totalMinor) invalid('Chip-ins add up to more than the purchase')

  const equalIds = others
    .filter(([, choice]) => choice.kind === 'equal')
    .map(([memberId]) => memberId)
    .sort()
  const restMinor = input.totalMinor - fixedMinor
  const evenMinor = restMinor / BigInt(equalIds.length + 1)
  const cap = chipInCapMinor(input.totalMinor, input.ask)
  const eachMinor = cap !== null && cap < evenMinor ? cap : evenMinor

  const shares = new Map<string, bigint>([
    [input.payerId, restMinor - eachMinor * BigInt(equalIds.length)]
  ])
  for (const [memberId, choice] of others) {
    if (choice.kind === 'amount') shares.set(memberId, choice.amountMinor)
  }
  for (const memberId of equalIds) shares.set(memberId, eachMinor)
  return shares
}

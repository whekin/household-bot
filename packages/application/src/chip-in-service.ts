import {
  chipInAskIsLower,
  chipInCapMinor,
  chipInShares,
  type ChipInAsk,
  type ChipInChoice,
  type CurrencyCode
} from '@household/domain'
import type { ChipInRepository, ChipInWrite, FinanceParsedPurchaseRecord } from '@household/ports'

export type ChipInErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'payer_only'
  | 'payer_away'
  | 'closed'
  | 'stale'
  | 'too_much'
  | 'invalid'

export class ChipInError extends Error {
  constructor(
    message: string,
    readonly code: ChipInErrorCode = 'invalid'
  ) {
    super(message)
  }
}

// One change at a time per purchase: an answer and the split it leads to are saved
// together, so two answers at once cannot leave the split a step behind.
const purchaseLocks = new Map<string, Promise<unknown>>()

async function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = purchaseLocks.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(run)
  purchaseLocks.set(key, next)
  try {
    return await next
  } finally {
    if (purchaseLocks.get(key) === next) purchaseLocks.delete(key)
  }
}

export type ChipInCommand =
  | { action: 'get'; purchaseId: string }
  | { action: 'start'; purchaseId: string; ask?: ChipInAsk }
  | { action: 'ask'; purchaseId: string; ask: ChipInAsk }
  | {
      action: 'choose'
      purchaseId: string
      choice: ChipInChoice | null
      expected?: { shareMinor: bigint; currency: CurrencyCode }
    }
  | { action: 'stop'; purchaseId: string }

export type ChipInAnswer = 'payer' | 'equal' | 'amount' | 'declined' | 'pending'

export interface ChipInView {
  purchaseId: string
  description: string | null
  amountMinor: bigint
  currency: CurrencyCode
  payerMemberId: string
  billingPeriod: string | null
  /** Answers change only while the bill the purchase goes into is still open. */
  open: boolean
  ask: ChipInAsk
  /** The most one member is asked for; null when there is no limit. */
  capMinor: bigint | null
  /** The payer first, then everyone living here. */
  members: readonly { memberId: string; answer: ChipInAnswer; shareMinor: bigint }[]
  /** Everything but the payer's own part. */
  collectedMinor: bigint
  /** What one more member on "equal" would pay now. */
  equalNextMinor: bigint
  /** Replacing a fixed answer can restore other members' previously capped answers. */
  replacement?: { equalMinor: bigint; maxOwnMinor: bigint }
  /** What "equal" comes to if everyone not on an amount of their own joined. */
  equalAllMinor: bigint
}

export const DEFAULT_CHIP_IN_ASK: ChipInAsk = { kind: 'fraction', denominator: 3 }

type Member = { id: string; status: string }

function activeIds(members: readonly Member[]) {
  return new Set(members.filter((member) => member.status === 'active').map((m) => m.id))
}

/**
 * Answers that count: from people living here now, never the payer's own. Amounts of
 * their own are taken in the order given and never past the price: someone moving
 * back in, or a lowered price, trims the latest ones instead of breaking the split.
 */
export function countedChoices(
  purchase: FinanceParsedPurchaseRecord,
  members: readonly Member[],
  choices: readonly { memberId: string; choice: ChipInChoice }[],
  preserveInactive = false
): Map<string, ChipInChoice> {
  const active = activeIds(members)
  let leftMinor = purchase.amountMinor
  const counted = new Map<string, ChipInChoice>()
  // While reviewing, changing membership cannot undo a recorded commitment.
  if (preserveInactive)
    for (const row of purchase.participants ?? []) {
      if (
        row.included === false ||
        active.has(row.memberId) ||
        row.memberId === purchase.payerMemberId
      )
        continue
      const amountMinor = row.shareAmountMinor ?? 0n
      if (amountMinor <= 0n) continue
      counted.set(row.memberId, { kind: 'amount', amountMinor })
      leftMinor -= amountMinor
    }
  for (const entry of choices) {
    if (entry.memberId === purchase.payerMemberId || !active.has(entry.memberId)) continue
    if (entry.choice.kind !== 'amount') {
      counted.set(entry.memberId, entry.choice)
      continue
    }
    const amountMinor = entry.choice.amountMinor < leftMinor ? entry.choice.amountMinor : leftMinor
    if (amountMinor <= 0n) continue
    leftMinor -= amountMinor
    counted.set(entry.memberId, { kind: 'amount', amountMinor })
  }
  return counted
}

/**
 * Chipping in on a purchase the payer bought without asking. The answers are the
 * record; the purchase's split is worked out from them (see `chipInShares`) and saved
 * on the purchase after every change, so balances and the utilities plan follow the
 * usual purchase path. Only the payer starts or stops one and sets the ask, which
 * may only go down. Anyone else living here answers for themselves.
 */
export function createChipInService(input: {
  repository: ChipInRepository
  context: () => Promise<{
    members: readonly Member[]
    preserveInactive?: boolean
    /** The bill being paid now; a purchase going into an earlier one is settled. */
    openPeriod: string | null
  }>
  /** Whether the bill for a period was closed; a bill not opened yet is not. */
  billClosed?: (period: string) => Promise<boolean>
  purchase: (purchaseId: string) => Promise<FinanceParsedPurchaseRecord | null>
  /** Saves the split: the given shares, or null for an even split among everyone here. */
  saveSplit: (
    purchase: FinanceParsedPurchaseRecord,
    shares: ReadonlyMap<string, bigint> | null,
    write: ChipInWrite
  ) => Promise<void>
}) {
  async function load(purchaseId: string) {
    const [purchase, context] = await Promise.all([input.purchase(purchaseId), input.context()])
    if (!purchase || purchase.amountMinor <= 0n)
      throw new ChipInError('Purchase not found', 'not_found')
    const billingPeriod = purchase.billingPeriodOverride ?? purchase.billingPeriod
    // Answers change only while the purchase's own bill is still open: not before the
    // open one, and not closed itself.
    const open =
      context.openPeriod !== null &&
      billingPeriod !== null &&
      billingPeriod.localeCompare(context.openPeriod) >= 0 &&
      !(await input.billClosed?.(billingPeriod))
    return { purchase, context, billingPeriod, open }
  }

  function sharesOf(
    purchase: FinanceParsedPurchaseRecord,
    ask: ChipInAsk,
    choices: ReadonlyMap<string, ChipInChoice>
  ) {
    return chipInShares({
      totalMinor: purchase.amountMinor,
      payerId: purchase.payerMemberId,
      ask,
      choices
    })
  }

  function fixedTotal(choices: ReadonlyMap<string, ChipInChoice>) {
    return [...choices.values()].reduce(
      (sum, choice) => sum + (choice.kind === 'amount' ? choice.amountMinor : 0n),
      0n
    )
  }

  async function view(purchaseId: string, viewerId?: string): Promise<ChipInView | null> {
    const chipIn = await input.repository.getChipIn(purchaseId)
    if (!chipIn) return null
    const { purchase, context, billingPeriod, open } = await load(purchaseId)
    const counted = countedChoices(
      purchase,
      context.members,
      chipIn.choices,
      context.preserveInactive
    )
    const shares = sharesOf(purchase, chipIn.ask, counted)
    const active = activeIds(context.members)
    const ids = [purchase.payerMemberId, ...active, ...counted.keys()].filter(
      (id, index, all) => all.indexOf(id) === index
    )
    const members = ids.map((memberId) => {
      const answer: ChipInAnswer =
        memberId === purchase.payerMemberId ? 'payer' : (counted.get(memberId)?.kind ?? 'pending')
      return { memberId, answer, shareMinor: shares.get(memberId) ?? 0n }
    })

    let replacement: ChipInView['replacement']
    if (
      viewerId &&
      viewerId !== purchase.payerMemberId &&
      chipIn.choices.some((c) => c.memberId === viewerId && c.choice.kind === 'amount')
    ) {
      const others = countedChoices(
        purchase,
        context.members,
        chipIn.choices.filter((c) => c.memberId !== viewerId),
        context.preserveInactive
      )
      others.set(viewerId, { kind: 'equal' })
      replacement = {
        equalMinor: sharesOf(purchase, chipIn.ask, others).get(viewerId)!,
        maxOwnMinor: purchase.amountMinor - fixedTotal(others)
      }
    }
    // Everyone on "equal" pays the same, so a stand-in member shows what joining costs.
    const probe = 'next-member'
    const equalNext = sharesOf(
      purchase,
      chipIn.ask,
      new Map([...counted, [probe, { kind: 'equal' }]])
    ).get(probe)!
    const everyone = new Map<string, ChipInChoice>(
      ids
        .filter((id) => id !== purchase.payerMemberId)
        .map((id) => {
          const choice = counted.get(id)
          return [id, choice?.kind === 'amount' ? choice : { kind: 'equal' }]
        })
    )
    const allShares = sharesOf(purchase, chipIn.ask, everyone)
    const equalAll =
      [...everyone].find(([, choice]) => choice.kind === 'equal')?.[0] ?? purchase.payerMemberId

    return {
      purchaseId,
      description: purchase.description,
      amountMinor: purchase.amountMinor,
      currency: purchase.currency,
      payerMemberId: purchase.payerMemberId,
      billingPeriod,
      open,
      ask: chipIn.ask,
      capMinor: chipInCapMinor(purchase.amountMinor, chipIn.ask),
      members,
      collectedMinor: purchase.amountMinor - (shares.get(purchase.payerMemberId) ?? 0n),
      ...(replacement ? { replacement } : {}),
      equalNextMinor: equalNext,
      equalAllMinor: allShares.get(equalAll) ?? 0n
    }
  }

  function validAsk(ask: ChipInAsk, totalMinor: bigint): ChipInAsk {
    try {
      chipInCapMinor(totalMinor, ask)
    } catch {
      throw new ChipInError('Choose a different ask', 'invalid')
    }
    return ask
  }

  return {
    /** The chip-in as anyone sees it, without changing anything; null when there is none. */
    view,

    /** Whether the payer could start one now, for offering the button. */
    async canStart(purchaseId: string): Promise<boolean> {
      try {
        const { purchase, context, open } = await load(purchaseId)
        return open && activeIds(context.members).has(purchase.payerMemberId)
      } catch {
        return false
      }
    },

    /** The chip-in after the command; null once the payer stopped it. */
    execute(actorMemberId: string, command: ChipInCommand): Promise<ChipInView | null> {
      return oneAtATime(command.purchaseId, () => run(actorMemberId, command))
    }
  }

  async function run(actorMemberId: string, command: ChipInCommand): Promise<ChipInView | null> {
    const { purchase, context, open } = await load(command.purchaseId)
    const active = activeIds(context.members)
    if (!active.has(actorMemberId))
      throw new ChipInError('Active household membership required', 'forbidden')
    if (command.action === 'get') return view(purchase.id, actorMemberId)
    if (!open || !context.openPeriod) throw new ChipInError('That bill is closed', 'closed')
    const isPayer = actorMemberId === purchase.payerMemberId
    if (command.action !== 'choose' && !isPayer)
      throw new ChipInError('Only the payer can do that', 'payer_only')
    if (!active.has(purchase.payerMemberId))
      throw new ChipInError('The payer no longer lives here', 'payer_away')

    const previous = await input.repository.getChipIn(purchase.id)
    const save = (change: ChipInWrite['change'], shares: ReadonlyMap<string, bigint> | null) =>
      input.saveSplit(purchase, shares, {
        change,
        previous,
        openPeriod: context.openPeriod!,
        coreVersion: purchase.coreVersion,
        activeMemberIds: [...active]
      })

    if (command.action === 'start') {
      if (previous) return view(purchase.id, actorMemberId)
      const ask = validAsk(command.ask ?? DEFAULT_CHIP_IN_ASK, purchase.amountMinor)
      await save({ action: 'start', ask }, sharesOf(purchase, ask, new Map()))
      return view(purchase.id, actorMemberId)
    }
    if (!previous) throw new ChipInError('Not a chip-in purchase', 'not_found')
    if (command.action === 'stop') {
      await save({ action: 'stop' }, null)
      return null
    }

    // Remove the raw answer before trimming. A later fixed answer that was
    // capped by this one can now take its original amount again.
    const choices = countedChoices(
      purchase,
      context.members,
      command.action === 'choose'
        ? previous.choices.filter((entry) => entry.memberId !== actorMemberId)
        : previous.choices,
      context.preserveInactive
    )
    if (command.action === 'ask') {
      const ask = validAsk(command.ask, purchase.amountMinor)
      if (!chipInAskIsLower(purchase.amountMinor, previous.ask, ask))
        throw new ChipInError('The ask can only go down')
      await save({ action: 'ask', ask }, sharesOf(purchase, ask, choices))
    } else {
      if (isPayer) throw new ChipInError('The payer covers the rest')
      const choice = command.choice
      if (choice?.kind === 'amount') {
        if (choice.amountMinor <= 0n) throw new ChipInError('Amount must be positive')
        const othersFixed = fixedTotal(choices)
        if (othersFixed + choice.amountMinor > purchase.amountMinor)
          throw new ChipInError('That is more than is left to cover', 'too_much')
      }
      if (choice) choices.set(actorMemberId, choice)
      const shares = sharesOf(purchase, previous.ask, choices)
      if (
        command.expected &&
        (command.expected.currency !== purchase.currency ||
          (shares.get(actorMemberId) ?? 0n) !== command.expected.shareMinor)
      )
        throw new ChipInError('Chip-in changed', 'stale')
      await save({ action: 'choose', memberId: actorMemberId, choice }, shares)
    }
    return view(purchase.id, actorMemberId)
  }
}

import {
  chipInAskIsLower,
  chipInCapMinor,
  chipInShares,
  type ChipInAsk,
  type ChipInChoice,
  type CurrencyCode
} from '@household/domain'
import type { ChipInRepository, FinanceParsedPurchaseRecord } from '@household/ports'

export type ChipInErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'payer_only'
  | 'payer_away'
  | 'currency'
  | 'closed'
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
  | { action: 'choose'; purchaseId: string; choice: ChipInChoice | null }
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
  /** What "equal" comes to if everyone not on an amount of their own joined. */
  equalAllMinor: bigint
}

export const DEFAULT_CHIP_IN_ASK: ChipInAsk = { kind: 'fraction', denominator: 3 }

type Member = { id: string; status: string }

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
    /** The bill being paid now; a purchase going into an earlier one is settled. */
    openPeriod: string | null
  }>
  /**
   * The bill for a period: its currency (shares are read in it, so a chip-in needs the
   * same one) and whether it is closed. A bill not opened yet uses the household's.
   */
  bill?: (period: string) => Promise<{ currency: CurrencyCode; closed: boolean }>
  purchase: (purchaseId: string) => Promise<FinanceParsedPurchaseRecord | null>
  /** Saves the split: the given shares, or null for an even split among everyone here. */
  saveSplit: (
    purchase: FinanceParsedPurchaseRecord,
    shares: ReadonlyMap<string, bigint> | null
  ) => Promise<void>
}) {
  async function load(purchaseId: string) {
    const [purchase, context] = await Promise.all([input.purchase(purchaseId), input.context()])
    if (!purchase || purchase.amountMinor <= 0n)
      throw new ChipInError('Purchase not found', 'not_found')
    const billingPeriod = purchase.billingPeriodOverride ?? purchase.billingPeriod
    const open =
      context.openPeriod !== null &&
      billingPeriod !== null &&
      billingPeriod.localeCompare(context.openPeriod) >= 0
    return { purchase, context, billingPeriod, open }
  }

  function activeIds(members: readonly Member[]) {
    return new Set(members.filter((member) => member.status === 'active').map((m) => m.id))
  }

  /**
   * Answers that count: from people living here now, never the payer's own. Amounts of
   * their own are taken in the order given and never past the price: someone moving
   * back in, or a lowered price, trims the latest ones instead of breaking the split.
   */
  function countedChoices(
    purchase: FinanceParsedPurchaseRecord,
    members: readonly Member[],
    choices: readonly { memberId: string; choice: ChipInChoice }[]
  ): Map<string, ChipInChoice> {
    const active = activeIds(members)
    let leftMinor = purchase.amountMinor
    const counted = new Map<string, ChipInChoice>()
    for (const entry of choices) {
      if (entry.memberId === purchase.payerMemberId || !active.has(entry.memberId)) continue
      if (entry.choice.kind !== 'amount') {
        counted.set(entry.memberId, entry.choice)
        continue
      }
      const amountMinor =
        entry.choice.amountMinor < leftMinor ? entry.choice.amountMinor : leftMinor
      if (amountMinor <= 0n) continue
      leftMinor -= amountMinor
      counted.set(entry.memberId, { kind: 'amount', amountMinor })
    }
    return counted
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

  function splitMatches(
    purchase: FinanceParsedPurchaseRecord,
    shares: ReadonlyMap<string, bigint>
  ) {
    if (purchase.splitMode !== 'custom_amounts') return false
    const saved = new Map(
      (purchase.participants ?? [])
        .filter((participant) => participant.included !== false)
        .map((participant) => [participant.memberId, participant.shareAmountMinor ?? 0n])
    )
    const wanted = [...shares].filter(([, minor]) => minor > 0n)
    return saved.size === wanted.length && wanted.every(([id, minor]) => saved.get(id) === minor)
  }

  async function view(purchaseId: string, write: boolean): Promise<ChipInView | null> {
    const chipIn = await input.repository.getChipIn(purchaseId)
    if (!chipIn) return null
    const loaded = await load(purchaseId)
    const { purchase, context, billingPeriod } = loaded
    // A bill closed, or opened in another currency, since: the answers stay as they are.
    const open = loaded.open && (await billProblem(purchase, billingPeriod)) === null
    const counted = countedChoices(purchase, context.members, chipIn.choices)
    const shares = sharesOf(purchase, chipIn.ask, counted)
    // Two answers saved at once can leave the split one behind; the next look fixes it.
    if (write && open && !splitMatches(purchase, shares)) await input.saveSplit(purchase, shares)

    const active = activeIds(context.members)
    const ids = [purchase.payerMemberId, ...active].filter(
      (id, index, all) => all.indexOf(id) === index
    )
    const members = ids.map((memberId) => {
      const answer: ChipInAnswer =
        memberId === purchase.payerMemberId ? 'payer' : (counted.get(memberId)?.kind ?? 'pending')
      return { memberId, answer, shareMinor: shares.get(memberId) ?? 0n }
    })

    // Everyone on "equal" pays the same, so a stand-in member shows what joining costs.
    const probe = 'next-member'
    const equalNext = sharesOf(
      purchase,
      chipIn.ask,
      new Map([...counted, [probe, { kind: 'equal' }]])
    ).get(probe)!
    const everyone = new Map<string, ChipInChoice>(
      [...active]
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
    view: (purchaseId: string) => view(purchaseId, false),

    /** Whether the payer could start one now, for offering the button. */
    async canStart(purchaseId: string): Promise<boolean> {
      try {
        const { purchase, context, open, billingPeriod } = await load(purchaseId)
        return (
          open &&
          activeIds(context.members).has(purchase.payerMemberId) &&
          (await billProblem(purchase, billingPeriod)) === null
        )
      } catch {
        return false
      }
    },

    /** The chip-in after the command; null once the payer stopped it. */
    execute(actorMemberId: string, command: ChipInCommand): Promise<ChipInView | null> {
      return oneAtATime(command.purchaseId, () => run(actorMemberId, command))
    }
  }

  async function billProblem(
    purchase: FinanceParsedPurchaseRecord,
    billingPeriod: string | null
  ): Promise<'closed' | 'currency' | null> {
    if (!input.bill || !billingPeriod) return null
    const bill = await input.bill(billingPeriod)
    if (bill.closed) return 'closed'
    return purchase.currency === bill.currency ? null : 'currency'
  }

  async function run(actorMemberId: string, command: ChipInCommand): Promise<ChipInView | null> {
    const { purchase, context, open, billingPeriod } = await load(command.purchaseId)
    const active = activeIds(context.members)
    if (!active.has(actorMemberId))
      throw new ChipInError('Active household membership required', 'forbidden')
    const isPayer = actorMemberId === purchase.payerMemberId
    const chipIn = await input.repository.getChipIn(purchase.id)

    if (command.action !== 'get') {
      if (!open) throw new ChipInError('That bill is closed; the chip-in stays as it is', 'closed')
      if (command.action !== 'choose' && !isPayer)
        throw new ChipInError('Only the payer can do that', 'payer_only')
      if (command.action !== 'start' && !chipIn)
        throw new ChipInError('Not a chip-in purchase', 'not_found')
      // The split always includes the payer, who has to live here for it to save.
      if (!active.has(purchase.payerMemberId))
        throw new ChipInError('The payer no longer lives here', 'payer_away')
      // Checked on every change, not only at the start: the purchase's bill may have been
      // opened in another currency since. Stopping goes back to an even split, which is
      // fine in any currency.
      const problem = await billProblem(purchase, billingPeriod)
      if (problem === 'closed')
        throw new ChipInError('That bill is closed; the chip-in stays as it is', 'closed')
      if (problem === 'currency' && command.action !== 'stop')
        throw new ChipInError('A chip-in needs a purchase in the bill currency', 'currency')
    }

    if (command.action === 'start') {
      // A repeated start, or one whose split did not save, just finishes the job.
      if (!chipIn) {
        const ask = validAsk(command.ask ?? DEFAULT_CHIP_IN_ASK, purchase.amountMinor)
        await input.repository.startChipIn({ purchaseId: purchase.id, ask })
        const started = (await view(purchase.id, true))!
        // The bill closed just now, before the split could follow: take the start back.
        if (!started.open) {
          await input.repository.deleteChipIn(purchase.id)
          throw new ChipInError('That bill is closed; the chip-in stays as it is', 'closed')
        }
        return started
      }
    } else if (command.action === 'ask') {
      const ask = validAsk(command.ask, purchase.amountMinor)
      if (!chipInAskIsLower(purchase.amountMinor, chipIn!.ask, ask))
        throw new ChipInError('The ask can only go down')
      await input.repository.setChipInAsk({ purchaseId: purchase.id, ask })
    } else if (command.action === 'choose') {
      if (isPayer) throw new ChipInError('The payer covers the rest')
      const choice = command.choice
      if (choice?.kind === 'amount') {
        if (choice.amountMinor <= 0n) throw new ChipInError('Amount must be positive')
        const othersFixed = [...countedChoices(purchase, context.members, chipIn!.choices)]
          .filter(([memberId]) => memberId !== actorMemberId)
          .reduce((sum, [, other]) => sum + (other.kind === 'amount' ? other.amountMinor : 0n), 0n)
        if (othersFixed + choice.amountMinor > purchase.amountMinor)
          throw new ChipInError('That is more than is left to cover', 'too_much')
      }
      await input.repository.setChipInChoice({
        purchaseId: purchase.id,
        memberId: actorMemberId,
        choice
      })
    } else if (command.action === 'stop') {
      // The split first: if it fails, the chip-in is still there to try again.
      await input.saveSplit(purchase, null)
      await input.repository.deleteChipIn(purchase.id)
      return null
    } else if (!chipIn) {
      throw new ChipInError('Not a chip-in purchase', 'not_found')
    }

    return (await view(purchase.id, true))!
  }
}

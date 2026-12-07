import { Money, splitEvenlyByMember } from '@household/domain'
import type { CurrencyCode } from '@household/domain'
import type {
  ContributionExpectedState,
  ContributionRepository,
  UtilityContribution
} from '@household/ports'

export class ContributionError extends Error {}

export type ContributionCommand =
  | { action: 'list' }
  | { action: 'add'; id: string; amountMajor: string; period: string; note: string | null }
  | { action: 'delete'; id: string }

export interface ContributionList {
  contributions: readonly (UtilityContribution & { canDelete: boolean })[]
  /** Bills a new contribution may go into: the open utilities bill, or none. */
  periods: readonly string[]
}

/** Marks a contribution among the plan's purchase ids, so notices can tell them apart. */
export const CONTRIBUTION_PLAN_ID = 'contribution:'

const MAX_NOTE_LENGTH = 120
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Contributions: a member pays more of a bill by choice, with no refund. The others'
 * part is split evenly among the members living here when it is made, and saved with
 * it, so the bill it went into never changes after the fact.
 *
 * Only the open utilities bill takes a contribution: it counts at once, in that bill's
 * currency, against the people living here now. It never takes anyone's amount below
 * zero, and only its maker can take it back while the bill is open. Every change
 * redraws the open plan, so the cards show the new amounts right away.
 */
export function createContributionService(input: {
  repository: ContributionRepository
  context: () => Promise<{
    currency: CurrencyCode
    /** The bill the household is paying now; null before the first one opens. */
    openPeriod: string | null
    /** Contributions move utilities, so only the 'utilities' policy takes them. */
    policy: string
    members: readonly { id: string; status: string }[]
    /** What each member pays toward the open utilities bill now; null before it has a plan. */
    openAmounts: () => Promise<ReadonlyMap<string, bigint> | null>
    /**
     * The open month's provider payments and contributions as they are now: a new
     * contribution is saved only if they have not changed by then.
     */
    state: () => Promise<ContributionExpectedState | null>
  }>
  /** Redraws the open bill's plan after a contribution was added or taken back. */
  changed: () => Promise<void>
}) {
  type Context = Awaited<ReturnType<typeof input.context>>

  function requireMember(context: Context, actorMemberId: string) {
    if (
      !context.members.some((member) => member.id === actorMemberId && member.status === 'active')
    )
      throw new ContributionError('Active household membership required')
  }

  /** Checks a new contribution and works out the others' split, without saving it. */
  async function prepare(
    context: Context,
    actorMemberId: string,
    draft: { id: string; amountMinor: bigint; period: string; note: string | null }
  ): Promise<Omit<UtilityContribution, 'createdAt' | 'vendorPaymentFactId'>> {
    if (!UUID.test(draft.id)) throw new ContributionError('Invalid contribution identifier')
    if (context.policy !== 'utilities')
      throw new ContributionError('Contributions need purchases to adjust utilities')
    if (context.openPeriod === null || draft.period !== context.openPeriod)
      throw new ContributionError('Choose the open bill')
    if (draft.amountMinor <= 0n) throw new ContributionError('Amount must be positive')
    if (draft.amountMinor > 9223372036854775807n) throw new ContributionError('Amount is too large')
    const note = draft.note?.trim() || null
    if (note && note.length > MAX_NOTE_LENGTH) throw new ContributionError('Note is too long')
    const others = context.members
      .filter((member) => member.status === 'active' && member.id !== actorMemberId)
      .map((member) => member.id)
    if (others.length === 0) throw new ContributionError('No one else shares the bill')
    const shares = [
      ...splitEvenlyByMember(Money.fromMinor(draft.amountMinor, context.currency), others)
    ]
      .map(([memberId, share]) => ({ memberId, amountMinor: share.amountMinor }))
      .filter((share) => share.amountMinor > 0n)
    // The plan cannot ask anyone for less than nothing: the rest would sit as
    // credit for later months, which is not what was offered.
    const openAmounts = await context.openAmounts()
    if (!openAmounts) throw new ContributionError('This bill has no utilities to pay yet')
    if (shares.some((share) => share.amountMinor > (openAmounts.get(share.memberId) ?? 0n)))
      throw new ContributionError('That is more than the others pay in this bill')
    return {
      id: draft.id,
      memberId: actorMemberId,
      amountMinor: draft.amountMinor,
      currency: context.currency,
      period: draft.period,
      note,
      shares
    }
  }

  return {
    /**
     * A contribution ready to save alongside something else (a bill payment), checked
     * the same way as one added on its own.
     */
    async prepare(
      actorMemberId: string,
      draft: { id: string; amountMinor: bigint; period: string; note: string | null }
    ) {
      const context = await input.context()
      requireMember(context, actorMemberId)
      return prepare(context, actorMemberId, draft)
    },

    async execute(actorMemberId: string, command: ContributionCommand): Promise<ContributionList> {
      const context = await input.context()
      requireMember(context, actorMemberId)
      const periods =
        context.openPeriod && context.policy === 'utilities' ? [context.openPeriod] : []
      const isOpen = (period: string) =>
        context.openPeriod !== null && period.localeCompare(context.openPeriod) >= 0

      if (command.action === 'add') {
        if (context.policy === 'utilities' && !periods.includes(command.period))
          throw new ContributionError('Choose the open bill')
        const amount = Money.fromMajor(command.amountMajor, context.currency)
        const note = command.note?.trim() || null
        // A retry of one already saved returns it as saved: the household may have
        // changed since, and its split must not be worked out again.
        const saved = (await input.repository.listContributions()).find(
          (entry) => entry.id === command.id
        )
        if (saved) {
          if (
            saved.memberId !== actorMemberId ||
            saved.amountMinor !== amount.amountMinor ||
            saved.period !== command.period ||
            saved.note !== note
          )
            throw new ContributionError('Contribution identifier already used')
        } else {
          // Read before the check, so anything saved after it refuses the write.
          const expected = await context.state()
          const record = await prepare(context, actorMemberId, {
            id: command.id,
            amountMinor: amount.amountMinor,
            period: command.period,
            note
          })
          try {
            await input.repository.addContribution(record, expected ?? undefined)
          } catch (error) {
            throw new ContributionError(
              error instanceof Error ? error.message : 'Could not save the contribution'
            )
          }
          await input.changed()
        }
      } else if (command.action === 'delete') {
        const record = (await input.repository.listContributions()).find(
          (entry) => entry.id === command.id
        )
        if (!record) throw new ContributionError('Contribution not found')
        if (record.memberId !== actorMemberId)
          throw new ContributionError('Only the member who made it can take it back')
        // A gift made with a bill payment goes with that payment, or it would quietly
        // turn into money owed back.
        if (record.vendorPaymentFactId)
          throw new ContributionError('Take back the bill payment it came with instead')
        if (!isOpen(record.period))
          throw new ContributionError('That bill is closed; the contribution stays')
        await input.repository.deleteContribution(record.id)
        await input.changed()
      }

      const contributions = await input.repository.listContributions()
      return {
        contributions: contributions.map((record) => ({
          ...record,
          canDelete:
            record.memberId === actorMemberId &&
            isOpen(record.period) &&
            !record.vendorPaymentFactId
        })),
        periods
      }
    }
  }
}

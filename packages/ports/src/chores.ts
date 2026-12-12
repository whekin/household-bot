import type { ChoreInput, Instant } from '@household/domain'

/** The message that announced a chore's current due date. `messageId` is null while sending. */
export interface ChorePostedMessage {
  dueDate: string
  chatId: string
  /** The topic it went to; null for the main chat. */
  threadId: string | null
  messageId: string | null
  /** The post's own ID, carried by its buttons. */
  claimId: string | null
  /** When the message was stored, ISO instant; null while sending. */
  at: string | null
}

/** Who took a chore on for its current due date. */
export interface ChoreTaker {
  memberId: string
  name: string | null
  /** When it was taken, ISO instant. */
  at: string
}

export interface HouseholdChore {
  id: string
  householdId: string
  title: string
  intervalDays: number | null
  dueDate: string
  /** The last day a one-off chore may be done on, inclusive; null without one. */
  deadline: string | null
  /** Bumped by every change a member can see. */
  version: number
  lastDoneAt: string | null
  lastDoneByMemberId: string | null
  lastDoneByName: string | null
  /** Null while the chore waits for someone; cleared once done, skipped or moved. */
  taken: ChoreTaker | null
  /** Whether the bot already asked again: nobody took it / the taker has not finished. */
  nudged: { open: boolean; taker: boolean }
  posted: ChorePostedMessage | null
}

/** Which «Готово» was pressed: the mini app row a member saw, or the posted message's claim. */
export type ChoreCompletionTarget = { readonly version: number } | { readonly claimId: string }

export interface ChoreRepository {
  list(householdId: string): Promise<HouseholdChore[]>
  /** Null when the household already keeps `limit` chores; checked under a household lock. */
  create(
    householdId: string,
    id: string,
    input: ChoreInput,
    limit: number
  ): Promise<HouseholdChore | null>
  /**
   * Saves the chore while it is still at `version`, the one the editor showed. A new due
   * date retires the message posted for the old one, which is returned so its button can
   * be removed. `missing` when there is no such chore, `stale` when it changed meanwhile.
   */
  update(
    householdId: string,
    id: string,
    version: number,
    input: ChoreInput
  ): Promise<{ chore: HouseholdChore; retired: ChorePostedMessage | null } | 'missing' | 'stale'>
  /** Returns the chore as it was, or null when there was none. */
  delete(householdId: string, id: string, version: number): Promise<HouseholdChore | null>
  /**
   * Records who did it, under a row lock, only while `target` still matches: the row
   * version, or the claim of the post whose button was pressed, even before the send
   * recorded its message ID. A repeating
   * chore comes due again one interval after `today`; a one-off chore is deleted. The
   * returned chore carries the message to settle; the row itself forgets it.
   * Null when the chore is gone or the target is stale.
   */
  complete(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
    doneAt: Instant
    today: string
  }): Promise<{ chore: HouseholdChore; nextDueDate: string | null } | null>
  /**
   * Takes the chore on for `memberId`, under a row lock, while `target` matches and it is
   * due by `today`. Taking it again is a no-op; someone else's chore comes back as
   * `already_taken`.
   */
  take(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
    today: string
    at: Instant
  }): Promise<{ chore: HouseholdChore; outcome: 'taken' | 'already_taken' } | null>
  /** Gives the chore back to everyone; only its taker can. Same lock and target rules. */
  release(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
    at: Instant
  }): Promise<{ chore: HouseholdChore; outcome: 'released' | 'not_taker' } | null>
  /**
   * Skips this time of a repeating chore: it comes due one interval after `today` and
   * nobody is credited. The returned `retired` message no longer stands for it.
   */
  skip(input: {
    householdId: string
    id: string
    version: number
    memberId: string
    today: string
    at: Instant
  }): Promise<
    | { chore: HouseholdChore; nextDueDate: string; retired: ChorePostedMessage | null }
    | 'stale'
    | 'one_off'
    | 'not_due'
  >
  /**
   * Claims the one nudge of its kind for the posted card `claimId`: true once, false when
   * it was sent already or the card no longer stands (done, moved, taken or given back).
   */
  claimNudge(
    input:
      | { id: string; version: number; claimId: string; kind: 'open' }
      /** The taking it is about: a nudge for one taker never goes to the next. */
      | {
          id: string
          version: number
          claimId: string
          kind: 'taker'
          takenBy: string
          takenAt: string
        }
  ): Promise<boolean>
  /** Chores due on or before `today` with no message for their due date. */
  listUnposted(householdId: string, today: string): Promise<HouseholdChore[]>
  /** Claims the post for the chore's due date before sending; false when taken or moved. */
  claimPost(input: {
    id: string
    dueDate: string
    chatId: string
    threadId: string | null
    claimId: string
  }): Promise<boolean>
  /** False when this claim no longer stands: done, moved, deleted or claimed anew. */
  setPostedMessage(input: { id: string; claimId: string; messageId: string }): Promise<boolean>
  /** Gives this claim back after Telegram refused the send, so a later tick tries again. */
  releasePost(input: { id: string; claimId: string }): Promise<void>
}

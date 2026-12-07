import type { ChoreInput, Instant } from '@household/domain'

/** The message that announced a chore's current due date. `messageId` is null while sending. */
export interface ChorePostedMessage {
  dueDate: string
  chatId: string
  messageId: string | null
}

export interface HouseholdChore {
  id: string
  householdId: string
  title: string
  intervalDays: number | null
  dueDate: string
  /** Bumped by every change a member can see. */
  version: number
  lastDoneAt: string | null
  lastDoneByMemberId: string | null
  lastDoneByName: string | null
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
  delete(householdId: string, id: string): Promise<HouseholdChore | null>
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
  /** Chores due on or before `today` with no message for their due date. */
  listUnposted(householdId: string, today: string): Promise<HouseholdChore[]>
  /** Claims the post for the chore's due date before sending; false when taken or moved. */
  claimPost(input: {
    id: string
    dueDate: string
    chatId: string
    claimId: string
  }): Promise<boolean>
  /** False when this claim no longer stands: done, moved, deleted or claimed anew. */
  setPostedMessage(input: { id: string; claimId: string; messageId: string }): Promise<boolean>
  /** Gives this claim back after Telegram refused the send, so a later tick tries again. */
  releasePost(input: { id: string; claimId: string }): Promise<void>
}

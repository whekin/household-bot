import { nextChoreDueDate } from '@household/domain'
import type { ChoreCompletionTarget, ChoreRepository, HouseholdChore } from '@household/ports'

/**
 * In-memory ChoreRepository with the database adapter's rules (see chore-repository.ts),
 * for tests above the adapter. `names` maps member IDs to display names.
 */
export function memoryChoreRepository(
  initial: readonly HouseholdChore[] = [],
  names: Record<string, string> = {},
  /** The clock for when a message was stored, as an ISO instant. */
  now?: () => string
): { repository: ChoreRepository; chores: Map<string, HouseholdChore> } {
  const chores = new Map(initial.map((chore) => [chore.id, structuredClone(chore)]))
  const claims = new Map<string, string>()
  const matches = (chore: HouseholdChore, target: ChoreCompletionTarget) =>
    'version' in target
      ? chore.version === target.version
      : chore.posted !== null && claims.get(chore.id) === target.claimId
  const own = (householdId: string, id: string) => {
    const chore = chores.get(id)
    return chore?.householdId === householdId ? chore : null
  }
  const repository: ChoreRepository = {
    async list(householdId) {
      return [...chores.values()]
        .filter((chore) => chore.householdId === householdId)
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
    },
    async create(householdId, id, input, limit) {
      if ((await repository.list(householdId)).length >= limit) return null
      const chore: HouseholdChore = {
        id,
        householdId,
        ...input,
        deadline: input.deadline ?? null,
        version: 0,
        lastDoneAt: null,
        lastDoneByMemberId: null,
        lastDoneByName: null,
        taken: null,
        nudged: { open: false, taker: false },
        posted: null
      }
      chores.set(id, chore)
      return structuredClone(chore)
    },
    async update(householdId, id, version, input) {
      const chore = own(householdId, id)
      if (!chore) return 'missing'
      if (chore.version !== version) return 'stale'
      const moved = chore.dueDate !== input.dueDate
      const retired = moved ? chore.posted : null
      const deadline = input.deadline ?? null
      const newDeadline = deadline !== null && chore.deadline !== deadline
      Object.assign(chore, input, {
        deadline,
        version: chore.version + 1,
        ...(newDeadline ? { nudged: { open: false, taker: false } } : {}),
        ...(moved ? { posted: null, taken: null, nudged: { open: false, taker: false } } : {})
      })
      return { chore: structuredClone(chore), retired }
    },
    async delete(householdId, id, version) {
      const chore = own(householdId, id)
      if (chore?.version !== version) return null
      if (chore) chores.delete(id)
      return chore
    },
    async complete(input) {
      const chore = own(input.householdId, input.id)
      if (!chore) return null
      if (!matches(chore, input.target)) return null
      const nextDueDate = nextChoreDueDate(input.today, chore.intervalDays)
      const done: HouseholdChore = {
        ...structuredClone(chore),
        lastDoneAt: input.doneAt.toString(),
        lastDoneByMemberId: input.memberId,
        lastDoneByName: names[input.memberId] ?? null
      }
      if (nextDueDate === null) chores.delete(input.id)
      else
        chores.set(input.id, {
          ...done,
          dueDate: nextDueDate,
          version: chore.version + 1,
          taken: null,
          nudged: { open: false, taker: false },
          posted: null
        })
      return { chore: done, nextDueDate }
    },
    async take(input) {
      const chore = own(input.householdId, input.id)
      if (!chore || chore.dueDate > input.today) return null
      const takenByOther = chore.taken !== null && chore.taken.memberId !== input.memberId
      const tellWho = takenByOther && 'version' in input.target
      if (!tellWho && !matches(chore, input.target)) return null
      if (!chore.taken) {
        chore.taken = {
          memberId: input.memberId,
          name: names[input.memberId] ?? null,
          at: input.at.toString()
        }
        chore.version += 1
      }
      return {
        chore: structuredClone(chore),
        outcome: chore.taken.memberId === input.memberId ? 'taken' : 'already_taken'
      }
    },
    async release(input) {
      const chore = own(input.householdId, input.id)
      if (!chore || !matches(chore, input.target)) return null
      const mine = chore.taken?.memberId === input.memberId
      if (mine) {
        chore.taken = null
        chore.nudged = { ...chore.nudged, taker: false }
        chore.version += 1
      }
      return { chore: structuredClone(chore), outcome: mine ? 'released' : 'not_taker' }
    },
    async skip(input) {
      const chore = own(input.householdId, input.id)
      if (!chore || chore.version !== input.version) return 'stale'
      if (chore.dueDate > input.today) return 'not_due'
      const nextDueDate = nextChoreDueDate(input.today, chore.intervalDays)
      if (nextDueDate === null) return 'one_off'
      const retired = chore.posted
      Object.assign(chore, {
        dueDate: nextDueDate,
        version: chore.version + 1,
        taken: null,
        nudged: { open: false, taker: false },
        posted: null
      })
      return { chore: structuredClone(chore), nextDueDate, retired }
    },
    async claimNudge(input) {
      const chore = chores.get(input.id)
      if (
        !chore?.posted?.messageId ||
        chore.version !== input.version ||
        claims.get(input.id) !== input.claimId
      )
        return false
      const stands =
        input.kind === 'open'
          ? !chore.nudged.open && !chore.taken
          : !chore.nudged.taker &&
            chore.taken?.memberId === input.takenBy &&
            chore.taken.at === input.takenAt
      if (!stands) return false
      chore.nudged = { ...chore.nudged, [input.kind]: true }
      return true
    },
    async listUnposted(householdId, today) {
      return (await repository.list(householdId)).filter(
        (chore) => chore.dueDate <= today && chore.posted === null
      )
    },
    async claimPost(input) {
      const chore = chores.get(input.id)
      if (!chore || chore.dueDate !== input.dueDate || chore.posted) return false
      chore.posted = {
        dueDate: input.dueDate,
        chatId: input.chatId,
        threadId: input.threadId,
        messageId: null,
        claimId: input.claimId,
        at: null
      }
      claims.set(input.id, input.claimId)
      return true
    },
    async setPostedMessage(input) {
      const chore = chores.get(input.id)
      if (!chore?.posted || chore.posted.messageId || claims.get(input.id) !== input.claimId)
        return false
      chore.posted.messageId = input.messageId
      chore.posted.at = now?.() ?? '2026-01-01T00:00:00Z'
      return true
    },
    async releasePost(input) {
      const chore = chores.get(input.id)
      if (chore?.posted && !chore.posted.messageId && claims.get(input.id) === input.claimId)
        chore.posted = null
    }
  }
  return { repository, chores }
}

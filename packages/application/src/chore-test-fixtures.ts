import { nextChoreDueDate } from '@household/domain'
import type { ChoreRepository, HouseholdChore } from '@household/ports'

/**
 * In-memory ChoreRepository with the database adapter's rules (see chore-repository.ts),
 * for tests above the adapter. `names` maps member IDs to display names.
 */
export function memoryChoreRepository(
  initial: readonly HouseholdChore[] = [],
  names: Record<string, string> = {}
): { repository: ChoreRepository; chores: Map<string, HouseholdChore> } {
  const chores = new Map(initial.map((chore) => [chore.id, structuredClone(chore)]))
  const claims = new Map<string, string>()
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
        version: 0,
        lastDoneAt: null,
        lastDoneByMemberId: null,
        lastDoneByName: null,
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
      Object.assign(chore, input, {
        version: chore.version + 1,
        ...(moved ? { posted: null } : {})
      })
      return { chore: structuredClone(chore), retired }
    },
    async delete(householdId, id) {
      const chore = own(householdId, id)
      if (chore) chores.delete(id)
      return chore
    },
    async complete(input) {
      const chore = own(input.householdId, input.id)
      if (!chore) return null
      const target = input.target
      const matches =
        'version' in target
          ? chore.version === target.version
          : chore.posted !== null && claims.get(chore.id) === target.claimId
      if (!matches) return null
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
          posted: null
        })
      return { chore: done, nextDueDate }
    },
    async listUnposted(householdId, today) {
      return (await repository.list(householdId)).filter(
        (chore) => chore.dueDate <= today && chore.posted === null
      )
    },
    async claimPost(input) {
      const chore = chores.get(input.id)
      if (!chore || chore.dueDate !== input.dueDate || chore.posted) return false
      chore.posted = { dueDate: input.dueDate, chatId: input.chatId, messageId: null }
      claims.set(input.id, input.claimId)
      return true
    },
    async setPostedMessage(input) {
      const chore = chores.get(input.id)
      if (!chore?.posted || chore.posted.messageId || claims.get(input.id) !== input.claimId)
        return false
      chore.posted.messageId = input.messageId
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

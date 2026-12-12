import {
  CHORES_PER_HOUSEHOLD,
  DomainError,
  normalizeChore,
  type ChoreInput,
  type Instant
} from '@household/domain'
import type {
  ChoreCompletionTarget,
  ChorePostedMessage,
  ChoreRepository,
  HouseholdChore
} from '@household/ports'

export type ChoreErrorCode = 'invalid' | 'not_found' | 'too_many' | 'stale' | 'taken' | 'not_due'

export class ChoreError extends Error {
  constructor(
    readonly code: ChoreErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ChoreError'
  }
}

export interface ChoreService {
  list(householdId: string): Promise<HouseholdChore[]>
  /**
   * An edit carries the `version` the editor opened, so it cannot undo a later change.
   * `retired` is the message whose button no longer applies after a due date moved.
   */
  save(
    householdId: string,
    input: ChoreInput & ({ id?: undefined } | { id: string; version: number })
  ): Promise<{ chore: HouseholdChore; retired: ChorePostedMessage | null }>
  /** The chore as it was, so its posted message can be retired. */
  remove(householdId: string, id: string, version: number): Promise<HouseholdChore>
  /**
   * Marks the chore done for what the member pressed. A repeating chore comes due again
   * one interval after `today`; a one-off chore is gone.
   */
  complete(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
    today: string
    at: Instant
  }): Promise<{ chore: HouseholdChore; nextDueDate: string | null }>
  /** Takes the chore on; `already_taken` when someone else has. */
  take(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
    today: string
    at: Instant
  }): Promise<{ chore: HouseholdChore; outcome: 'taken' | 'already_taken' }>
  /** Gives it back to everyone; `not_taker` unless the member is the one who took it. */
  release(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
    at: Instant
  }): Promise<{ chore: HouseholdChore; outcome: 'released' | 'not_taker' }>
  /** Skips this time of a repeating chore; nobody is credited. */
  skip(input: {
    householdId: string
    id: string
    version: number
    memberId: string
    today: string
    at: Instant
  }): Promise<{ chore: HouseholdChore; nextDueDate: string; retired: ChorePostedMessage | null }>
}

function normalized(input: ChoreInput): ChoreInput {
  try {
    return normalizeChore(input)
  } catch (error) {
    if (error instanceof DomainError) throw new ChoreError('invalid', error.message)
    throw error
  }
}

export function createChoreService(options: {
  repository: ChoreRepository
  newId?: () => string
}): ChoreService {
  const { repository } = options
  const newId = options.newId ?? (() => crypto.randomUUID())

  return {
    list: (householdId) => repository.list(householdId),

    async save(householdId, input) {
      const chore = normalized(input)
      if (input.id !== undefined) {
        const saved = await repository.update(householdId, input.id, input.version, chore)
        if (saved === 'missing') throw new ChoreError('not_found', 'Chore not found')
        if (saved === 'stale') throw new ChoreError('stale', 'Changed meanwhile')
        return saved
      }
      const created = await repository.create(householdId, newId(), chore, CHORES_PER_HOUSEHOLD)
      if (!created) {
        throw new ChoreError('too_many', `A household keeps up to ${CHORES_PER_HOUSEHOLD} chores`)
      }
      return { chore: created, retired: null }
    },

    async remove(householdId, id, version) {
      const removed = await repository.delete(householdId, id, version)
      if (!removed) throw new ChoreError('not_found', 'Chore not found')
      return removed
    },

    async complete(input) {
      const done = await repository.complete({
        householdId: input.householdId,
        id: input.id,
        target: input.target,
        memberId: input.memberId,
        doneAt: input.at,
        today: input.today
      })
      if (!done) throw new ChoreError('stale', 'Already done or changed')
      return done
    },

    async take(input) {
      const taken = await repository.take(input)
      if (!taken) throw new ChoreError('stale', 'Already done or changed')
      return taken
    },

    async release(input) {
      const released = await repository.release(input)
      if (!released) throw new ChoreError('stale', 'Already done or changed')
      return released
    },

    async skip(input) {
      const skipped = await repository.skip(input)
      if (skipped === 'stale') throw new ChoreError('stale', 'Changed meanwhile')
      if (skipped === 'one_off')
        throw new ChoreError('invalid', 'A one-off chore cannot be skipped')
      if (skipped === 'not_due') throw new ChoreError('not_due', 'It is not due yet')
      return skipped
    }
  }
}

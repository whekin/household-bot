import { and, asc, count, eq, isNotNull, isNull, lte } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import { instantToDate, nextChoreDueDate } from '@household/domain'
import { createDbClient, schema } from '@household/db'
import type { ChoreCompletionTarget, ChoreRepository, HouseholdChore } from '@household/ports'

export function createDbChoreRepository(databaseUrl: string): {
  repository: ChoreRepository
  close: () => Promise<void>
} {
  const { db, close } = createDbClient(databaseUrl)
  const table = schema.householdChores
  const members = schema.members
  const takers = alias(schema.members, 'chore_takers')

  type Row = typeof table.$inferSelect
  const toChore = (
    row: Row,
    lastDoneByName: string | null,
    takenByName: string | null = null
  ): HouseholdChore => ({
    id: row.id,
    householdId: row.householdId,
    title: row.title,
    intervalDays: row.intervalDays,
    dueDate: row.dueDate,
    deadline: row.deadline,
    version: row.version,
    lastDoneAt: row.lastDoneAt?.toISOString() ?? null,
    lastDoneByMemberId: row.lastDoneByMemberId,
    lastDoneByName,
    taken:
      row.takenByMemberId && row.takenAt
        ? {
            memberId: row.takenByMemberId,
            name: takenByName,
            at: row.takenAt.toISOString()
          }
        : null,
    nudged: { open: row.nudgedOpenAt !== null, taker: row.nudgedTakerAt !== null },
    posted:
      row.postedDueDate && row.postedChatId
        ? {
            dueDate: row.postedDueDate,
            chatId: row.postedChatId,
            threadId: row.postedThreadId,
            messageId: row.postedMessageId,
            claimId: row.postedClaimId,
            at: row.postedAt?.toISOString() ?? null
          }
        : null
  })
  const notPosted = {
    postedClaimId: null,
    postedDueDate: null,
    postedChatId: null,
    postedMessageId: null,
    postedThreadId: null,
    postedAt: null,
    nudgedOpenAt: null
  }
  const notTaken = { takenByMemberId: null, takenAt: null, nudgedTakerAt: null }
  const matches = (row: Row, target: ChoreCompletionTarget) =>
    'version' in target ? row.version === target.version : row.postedClaimId === target.claimId

  type Executor = Pick<typeof db, 'select'>
  const selectChores = (executor: Executor = db) =>
    executor
      .select({
        chore: table,
        lastDoneByName: members.displayName,
        takenByName: takers.displayName
      })
      .from(table)
      .leftJoin(members, eq(members.id, table.lastDoneByMemberId))
      .leftJoin(takers, eq(takers.id, table.takenByMemberId))

  const own = (householdId: string, id: string) =>
    and(eq(table.householdId, householdId), eq(table.id, id))

  async function get(householdId: string, id: string) {
    const [row] = await selectChores().where(own(householdId, id))
    return row ? toChore(row.chore, row.lastDoneByName, row.takenByName) : null
  }

  return {
    close,
    repository: {
      async list(householdId) {
        const rows = await selectChores()
          .where(eq(table.householdId, householdId))
          .orderBy(asc(table.dueDate), asc(table.createdAt))
        return rows.map((row) => toChore(row.chore, row.lastDoneByName, row.takenByName))
      },

      async create(householdId, id, input, limit) {
        const created = await db.transaction(async (tx) => {
          // Concurrent creates queue on the household row, so the limit holds.
          await tx
            .select({ id: schema.households.id })
            .from(schema.households)
            .where(eq(schema.households.id, householdId))
            .for('update')
          const [kept] = await tx
            .select({ n: count() })
            .from(table)
            .where(eq(table.householdId, householdId))
          if ((kept?.n ?? 0) >= limit) return false
          await tx
            .insert(table)
            .values({ id, householdId, ...input, deadline: input.deadline ?? null })
          return true
        })
        return created ? get(householdId, id) : null
      },

      async update(householdId, id, version, input) {
        return db.transaction(async (tx) => {
          const [row] = await tx.select().from(table).where(own(householdId, id)).for('update')
          if (!row) return 'missing' as const
          if (row.version !== version) return 'stale' as const
          const moved = row.dueDate !== input.dueDate
          const deadline = input.deadline ?? null
          // A new deadline asks again on its own last day, even if it already asked.
          // Clearing one asks nothing new.
          const newDeadline = deadline !== null && row.deadline !== deadline
          await tx
            .update(table)
            .set({
              ...input,
              deadline,
              ...(newDeadline ? { nudgedOpenAt: null, nudgedTakerAt: null } : {}),
              ...(moved ? { ...notPosted, ...notTaken } : {}),
              version: row.version + 1,
              updatedAt: new Date()
            })
            .where(own(householdId, id))
          const [saved] = await selectChores(tx).where(own(householdId, id))
          return {
            chore: toChore(saved!.chore, saved!.lastDoneByName, saved!.takenByName),
            retired: moved ? toChore(row, null).posted : null
          }
        })
      },

      async delete(householdId, id, version) {
        const [row] = await db
          .delete(table)
          .where(and(own(householdId, id), eq(table.version, version)))
          .returning()
        return row ? toChore(row, null) : null
      },

      async complete(input) {
        const done = await db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(table)
            .where(own(input.householdId, input.id))
            .for('update')
          if (!row) return null
          if (!matches(row, input.target)) return null
          const nextDueDate = nextChoreDueDate(input.today, row.intervalDays)
          const doneAt = instantToDate(input.doneAt)
          await tx.insert(schema.householdChoreEvents).values({
            householdId: input.householdId,
            choreId: row.id,
            title: row.title,
            memberId: input.memberId,
            kind: 'done',
            occurredAt: doneAt
          })
          if (nextDueDate === null) {
            await tx.delete(table).where(own(input.householdId, input.id))
          } else {
            await tx
              .update(table)
              .set({
                dueDate: nextDueDate,
                lastDoneAt: doneAt,
                lastDoneByMemberId: input.memberId,
                version: row.version + 1,
                updatedAt: new Date(),
                ...notPosted,
                ...notTaken
              })
              .where(own(input.householdId, input.id))
          }
          return {
            row: { ...row, lastDoneAt: doneAt, lastDoneByMemberId: input.memberId },
            nextDueDate
          }
        })
        if (!done) return null
        const [member] = await db
          .select({ name: members.displayName })
          .from(members)
          .where(eq(members.id, input.memberId))
        return { chore: toChore(done.row, member?.name ?? null), nextDueDate: done.nextDueDate }
      },

      async take(input) {
        return db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(table)
            .where(own(input.householdId, input.id))
            .for('update')
          if (!row || row.dueDate > input.today) return null
          const takenBy = row.takenAt ? row.takenByMemberId : null
          // Someone else has it: tell a mini app screen that showed an older version who.
          // A button press must match its card exactly: an old card is not redrawn.
          const takenByOther = takenBy !== null && takenBy !== input.memberId
          const tellWho = takenByOther && 'version' in input.target
          if (!tellWho && !matches(row, input.target)) return null
          if (takenBy === null) {
            const at = instantToDate(input.at)
            await tx
              .update(table)
              .set({
                takenByMemberId: input.memberId,
                takenAt: at,
                version: row.version + 1,
                updatedAt: new Date()
              })
              .where(own(input.householdId, input.id))
            await tx.insert(schema.householdChoreEvents).values({
              householdId: input.householdId,
              choreId: row.id,
              title: row.title,
              memberId: input.memberId,
              kind: 'taken',
              occurredAt: at
            })
          }
          const [saved] = await selectChores(tx).where(own(input.householdId, input.id))
          return {
            chore: toChore(saved!.chore, saved!.lastDoneByName, saved!.takenByName),
            outcome:
              takenBy === null || takenBy === input.memberId
                ? ('taken' as const)
                : ('already_taken' as const)
          }
        })
      },

      async release(input) {
        return db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(table)
            .where(own(input.householdId, input.id))
            .for('update')
          if (!row || !matches(row, input.target)) return null
          const mine = row.takenAt !== null && row.takenByMemberId === input.memberId
          if (mine) {
            await tx
              .update(table)
              .set({ ...notTaken, version: row.version + 1, updatedAt: new Date() })
              .where(own(input.householdId, input.id))
            await tx.insert(schema.householdChoreEvents).values({
              householdId: input.householdId,
              choreId: row.id,
              title: row.title,
              memberId: input.memberId,
              kind: 'released',
              occurredAt: instantToDate(input.at)
            })
          }
          const [saved] = await selectChores(tx).where(own(input.householdId, input.id))
          return {
            chore: toChore(saved!.chore, saved!.lastDoneByName, saved!.takenByName),
            outcome: mine ? ('released' as const) : ('not_taker' as const)
          }
        })
      },

      async skip(input) {
        return db.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(table)
            .where(own(input.householdId, input.id))
            .for('update')
          if (!row || row.version !== input.version) return 'stale' as const
          if (row.dueDate > input.today) return 'not_due' as const
          const nextDueDate = nextChoreDueDate(input.today, row.intervalDays)
          if (nextDueDate === null) return 'one_off' as const
          await tx
            .update(table)
            .set({
              dueDate: nextDueDate,
              version: row.version + 1,
              updatedAt: new Date(),
              ...notPosted,
              ...notTaken
            })
            .where(own(input.householdId, input.id))
          await tx.insert(schema.householdChoreEvents).values({
            householdId: input.householdId,
            choreId: row.id,
            title: row.title,
            memberId: input.memberId,
            kind: 'skipped',
            occurredAt: instantToDate(input.at)
          })
          const [saved] = await selectChores(tx).where(own(input.householdId, input.id))
          return {
            chore: toChore(saved!.chore, saved!.lastDoneByName, saved!.takenByName),
            nextDueDate,
            retired: toChore(row, null).posted
          }
        })
      },

      async claimNudge(input) {
        const nudged = await db
          .update(table)
          .set(input.kind === 'open' ? { nudgedOpenAt: new Date() } : { nudgedTakerAt: new Date() })
          .where(
            and(
              eq(table.id, input.id),
              eq(table.postedClaimId, input.claimId),
              eq(table.version, input.version),
              isNotNull(table.postedMessageId),
              input.kind === 'open'
                ? and(isNull(table.nudgedOpenAt), isNull(table.takenAt))
                : and(
                    isNull(table.nudgedTakerAt),
                    eq(table.takenByMemberId, input.takenBy),
                    eq(table.takenAt, new Date(input.takenAt))
                  )
            )
          )
          .returning({ id: table.id })
        return nudged.length > 0
      },

      async listUnposted(householdId, today) {
        const rows = await selectChores()
          .where(
            and(
              eq(table.householdId, householdId),
              lte(table.dueDate, today),
              isNull(table.postedDueDate)
            )
          )
          .orderBy(asc(table.dueDate), asc(table.createdAt))
        return rows.map((row) => toChore(row.chore, row.lastDoneByName, row.takenByName))
      },

      async claimPost(input) {
        const claimed = await db
          .update(table)
          .set({
            postedClaimId: input.claimId,
            postedDueDate: input.dueDate,
            postedChatId: input.chatId,
            postedThreadId: input.threadId,
            postedMessageId: null
          })
          .where(
            and(
              eq(table.id, input.id),
              eq(table.dueDate, input.dueDate),
              isNull(table.postedDueDate)
            )
          )
          .returning({ id: table.id })
        return claimed.length > 0
      },

      async setPostedMessage(input) {
        const stored = await db
          .update(table)
          .set({ postedMessageId: input.messageId, postedAt: new Date() })
          .where(
            and(
              eq(table.id, input.id),
              eq(table.postedClaimId, input.claimId),
              isNull(table.postedMessageId)
            )
          )
          .returning({ id: table.id })
        return stored.length > 0
      },

      async releasePost(input) {
        await db
          .update(table)
          .set(notPosted)
          .where(
            and(
              eq(table.id, input.id),
              eq(table.postedClaimId, input.claimId),
              isNull(table.postedMessageId)
            )
          )
      }
    }
  }
}

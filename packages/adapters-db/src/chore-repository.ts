import { and, asc, count, eq, isNull, lte } from 'drizzle-orm'

import { instantToDate, nextChoreDueDate } from '@household/domain'
import { createDbClient, schema } from '@household/db'
import type { ChoreRepository, HouseholdChore } from '@household/ports'

export function createDbChoreRepository(databaseUrl: string): {
  repository: ChoreRepository
  close: () => Promise<void>
} {
  const { db, close } = createDbClient(databaseUrl)
  const table = schema.householdChores
  const members = schema.members

  type Row = typeof table.$inferSelect
  const toChore = (row: Row, lastDoneByName: string | null): HouseholdChore => ({
    id: row.id,
    householdId: row.householdId,
    title: row.title,
    intervalDays: row.intervalDays,
    dueDate: row.dueDate,
    version: row.version,
    lastDoneAt: row.lastDoneAt?.toISOString() ?? null,
    lastDoneByMemberId: row.lastDoneByMemberId,
    lastDoneByName,
    posted:
      row.postedDueDate && row.postedChatId
        ? {
            dueDate: row.postedDueDate,
            chatId: row.postedChatId,
            messageId: row.postedMessageId
          }
        : null
  })
  const notPosted = {
    postedClaimId: null,
    postedDueDate: null,
    postedChatId: null,
    postedMessageId: null
  }

  type Executor = Pick<typeof db, 'select'>
  const selectChores = (executor: Executor = db) =>
    executor
      .select({ chore: table, lastDoneByName: members.displayName })
      .from(table)
      .leftJoin(members, eq(members.id, table.lastDoneByMemberId))

  const own = (householdId: string, id: string) =>
    and(eq(table.householdId, householdId), eq(table.id, id))

  async function get(householdId: string, id: string) {
    const [row] = await selectChores().where(own(householdId, id))
    return row ? toChore(row.chore, row.lastDoneByName) : null
  }

  return {
    close,
    repository: {
      async list(householdId) {
        const rows = await selectChores()
          .where(eq(table.householdId, householdId))
          .orderBy(asc(table.dueDate), asc(table.createdAt))
        return rows.map((row) => toChore(row.chore, row.lastDoneByName))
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
          await tx.insert(table).values({ id, householdId, ...input })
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
          await tx
            .update(table)
            .set({
              ...input,
              ...(moved ? notPosted : {}),
              version: row.version + 1,
              updatedAt: new Date()
            })
            .where(own(householdId, id))
          const [saved] = await selectChores(tx).where(own(householdId, id))
          return {
            chore: toChore(saved!.chore, saved!.lastDoneByName),
            retired: moved ? toChore(row, null).posted : null
          }
        })
      },

      async delete(householdId, id) {
        const [row] = await db.delete(table).where(own(householdId, id)).returning()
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
          const target = input.target
          const matches =
            'version' in target
              ? row.version === target.version
              : row.postedClaimId === target.claimId
          if (!matches) return null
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
                ...notPosted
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
        return rows.map((row) => toChore(row.chore, row.lastDoneByName))
      },

      async claimPost(input) {
        const claimed = await db
          .update(table)
          .set({
            postedClaimId: input.claimId,
            postedDueDate: input.dueDate,
            postedChatId: input.chatId,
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
          .set({ postedMessageId: input.messageId })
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

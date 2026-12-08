import { and, asc, eq, isNull, lt } from 'drizzle-orm'

import { instantFromDatabaseValue, instantToDate } from '@household/domain'
import { createDbClient, schema } from '@household/db'
import type { OverduePaymentDigestRepository } from '@household/ports'

export function createDbOverduePaymentDigestRepository(databaseUrl: string): {
  repository: OverduePaymentDigestRepository
  close: () => Promise<void>
} {
  const { db, close } = createDbClient(databaseUrl)
  const table = schema.overduePaymentDigests
  const sameDay = (input: { householdId: string; localDate: string }) =>
    and(eq(table.householdId, input.householdId), eq(table.localDate, input.localDate))

  return {
    repository: {
      async claimDigest(input) {
        const inserted = await db
          .insert(table)
          .values({ householdId: input.householdId, localDate: input.localDate })
          .onConflictDoNothing()
          .returning({ id: table.id })
        return inserted.length > 0
      },

      async releaseDigest(input) {
        await db.delete(table).where(and(sameDay(input), eq(table.status, 'sending')))
      },

      async markDigestSent(input) {
        await db
          .update(table)
          .set({
            status: 'sent',
            telegramChatId: input.telegramChatId,
            telegramMessageId: input.telegramMessageId,
            sentAt: instantToDate(input.sentAt)
          })
          .where(sameDay(input))
      },

      async listDigestsInChat(input) {
        const rows = await db
          .select()
          .from(table)
          .where(
            and(
              eq(table.householdId, input.householdId),
              eq(table.status, 'sent'),
              isNull(table.clearedAt),
              input.beforeLocalDate ? lt(table.localDate, input.beforeLocalDate) : undefined
            )
          )
          .orderBy(asc(table.localDate))
        return rows.map((row) => ({
          householdId: row.householdId,
          localDate: row.localDate,
          status: row.status === 'sent' ? ('sent' as const) : ('sending' as const),
          telegramChatId: row.telegramChatId,
          telegramMessageId: row.telegramMessageId,
          claimedAt: instantFromDatabaseValue(row.claimedAt)!,
          sentAt: instantFromDatabaseValue(row.sentAt),
          clearedAt: instantFromDatabaseValue(row.clearedAt)
        }))
      },

      async markDigestCleared(input) {
        await db
          .update(table)
          .set({ clearedAt: instantToDate(input.clearedAt) })
          .where(sameDay(input))
      }
    },
    close
  }
}

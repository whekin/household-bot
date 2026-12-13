import { and, eq } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'
import type { ProcessedBotMessageRepository } from '@household/ports'

export function createDbProcessedBotMessageRepository(databaseUrl: string): {
  repository: ProcessedBotMessageRepository
  close: () => Promise<void>
} {
  const { db, close: closeDbClient } = createDbClient(databaseUrl)

  const repository: ProcessedBotMessageRepository = {
    deliverOnce(input, send) {
      return db.transaction(async (tx) => {
        const [claimed] = await tx
          .insert(schema.processedBotMessages)
          .values(input)
          .onConflictDoNothing()
          .returning({ id: schema.processedBotMessages.id })
        if (!claimed) return { sent: false as const }
        return { sent: true as const, result: await send() }
      })
    },
    async claimMessage(input) {
      const rows = await db
        .insert(schema.processedBotMessages)
        .values({
          householdId: input.householdId,
          source: input.source,
          sourceMessageKey: input.sourceMessageKey,
          payloadHash: input.payloadHash ?? null
        })
        .onConflictDoNothing({
          target: [
            schema.processedBotMessages.householdId,
            schema.processedBotMessages.source,
            schema.processedBotMessages.sourceMessageKey
          ]
        })
        .returning({ id: schema.processedBotMessages.id })

      return {
        claimed: rows.length > 0
      }
    },

    async releaseMessage(input) {
      await db
        .delete(schema.processedBotMessages)
        .where(
          and(
            eq(schema.processedBotMessages.householdId, input.householdId),
            eq(schema.processedBotMessages.source, input.source),
            eq(schema.processedBotMessages.sourceMessageKey, input.sourceMessageKey)
          )
        )
    }
  }

  return {
    repository,
    close: async () => {
      await closeDbClient()
    }
  }
}

import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'
import { Temporal } from '@household/domain'

import { createDbScheduledDispatchRepository } from './scheduled-dispatch-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

integration('an abandoned delivery claim stops blocking its reminder', async () => {
  const client = createDbClient(databaseUrl!)
  const { repository, close } = createDbScheduledDispatchRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  try {
    await client.db
      .insert(schema.households)
      .values({ id: householdId, name: 'Abandoned claim regression' })
    const dispatch = await repository.createScheduledDispatch({
      householdId,
      kind: 'rent_warning',
      dueAt: Temporal.Now.instant(),
      timezone: 'Asia/Tbilisi',
      provider: 'self-hosted',
      period: '2026-12'
    })

    expect((await repository.claimScheduledDispatchDelivery(dispatch.id)).claimed).toBe(true)
    // A live claim keeps a second worker out.
    expect((await repository.claimScheduledDispatchDelivery(dispatch.id)).claimed).toBe(false)

    // The worker died mid-send; its claim is now well past any real send.
    await client.db
      .update(schema.processedBotMessages)
      .set({ processedAt: new Date(Date.now() - 30 * 60_000) })
      .where(
        and(
          eq(schema.processedBotMessages.householdId, householdId),
          eq(schema.processedBotMessages.sourceMessageKey, dispatch.id)
        )
      )
    expect((await repository.claimScheduledDispatchDelivery(dispatch.id)).claimed).toBe(true)

    // Once the reminder is sent, even an old claim keeps it from going out twice.
    await repository.markScheduledDispatchSent(dispatch.id, Temporal.Now.instant())
    await client.db
      .update(schema.processedBotMessages)
      .set({ processedAt: new Date(Date.now() - 30 * 60_000) })
      .where(eq(schema.processedBotMessages.householdId, householdId))
    expect((await repository.claimScheduledDispatchDelivery(dispatch.id)).claimed).toBe(false)
  } finally {
    await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
    await Promise.all([client.close(), close()])
  }
})

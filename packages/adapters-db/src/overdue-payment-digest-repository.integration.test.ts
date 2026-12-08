import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { Temporal } from '@household/domain'
import { createDbClient, schema } from '@household/db'

import { createDbOverduePaymentDigestRepository } from './overdue-payment-digest-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

integration('a day is claimed once, released only while sending, then cleared once', async () => {
  const client = createDbClient(databaseUrl!)
  const { repository, close } = createDbOverduePaymentDigestRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  const day = { householdId, localDate: '2026-12-06' }
  const now = Temporal.Now.instant()
  try {
    await client.db.insert(schema.households).values({ id: householdId, name: 'Digest claims' })

    expect(await repository.claimDigest(day)).toBe(true)
    expect(await repository.claimDigest(day)).toBe(false)
    await repository.releaseDigest(day)
    expect(await repository.claimDigest(day)).toBe(true)

    await repository.markDigestSent({
      ...day,
      telegramChatId: '-100',
      telegramMessageId: '42',
      sentAt: now
    })
    await repository.releaseDigest(day)
    expect(await repository.claimDigest(day)).toBe(false)

    expect(
      await repository.listDigestsInChat({ householdId, beforeLocalDate: '2026-12-06' })
    ).toEqual([])
    const toClear = await repository.listDigestsInChat({
      householdId,
      beforeLocalDate: '2026-12-07'
    })
    expect(toClear).toHaveLength(1)
    expect(toClear[0]).toMatchObject({
      localDate: '2026-12-06',
      status: 'sent',
      telegramChatId: '-100',
      telegramMessageId: '42',
      clearedAt: null
    })

    // Without a date, the same day's digest counts too.
    expect(await repository.listDigestsInChat({ householdId })).toHaveLength(1)

    await repository.markDigestCleared({ ...day, clearedAt: now })
    expect(
      await repository.listDigestsInChat({ householdId, beforeLocalDate: '2026-12-07' })
    ).toEqual([])
  } finally {
    await client.db
      .delete(schema.overduePaymentDigests)
      .where(eq(schema.overduePaymentDigests.householdId, householdId))
    await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
    await close()
    await client.close()
  }
})

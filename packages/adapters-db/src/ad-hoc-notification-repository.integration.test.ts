import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDbClient, schema } from '@household/db'
import { nowInstant } from '@household/domain'
import { createDbAdHocNotificationRepository } from './ad-hoc-notification-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

integration(
  'a private reminder rejects stale group edits and cancellations, even within one millisecond',
  async () => {
    const client = createDbClient(databaseUrl!)
    const { repository, close } = createDbAdHocNotificationRepository(databaseUrl!)
    const householdId = crypto.randomUUID()
    const creatorMemberId = crypto.randomUUID()
    try {
      await client.db
        .insert(schema.households)
        .values({ id: householdId, name: 'Reminder regression' })
      await client.db.insert(schema.members).values({
        id: creatorMemberId,
        householdId,
        telegramUserId: creatorMemberId,
        displayName: 'Author'
      })
      const shared = await repository.createNotification({
        householdId,
        creatorMemberId,
        originalRequestText: 'test',
        notificationText: 'test',
        timezone: 'Asia/Tbilisi',
        scheduledFor: nowInstant().add({ hours: 1 }),
        timePrecision: 'exact',
        deliveryMode: 'topic'
      })
      const stale = {
        notificationId: shared.id,
        expectedUpdatedAt: shared.updatedAt,
        updatedAt: shared.updatedAt
      }
      const personal = await repository.updateNotification({
        ...stale,
        deliveryMode: 'dm_selected',
        dmRecipientMemberIds: [creatorMemberId]
      })
      expect(personal?.deliveryMode).toBe('dm_selected')
      expect(await repository.updateNotification({ ...stale, deliveryMode: 'topic' })).toBeNull()
      expect(
        await repository.cancelNotification({
          ...stale,
          cancelledAt: nowInstant(),
          cancelledByMemberId: creatorMemberId
        })
      ).toBeNull()
      expect(await repository.getNotificationById(shared.id)).toMatchObject({
        deliveryMode: 'dm_selected',
        status: 'scheduled'
      })
    } finally {
      await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
      await Promise.all([close(), client.close()])
    }
  }
)

integration(
  'DM receipts survive a repository restart and remain scoped to one household and reminder',
  async () => {
    const client = createDbClient(databaseUrl!)
    const householdId = crypto.randomUUID()
    const other = crypto.randomUUID()
    const memberId = crypto.randomUUID()
    const id = crypto.randomUUID()
    const first = createDbAdHocNotificationRepository(databaseUrl!)
    try {
      await client.db.insert(schema.households).values({ id: householdId, name: 'DM receipts' })
      await Promise.all(
        [1, 2].map(() => first.repository.markRecipientDelivered(householdId, id, memberId))
      )
      await first.close()
      const second = createDbAdHocNotificationRepository(databaseUrl!)
      try {
        expect(await second.repository.listDeliveredRecipients(householdId, id)).toEqual([memberId])
        expect(await second.repository.listDeliveredRecipients(other, id)).toEqual([])
        expect(await second.repository.listDeliveredRecipients(householdId, other)).toEqual([])
      } finally {
        await second.close()
      }
    } finally {
      await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
      await Promise.all([first.close(), client.close()])
    }
  }
)

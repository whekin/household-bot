import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'

import { createDbFinanceRepository } from './finance-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

integration(
  'a member puts only themselves in or out of a purchase, and a double tap changes it once',
  async () => {
    const client = createDbClient(databaseUrl!)
    const householdId = crypto.randomUUID()
    const finance = createDbFinanceRepository(databaseUrl!, householdId)
    const stas = crypto.randomUUID(),
      dima = crypto.randomUUID(),
      newcomer = crypto.randomUUID(),
      purchaseId = crypto.randomUUID()
    const included = async () =>
      (
        await client.db
          .select({
            memberId: schema.purchaseMessageParticipants.memberId,
            included: schema.purchaseMessageParticipants.included
          })
          .from(schema.purchaseMessageParticipants)
          .where(eq(schema.purchaseMessageParticipants.purchaseMessageId, purchaseId))
      )
        .filter((row) => row.included === 1)
        .map((row) => row.memberId)
        .sort()
    try {
      await client.db
        .insert(schema.households)
        .values({ id: householdId, name: 'Purchase participation' })
      await client.db.insert(schema.members).values([
        { id: stas, householdId, telegramUserId: 'p-stas', displayName: 'Stas' },
        { id: dima, householdId, telegramUserId: 'p-dima', displayName: 'Dima' },
        { id: newcomer, householdId, telegramUserId: 'p-new', displayName: 'New' }
      ])
      await client.db.insert(schema.purchaseMessages).values({
        id: purchaseId,
        householdId,
        senderMemberId: stas,
        payerMemberId: stas,
        senderTelegramUserId: 'p-stas',
        rawText: 'Toilet paper 15',
        telegramChatId: '-100',
        telegramMessageId: '1',
        telegramThreadId: '2',
        telegramUpdateId: '3',
        parsedAmountMinor: 1500n,
        parsedCurrency: 'GEL',
        parsedItemDescription: 'Toilet paper',
        processingStatus: 'confirmed'
      })
      await client.db.insert(schema.purchaseMessageParticipants).values([
        { purchaseMessageId: purchaseId, memberId: stas },
        { purchaseMessageId: purchaseId, memberId: dima }
      ])
      const set = (actorTelegramUserId: string, value: boolean) =>
        finance.repository.setSavedPurchaseParticipation({
          purchaseId,
          actorTelegramUserId,
          included: value
        })

      const [first, second] = await Promise.all([set('p-dima', false), set('p-dima', false)])
      expect([first.status, second.status].sort()).toEqual(['unchanged', 'updated'])
      expect(await included()).toEqual([stas])

      expect((await set('p-stas', false)).status).toBe('at_least_one_required')
      expect((await set('p-new', false)).status).toBe('not_participant')
      expect((await set('stranger', false)).status).toBe('forbidden')

      const back = await set('p-dima', true)
      expect(back.status).toBe('updated')
      expect(await included()).toEqual([stas, dima].sort())
      expect((await set('p-dima', true)).status).toBe('unchanged')
    } finally {
      await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
      await Promise.all([client.close(), finance.close()])
    }
  }
)

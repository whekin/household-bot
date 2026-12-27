import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'

import { createDbHouseholdConfigurationRepository } from './household-config-repository'
import { createIsolatedSchema } from './isolated-schema.test-fixture'

const databaseUrl = process.env.DATABASE_URL
const testIfDatabase = databaseUrl ? test : test.skip

describe('createDbHouseholdConfigurationRepository', () => {
  const createdHouseholdIds: string[] = []

  // Inserted directly: the bot itself registers only one household per database.
  async function insertHousehold(telegramChatId: string): Promise<string> {
    const { db, close } = createDbClient(databaseUrl!)
    const householdId = randomUUID()
    await db
      .insert(schema.households)
      .values({ id: householdId, name: `Integration Household ${householdId}` })
    createdHouseholdIds.push(householdId)
    await db
      .insert(schema.householdTelegramChats)
      .values({ householdId, telegramChatId, telegramChatType: 'supergroup' })
    await close()
    return householdId
  }

  afterAll(async () => {
    if (!databaseUrl || createdHouseholdIds.length === 0) {
      return
    }

    const { db, queryClient } = createDbClient(databaseUrl, {
      dedicated: true,
      max: 1,
      prepare: false
    })

    await db.delete(schema.households).where(inArray(schema.households.id, createdHouseholdIds))
    await queryClient.end({ timeout: 5 })
  })

  testIfDatabase('renames a topic once, keeping its name when refused', async () => {
    const repositoryClient = createDbHouseholdConfigurationRepository(databaseUrl!)
    const { db, queryClient } = createDbClient(databaseUrl!, {
      dedicated: true,
      max: 1,
      prepare: false
    })
    try {
      const telegramChatId = `-100${Date.now()}1`
      const householdId = await insertHousehold(telegramChatId)
      for (const [role, thread, name] of [
        ['chores', '8001', 'Напоминания'],
        ['payments', '8002', 'Оплаты']
      ] as const) {
        await repositoryClient.repository.bindHouseholdTopic({
          householdId,
          role,
          telegramThreadId: thread,
          topicName: name
        })
      }
      await db
        .update(schema.householdTopicBindings)
        .set({ pendingName: 'Новое имя' })
        .where(eq(schema.householdTopicBindings.householdId, householdId))

      const pending = (await repositoryClient.repository.listPendingTopicRenames()).filter(
        (topic) => topic.householdId === householdId
      )
      expect(pending.map((topic) => [topic.role, topic.telegramChatId, topic.pendingName])).toEqual(
        expect.arrayContaining([
          ['chores', telegramChatId, 'Новое имя'],
          ['payments', telegramChatId, 'Новое имя']
        ])
      )

      // A rename for a thread that is no longer bound leaves the binding alone.
      await repositoryClient.repository.settleTopicRename({
        householdId,
        role: 'chores',
        telegramThreadId: '9999',
        pendingName: 'Новое имя',
        renamedTo: 'Чужое'
      })
      await repositoryClient.repository.settleTopicRename({
        householdId,
        role: 'chores',
        telegramThreadId: '8001',
        pendingName: 'Новое имя',
        renamedTo: 'Новое имя'
      })
      await repositoryClient.repository.settleTopicRename({
        householdId,
        role: 'payments',
        telegramThreadId: '8002',
        pendingName: 'Новое имя',
        renamedTo: null
      })
      expect(
        (await repositoryClient.repository.listPendingTopicRenames()).filter(
          (topic) => topic.householdId === householdId
        )
      ).toEqual([])
      expect(
        (await repositoryClient.repository.listHouseholdTopicBindings(householdId))
          .map((topic) => [topic.role, topic.topicName])
          .toSorted()
      ).toEqual([
        ['chores', 'Новое имя'],
        ['payments', 'Оплаты']
      ])
    } finally {
      await repositoryClient.close()
      await queryClient.end({ timeout: 5 })
    }
  })

  testIfDatabase(
    'binds topics to a household chat',
    async () => {
      const repositoryClient = createDbHouseholdConfigurationRepository(databaseUrl!)
      const telegramChatId = `-100${Date.now()}`
      const householdId = await insertHousehold(telegramChatId)

      const purchase = await repositoryClient.repository.bindHouseholdTopic({
        householdId,
        role: 'purchase',
        telegramThreadId: '7001',
        topicName: 'Общие покупки'
      })

      const feedback = await repositoryClient.repository.bindHouseholdTopic({
        householdId,
        role: 'feedback',
        telegramThreadId: '7002',
        topicName: 'Feedback'
      })

      expect(purchase.role).toBe('purchase')
      expect(feedback.role).toBe('feedback')

      const resolvedChat =
        await repositoryClient.repository.getTelegramHouseholdChat(telegramChatId)
      const resolvedPurchase =
        await repositoryClient.repository.findHouseholdTopicByTelegramContext({
          telegramChatId,
          telegramThreadId: '7001'
        })
      const bindings = await repositoryClient.repository.listHouseholdTopicBindings(householdId)

      expect(resolvedChat?.householdId).toBe(householdId)
      expect(resolvedPurchase?.role).toBe('purchase')
      expect(bindings).toHaveLength(2)

      await repositoryClient.close()
    },
    10000
  )

  testIfDatabase(
    'stores, replaces, lists and deletes household facts',
    async () => {
      const repositoryClient = createDbHouseholdConfigurationRepository(databaseUrl!)
      const householdId = await insertHousehold(`-100${Date.now()}2`)

      const created = await repositoryClient.repository.upsertHouseholdFact!({
        householdId,
        key: 'Wi-Fi',
        title: 'Пароль Wi-Fi',
        body: 'Сеть Kojori, пароль hunter2'
      })

      expect(created.key).toBe('wi-fi')
      expect(created.body).toBe('Сеть Kojori, пароль hunter2')

      const replaced = await repositoryClient.repository.upsertHouseholdFact!({
        householdId,
        key: 'wi-fi',
        title: 'Пароль Wi-Fi',
        body: 'Новый пароль'
      })

      expect(replaced.id).toBe(created.id)
      expect(replaced.body).toBe('Новый пароль')

      const listed = await repositoryClient.repository.listHouseholdFacts!(householdId)
      expect(listed.map((fact) => fact.key)).toEqual(['wi-fi'])

      expect(await repositoryClient.repository.deleteHouseholdFact!(householdId, 'WiFi')).toBe(
        false
      )
      expect(await repositoryClient.repository.deleteHouseholdFact!(householdId, 'Wi-Fi')).toBe(
        true
      )
      expect(await repositoryClient.repository.listHouseholdFacts!(householdId)).toEqual([])

      await repositoryClient.close()
    },
    10000
  )

  testIfDatabase('registers one household, and only its own chat can run setup again', async () => {
    const isolated = await createIsolatedSchema(databaseUrl!, [
      'households',
      'household_telegram_chats'
    ])
    const { repository, close } = isolated.connect(() =>
      createDbHouseholdConfigurationRepository(databaseUrl!)
    )
    const client = isolated.connect(() => createDbClient(databaseUrl!))
    const register = (telegramChatId: string, title: string) =>
      repository.registerTelegramHouseholdChat({
        householdName: title,
        telegramChatId,
        telegramChatType: 'supergroup',
        title
      })
    try {
      // First-time setup from several groups at once still leaves a single household.
      const chatIds = Array.from({ length: 6 }, (_, index) => `-100${index}`)
      const results = await Promise.all(chatIds.map((chatId) => register(chatId, 'Home')))
      const winner = results.findIndex((result) => result.status === 'created')
      expect(results.filter((result) => result.status === 'created')).toHaveLength(1)
      expect(
        results.filter((result) => result.status === 'other_household_registered')
      ).toHaveLength(5)

      expect(await register(chatIds[winner]!, 'Renamed')).toMatchObject({
        status: 'existing',
        household: { telegramChatId: chatIds[winner]!, householdName: 'Home', title: 'Renamed' }
      })
      expect(await register('-100999', 'Strangers')).toEqual({
        status: 'other_household_registered'
      })
      expect(await client.db.select().from(schema.households)).toHaveLength(1)
      expect(await client.db.select().from(schema.householdTelegramChats)).toMatchObject([
        { telegramChatId: chatIds[winner]!, title: 'Renamed' }
      ])
    } finally {
      await Promise.all([close(), client.close()])
      await isolated.drop()
    }
  })
})

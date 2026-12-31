import { expect, test } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'

import { createDbYearWrappedRepository } from './year-wrapped-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

integration('reads one household’s year, and only what counts', async () => {
  const client = createDbClient(databaseUrl!)
  const { db } = client
  const { repository, close } = createDbYearWrappedRepository(databaseUrl!)
  const id = () => crypto.randomUUID()
  const [household, other] = [id(), id()]
  const [alisa, dima, gone, stranger] = [id(), id(), id(), id()]
  const [march, april, before] = [id(), id(), id()]
  const privateQuote = id()
  const [quote, foreignQuote, humanLine] = [id(), id(), id()]
  const gel = (amountMinor: bigint) => ({ amountMinor, currency: 'GEL' as const })
  const usd = (amountMinor: bigint) => ({ amountMinor, currency: 'USD' as const })
  const same = (money: ReturnType<typeof gel>) => ({ entered: money, settled: money })
  const chatId = `-${Date.now()}`
  let n = 0
  const purchase = (
    sentAt: string,
    values: Partial<typeof schema.purchaseMessages.$inferInsert> = {}
  ): typeof schema.purchaseMessages.$inferInsert => ({
    householdId: household,
    senderMemberId: alisa,
    payerMemberId: dima,
    senderTelegramUserId: '1',
    rawText: 'x',
    telegramChatId: chatId,
    telegramMessageId: `p${(n += 1)}`,
    telegramThreadId: '5',
    telegramUpdateId: `u${n}`,
    messageSentAt: new Date(sentAt),
    ingestedAt: new Date(sentAt),
    parsedAmountMinor: 1050n,
    parsedCurrency: 'GEL',
    parsedItemDescription: 'Кофе',
    processingStatus: 'confirmed',
    billingPeriod: '2026-04',
    ...values
  })
  const said = (
    messageId: number,
    sentAt: string,
    rawText: string,
    values: Partial<typeof schema.topicMessages.$inferInsert> = {}
  ): typeof schema.topicMessages.$inferInsert => ({
    householdId: household,
    telegramChatId: chatId,
    telegramMessageId: String(messageId),
    senderTelegramUserId: `${chatId}1`,
    rawText,
    messageSentAt: new Date(sentAt),
    ...values
  })

  try {
    await db.insert(schema.households).values([
      { id: household, name: 'Wrapped' },
      { id: other, name: 'Next door' }
    ])
    await db.insert(schema.householdBillingSettings).values({ householdId: household })
    await db
      .insert(schema.householdTelegramChats)
      .values({ householdId: household, telegramChatId: chatId, telegramChatType: 'supergroup' })
    await db
      .insert(schema.householdTopicBindings)
      .values({ householdId: household, role: 'purchase', telegramThreadId: '5' })
    const member = (memberId: string, displayName: string, joined: string, status = 'active') => ({
      id: memberId,
      householdId: memberId === stranger ? other : household,
      telegramUserId: `${chatId}${displayName === 'Дима' ? 1 : displayName}`,
      displayName,
      lifecycleStatus: status,
      joinedAt: new Date(joined)
    })
    await db
      .insert(schema.members)
      .values([
        member(alisa, 'Алиса', '2026-03-02'),
        member(dima, 'Дима', '2026-03-01'),
        member(gone, 'Ушедший', '2026-02-01', 'left'),
        member(stranger, 'Чужой', '2026-02-01')
      ])

    await db.insert(schema.billingCycles).values([
      { id: before, householdId: household, period: '2025-12', currency: 'GEL' },
      { id: march, householdId: household, period: '2026-03', currency: 'GEL' },
      { id: april, householdId: household, period: '2026-04', currency: 'GEL' }
    ])
    await db.insert(schema.rentRules).values([
      {
        householdId: household,
        amountMinor: 65000n,
        currency: 'USD',
        effectiveFromPeriod: '2025-12',
        effectiveToPeriod: '2026-03'
      },
      {
        householdId: household,
        amountMinor: 70000n,
        currency: 'USD',
        effectiveFromPeriod: '2026-04'
      }
    ])
    // April's rate was never stored: it must not borrow March's.
    await db.insert(schema.billingCycleExchangeRates).values({
      cycleId: march,
      sourceCurrency: 'USD',
      targetCurrency: 'GEL',
      rateMicros: 2_700_001n,
      effectiveDate: '2026-03-17'
    })
    await db.insert(schema.purchaseReviewBills).values({
      householdId: household,
      billingPeriod: '2026-04',
      purchaseRate: {
        source: 'USD',
        target: 'GEL',
        micros: '2800000',
        effectiveDate: '2026-04-03'
      }
    })
    const bill = (cycleId: string, amountMinor: bigint, createdAt: string) => ({
      householdId: household,
      cycleId,
      billName: 'Газ',
      amountMinor,
      currency: 'GEL',
      createdAt: new Date(createdAt)
    })
    await db
      .insert(schema.utilityBills)
      .values([
        bill(before, 99900n, '2025-12-02'),
        bill(march, 5000n, '2026-03-02'),
        bill(march, 2500n, '2026-03-03')
      ])

    await db.insert(schema.purchaseMessages).values([
      // Still 2025 in Tbilisi, then already 2026 there while UTC says 2025.
      purchase('2025-12-31T19:59:00Z'),
      purchase('2025-12-31T20:30:00Z', { processingStatus: 'parsed', billingPeriod: null }),
      purchase('2026-03-31T21:00:00Z', { parsedCurrency: 'USD', parsedAmountMinor: 1000n }),
      purchase('2026-05-01T08:00:00Z', {
        parsedCurrency: 'USD',
        billingPeriod: '2026-05',
        senderMemberId: null
      }),
      purchase('2026-04-02T08:00:00Z', { billingPeriodOverride: '2026-03', needsReview: 1 }),
      purchase('2026-04-03T08:00:00Z', { processingStatus: 'pending_confirmation' }),
      purchase('2026-04-03T08:00:00Z', { processingStatus: 'ignored_not_purchase' }),
      purchase('2026-04-03T08:00:00Z', { payerMemberId: null }),
      purchase('2026-04-03T08:00:00Z', { parsedAmountMinor: null }),
      purchase('2026-04-03T08:00:00Z', { householdId: other, payerMemberId: stranger })
    ])

    const event = (memberId: string | null, kind: string, occurredAt: string) => ({
      householdId: household,
      choreId: id(),
      title: 'Мусор',
      memberId,
      kind,
      occurredAt: new Date(occurredAt)
    })
    await db
      .insert(schema.householdChoreEvents)
      .values([
        event(dima, 'done', '2026-05-01'),
        event(dima, 'done', '2026-05-02'),
        event(dima, 'taken', '2026-05-02'),
        event(null, 'done', '2026-05-02'),
        event(dima, 'done', '2025-05-02')
      ])

    await db.insert(schema.topicMessages).values([
      // The same second: message IDs keep the order.
      said(11, '2026-05-01T10:00:00Z', 'сам пришёл', { id: quote, isBot: 1 }),
      said(9, '2026-05-01T10:00:00Z', 'Кто купит хлеб? КОЖУР, ты где', { id: humanLine }),
      said(12, '2026-05-01T10:05:00Z', 'работа над ботинками', {
        telegramThreadId: '5',
        senderTelegramUserId: 'nobody'
      }),
      said(13, '2025-05-01T10:05:00Z', 'бот'),
      said(14, '2026-05-01T10:05:00Z', 'бот, это личка', { telegramChatId: '777' }),
      said(16, '2026-05-01T10:05:00Z', 'Личный ответ', {
        telegramChatId: '777',
        isBot: 1,
        id: privateQuote
      }),
      said(15, '2026-05-01T10:05:00Z', 'не ваше', {
        id: foreignQuote,
        householdId: other,
        isBot: 1
      })
    ])

    await db.insert(schema.anonymousMessages).values(
      ['posted', 'rejected', 'failed'].map((moderationStatus, index) => ({
        householdId: household,
        submittedByMemberId: alisa,
        rawText: 'x',
        moderationStatus,
        telegramChatId: '1',
        telegramMessageId: '1',
        telegramUpdateId: `a${index}`,
        createdAt: new Date('2026-06-01')
      }))
    )

    const approve = (id: string, text: string) => ({
      id,
      sha256: new Bun.CryptoHasher('sha256').update(text).digest('hex')
    })
    const load = (quoteApprovals: ReturnType<typeof approve>[]) =>
      repository.loadFacts({
        householdId: household,
        year: 2026,
        timezone: 'Asia/Tbilisi',
        quoteApprovals,
        namesBot: (text) => /кожур/i.test(text)
      })

    const original = approve(quote.toUpperCase(), 'сам пришёл')
    const facts = await load([
      approve(privateQuote, 'Личный ответ'),
      approve(foreignQuote, 'не ваше'),
      approve(humanLine, 'Кто купит хлеб? КОЖУР, ты где'),
      original
    ])
    expect(facts).toEqual({
      members: [
        { id: dima, displayName: 'Дима' },
        { id: alisa, displayName: 'Алиса' }
      ],
      months: [
        {
          period: '2026-03',
          rent: { entered: usd(65000n), settled: gel(175500n) },
          utilities: [same(gel(5000n)), same(gel(2500n))]
        },
        { period: '2026-04', rent: { entered: usd(70000n), settled: null }, utilities: [] }
      ],
      purchases: [
        { ...same(gel(1050n)), period: '2026-01', recordedHour: 0, recordedByMemberId: alisa },
        {
          entered: usd(1000n),
          settled: gel(2800n),
          period: '2026-04',
          recordedHour: 1,
          recordedByMemberId: alisa
        },
        { ...same(gel(1050n)), period: '2026-04', recordedHour: 12, recordedByMemberId: alisa },
        {
          entered: usd(1050n),
          settled: null,
          period: '2026-05',
          recordedHour: 12,
          recordedByMemberId: null
        }
      ].map((row) => ({ ...row, payerMemberId: dima, description: 'Кофе' })),
      choresDone: [{ memberId: dima, count: 2 }],
      messages: [
        { isBot: false, memberId: dima, namesBot: true, threadId: null, jobTopic: false, at: 0 },
        { isBot: true, memberId: null, namesBot: false, threadId: null, jobTopic: false, at: 0 },
        { isBot: false, memberId: null, namesBot: false, threadId: '5', jobTopic: true, at: 300 }
      ].map(({ at, ...row }) => ({
        ...row,
        period: '2026-05',
        sentAtEpochSeconds: Date.parse('2026-05-01T10:00:00Z') / 1000 + at
      })),
      anonymousMessages: 1,
      quotes: ['сам пришёл']
    })
    for (const rawText of [
      'сам пришёл ',
      'Долг за квартиру',
      'Оплата просрочена',
      'Платёж задержан',
      'Late payment',
      'Overdue rent'
    ]) {
      await db
        .update(schema.topicMessages)
        .set({ rawText })
        .where(eq(schema.topicMessages.id, quote))
      expect((await load([original])).quotes).toEqual([])
      if (rawText.trim() !== 'сам пришёл') {
        expect((await load([approve(quote, rawText)])).quotes).toEqual([])
      }
    }

    await db
      .update(schema.householdBillingSettings)
      .set({ settlementCurrency: 'USD' })
      .where(eq(schema.householdBillingSettings.householdId, household))
    await db
      .insert(schema.purchaseMessages)
      .values([
        purchase('2026-12-30T12:00:00Z', { billingPeriod: '2027-01' }),
        purchase('2026-12-31T12:00:00Z', { billingPeriod: '2027-01', parsedCurrency: 'USD' })
      ])
    const changed = await load([])
    expect(changed.purchases.slice(-2)).toMatchObject([
      { period: '2026-12', entered: gel(1050n), settled: null },
      { period: '2026-12', entered: usd(1050n), settled: usd(1050n) }
    ])
    expect(changed.months[0]?.rent?.settled).toEqual(gel(175500n))
  } finally {
    const own = [household, other]
    await db.delete(schema.topicMessages).where(inArray(schema.topicMessages.householdId, own))
    await db
      .delete(schema.anonymousMessages)
      .where(eq(schema.anonymousMessages.householdId, household))
    await db.delete(schema.households).where(inArray(schema.households.id, own))
    await close()
    await client.close()
  }
})

integration(
  'claims survive concurrent workers, refusal cooldown and uncertain delivery',
  async () => {
    const client = createDbClient(databaseUrl!)
    const { db } = client
    const { repository, close } = createDbYearWrappedRepository(databaseUrl!)
    const householdId = crypto.randomUUID()
    const key = { householdId, year: 2026, part: 'album' as const }
    const race = () => Promise.all([repository.claimDelivery(key), repository.claimDelivery(key)])
    try {
      await db.insert(schema.households).values({ id: householdId, name: 'Wrapped' })
      expect((await race()).sort()).toEqual(['blocked', 'claimed'])
      expect(await repository.claimDelivery(key)).toBe('blocked')
      await repository.finishDelivery(key, 'refused')
      expect(await repository.claimDelivery(key)).toBe('blocked')
      const table = schema.wrappedDeliveries
      const [row] = await db.select().from(table).where(eq(table.householdId, householdId))
      expect(row!.retryAt!.getTime() - Date.now()).toBeGreaterThan(290_000)
      await db
        .update(table)
        .set({ retryAt: new Date(0) })
        .where(eq(table.householdId, householdId))
      expect((await race()).sort()).toEqual(['blocked', 'claimed'])
      await repository.finishDelivery(key, 'confirmed')
      expect(await repository.claimDelivery(key)).toBe('confirmed')

      const greeting = { ...key, part: 'greeting' as const }
      expect(await repository.claimDelivery(greeting)).toBe('claimed')
      await repository.finishDelivery(greeting, 'refused')
      expect(await repository.claimDelivery(key)).toBe('confirmed')

      const fallback = { ...key, year: 2027, part: 'greeting' as const }
      const lateAlbum = { ...key, year: fallback.year }
      expect(await repository.claimDelivery(fallback)).toBe('claimed')
      expect(await repository.claimDelivery(lateAlbum)).toBe('blocked')
      await repository.finishDelivery(fallback, 'confirmed')
      expect(await repository.claimDelivery(lateAlbum)).toBe('blocked')

      // A refusal from an already in-flight upload cannot reopen albums after fallback.
      const upload = { ...key, year: 2028 }
      expect(await repository.claimDelivery(upload)).toBe('claimed')
      expect(await repository.claimDelivery({ ...fallback, year: upload.year })).toBe('claimed')
      await repository.finishDelivery(upload, 'refused')
      await db
        .update(table)
        .set({ retryAt: new Date(0) })
        .where(
          and(
            eq(table.householdId, householdId),
            eq(table.year, upload.year),
            eq(table.part, 'album')
          )
        )
      expect(await repository.claimDelivery(upload)).toBe('blocked')
    } finally {
      await db.delete(schema.households).where(eq(schema.households.id, householdId))
      await close()
      await client.close()
    }
  }
)

integration(
  'draws persist across roster changes and reuse former slots before active ones',
  async () => {
    const client = createDbClient(databaseUrl!)
    const { db } = client
    const { repository, close } = createDbYearWrappedRepository(databaseUrl!)
    const householdId = crypto.randomUUID()
    const add = async (n: number) => {
      const id = crypto.randomUUID()
      await db
        .insert(schema.members)
        .values({ id, householdId, telegramUserId: id, displayName: String(n) })
      return id
    }
    const draw = (memberId: string) =>
      repository.assignPrediction({ householdId, year: 2026, memberId, predictionCount: 20 })
    try {
      await db.insert(schema.households).values({ id: householdId, name: 'Wrapped' })
      const first = await add(0)
      const [a, b] = await Promise.all([draw(first), draw(first)])
      expect(a).toBe(b)
      for (let n = 1; n <= 22; n++) {
        const id = await add(n)
        expect(await draw(id)).not.toBe(a)
        await db
          .update(schema.members)
          .set({ lifecycleStatus: 'left' })
          .where(eq(schema.members.id, id))
      }
      const newcomers = await Promise.all(Array.from({ length: 19 }, (_, i) => add(i + 23)))
      const slots = await Promise.all(newcomers.map(draw))
      expect(new Set([a, ...slots]).size).toBe(20)
      expect(await draw(await add(42))).toBeLessThan(20)
      expect(await draw(first)).toBe(a)
      expect(await Promise.all(newcomers.map(draw))).toEqual(slots)
    } finally {
      await db.delete(schema.households).where(eq(schema.households.id, householdId))
      await close()
      await client.close()
    }
  }
)

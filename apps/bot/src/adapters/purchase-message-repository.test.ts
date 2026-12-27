import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, test } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'

import { billingPeriodForPurchaseConfirmedAt } from '@household/adapters-db'
import { createDbClient, schema } from '@household/db'
import { instantFromIso, nowInstant } from '@household/domain'

import { createPurchaseMessageRepository } from './purchase-message-repository'

const databaseUrl = process.env.DATABASE_URL
const runDbIntegration =
  process.env.RUN_DB_INTEGRATION_TESTS === '1' || process.env.RUN_DB_INTEGRATION_TESTS === 'true'
const testIfDatabase = databaseUrl && runDbIntegration ? test : test.skip

describe('createPurchaseMessageRepository auto-confirm', () => {
  const createdHouseholdIds: string[] = []

  afterAll(async () => {
    if (!databaseUrl || createdHouseholdIds.length === 0) {
      return
    }

    const { db, close } = createDbClient(databaseUrl)
    await db.delete(schema.households).where(inArray(schema.households.id, createdHouseholdIds))
    await close()
  })

  testIfDatabase(
    'confirms only unanswered proposals the bot posted a message for, within the window',
    async () => {
      const { db, close } = createDbClient(databaseUrl!)
      const [household] = await db
        .insert(schema.households)
        .values({ name: `Auto confirm ${randomUUID()}` })
        .returning({ id: schema.households.id })
      const householdId = household!.id
      createdHouseholdIds.push(householdId)

      const [payer, other] = await db
        .insert(schema.members)
        .values([
          { householdId, telegramUserId: `p-${randomUUID()}`, displayName: 'Стас' },
          { householdId, telegramUserId: `o-${randomUUID()}`, displayName: 'Ион' }
        ])
        .returning({ id: schema.members.id })

      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000)
      async function proposal(input: {
        ingestedAt: Date
        postedAt?: Date
        withMessage: boolean
        label: string
      }) {
        const [row] = await db
          .insert(schema.purchaseMessages)
          .values({
            householdId,
            senderMemberId: payer!.id,
            payerMemberId: payer!.id,
            senderTelegramUserId: 'sender',
            rawText: input.label,
            telegramChatId: 'chat',
            telegramMessageId: randomUUID(),
            telegramThreadId: 'thread',
            telegramUpdateId: randomUUID(),
            parsedAmountMinor: 1700n,
            parsedCurrency: 'GEL',
            parsedItemDescription: input.label,
            processingStatus: 'pending_confirmation',
            ingestedAt: input.ingestedAt
          })
          .returning({ id: schema.purchaseMessages.id })
        await db.insert(schema.purchaseMessageParticipants).values([
          { purchaseMessageId: row!.id, memberId: payer!.id, included: 1 },
          { purchaseMessageId: row!.id, memberId: other!.id, included: 1 }
        ])
        if (input.withMessage) {
          await db.insert(schema.purchaseTopicMessages).values({
            purchaseMessageId: row!.id,
            householdId,
            telegramChatId: 'chat',
            telegramThreadId: 'thread',
            telegramMessageId: randomUUID(),
            createdAt: input.postedAt ?? input.ingestedAt
          })
        }
        return row!.id
      }

      const due = await proposal({ ingestedAt: hoursAgo(30), withMessage: true, label: 'due' })
      const fresh = await proposal({ ingestedAt: hoursAgo(2), withMessage: true, label: 'fresh' })
      const unrecorded = await proposal({
        ingestedAt: hoursAgo(30),
        withMessage: false,
        label: 'no message'
      })
      const ancient = await proposal({
        ingestedAt: hoursAgo(24 * 20),
        withMessage: true,
        label: 'ancient'
      })

      // Asked who paid first: aged from when the payer was picked.
      const pickedLate = await proposal({
        ingestedAt: hoursAgo(24 * 10),
        postedAt: hoursAgo(30),
        withMessage: true,
        label: 'payer picked a day ago'
      })
      const pickedJustNow = await proposal({
        ingestedAt: hoursAgo(30),
        postedAt: hoursAgo(2),
        withMessage: true,
        label: 'payer picked just now'
      })

      const client = createPurchaseMessageRepository(databaseUrl!)
      const now = instantFromIso(new Date().toISOString())
      const confirmed = await client.autoConfirm.autoConfirmStale({
        olderThan: now.subtract({ hours: 24 }),
        notOlderThan: now.subtract({ hours: 24 * 7 })
      })

      expect(confirmed.map((purchase) => purchase.purchaseMessageId)).toEqual([due, pickedLate])
      expect(confirmed[0]).toMatchObject({
        status: 'confirmed',
        householdId,
        payerMemberId: payer!.id,
        payerDisplayName: 'Стас',
        parsedAmountMinor: 1700n
      })

      const statuses = await db
        .select({
          id: schema.purchaseMessages.id,
          status: schema.purchaseMessages.processingStatus,
          needsReview: schema.purchaseMessages.needsReview
        })
        .from(schema.purchaseMessages)
        .where(eq(schema.purchaseMessages.householdId, householdId))
      const statusOf = (id: string) => statuses.find((row) => row.id === id)
      expect(statusOf(due)).toMatchObject({ status: 'confirmed', needsReview: 0 })
      expect(statusOf(fresh)?.status).toBe('pending_confirmation')
      expect(statusOf(unrecorded)?.status).toBe('pending_confirmation')
      expect(statusOf(ancient)?.status).toBe('pending_confirmation')
      expect(statusOf(pickedJustNow)?.status).toBe('pending_confirmation')

      // A second sweep finds nothing left to confirm.
      await expect(
        client.autoConfirm.autoConfirmStale({
          olderThan: now.subtract({ hours: 24 }),
          notOlderThan: now.subtract({ hours: 24 * 7 })
        })
      ).resolves.toEqual([])

      await client.close()
      await close()
    }
  )

  async function chipInFixture(db: ReturnType<typeof createDbClient>['db']) {
    const [household] = await db
      .insert(schema.households)
      .values({ name: `Chip in ${randomUUID()}` })
      .returning({ id: schema.households.id })
    const householdId = household!.id
    createdHouseholdIds.push(householdId)
    await db.insert(schema.householdBillingSettings).values({ householdId })
    // The bill a purchase saved now goes into.
    const period = (await billingPeriodForPurchaseConfirmedAt(db, householdId, nowInstant()))!
    // An earlier bill still open, as when a purchase goes into the next one.
    await db.insert(schema.billingCycles).values([
      { householdId, period: '2000-01', currency: 'GEL' },
      { householdId, period, currency: 'GEL' }
    ])
    const payerTelegramId = `p-${randomUUID()}`
    const senderTelegramId = `s-${randomUUID()}`
    const [payer, sender, away] = await db
      .insert(schema.members)
      .values([
        { householdId, telegramUserId: payerTelegramId, displayName: 'Стас' },
        { householdId, telegramUserId: senderTelegramId, displayName: 'Ион' },
        {
          householdId,
          telegramUserId: `a-${randomUUID()}`,
          displayName: 'Дима',
          lifecycleStatus: 'away'
        }
      ])
      .returning({ id: schema.members.id })
    const [row] = await db
      .insert(schema.purchaseMessages)
      .values({
        householdId,
        senderMemberId: sender!.id,
        payerMemberId: payer!.id,
        senderTelegramUserId: senderTelegramId,
        rawText: 'лопата',
        telegramChatId: 'chat',
        telegramMessageId: randomUUID(),
        telegramThreadId: 'thread',
        telegramUpdateId: randomUUID(),
        parsedAmountMinor: 1001n,
        parsedCurrency: 'GEL',
        parsedItemDescription: 'лопата',
        processingStatus: 'pending_confirmation'
      })
      .returning({ id: schema.purchaseMessages.id })
    const participantRows = await db
      .insert(schema.purchaseMessageParticipants)
      .values([
        { purchaseMessageId: row!.id, memberId: payer!.id, included: 1 },
        { purchaseMessageId: row!.id, memberId: sender!.id, included: 1 }
      ])
      .returning({ id: schema.purchaseMessageParticipants.id })

    async function state() {
      const [purchase] = await db
        .select({
          status: schema.purchaseMessages.processingStatus,
          splitMode: schema.purchaseMessages.participantSplitMode,
          billingPeriod: schema.purchaseMessages.billingPeriod
        })
        .from(schema.purchaseMessages)
        .where(eq(schema.purchaseMessages.id, row!.id))
      const participants = await db
        .select({
          memberId: schema.purchaseMessageParticipants.memberId,
          included: schema.purchaseMessageParticipants.included,
          share: schema.purchaseMessageParticipants.shareAmountMinor
        })
        .from(schema.purchaseMessageParticipants)
        .where(eq(schema.purchaseMessageParticipants.purchaseMessageId, row!.id))
      const chipIns = await db
        .select()
        .from(schema.purchaseChipIns)
        .where(eq(schema.purchaseChipIns.purchaseMessageId, row!.id))
      return { ...purchase!, participants, chipIns }
    }

    function setBill(values: { closedAt: Date | null }, billPeriod: string = period) {
      return db
        .update(schema.billingCycles)
        .set(values)
        .where(
          and(
            eq(schema.billingCycles.householdId, householdId),
            eq(schema.billingCycles.period, billPeriod)
          )
        )
    }

    return {
      purchaseId: row!.id,
      householdId,
      period,
      setBill,
      payerId: payer!.id,
      senderId: sender!.id,
      awayId: away!.id,
      payerTelegramId,
      senderTelegramId,
      participantIds: participantRows.map((participant) => participant.id),
      state
    }
  }

  const open = {
    ask: { kind: 'fraction', denominator: 3 },
    openPeriod: async () => '2000-01'
  } as const

  testIfDatabase('saves a proposal as a chip-in with the payer covering it all', async () => {
    const { db, close } = createDbClient(databaseUrl!)
    const fixture = await chipInFixture(db)
    const client = createPurchaseMessageRepository(databaseUrl!)
    const chipIn = client.repository.confirmAsChipIn!

    // Someone else in the house, or someone from outside it, leave the proposal waiting.
    for (const actor of [fixture.senderTelegramId, `o-${randomUUID()}`])
      await expect(chipIn(fixture.purchaseId, actor, open)).resolves.toMatchObject({
        status: 'payer_only'
      })
    // No open bill at all, or one past the bill this purchase goes into.
    for (const openPeriod of [async () => null, async () => '2999-01'])
      await expect(
        chipIn(fixture.purchaseId, fixture.payerTelegramId, { ...open, openPeriod })
      ).resolves.toMatchObject({ status: 'closed' })
    // The open bill closed after it was looked up.
    await fixture.setBill({ closedAt: new Date() }, '2000-01')
    await expect(chipIn(fixture.purchaseId, fixture.payerTelegramId, open)).resolves.toMatchObject({
      status: 'closed'
    })
    await fixture.setBill({ closedAt: null }, '2000-01')
    // The purchase's own bill already closed.
    await fixture.setBill({ closedAt: new Date() })
    await expect(chipIn(fixture.purchaseId, fixture.payerTelegramId, open)).resolves.toMatchObject({
      status: 'closed'
    })
    await fixture.setBill({ closedAt: null })
    // A purchase in dollars, going into a bill not opened yet: nothing stops it.
    await db
      .delete(schema.billingCycles)
      .where(
        and(
          eq(schema.billingCycles.householdId, fixture.householdId),
          eq(schema.billingCycles.period, fixture.period)
        )
      )
    await db
      .update(schema.purchaseMessages)
      .set({ parsedCurrency: 'USD' })
      .where(eq(schema.purchaseMessages.id, fixture.purchaseId))
    expect((await fixture.state()).status).toBe('pending_confirmation')

    await expect(chipIn(fixture.purchaseId, fixture.payerTelegramId, open)).resolves.toMatchObject({
      status: 'confirmed',
      purchaseMessageId: fixture.purchaseId
    })

    const saved = await fixture.state()
    expect(saved.status).toBe('confirmed')
    expect(saved.splitMode).toBe('custom_amounts')
    expect(saved.billingPeriod).toMatch(/^\d{4}-\d{2}$/)
    // Only the people living here: the payer pays it all, the rest are out for now.
    expect(saved.participants.toSorted((a, b) => a.memberId.localeCompare(b.memberId))).toEqual(
      [
        { memberId: fixture.payerId, included: 1, share: 1001n },
        { memberId: fixture.senderId, included: 0, share: null }
      ].toSorted((a, b) => a.memberId.localeCompare(b.memberId))
    )
    expect(saved.chipIns).toEqual([
      expect.objectContaining({ askKind: 'fraction', askDenominator: 3, askAmountMinor: null })
    ])

    // A second tap, or a late plain confirm, finds it saved and changes nothing.
    await expect(chipIn(fixture.purchaseId, fixture.payerTelegramId, open)).resolves.toMatchObject({
      status: 'already_confirmed'
    })
    await expect(
      client.repository.confirm(fixture.purchaseId, fixture.senderTelegramId)
    ).resolves.toMatchObject({ status: 'already_confirmed' })
    await expect(
      client.repository.cancel(fixture.purchaseId, fixture.senderTelegramId)
    ).resolves.toMatchObject({ status: 'already_confirmed' })
    // The proposal's toggles are gone with it: the saved split has its own rows.
    await expect(
      client.repository.toggleParticipant(fixture.participantIds[1]!, fixture.senderTelegramId)
    ).resolves.toMatchObject({ status: 'not_found' })
    expect(await fixture.state()).toEqual(saved)

    await client.close()
    await close()
  })

  testIfDatabase('a chip-in that fails to save leaves the proposal as it was', async () => {
    const { db, close } = createDbClient(databaseUrl!)
    const fixture = await chipInFixture(db)
    const before = await fixture.state()
    const client = createPurchaseMessageRepository(databaseUrl!)

    // An ask the table refuses makes the last write fail, after the purchase was updated.
    await expect(
      client.repository.confirmAsChipIn!(fixture.purchaseId, fixture.payerTelegramId, {
        ...open,
        ask: { kind: 'fraction', denominator: 9 }
      })
    ).rejects.toThrow()

    expect(await fixture.state()).toEqual(before)
    expect(before.status).toBe('pending_confirmation')

    await client.close()
    await close()
  })

  testIfDatabase('the first of competing taps wins and the rest see it', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { db, close } = createDbClient(databaseUrl!)
      const fixture = await chipInFixture(db)
      const client = createPurchaseMessageRepository(databaseUrl!)
      const repository = client.repository

      const results = await Promise.all([
        repository.confirmAsChipIn!(fixture.purchaseId, fixture.payerTelegramId, open),
        repository.confirmAsChipIn!(fixture.purchaseId, fixture.payerTelegramId, open),
        repository.confirm(fixture.purchaseId, fixture.senderTelegramId),
        repository.cancel(fixture.purchaseId, fixture.senderTelegramId),
        repository.toggleParticipant(fixture.participantIds[1]!, fixture.senderTelegramId)
      ])
      const terminal = results
        .slice(0, 4)
        .filter((result) => ['confirmed', 'cancelled'].includes(result.status))
      expect(terminal).toHaveLength(1)

      const final = await fixture.state()
      if (final.status === 'confirmed' && final.chipIns.length === 1) {
        expect(final.splitMode).toBe('custom_amounts')
        expect(final.participants.filter((p) => p.included === 1)).toEqual([
          { memberId: fixture.payerId, included: 1, share: 1001n }
        ])
      } else {
        expect(final.chipIns).toEqual([])
        expect(final.splitMode).toBe('equal')
        expect(['confirmed', 'cancelled']).toContain(final.status)
      }

      await client.close()
      await close()
    }
  })

  testIfDatabase('two payer picks at once: one wins, the participants follow it', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { db, close } = createDbClient(databaseUrl!)
      const fixture = await chipInFixture(db)
      await db
        .update(schema.purchaseMessages)
        .set({ processingStatus: 'clarification_needed', payerMemberId: null })
        .where(eq(schema.purchaseMessages.id, fixture.purchaseId))
      const client = createPurchaseMessageRepository(databaseUrl!)
      const select = client.repository.selectPayer!

      const where = {
        telegramChatId: 'chat',
        telegramThreadId: 'thread',
        telegramMessageId: randomUUID()
      }
      const results = await Promise.all([
        select(fixture.purchaseId, fixture.payerId, fixture.senderTelegramId, where),
        select(fixture.purchaseId, fixture.senderId, fixture.senderTelegramId, where)
      ])
      expect(results.filter((result) => result.status === 'selected')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'not_pending')).toHaveLength(1)

      const [stored] = await db
        .select({ payer: schema.purchaseMessages.payerMemberId })
        .from(schema.purchaseMessages)
        .where(eq(schema.purchaseMessages.id, fixture.purchaseId))
      const winner = results.find((result) => result.status === 'selected')!
      expect(stored!.payer).toBe('payerMemberId' in winner ? winner.payerMemberId : null)
      const participants = await db
        .select({ memberId: schema.purchaseMessageParticipants.memberId })
        .from(schema.purchaseMessageParticipants)
        .where(eq(schema.purchaseMessageParticipants.purchaseMessageId, fixture.purchaseId))
      // Rebuilt once, by the winner: no duplicates from the loser.
      expect(new Set(participants.map((row) => row.memberId)).size).toBe(participants.length)
      // Remembered with the pick, so the proposal confirms itself after a day.
      const posted = await db
        .select({ messageId: schema.purchaseTopicMessages.telegramMessageId })
        .from(schema.purchaseTopicMessages)
        .where(eq(schema.purchaseTopicMessages.purchaseMessageId, fixture.purchaseId))
      expect(posted).toEqual([{ messageId: where.telegramMessageId }])

      await client.close()
      await close()
    }
  })

  testIfDatabase('remembers where a proposal was posted, once', async () => {
    const { db, close } = createDbClient(databaseUrl!)
    const [household] = await db
      .insert(schema.households)
      .values({ name: `Proposal message ${randomUUID()}` })
      .returning({ id: schema.households.id })
    const householdId = household!.id
    createdHouseholdIds.push(householdId)
    const [row] = await db
      .insert(schema.purchaseMessages)
      .values({
        householdId,
        senderTelegramUserId: 'sender',
        rawText: 'x',
        telegramChatId: 'chat',
        telegramMessageId: randomUUID(),
        telegramThreadId: 'thread',
        telegramUpdateId: randomUUID()
      })
      .returning({ id: schema.purchaseMessages.id })

    const client = createPurchaseMessageRepository(databaseUrl!)
    const message = {
      householdId,
      telegramChatId: 'chat',
      telegramThreadId: 'thread',
      telegramMessageId: '501'
    }
    await client.repository.recordProposalMessage!(row!.id, message)
    await client.repository.recordProposalMessage!(row!.id, {
      ...message,
      telegramMessageId: '999'
    })

    const stored = await db
      .select()
      .from(schema.purchaseTopicMessages)
      .where(eq(schema.purchaseTopicMessages.purchaseMessageId, row!.id))
    expect(stored).toHaveLength(1)
    expect(stored[0]?.telegramMessageId).toBe('501')

    await client.close()
    await close()
  })

  testIfDatabase('saves each purchase of one message once', async () => {
    const { db, close } = createDbClient(databaseUrl!)
    const [household] = await db
      .insert(schema.households)
      .values({ name: `Several purchases ${randomUUID()}` })
      .returning({ id: schema.households.id })
    const householdId = household!.id
    createdHouseholdIds.push(householdId)
    await db
      .insert(schema.members)
      .values({ householdId, telegramUserId: 'nina', displayName: 'Нина' })
    const client = createPurchaseMessageRepository(databaseUrl!)
    const save = async (messageItem: number | undefined, itemDescription: string) =>
      client.repository.saveWithInterpretation(
        {
          householdId,
          updateId: 1,
          chatId: '-100',
          messageId: '5',
          threadId: '7',
          senderTelegramUserId: 'nina',
          rawText: 'Порошок: 6.99 / Губки 9.95',
          messageSentAt: nowInstant(),
          ...(messageItem === undefined ? {} : { messageItem })
        },
        {
          decision: 'purchase',
          amountMinor: 699n,
          currency: 'GEL',
          itemDescription,
          confidence: 95,
          parserMode: 'llm',
          clarificationQuestion: null
        }
      )
    const posted = (purchaseMessageId: string) =>
      client.repository.recordProposalMessage!(purchaseMessageId, {
        householdId,
        telegramChatId: '-100',
        telegramThreadId: '7',
        telegramMessageId: randomUUID()
      })

    try {
      const powder = await save(0, 'Порошок')
      const sponges = await save(1, 'Губки')
      expect([powder.status, sponges.status]).toEqual([
        'pending_confirmation',
        'pending_confirmation'
      ])
      if (powder.status !== 'pending_confirmation' || sponges.status !== 'pending_confirmation')
        throw new Error('unreachable')
      // Its card never reached the chat, so the same item is offered again, not lost.
      expect(sponges.participants).toHaveLength(1)
      expect(await save(1, 'Губки для кухни')).toMatchObject({
        status: 'pending_confirmation',
        purchaseMessageId: sponges.purchaseMessageId,
        parsedItemDescription: 'Губки',
        parsedAmountMinor: 699n,
        payerDisplayName: 'Нина',
        participants: sponges.participants
      })
      await posted(sponges.purchaseMessageId)
      expect(await save(1, 'Губки')).toEqual({ status: 'duplicate' })
      await client.repository.confirm(powder.purchaseMessageId, 'nina')
      expect(await save(undefined, 'Порошок')).toEqual({ status: 'duplicate' })
      const rows = await db
        .select({ item: schema.purchaseMessages.parsedItemDescription })
        .from(schema.purchaseMessages)
        .where(eq(schema.purchaseMessages.householdId, householdId))
      expect(rows.map((row) => row.item).toSorted()).toEqual(['Губки', 'Порошок'])
    } finally {
      await client.close()
      await close()
    }
  })
})

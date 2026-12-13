import { createPurchaseReviewService } from '@household/application'
import { expect, test } from 'bun:test'
import { and, eq, sql } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'
import {
  instantFromDatabaseValue,
  instantFromIso,
  Money,
  purchaseReviewState,
  splitEvenlyByMember
} from '@household/domain'
import type { PurchaseReviewBillScope, SavePurchaseReviewInput } from '@household/ports'

import { createDbFinanceRepository } from './finance-repository'
import {
  billingPeriodForPurchaseConfirmedAt,
  shareLockPurchaseReviewBills
} from './purchase-billing-period'
import { createDbHouseholdConfigurationRepository } from './household-config-repository'
import { createDbPurchaseReviewRepository, writePurchaseReview } from './purchase-review-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

type Client = ReturnType<typeof createDbClient>

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** 'waiting' while `promise` is still blocked after a moment. */
async function stillWaiting(promise: Promise<unknown>) {
  return Promise.race([promise.then(() => 'done'), sleep(300).then(() => 'waiting')])
}

async function seed(client: Client, householdId: string) {
  const stas = crypto.randomUUID(),
    dima = crypto.randomUUID(),
    purchaseId = crypto.randomUUID()
  await client.db.insert(schema.households).values({ id: householdId, name: 'Purchase review' })
  await client.db.insert(schema.members).values([
    { id: stas, householdId, telegramUserId: `r-stas-${householdId}`, displayName: 'Stas' },
    { id: dima, householdId, telegramUserId: `r-dima-${householdId}`, displayName: 'Dima' }
  ])
  await insertPurchase(client, householdId, purchaseId, stas, 3000n)
  await client.db.insert(schema.purchaseMessageParticipants).values([
    { purchaseMessageId: purchaseId, memberId: stas },
    { purchaseMessageId: purchaseId, memberId: dima }
  ])
  return { stas, dima, purchaseId }
}

async function insertPurchase(
  client: Client,
  householdId: string,
  purchaseId: string,
  payer: string,
  amountMinor: bigint,
  billingPeriod: string | null = '2026-05'
) {
  await client.db.insert(schema.purchaseMessages).values({
    id: purchaseId,
    householdId,
    senderMemberId: payer,
    payerMemberId: payer,
    senderTelegramUserId: `r-${payer}`,
    rawText: 'Sponges',
    telegramChatId: '-100',
    telegramMessageId: purchaseId,
    telegramThreadId: '2',
    telegramUpdateId: purchaseId,
    parsedAmountMinor: amountMinor,
    parsedCurrency: 'GEL',
    parsedItemDescription: 'Sponges',
    processingStatus: 'confirmed',
    billingPeriod
  })
}

/** Re-splits as fixed amounts, the way a finance write would: purchase row first. */
async function resplit(
  tx: Parameters<Parameters<Client['db']['transaction']>[0]>[0],
  purchaseId: string,
  shares: readonly [string, bigint][]
) {
  await tx
    .update(schema.purchaseMessages)
    .set({ participantSplitMode: 'custom_amounts' })
    .where(eq(schema.purchaseMessages.id, purchaseId))
  for (const [memberId, share] of shares)
    await tx
      .update(schema.purchaseMessageParticipants)
      .set({ shareAmountMinor: share })
      .where(
        and(
          eq(schema.purchaseMessageParticipants.purchaseMessageId, purchaseId),
          eq(schema.purchaseMessageParticipants.memberId, memberId)
        )
      )
}

function withHousehold(
  run: (context: {
    client: Client
    householdId: string
    reviews: ReturnType<typeof createDbPurchaseReviewRepository>['repository']
    finance: ReturnType<typeof createDbFinanceRepository>['repository']
    seeded: Awaited<ReturnType<typeof seed>>
  }) => Promise<void>
) {
  return async () => {
    const client = createDbClient(databaseUrl!)
    const householdId = crypto.randomUUID()
    const reviews = createDbPurchaseReviewRepository(databaseUrl!, householdId)
    const finance = createDbFinanceRepository(databaseUrl!, householdId)
    try {
      const seeded = await seed(client, householdId)
      await run({
        client,
        householdId,
        reviews: reviews.repository,
        finance: finance.repository,
        seeded
      })
    } finally {
      await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
      await Promise.all([client.close(), reviews.close(), finance.close()])
    }
  }
}

const check = (
  purchaseId: string,
  memberId: string,
  overrides: Partial<SavePurchaseReviewInput> = {}
): SavePurchaseReviewInput => ({
  purchaseId,
  memberId,
  billingPeriod: '2026-05',
  expectedCoreVersion: 1,
  expectedShareMinor: 1500n,
  status: 'confirmed',
  note: null,
  ...overrides
})

integration(
  'a check holds only for the purchase, share and bill the member saw',
  withHousehold(async ({ client, householdId, reviews, seeded: { stas, dima, purchaseId } }) => {
    const saved = await reviews.saveReview(check(purchaseId, dima))
    expect(saved.status === 'saved' && saved.review.seenShareMinor).toBe(1500n)
    const stale = {
      status: 'stale' as const,
      coreVersion: 1,
      shareMinor: 1500n,
      billingPeriod: '2026-05'
    }
    expect(await reviews.saveReview(check(purchaseId, stas, { expectedCoreVersion: 2 }))).toEqual(
      stale
    )
    expect(
      await reviews.saveReview(check(purchaseId, stas, { expectedShareMinor: 1000n }))
    ).toEqual(stale)
    expect(await reviews.saveReview(check(purchaseId, stas, { billingPeriod: '2026-06' }))).toEqual(
      stale
    )
    // A purchase moved to another bill is stale, and touches neither bill.
    const moved = crypto.randomUUID()
    await insertPurchase(client, householdId, moved, stas, 3000n, '2026-04')
    await client.db
      .update(schema.purchaseMessages)
      .set({ billingPeriodOverride: '2026-06' })
      .where(eq(schema.purchaseMessages.id, moved))
    expect(await reviews.saveReview(check(moved, dima, {}))).toEqual({
      ...stale,
      billingPeriod: '2026-06'
    })
    expect(await reviews.getBill('2026-06')).toBeNull()
    expect(await reviews.getBill('2026-04')).toBeNull()

    // A second check by the same member replaces the first.
    const disputed = await reviews.saveReview(
      check(purchaseId, dima, { status: 'disputed', note: 'не моё' })
    )
    expect(disputed.status === 'saved' && disputed.review.note).toBe('не моё')
    expect(
      (await reviews.listReviews([purchaseId])).map((row) => [row.memberId, row.status])
    ).toEqual([[dima, 'disputed']])

    // No such purchase, or a member of another household.
    expect((await reviews.saveReview(check(crypto.randomUUID(), dima))).status).toBe('not_found')
    const otherHouseholdId = crypto.randomUUID()
    const stranger = crypto.randomUUID()
    await client.db.insert(schema.households).values({ id: otherHouseholdId, name: 'Other' })
    try {
      await client.db.insert(schema.members).values({
        id: stranger,
        householdId: otherHouseholdId,
        telegramUserId: `r-stranger-${otherHouseholdId}`,
        displayName: 'Stranger'
      })
      expect((await reviews.saveReview(check(purchaseId, stranger))).status).toBe('not_found')
      expect(
        (
          await reviews.saveSignOff({
            billingPeriod: '2026-05',
            memberId: stranger,
            fingerprint: 'x',
            totalShareMinor: 0n
          })
        ).status
      ).toBe('not_found')
      const other = createDbPurchaseReviewRepository(databaseUrl!, otherHouseholdId)
      expect(await other.repository.listReviews([purchaseId])).toEqual([])
      await other.close()
    } finally {
      await client.db.delete(schema.households).where(eq(schema.households.id, otherHouseholdId))
    }

    // A purchase without participant rows splits between the active members, the
    // remainder by ascending member id; someone away is not in it.
    const away = crypto.randomUUID()
    await client.db.insert(schema.members).values({
      id: away,
      householdId,
      telegramUserId: `r-away-${householdId}`,
      displayName: 'Away',
      lifecycleStatus: 'away'
    })
    const unsplit = crypto.randomUUID()
    await insertPurchase(client, householdId, unsplit, stas, 3001n)
    const even = splitEvenlyByMember(Money.fromMinor(3001n), [stas, dima])
    for (const memberId of [stas, dima]) {
      const share = even.get(memberId)!.amountMinor
      const result = await reviews.saveReview(
        check(unsplit, memberId, { expectedShareMinor: share })
      )
      expect(result.status === 'saved' && result.review.seenShareMinor).toBe(share)
    }
    expect(
      await reviews.saveReview(check(unsplit, away, { expectedShareMinor: 0n }))
    ).toMatchObject({ status: 'saved' })

    expect(await reviews.deleteReview({ purchaseId, memberId: dima })).toEqual({
      status: 'deleted'
    })
    expect(await reviews.deleteReview({ purchaseId, memberId: dima })).toEqual({
      status: 'not_found'
    })
  })
)

integration(
  'a sign-off is saved, replaced and taken back',
  withHousehold(async ({ reviews, seeded: { dima } }) => {
    const key = { billingPeriod: '2026-05', memberId: dima }
    expect(await reviews.getSignOff(key)).toBeNull()
    await reviews.saveSignOff({ ...key, fingerprint: 'a:1', totalShareMinor: 1500n })
    await reviews.saveSignOff({ ...key, fingerprint: 'a:2', totalShareMinor: 900n })
    const signOff = await reviews.getSignOff(key)
    expect([signOff?.fingerprint, signOff?.totalShareMinor]).toEqual(['a:2', 900n])
    expect((await reviews.listSignOffs('2026-05')).length).toBe(1)
    await expect(
      reviews.saveSignOff({ ...key, fingerprint: 'a:3', totalShareMinor: -1n })
    ).rejects.toThrow()
    expect(await reviews.deleteSignOff(key)).toEqual({ status: 'deleted' })
    expect(await reviews.listSignOffs('2026-05')).toEqual([])
  })
)

integration(
  'a bill is released once, and takes no more checks after',
  withHousehold(async ({ reviews, seeded: { dima, purchaseId } }) => {
    const [first, second] = await Promise.all([
      reviews.ensureBill('2026-05'),
      reviews.ensureBill('2026-05')
    ])
    expect([first.status, second.status]).toEqual(['pending', 'pending'])

    const at = instantFromIso('2026-05-02T08:00:00.000Z')
    const released = await Promise.all(
      Array.from({ length: 5 }, () =>
        reviews.withBillReview('2026-05', (bill) => bill.releaseBill({ at, publishPending: true }))
      )
    )
    expect(released.filter(Boolean).length).toBe(1)

    expect(await reviews.saveReview(check(purchaseId, dima))).toEqual({ status: 'released' })
    expect(await reviews.deleteReview({ purchaseId, memberId: dima })).toEqual({
      status: 'released'
    })
    const signOff = { billingPeriod: '2026-05', memberId: dima }
    expect(
      await reviews.saveSignOff({ ...signOff, fingerprint: 'a', totalShareMinor: 0n })
    ).toEqual({ status: 'released' })
    expect(await reviews.deleteSignOff(signOff)).toEqual({ status: 'released' })

    await reviews.setCard({
      billingPeriod: '2026-05',
      card: { chatId: '-100', threadId: '7', messageId: '42' }
    })
    await reviews.setPublishPending({ billingPeriod: '2026-05', publishPending: false })
    const bill = await reviews.getBill('2026-05')
    expect(bill).toMatchObject({
      status: 'released',
      publishPending: false,
      card: { chatId: '-100', threadId: '7', messageId: '42' }
    })
    expect(bill?.releasedAt?.toString()).toBe(at.toString())
    await reviews.setCard({ billingPeriod: '2026-05', card: null })
    expect((await reviews.getBill('2026-05'))?.card).toBeNull()
    expect(await reviews.getBill('2026-06')).toBeNull()
  })
)

integration(
  'a closed month takes no more checks',
  withHousehold(async ({ client, householdId, reviews, seeded: { dima, purchaseId } }) => {
    await client.db.insert(schema.billingCycles).values({
      householdId,
      period: '2026-05',
      currency: 'GEL',
      closedAt: new Date('2026-06-01T00:00:00.000Z')
    })
    expect(await reviews.saveReview(check(purchaseId, dima))).toEqual({ status: 'closed' })
    expect(
      await reviews.saveSignOff({
        billingPeriod: '2026-05',
        memberId: dima,
        fingerprint: 'a',
        totalShareMinor: 0n
      })
    ).toEqual({ status: 'closed' })
  })
)

integration(
  'an objection either lands before the release and holds it, or is refused after',
  withHousehold(async ({ client, householdId, reviews, seeded: { dima, purchaseId } }) => {
    const at = instantFromIso('2026-05-02T08:00:00.000Z')
    const releaseUnlessDisputed = (bill: PurchaseReviewBillScope) =>
      bill
        .listReviews([purchaseId])
        .then((rows) =>
          rows.some((row) => row.status === 'disputed')
            ? false
            : bill.releaseBill({ at, publishPending: false })
        )

    // The objection is being written: the release waits for it, then sees it.
    const written = deferred()
    const gate = deferred()
    const objection = client.db.transaction(async (tx) => {
      const result = await writePurchaseReview(
        tx,
        householdId,
        check(purchaseId, dima, { status: 'disputed' })
      )
      written.resolve()
      await gate.promise
      return result
    })
    await written.promise
    const release = reviews.withBillReview('2026-05', releaseUnlessDisputed)
    expect(await stillWaiting(release)).toBe('waiting')
    gate.resolve()
    expect((await objection).status).toBe('saved')
    expect(await release).toBe(false)

    // The release is being decided: the objection waits for it, then is refused.
    await reviews.deleteReview({ purchaseId, memberId: dima })
    const deciding = deferred()
    const decide = deferred()
    const secondRelease = reviews.withBillReview('2026-05', async (bill) => {
      deciding.resolve()
      await decide.promise
      return releaseUnlessDisputed(bill)
    })
    await deciding.promise
    const lateObjection = reviews.saveReview(check(purchaseId, dima, { status: 'disputed' }))
    expect(await stillWaiting(lateObjection)).toBe('waiting')
    decide.resolve()
    expect(await secondRelease).toBe(true)
    expect(await lateObjection).toEqual({ status: 'released' })
  })
)

integration(
  'a check racing a core edit never holds for the new version',
  withHousehold(async ({ client, householdId, reviews, finance, seeded: { dima, purchaseId } }) => {
    // The check is being written: the edit waits, and its bump leaves the check behind.
    const written = deferred()
    const gate = deferred()
    const held = client.db.transaction(async (tx) => {
      const result = await writePurchaseReview(tx, householdId, check(purchaseId, dima))
      written.resolve()
      await gate.promise
      return result
    })
    await written.promise
    const edit = finance.updateParsedPurchase({
      purchaseId,
      amountMinor: 3500n,
      currency: 'GEL',
      description: 'Sponges'
    })
    expect(await stillWaiting(edit)).toBe('waiting')
    gate.resolve()
    expect((await held).status).toBe('saved')
    expect((await edit)?.coreVersion).toBe(2)
    const [review] = await reviews.listReviews([purchaseId])
    expect(purchaseReviewState(review!, { coreVersion: 2, shareMinor: 1750n })).toBe('to_review')

    // The edit is being written: the check waits for it and comes back stale.
    const editing = deferred()
    const commit = deferred()
    const editInFlight = client.db.transaction(async (tx) => {
      await tx
        .update(schema.purchaseMessages)
        .set({
          parsedAmountMinor: 4000n,
          coreVersion: sql`${schema.purchaseMessages.coreVersion} + 1`
        })
        .where(eq(schema.purchaseMessages.id, purchaseId))
      editing.resolve()
      await commit.promise
    })
    await editing.promise
    const late = reviews.saveReview(
      check(purchaseId, dima, { expectedCoreVersion: 2, expectedShareMinor: 1750n })
    )
    expect(await stillWaiting(late)).toBe('waiting')
    commit.resolve()
    await editInFlight
    expect(await late).toEqual({
      status: 'stale',
      coreVersion: 3,
      shareMinor: 2000n,
      billingPeriod: '2026-05'
    })
  })
)

integration(
  'a share that rises while the member confirms the old one is not taken as confirmed',
  withHousehold(
    async ({ client, householdId, reviews, finance, seeded: { stas, dima, purchaseId } }) => {
      // The re-split is being written: the check waits and comes back stale.
      const splitting = deferred()
      const commit = deferred()
      const resplitting = client.db.transaction(async (tx) => {
        await tx
          .select({ id: schema.purchaseMessages.id })
          .from(schema.purchaseMessages)
          .where(eq(schema.purchaseMessages.id, purchaseId))
          .for('no key update')
        await resplit(tx, purchaseId, [
          [stas, 1000n],
          [dima, 2000n]
        ])
        splitting.resolve()
        await commit.promise
      })
      await splitting.promise
      const confirm = reviews.saveReview(check(purchaseId, dima))
      expect(await stillWaiting(confirm)).toBe('waiting')
      commit.resolve()
      await resplitting
      expect(await confirm).toEqual({
        status: 'stale',
        coreVersion: 1,
        shareMinor: 2000n,
        billingPeriod: '2026-05'
      })

      // The check is being written: the re-split waits, and the check shows the rise.
      const written = deferred()
      const gate = deferred()
      const held = client.db.transaction(async (tx) => {
        const result = await writePurchaseReview(
          tx,
          householdId,
          check(purchaseId, dima, { expectedShareMinor: 2000n })
        )
        written.resolve()
        await gate.promise
        return result
      })
      await written.promise
      const raise = finance.updateParsedPurchase({
        purchaseId,
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Sponges',
        splitMode: 'custom_amounts',
        participants: [
          { memberId: stas, shareAmountMinor: 500n },
          { memberId: dima, shareAmountMinor: 2500n }
        ]
      })
      expect(await stillWaiting(raise)).toBe('waiting')
      gate.resolve()
      expect((await held).status).toBe('saved')
      expect((await raise)?.coreVersion).toBe(1)
      const [review] = await reviews.listReviews([purchaseId])
      expect(purchaseReviewState(review!, { coreVersion: 1, shareMinor: 2500n })).toBe('share_rose')
    }
  )
)

integration(
  'two writes that check and change a share queue instead of deadlocking',
  withHousehold(async ({ client, householdId, seeded: { stas, dima, purchaseId } }) => {
    const changeOwnShare = (
      memberId: string,
      shares: readonly [string, bigint][],
      purchaseLock: 'share' | 'update'
    ) =>
      client.db.transaction(async (tx) => {
        if (purchaseLock === 'update') {
          // As a finance write does: the purchase, then the bill's row, ensured.
          await tx
            .select({ id: schema.purchaseMessages.id })
            .from(schema.purchaseMessages)
            .where(eq(schema.purchaseMessages.id, purchaseId))
            .for('no key update')
          await shareLockPurchaseReviewBills(tx, householdId, ['2026-05'], { ensure: true })
        }
        const result = await writePurchaseReview(tx, householdId, check(purchaseId, memberId), {
          purchaseLock
        })
        await sleep(100)
        await resplit(tx, purchaseId, shares)
        return result.status
      })

    const queued = await Promise.allSettled([
      changeOwnShare(stas, [[stas, 1500n]], 'update'),
      changeOwnShare(dima, [[dima, 1500n]], 'update')
    ])
    expect(queued.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])

    // The same two under share locks deadlock on the upgrade: what the mode prevents.
    const upgraded = await Promise.allSettled([
      changeOwnShare(stas, [[stas, 1500n]], 'share'),
      changeOwnShare(dima, [[dima, 1500n]], 'share')
    ])
    expect(upgraded.some((result) => result.status === 'rejected')).toBe(true)
  })
)

integration(
  'deleting a purchase takes its checks with it',
  withHousehold(async ({ reviews, finance, seeded: { dima, purchaseId } }) => {
    await reviews.saveReview(check(purchaseId, dima))
    expect(await finance.deleteParsedPurchase(purchaseId)).toBe(true)
    expect(await reviews.listReviews([purchaseId])).toEqual([])
  })
)

integration(
  'the review setting is saved and read back',
  withHousehold(async ({ householdId }) => {
    const config = createDbHouseholdConfigurationRepository(databaseUrl!)
    try {
      expect(
        (await config.repository.getHouseholdBillingSettings(householdId)).purchaseReviewEnabled
      ).toBe(false)
      const updated = await config.repository.updateHouseholdBillingSettings({
        householdId,
        purchaseReviewEnabled: true
      })
      expect(updated.purchaseReviewEnabled).toBe(true)
      expect(
        (await config.repository.getHouseholdBillingSettings(householdId)).purchaseReviewEnabled
      ).toBe(true)
    } finally {
      await config.close()
    }
  })
)

integration(
  'the core version moves with amount, currency, payer and bill, not with a re-split or a new name',
  withHousehold(async ({ client, householdId, finance, seeded: { stas, dima, purchaseId } }) => {
    await client.db.insert(schema.billingCycles).values({
      householdId,
      period: '2026-05',
      currency: 'GEL'
    })
    const version = async () => (await finance.getParsedPurchase(purchaseId))?.coreVersion
    const update = (input: Partial<Parameters<typeof finance.updateParsedPurchase>[0]>) =>
      finance.updateParsedPurchase({
        purchaseId,
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Sponges',
        ...input
      })

    expect(await version()).toBe(1)
    await update({}) // a retry of what is stored
    await update({ description: 'Губки' })
    await update({ occurredAt: instantFromIso('2026-04-20T10:00:00.000Z') })
    await update({
      splitMode: 'custom_amounts',
      participants: [
        { memberId: stas, shareAmountMinor: 2000n },
        { memberId: dima, shareAmountMinor: 1000n }
      ]
    })
    await update({ payerMemberId: stas })
    expect(await version()).toBe(1)

    await update({ amountMinor: 3500n })
    expect(await version()).toBe(2)
    await update({ amountMinor: 3500n })
    expect(await version()).toBe(2)
    await update({ amountMinor: 3500n, currency: 'USD' })
    expect(await version()).toBe(3)
    await update({ amountMinor: 3500n, currency: 'USD', payerMemberId: dima })
    expect(await version()).toBe(4)

    const move = (billingPeriodOverride: string | null) =>
      finance.setPurchaseBillingPeriodOverride({
        purchaseId,
        billingPeriodOverride,
        openPeriod: '2026-05'
      })
    // Naming the bill the purchase is in anyway moves nothing.
    expect(await move('2026-05')).toBe(true)
    expect(await version()).toBe(4)
    expect(await move('2026-06')).toBe(true)
    expect(await version()).toBe(5)
    expect(await move('2026-06')).toBe(true)
    expect(await version()).toBe(5)
    expect(await move(null)).toBe(true)
    expect(await version()).toBe(6)
  })
)

integration(
  'a purchase with a negative stored share cannot be checked',
  withHousehold(async ({ client, reviews, seeded: { stas, dima, purchaseId } }) => {
    await client.db.transaction((tx) =>
      resplit(tx, purchaseId, [
        [stas, -500n],
        [dima, 3500n]
      ])
    )
    expect(
      await reviews.saveReview(check(purchaseId, dima, { expectedShareMinor: 3500n }))
    ).toEqual({ status: 'invalid' })
    expect(await reviews.listReviews([purchaseId])).toEqual([])
    const [item] = await reviews.withBillReview('2026-05', (bill) => bill.listPurchases())
    expect(item?.shares).toBeNull()
  })
)

integration(
  'a purchase confirmed without a stored bill is checked in the bill it is assigned to',
  withHousehold(async ({ client, householdId, reviews, seeded: { stas, dima } }) => {
    const config = createDbHouseholdConfigurationRepository(databaseUrl!)
    await config.repository.getHouseholdBillingSettings(householdId)
    await config.close()
    const unstamped = crypto.randomUUID()
    await insertPurchase(client, householdId, unstamped, stas, 3000n, null)
    const [row] = await client.db
      .select({ recordedAt: schema.purchaseMessages.ingestedAt })
      .from(schema.purchaseMessages)
      .where(eq(schema.purchaseMessages.id, unstamped))
    const assigned = (await billingPeriodForPurchaseConfirmedAt(
      client.db,
      householdId,
      instantFromDatabaseValue(row!.recordedAt)!
    ))!

    expect(
      (await reviews.saveReview(check(unstamped, dima, { billingPeriod: assigned }))).status
    ).toBe('saved')
    const items = await reviews.withBillReview(assigned, (bill) => bill.listPurchases())
    expect(items.map((item) => item.purchaseId)).toContain(unstamped)

    await reviews.withBillReview(assigned, (bill) =>
      bill.releaseBill({ at: instantFromIso('2026-05-02T08:00:00.000Z'), publishPending: false })
    )
    expect(await reviews.deleteReview({ purchaseId: unstamped, memberId: dima })).toEqual({
      status: 'released'
    })
  })
)

integration(
  'a release and an edit of one of its purchases never cross',
  withHousehold(async ({ client, householdId, reviews, finance, seeded: { purchaseId } }) => {
    await client.db.insert(schema.billingCycles).values({
      householdId,
      period: '2026-05',
      currency: 'GEL'
    })
    await reviews.ensureBill('2026-05')
    const at = instantFromIso('2026-05-02T08:00:00.000Z')
    const edit = (amountMinor: bigint) =>
      finance.updateParsedPurchase({
        purchaseId,
        amountMinor,
        currency: 'GEL',
        description: 'Sponges'
      })

    // The edit is under way (held at the months, after the bill's row): the release
    // waits for it and reads the new version.
    const monthHeld = deferred()
    const letGo = deferred()
    const holder = client.db.transaction(async (tx) => {
      await tx
        .select({ id: schema.billingCycles.id })
        .from(schema.billingCycles)
        .where(eq(schema.billingCycles.householdId, householdId))
        .for('share')
      monthHeld.resolve()
      await letGo.promise
    })
    await monthHeld.promise
    const firstEdit = edit(3500n)
    expect(await stillWaiting(firstEdit)).toBe('waiting')
    const seen = reviews.withBillReview('2026-05', async (bill) =>
      (await bill.listPurchases()).map((item) => item.coreVersion)
    )
    expect(await stillWaiting(seen)).toBe('waiting')
    letGo.resolve()
    await holder
    expect((await firstEdit)?.coreVersion).toBe(2)
    expect(await seen).toEqual([2])

    // The release is being decided: the edit waits and lands after it.
    const deciding = deferred()
    const decide = deferred()
    const release = reviews.withBillReview('2026-05', async (bill) => {
      const versions = (await bill.listPurchases()).map((item) => item.coreVersion)
      deciding.resolve()
      await decide.promise
      return { versions, released: await bill.releaseBill({ at, publishPending: false }) }
    })
    await deciding.promise
    const secondEdit = edit(4000n)
    expect(await stillWaiting(secondEdit)).toBe('waiting')
    decide.resolve()
    expect(await release).toEqual({ versions: [2], released: true })
    expect((await secondEdit)?.coreVersion).toBe(3)
  })
)

integration(
  'a check and a share change that also records a review never deadlock on a new bill row',
  withHousehold(
    async ({ client, householdId, reviews, finance, seeded: { stas, dima, purchaseId } }) => {
      await client.db.insert(schema.billingCycles).values({
        householdId,
        period: '2026-05',
        currency: 'GEL'
      })
      const other = crypto.randomUUID()
      await insertPurchase(client, householdId, other, stas, 3000n)
      const clearBill = () =>
        client.db
          .delete(schema.purchaseReviewBills)
          .where(eq(schema.purchaseReviewBills.householdId, householdId))

      // A share change as the finance write does it: purchase, the bill's row (ensured),
      // the months, the split, then the editor's own review.
      const shareChange = (atMonths?: { reached: () => void; resume: Promise<void> }) =>
        client.db.transaction(async (tx) => {
          await tx
            .select({ id: schema.purchaseMessages.id })
            .from(schema.purchaseMessages)
            .where(eq(schema.purchaseMessages.id, purchaseId))
            .for('no key update')
          await shareLockPurchaseReviewBills(tx, householdId, ['2026-05'], { ensure: true })
          await tx
            .select({ id: schema.billingCycles.id })
            .from(schema.billingCycles)
            .where(eq(schema.billingCycles.householdId, householdId))
            .for('update')
          atMonths?.reached()
          await atMonths?.resume
          await resplit(tx, purchaseId, [
            [stas, 1000n],
            [dima, 2000n]
          ])
          return (
            await writePurchaseReview(
              tx,
              householdId,
              check(purchaseId, stas, { expectedShareMinor: 1000n }),
              { purchaseLock: 'update' }
            )
          ).status
        })

      // The check created the bill's row and has not reached the months yet.
      const inserted = deferred()
      const goOn = deferred()
      const check1 = client.db.transaction(async (tx) => {
        await tx
          .select({ id: schema.purchaseMessages.id })
          .from(schema.purchaseMessages)
          .where(eq(schema.purchaseMessages.id, other))
          .for('share')
        await tx
          .insert(schema.purchaseReviewBills)
          .values({ householdId, billingPeriod: '2026-05' })
          .onConflictDoNothing()
        inserted.resolve()
        await goOn.promise
        await tx
          .select({ id: schema.billingCycles.id })
          .from(schema.billingCycles)
          .where(eq(schema.billingCycles.householdId, householdId))
          .for('share')
      })
      await inserted.promise
      const change1 = shareChange()
      expect(await stillWaiting(change1)).toBe('waiting')
      goOn.resolve()
      expect(await Promise.allSettled([check1, change1])).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'fulfilled', value: 'saved' }
      ])

      // The share change holds the row and the months; the check waits for it.
      await clearBill()
      await client.db.transaction((tx) =>
        resplit(tx, purchaseId, [
          [stas, 1500n],
          [dima, 1500n]
        ])
      )
      const reached = deferred()
      const resume = deferred()
      const change2 = shareChange({ reached: reached.resolve, resume: resume.promise })
      await reached.promise
      const check2 = reviews.saveReview(check(other, dima))
      expect(await stillWaiting(check2)).toBe('waiting')
      resume.resolve()
      expect(await change2).toBe('saved')
      expect((await check2).status).toBe('saved')

      // Recording a review that way needs the row created and locked beforehand.
      await clearBill()
      await expect(
        client.db.transaction((tx) =>
          writePurchaseReview(tx, householdId, check(other, stas), { purchaseLock: 'update' })
        )
      ).rejects.toThrow('must be created and locked first')
      await finance.updateParsedPurchase({
        purchaseId,
        amountMinor: 3000n,
        currency: 'GEL',
        description: 'Sponges',
        ensureReviewBill: true
      })
      expect((await reviews.getBill('2026-05'))?.status).toBe('pending')
    }
  )
)

integration(
  'naming the bill an unstamped purchase is assigned to anyway moves nothing',
  withHousehold(async ({ client, householdId, finance, seeded: { stas } }) => {
    const config = createDbHouseholdConfigurationRepository(databaseUrl!)
    await config.repository.getHouseholdBillingSettings(householdId)
    await config.close()
    const unstamped = crypto.randomUUID()
    await insertPurchase(client, householdId, unstamped, stas, 3000n, null)
    const [row] = await client.db
      .select({ recordedAt: schema.purchaseMessages.ingestedAt })
      .from(schema.purchaseMessages)
      .where(eq(schema.purchaseMessages.id, unstamped))
    const assigned = (await billingPeriodForPurchaseConfirmedAt(
      client.db,
      householdId,
      instantFromDatabaseValue(row!.recordedAt)!
    ))!
    await client.db
      .insert(schema.billingCycles)
      .values({ householdId, period: assigned, currency: 'GEL' })
    const version = async () => (await finance.getParsedPurchase(unstamped))?.coreVersion
    const move = (billingPeriodOverride: string | null) =>
      finance.setPurchaseBillingPeriodOverride({
        purchaseId: unstamped,
        billingPeriodOverride,
        openPeriod: assigned
      })

    expect(await move(assigned)).toBe(true)
    expect(await version()).toBe(1)
    expect(await move('2030-01')).toBe(true)
    expect(await version()).toBe(2)
    expect(await move(null)).toBe(true)
    expect(await version()).toBe(3)
  })
)

integration(
  'a chip-in and its split commit together, reject a racing answer and respect bill closure',
  withHousehold(async ({ client, householdId, finance, seeded: { stas, dima, purchaseId } }) => {
    const openPeriod = '2026-05'
    await client.db
      .insert(schema.billingCycles)
      .values({ householdId, period: openPeriod, currency: 'GEL' })
    const purchase = {
      purchaseId,
      amountMinor: 3000n,
      currency: 'GEL' as const,
      description: 'Sponges',
      splitMode: 'custom_amounts' as const
    }
    const base = { openPeriod, coreVersion: 1, activeMemberIds: [stas, dima] }
    const start = {
      ...base,
      previous: null,
      change: { action: 'start' as const, ask: { kind: 'fraction' as const, denominator: 3 } }
    }
    const payer = { memberId: stas, shareAmountMinor: 3000n }
    // Duplicate participants make the split fail after the ask was inserted.
    await expect(
      finance.updateParsedPurchase({
        ...purchase,
        chipInWrite: start,
        participants: [payer, payer]
      })
    ).rejects.toThrow()
    expect(await finance.getChipIn(purchaseId)).toBeNull()
    await finance.updateParsedPurchase({ ...purchase, chipInWrite: start, participants: [payer] })
    const previous = await finance.getChipIn(purchaseId)
    expect(previous?.choices).toEqual([])
    const choose = (amountMinor: bigint) =>
      finance.updateParsedPurchase({
        ...purchase,
        chipInWrite: {
          ...base,
          previous,
          change: { action: 'choose', memberId: dima, choice: { kind: 'amount', amountMinor } }
        },
        participants: [
          { memberId: stas, shareAmountMinor: 3000n - amountMinor },
          { memberId: dima, shareAmountMinor: amountMinor }
        ]
      })
    const results = await Promise.allSettled([choose(800n), choose(900n)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const answer = await finance.getChipIn(purchaseId)
    const stored = await finance.getParsedPurchase(purchaseId)
    const share = stored?.participants?.find((p) => p.memberId === dima)?.shareAmountMinor
    expect([800n, 900n]).toContain(share!)
    expect(answer?.choices[0]?.choice).toEqual({ kind: 'amount', amountMinor: share! })
    await client.db
      .update(schema.billingCycles)
      .set({ closedAt: new Date() })
      .where(eq(schema.billingCycles.householdId, householdId))
    await expect(
      finance.updateParsedPurchase({
        ...purchase,
        chipInWrite: { ...base, previous: answer, change: { action: 'stop' } },
        participants: [payer]
      })
    ).rejects.toMatchObject({ reason: 'state_changed' })
    expect(await finance.getChipIn(purchaseId)).toEqual(answer)
  })
)

integration(
  'review approvals require every item, survive the local close day and reopen on a new purchase',
  withHousehold(async ({ client, householdId, reviews, seeded: { stas, dima, purchaseId } }) => {
    const billingPeriod = '2026-05'
    let at = instantFromIso('2026-04-30T19:59:59Z')
    const service = createPurchaseReviewService(reviews, () => at)
    const viewer = { billingPeriod, memberId: dima }
    expect(await service.list(viewer)).toEqual({ status: 'disabled' })
    await client.db.insert(schema.householdBillingSettings).values({
      householdId,
      purchaseReviewEnabled: true,
      utilitiesReminderDay: 1,
      timezone: 'Asia/Tbilisi'
    })
    const first = await service.list(viewer)
    if (first.status !== 'pending') throw new Error(first.status)
    expect(first.items[0]).toMatchObject({
      description: 'Sponges',
      state: 'to_review',
      shareMinor: 1500n
    })
    expect(first.balanceMinor).toBe(1500n)
    const approval = {
      ...viewer,
      currency: 'GEL',
      fingerprint: first.fingerprint,
      totalShareMinor: 1500n
    }
    expect(await service.signOff(approval)).toEqual({ status: 'incomplete' })
    await service.object(check(purchaseId, dima), '  wrong share  ')
    const disputed = await service.list(viewer)
    if (disputed.status !== 'pending') throw new Error(disputed.status)
    expect(disputed.items[0]?.objections).toEqual([{ memberId: dima, note: 'wrong share' }])
    expect(disputed.gate.disputes).toEqual([{ memberId: dima, purchaseId }])
    expect(await service.signOff(approval)).toEqual({ status: 'incomplete' })
    await service.confirm(check(purchaseId, dima))
    expect(await service.signOff({ ...approval, totalShareMinor: 1499n })).toEqual({
      status: 'stale'
    })
    expect((await service.signOff(approval)).status).toBe('saved')
    await service.confirm(check(purchaseId, stas))
    expect((await service.signOff({ ...approval, memberId: stas })).status).toBe('saved')
    expect(await service.list({ ...viewer, memberId: stas })).toMatchObject({
      balanceMinor: -1500n,
      gate: { ready: false }
    })
    at = instantFromIso('2026-04-30T20:00:00Z')
    expect(await service.list(viewer)).toMatchObject({ gate: { ready: true } })
    await insertPurchase(client, householdId, crypto.randomUUID(), stas, 100n)
    expect(await service.signOff(approval)).toEqual({ status: 'stale' })
    const updated = await service.list(viewer)
    if (updated.status !== 'pending') throw new Error(updated.status)
    expect(updated.gate.ready).toBe(false)
    expect(updated.gate.pending.get(dima)).toEqual({ toReview: 1, signOffOwed: true })
    expect(updated.signedOffIds.size).toBe(0)
  })
)

integration(
  'foreign purchase checks use original shares and the bill uses its own fixed rate',
  withHousehold(
    async ({ client, householdId, finance, reviews, seeded: { stas, dima, purchaseId } }) => {
      const billingPeriod = '2026-05'
      await client.db
        .insert(schema.householdBillingSettings)
        .values({ householdId, purchaseReviewEnabled: true, settlementCurrency: 'GEL' })
      await client.db
        .update(schema.purchaseMessages)
        .set({ parsedCurrency: 'USD', parsedAmountMinor: 1001n })
        .where(eq(schema.purchaseMessages.id, purchaseId))
      await client.db.transaction((tx) =>
        resplit(tx, purchaseId, [
          [stas, 501n],
          [dima, 500n]
        ])
      )
      const service = createPurchaseReviewService(reviews)
      const viewer = { billingPeriod, memberId: dima }
      const confirmation = await service.confirm(
        check(purchaseId, dima, { expectedShareMinor: 500n })
      )
      expect(confirmation.status).toBe('saved')
      const before = await service.list(viewer)
      if (before.status !== 'pending') throw new Error(before.status)
      expect(before.totalShareMinor).toBeNull()
      const approval = {
        ...viewer,
        fingerprint: before.fingerprint,
        totalShareMinor: 1350n,
        currency: 'GEL'
      }
      expect(await service.signOff(approval)).toEqual({ status: 'rate_pending' })
      const [cycle] = await client.db
        .insert(schema.billingCycles)
        .values({ householdId, period: billingPeriod, currency: 'GEL' })
        .returning()
      await finance.saveCycleExchangeRate({
        cycleId: cycle!.id,
        sourceCurrency: 'USD',
        targetCurrency: 'GEL',
        rateMicros: 2700000n,
        effectiveDate: '2026-05-01',
        source: 'nbg'
      })
      expect(await service.signOff(approval)).toEqual({ status: 'rate_pending' })
      await reviews.savePurchaseRate(billingPeriod, {
        source: 'USD',
        target: 'GEL',
        micros: '2700000',
        effectiveDate: '2026-05-01'
      })
      const after = await service.list(viewer)
      if (after.status !== 'pending') throw new Error(after.status)
      expect(after.items[0]).toMatchObject({
        state: 'confirmed',
        shareMinor: 500n,
        billShareMinor: 1350n
      })
      expect(after.totalShareMinor).toBe(1350n)
      expect((await service.signOff(approval)).status).toBe('saved')
      await client.db
        .update(schema.householdBillingSettings)
        .set({ paymentBalanceAdjustmentPolicy: 'separate' })
        .where(eq(schema.householdBillingSettings.householdId, householdId))
      expect(await service.list(viewer)).toEqual({ status: 'disabled' })
    }
  )
)

integration(
  'the first check freezes an implicit split and an away member cannot approve it',
  withHousehold(async ({ client, householdId, reviews, seeded: { stas, dima } }) => {
    const billingPeriod = '2026-05'
    await client.db
      .insert(schema.householdBillingSettings)
      .values({ householdId, purchaseReviewEnabled: true })
    const purchaseId = crypto.randomUUID()
    await insertPurchase(client, householdId, purchaseId, stas, 3000n)
    const service = createPurchaseReviewService(reviews)
    expect((await service.confirm(check(purchaseId, dima))).status).toBe('saved')
    await client.db
      .update(schema.members)
      .set({ lifecycleStatus: 'away' })
      .where(eq(schema.members.id, dima))
    expect((await service.confirm(check(purchaseId, dima))).status).toBe('not_found')
    const remaining = await service.list({ billingPeriod, memberId: stas })
    if (remaining.status !== 'pending') throw new Error(remaining.status)
    expect(remaining.reviewerIds).toEqual([stas])
    expect(remaining.items.find((i) => i.purchaseId === purchaseId)?.shareMinor).toBe(1500n)
  })
)

integration(
  'a final approval waits for an in-flight split change and rejects the old total',
  withHousehold(async ({ client, householdId, reviews, seeded: { stas, dima, purchaseId } }) => {
    await client.db
      .insert(schema.householdBillingSettings)
      .values({ householdId, purchaseReviewEnabled: true })
    const service = createPurchaseReviewService(reviews)
    const viewer = { billingPeriod: '2026-05', memberId: dima }
    await service.confirm(check(purchaseId, dima))
    const list = await service.list(viewer)
    if (list.status !== 'pending') throw new Error(list.status)
    expect(list.canSignOff).toBe(true)

    const locked = deferred()
    const commit = deferred()
    const edit = client.db.transaction(async (tx) => {
      await tx
        .select({ id: schema.purchaseMessages.id })
        .from(schema.purchaseMessages)
        .where(eq(schema.purchaseMessages.id, purchaseId))
        .for('no key update')
      await shareLockPurchaseReviewBills(tx, householdId, [viewer.billingPeriod])
      await resplit(tx, purchaseId, [
        [stas, 1000n],
        [dima, 2000n]
      ])
      locked.resolve()
      await commit.promise
    })
    await Promise.race([locked.promise, edit])
    const approval = service.signOff({
      ...viewer,
      fingerprint: list.fingerprint,
      currency: list.currency,
      totalShareMinor: list.totalShareMinor!
    })
    try {
      expect(await stillWaiting(approval)).toBe('waiting')
    } finally {
      commit.resolve()
      await edit
    }
    expect(await approval).toEqual({ status: 'stale' })
    expect(await reviews.getSignOff(viewer)).toBeNull()
    const changed = await service.list(viewer)
    if (changed.status !== 'pending') throw new Error(changed.status)
    expect(changed.items[0]).toMatchObject({ state: 'share_rose', shareMinor: 2000n })
    expect(changed.canSignOff).toBe(false)
  })
)

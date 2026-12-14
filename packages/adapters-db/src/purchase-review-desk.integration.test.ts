import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createFinanceCommandService, type PendingPurchaseReviewList } from '@household/application'
import { createDbClient, schema } from '@household/db'
import { BillingPeriod, nowInstant } from '@household/domain'
import { createDbFinanceRepository } from './finance-repository'
import { createDbHouseholdConfigurationRepository } from './household-config-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

/** Three flatmates; the bill of this month closed for purchases on its first day. */
async function fixture(options: { closeDay?: number; enabled?: boolean } = {}) {
  const client = createDbClient(databaseUrl!)
  const config = createDbHouseholdConfigurationRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  const ids = { stas: crypto.randomUUID(), ion: crypto.randomUUID(), dima: crypto.randomUUID() }
  const date = nowInstant().toZonedDateTimeISO('Asia/Tbilisi')
  const period = `${date.year}-${String(date.month).padStart(2, '0')}`
  const next = BillingPeriod.fromString(period).next().toString()
  const finance = createDbFinanceRepository(databaseUrl!, householdId)
  await client.db.insert(schema.households).values({ id: householdId, name: 'Review desk' })
  await client.db.insert(schema.householdBillingSettings).values({
    householdId,
    settlementCurrency: 'GEL',
    rentCurrency: 'GEL',
    rentAmountMinor: 0n,
    paymentBalanceAdjustmentPolicy: 'utilities',
    utilitiesReminderDay: options.closeDay ?? 1,
    purchaseReviewEnabled: options.enabled ?? true
  })
  await client.db.insert(schema.members).values(
    Object.entries(ids).map(([name, id]) => ({
      id,
      householdId,
      telegramUserId: `desk-${name}-${householdId}`,
      displayName: name,
      isAdmin: name === 'stas' ? 1 : 0
    }))
  )
  const service = createFinanceCommandService({
    householdId,
    repository: finance.repository,
    householdConfigurationRepository: config.repository,
    exchangeRateProvider: {
      getRate: async (input) => ({ ...input, rateMicros: 2700000n, source: 'nbg' })
    }
  })
  await service.ensureExpectedCycle()
  const desk = service.purchaseReviews

  async function buy(
    description: string,
    amount: string,
    payerId: string,
    split?: Parameters<typeof service.addPurchase>[4],
    currency = 'GEL'
  ) {
    const { purchaseId } = await service.addPurchase(description, amount, payerId, currency, split)
    await client.db
      .update(schema.purchaseMessages)
      .set({ billingPeriod: period })
      .where(eq(schema.purchaseMessages.id, purchaseId))
    return purchaseId
  }
  async function pending(memberId: string, billingPeriod = period) {
    const list = await desk.view({ memberId, billingPeriod })
    if (list.status !== 'pending') throw new Error(`Review is ${list.status}`)
    return list
  }
  const decision = (
    memberId: string,
    list: PendingPurchaseReviewList,
    purchaseId: string
  ): Parameters<typeof desk.confirm>[0] => {
    const item = list.items.find((entry) => entry.purchaseId === purchaseId)!
    return {
      memberId,
      billingPeriod: list.billingPeriod,
      purchaseId,
      expectedCoreVersion: item.coreVersion,
      expectedShareMinor: item.shareMinor
    }
  }
  async function confirmAll(memberId: string) {
    for (const item of (await pending(memberId)).items) {
      const saved = await desk.confirm(decision(memberId, await pending(memberId), item.purchaseId))
      expect(saved.status).toBe('saved')
    }
  }
  return {
    buy,
    client,
    confirmAll,
    decision,
    desk,
    ids,
    next,
    pending,
    period,
    repository: finance.repository,
    service,
    async setting(values: Partial<typeof schema.householdBillingSettings.$inferInsert>) {
      await client.db
        .update(schema.householdBillingSettings)
        .set(values)
        .where(eq(schema.householdBillingSettings.householdId, householdId))
    },
    reviewRows: () =>
      client.db
        .select()
        .from(schema.purchaseReviewBills)
        .where(eq(schema.purchaseReviewBills.householdId, householdId)),
    async cleanup() {
      await client.db
        .delete(schema.billingCycles)
        .where(eq(schema.billingCycles.householdId, householdId))
      await client.db
        .delete(schema.purchaseMessages)
        .where(eq(schema.purchaseMessages.householdId, householdId))
      await client.db.delete(schema.households).where(eq(schema.households.id, householdId))
      await Promise.all([client.close(), finance.close(), config.close()])
    }
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>
function scenario(name: string, work: (f: Fixture) => Promise<void>, options = {}) {
  integration(name, async () => {
    const f = await fixture(options)
    try {
      await work(f)
    } finally {
      await f.cleanup()
    }
  })
}

scenario(
  'the overview lists the waiting bill and the next one, each with its own progress',
  async (f) => {
    const soap = await f.buy('Soap', '30', f.ids.stas)
    // Saved after the close day: it is already the next bill's, and can be checked now.
    await f.service.addPurchase('Tea', '9', f.ids.ion, 'GEL')
    const [waiting, upcoming, ...rest] = await f.desk.overview(f.ids.ion)
    expect(rest).toEqual([])
    expect(waiting).toMatchObject({
      billingPeriod: f.period,
      kind: 'utilities',
      closedForPurchases: true,
      purchaseCount: 1,
      toReview: 1,
      signedOff: false,
      canSignOff: false
    })
    expect(upcoming).toMatchObject({
      billingPeriod: f.next,
      closedForPurchases: false,
      toReview: 1
    })
    await f.desk.object(f.decision(f.ids.ion, await f.pending(f.ids.ion), soap), '  not mine ')
    expect((await f.desk.overview(f.ids.ion))[0]).toMatchObject({ toReview: 0, myObjections: 1 })
    expect((await f.desk.overview(f.ids.stas))[0]).toMatchObject({ objectionsToMine: 1 })
    expect((await f.pending(f.ids.stas)).items[0]?.objections).toEqual([
      { memberId: f.ids.ion, note: 'not mine' }
    ])
  }
)

scenario('a bill nobody reviews is refused without creating its review', async (f) => {
  await f.buy('Soap', '30', f.ids.stas)
  for (const billingPeriod of ['2019-01', '2099-01'])
    expect(await f.desk.view({ memberId: f.ids.ion, billingPeriod })).toEqual({
      status: 'not_found'
    })
  expect(await f.reviewRows()).toEqual([])
  expect(
    (await f.desk.view({ memberId: crypto.randomUUID(), billingPeriod: f.period })).status
  ).toBe('not_found')
  await f.setting({ paymentBalanceAdjustmentPolicy: 'separate' })
  expect(await f.desk.overview(f.ids.ion)).toEqual([])
  expect(await f.desk.view({ memberId: f.ids.ion, billingPeriod: f.period })).toEqual({
    status: 'disabled'
  })
})

scenario('share options cover an even part, none, and the most that is left', async (f) => {
  const soap = await f.buy('Soap', '30', f.ids.stas)
  const at = { memberId: f.ids.ion, billingPeriod: f.period, purchaseId: soap }
  const options = await f.desk.options(at)
  if (options.status !== 'ready') throw new Error(options.status)
  expect(options.options).toMatchObject({ priceMinor: 3000n, shareMinor: 1000n, maxMinor: 3000n })
  expect(options.options.equal?.deltas.size).toBe(0)
  expect(options.options.out.shares.get(f.ids.stas)).toBe(1500n)

  const ask = { ...at, position: { kind: 'amount', amountMinor: 400n } } as const
  const preview = await f.desk.preview(ask)
  if (preview.status !== 'ready') throw new Error(preview.status)
  expect(preview.preview.deltas).toEqual(
    new Map([
      [f.ids.ion, -600n],
      [f.ids.stas, 300n],
      [f.ids.dima, 300n]
    ])
  )
  expect(await f.desk.change({ ...ask, revision: 'what someone else saw' })).toEqual({
    status: 'stale'
  })
  expect((await f.desk.change({ ...ask, revision: preview.preview.revision })).status).toBe('ready')
  const own = (await f.pending(f.ids.ion)).items[0]!
  expect(own).toMatchObject({ shareMinor: 400n, state: 'confirmed' })

  // Amounts are fixed now: Dima keeps 13.00, so 17.00 is the most left for Ion.
  const fixed = await f.desk.options(at)
  if (fixed.status !== 'ready') throw new Error(fixed.status)
  expect(fixed.options.maxMinor).toBe(1700n)
  expect(
    (await f.desk.preview({ ...at, position: { kind: 'amount', amountMinor: 1701n } })).status
  ).toBe('out_of_range')
  expect((await f.desk.options({ ...at, memberId: f.ids.stas })).status).toBe('not_allowed')
})

scenario(
  'only an admin postpones, and everyone reviews the purchase in its new bill',
  async (f) => {
    const soap = await f.buy('Soap', '30', f.ids.stas)
    await f.confirmAll(f.ids.ion)
    const item = (await f.pending(f.ids.stas)).items[0]!
    const move = {
      billingPeriod: f.period,
      purchaseId: soap,
      expectedCoreVersion: item.coreVersion
    }
    expect(await f.desk.postpone({ ...move, memberId: f.ids.ion })).toEqual({ status: 'forbidden' })
    expect(
      await f.desk.postpone({ ...move, memberId: f.ids.stas, expectedCoreVersion: 99 })
    ).toEqual({ status: 'stale' })
    // Two admins' presses at once move it once.
    const both = await Promise.all([
      f.desk.postpone({ ...move, memberId: f.ids.stas }),
      f.desk.postpone({ ...move, memberId: f.ids.stas })
    ])
    expect(both.map((result) => result.status).sort()).toEqual(['saved', 'stale'])
    const moved = await f.repository.getParsedPurchase(soap)
    expect(moved).toMatchObject({
      billingPeriodOverride: f.next,
      coreVersion: item.coreVersion + 1
    })
    expect((await f.pending(f.ids.ion, f.next)).items[0]).toMatchObject({
      purchaseId: soap,
      state: 'to_review',
      movedFrom: f.period
    })
    // Nothing is left to wait for, so the bill goes out on its next read.
    await f.service.generateDashboard(f.period)
    expect((await f.desk.view({ memberId: f.ids.ion, billingPeriod: f.period })).status).toBe(
      'released'
    )
  }
)

scenario('not waiting sends out what its payers agreed to and moves the rest', async (f) => {
  const { stas, ion, dima } = f.ids
  const agreed = await f.buy('Soap', '30', stas, {
    mode: 'equal',
    participants: [
      { memberId: stas, included: true },
      { memberId: ion, included: true },
      { memberId: dima, included: false }
    ]
  })
  const silent = await f.buy('Pizza', '60', stas)
  const disputed = await f.buy('Candles', '12', ion)
  await f.confirmAll(stas)
  for (const id of [agreed, silent]) await f.desk.confirm(f.decision(ion, await f.pending(ion), id))
  await f.desk.object(f.decision(ion, await f.pending(ion), disputed))

  const list = await f.pending(stas)
  // Dima pays nothing for the soap, so Dima's silence does not hold it.
  expect(list.items.filter((item) => item.agreed).map((item) => item.purchaseId)).toEqual([agreed])
  const ask = {
    billingPeriod: f.period,
    fingerprint: list.fingerprint,
    moves: [silent, disputed]
  }
  expect(await f.desk.releaseWithoutWaiting({ ...ask, memberId: ion })).toEqual({
    status: 'forbidden'
  })
  expect(
    await f.desk.releaseWithoutWaiting({ ...ask, memberId: stas, fingerprint: 'older' })
  ).toEqual({ status: 'stale' })
  // The admin saw one purchase to move and another has joined it since.
  expect(await f.desk.releaseWithoutWaiting({ ...ask, memberId: stas, moves: [silent] })).toEqual({
    status: 'stale'
  })
  expect(await f.desk.releaseWithoutWaiting({ ...ask, memberId: stas })).toEqual({
    status: 'saved',
    moved: 2,
    movedTo: f.next
  })
  expect(await f.repository.purchaseReviews!.getBill(f.period)).toMatchObject({
    status: 'released',
    publishPending: true
  })
  for (const [id, override] of [
    [agreed, null],
    [silent, f.next],
    [disputed, f.next]
  ] as const)
    expect((await f.repository.getParsedPurchase(id))?.billingPeriodOverride).toBe(override)
  expect(await f.desk.releaseWithoutWaiting({ ...ask, memberId: stas })).toEqual({
    status: 'released'
  })
  expect((await f.service.generateDashboard(f.period))?.purchaseReview).toBeUndefined()
})

scenario(
  'before the close day an admin has nothing to stop waiting for',
  async (f) => {
    // On the last days of a month the bill is already closed, whatever the setting.
    if (nowInstant().toZonedDateTimeISO('Asia/Tbilisi').day >= 28) return
    const soap = await f.buy('Soap', '30', f.ids.stas)
    const list = await f.pending(f.ids.stas)
    expect(list.closedForPurchases).toBe(false)
    const viewer = { memberId: f.ids.stas, billingPeriod: f.period }
    expect(await f.desk.postpone({ ...viewer, purchaseId: soap, expectedCoreVersion: 1 })).toEqual({
      status: 'too_early'
    })
    expect(
      await f.desk.releaseWithoutWaiting({ ...viewer, fingerprint: list.fingerprint, moves: [] })
    ).toEqual({ status: 'too_early' })
  },
  { closeDay: 28 }
)

scenario('the first look after the close day fixes the rate, so the total is known', async (f) => {
  await f.buy('Lamp', '30', f.ids.stas, undefined, 'USD')
  const list = await f.pending(f.ids.ion)
  expect(list.items[0]).toMatchObject({ shareMinor: 1000n, billShareMinor: 2700n })
  expect(list.totalShareMinor).toBe(2700n)
})

scenario('a broken split names the purchase to fix', async (f) => {
  const soap = await f.buy('Soap', '30', f.ids.stas, {
    mode: 'custom_amounts',
    participants: [
      { memberId: f.ids.stas, included: true, shareAmountMajor: '20' },
      { memberId: f.ids.ion, included: true, shareAmountMajor: '10' },
      { memberId: f.ids.dima, included: false }
    ]
  })
  await f.client.db
    .update(schema.purchaseMessageParticipants)
    .set({ shareAmountMinor: -5n })
    .where(eq(schema.purchaseMessageParticipants.memberId, f.ids.ion))
  expect(await f.desk.view({ memberId: f.ids.ion, billingPeriod: f.period })).toMatchObject({
    status: 'invalid',
    purchase: { purchaseId: soap, description: 'Soap', payerMemberId: f.ids.stas }
  })
  // It still holds the bill, so everyone hears of it, and who can fix it.
  for (const [id, canFix] of [
    [f.ids.stas, true],
    [f.ids.ion, false]
  ] as const)
    expect(await f.desk.overview(id)).toMatchObject([
      { billingPeriod: f.period, closedForPurchases: true, broken: { title: 'Soap', canFix } }
    ])
})

scenario('an objection outlives its author going away, and everyone can see it', async (f) => {
  const { stas, ion, dima } = f.ids
  const wine = await f.buy('Wine', '30', stas)
  await f.desk.object(f.decision(dima, await f.pending(dima), wine), 'Not mine')
  await f.client.db
    .update(schema.members)
    .set({ lifecycleStatus: 'away' })
    .where(eq(schema.members.id, dima))
  for (const id of [stas, ion]) {
    await f.confirmAll(id)
    const list = await f.pending(id)
    await f.desk.approve({
      memberId: id,
      billingPeriod: f.period,
      fingerprint: list.fingerprint,
      totalShareMinor: list.totalShareMinor!,
      currency: list.currency
    })
  }
  const [summary] = await f.desk.overview(ion)
  expect(summary!.members).toEqual([
    { memberId: expect.any(String), toReview: 0, signOffOwed: false, objections: 0 },
    { memberId: expect.any(String), toReview: 0, signOffOwed: false, objections: 0 },
    { memberId: dima, toReview: 0, signOffOwed: false, objections: 1 }
  ])
})

scenario('a purchase partly paid back stops the release before anything moves', async (f) => {
  const { stas, ion } = f.ids
  const wine = await f.buy('Wine', '30', stas)
  const paid = await f.buy('Chairs', '60', stas)
  const cycle = await f.repository.getCycleByPeriod(f.period)
  await f.repository.createManualPurchaseAllocations({
    cycleId: cycle!.id,
    purchaseId: paid,
    recordedAt: nowInstant(),
    allocations: [{ memberId: ion, amountMinor: 500n }]
  })
  const list = await f.pending(stas)
  const viewer = { memberId: stas, billingPeriod: f.period }
  expect(
    await f.desk.releaseWithoutWaiting({
      ...viewer,
      fingerprint: list.fingerprint,
      moves: [wine, paid]
    })
  ).toEqual({ status: 'settled', blocked: 'Chairs' })
  expect(await f.desk.postpone({ ...viewer, purchaseId: paid, expectedCoreVersion: 1 })).toEqual({
    status: 'settled',
    blocked: 'Chairs'
  })
  expect((await f.pending(stas)).items).toHaveLength(2)
})

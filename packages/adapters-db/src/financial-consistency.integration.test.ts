import { createDbProcessedBotMessageRepository } from './processed-bot-message-repository'
import { expect, setSystemTime, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  createFinanceCommandService,
  createPurchaseReviewService,
  type FinanceDashboard,
  createPaymentConfirmationService
} from '@household/application'
import { createDbClient, schema } from '@household/db'
import { nowInstant, paymentFundingRevision } from '@household/domain'
import type { ExchangeRateProvider, FinanceRepository } from '@household/ports'
import { createDbFinanceRepository } from './finance-repository'
import { createDbHouseholdConfigurationRepository } from './household-config-repository'

const databaseUrl = process.env.UTILITY_IMPORT_TEST_DATABASE_URL
const integration = databaseUrl ? test : test.skip

async function fixture(rateMicros = 1000000n, laterRate?: bigint) {
  const client = createDbClient(databaseUrl!)
  const config = createDbHouseholdConfigurationRepository(databaseUrl!)
  const householdId = crypto.randomUUID()
  const ids = {
    ion: crypto.randomUUID(),
    dima: crypto.randomUUID(),
    alisa: crypto.randomUUID(),
    stas: crypto.randomUUID()
  }
  const date = nowInstant().toZonedDateTimeISO('Asia/Tbilisi')
  const period = `${date.year}-${String(date.month).padStart(2, '0')}`
  const finance = createDbFinanceRepository(databaseUrl!, householdId)
  await client.db
    .insert(schema.households)
    .values({ id: householdId, name: 'Financial consistency regression' })
  await client.db.insert(schema.householdBillingSettings).values({
    householdId,
    settlementCurrency: 'GEL',
    rentCurrency: 'GEL',
    rentAmountMinor: 0n,
    paymentBalanceAdjustmentPolicy: 'utilities'
  })
  await client.db.insert(schema.members).values(
    Object.entries(ids).map(([name, id]) => ({
      id,
      householdId,
      telegramUserId: `audit-${name}-${householdId}`,
      displayName: name,
      isAdmin: name === 'stas' ? 1 : 0
    }))
  )
  await client.db.insert(schema.householdUtilityCategories).values(
    ['Gas', 'Electricity', 'Cleaning', 'Internet'].map((name) => ({
      householdId,
      slug: name.toLowerCase(),
      name
    }))
  )
  const service = createFinanceCommandService({
    householdId,
    repository: finance.repository,
    householdConfigurationRepository: config.repository,
    exchangeRateProvider: {
      getRate: async (input) => ({
        ...input,
        rateMicros:
          input.baseCurrency === input.quoteCurrency
            ? 1000000n
            : laterRate && input.effectiveDate.endsWith('-17')
              ? laterRate
              : rateMicros,
        source: 'nbg'
      })
    }
  })
  const confirmations = createPaymentConfirmationService({
    householdId,
    repository: finance.repository,
    householdConfigurationRepository: config.repository,
    financeService: service,
    exchangeRateProvider: {
      getRate: async (input) => ({
        ...input,
        rateMicros: input.baseCurrency === input.quoteCurrency ? 1000000n : rateMicros,
        source: 'nbg'
      })
    }
  })
  await service.ensureExpectedCycle()
  // These scenarios are about purchases in the bill being paid, whatever day the
  // suite runs: each new purchase counts as confirmed before the open bill closed.
  async function addPurchase(...args: Parameters<typeof service.addPurchase>) {
    const added = await service.addPurchase(...args)
    await client.db
      .update(schema.purchaseMessages)
      .set({ billingPeriod: period })
      .where(eq(schema.purchaseMessages.id, added.purchaseId))
    return added
  }
  return {
    addPurchase,
    client,
    config,
    finance,
    householdId,
    ids,
    period,
    service,
    confirmations,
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

integration(
  'paid contributions carried into a late-bill plan keep issued amounts stable when purchases change',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBills(
        [
          { billName: 'Gas', amountMajor: '72.30' },
          { billName: 'Electricity', amountMajor: '44.02' },
          { billName: 'Cleaning', amountMajor: '2.50' }
        ],
        f.ids.stas,
        'GEL',
        f.period
      )
      await f.service.closePaymentPeriod({
        kind: 'utilities',
        periodArg: f.period,
        memberIds: [f.ids.ion],
        actorMemberId: f.ids.ion
      })
      await f.service.addUtilityBill('Internet', '61.39', f.ids.stas, 'GEL', f.period)
      const before = (await f.service.generateDashboard(f.period))!
      await f.addPurchase('Later groceries', '4.00', f.ids.alisa, 'GEL')
      const after = (await f.service.generateDashboard(f.period))!
      expect(after.utilityBillingPlan!.version).toBe(before.utilityBillingPlan!.version)
      expect(after.utilityBillingPlan!.categories).toEqual(before.utilityBillingPlan!.categories)
      expect(after.paymentPeriods).toEqual(before.paymentPeriods)
      expect((await f.service.generateDashboard(f.period))!.utilityBillingPlan!.version).toBe(
        before.utilityBillingPlan!.version
      )
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a confirmed 4 GEL electricity payment updates its provider and member once, then closes only the remainder',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBill('Electricity', '40.00', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const confirmations = f.confirmations
      const message = {
        memberId: f.ids.ion,
        utilityBillId: bill.id,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'оплатил электричество 4 лари',
        telegramChatId: '-100audit',
        telegramMessageId: '400',
        telegramThreadId: '1',
        telegramUpdateId: '400',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      }
      expect((await confirmations.submit(message)).status).toBe('recorded')
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).map((p) => p.amountMinor)
      ).toEqual([400n])
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).map(
          (p) => p.amountMinor
        )
      ).toEqual([400n])
      const dashboard = (await f.service.generateDashboard(f.period))!
      expect(
        dashboard.utilityBillingPlan!.categories.find((c) => c.assignedMemberId === f.ids.ion)!
          .remainingAmount.amountMinor
      ).toBe(600n)
      expect(
        dashboard
          .paymentPeriods![0]!.kinds.find((k) => k.kind === 'utilities')!
          .unresolvedMembers.find((m) => m.memberId === f.ids.ion)!.remaining.amountMinor
      ).toBe(600n)
      expect((await confirmations.submit(message)).status).toBe('duplicate')
      await f.service.closePaymentPeriod({
        kind: 'utilities',
        periodArg: f.period,
        memberIds: [f.ids.ion],
        actorMemberId: f.ids.ion
      })
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id))
          .filter((p) => p.payerMemberId === f.ids.ion)
          .reduce((n, p) => n + p.amountMinor, 0n)
      ).toBe(1000n)
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))
          .filter((p) => p.memberId === f.ids.ion)
          .reduce((n, p) => n + p.amountMinor, 0n)
      ).toBe(1000n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'named utility confirmations serialize retries, reject overfunding, and keep edits and both deletion paths synchronized',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBill('Electricity', '40.00', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const confirmations = f.confirmations
      const message = {
        memberId: f.ids.ion,
        utilityBillId: bill.id,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'оплатил электричество 4 лари',
        telegramChatId: '-100audit',
        telegramMessageId: '410',
        telegramThreadId: '1',
        telegramUpdateId: '410',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      }
      const results = await Promise.all([
        confirmations.submit(message),
        confirmations.submit(message)
      ])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'recorded'])
      const payment = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      await expect(
        confirmations.submit({
          ...message,
          telegramMessageId: '411',
          rawText: 'оплатил электричество 40 лари'
        })
      ).rejects.toThrow('remaining supplier balance')
      expect(
        await f.service.updatePayment(payment.id, f.ids.ion, 'utilities', '6.00', 'GEL', f.ids.ion)
      ).not.toBeNull()
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).map(
          (p) => p.amountMinor
        )
      ).toEqual([600n])
      await expect(
        f.service.updatePayment(payment.id, f.ids.dima, 'utilities', '6.00', 'GEL', f.ids.ion)
      ).rejects.toThrow('administrator')
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).map((p) => p.memberId)
      ).toEqual([f.ids.ion])
      const fact = (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id))[0]!
      expect(await f.finance.repository.deleteUtilityVendorPaymentFact(fact.id)).toBe(true)
      expect(await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).toEqual([])
      expect(await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).toEqual([])
      await confirmations.submit({ ...message, telegramMessageId: '412' })
      const again = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      expect(await f.service.deletePayment(again.id)).toBe(true)
      expect(await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).toEqual([])
      expect(await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).toEqual([])
      const dashboard = (await f.service.generateDashboard(f.period))!
      expect(
        dashboard.paymentPeriods![0]!.kinds.find((k) => k.kind === 'utilities')!.totalRemaining
          .amountMinor
      ).toBe(4000n)
      expect(
        dashboard.utilityBillingPlan!.categories.reduce(
          (n, c) => n + c.remainingAmount.amountMinor,
          0n
        )
      ).toBe(4000n)
    } finally {
      await f.cleanup()
    }
  },
  30000
)

integration(
  'partial utility installments clear only purchase debt funded by cumulative real payments',
  async () => {
    const f = await fixture()
    try {
      await f.service.ensureExpectedCycle()
      await f.addPurchase('Shared goods', '40.00', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80.00', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const confirmations = f.confirmations
      const message = {
        memberId: f.ids.ion,
        utilityBillId: bill.id,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'оплатил электричество 25 лари',
        telegramChatId: '-100audit',
        telegramMessageId: '420',
        telegramThreadId: '1',
        telegramUpdateId: '420',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      }
      await confirmations.submit(message)
      // Money paid this month settles purchase debt once the month is over.
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      await confirmations.submit({
        ...message,
        telegramMessageId: '421',
        rawText: 'доплатил электричество 3 лари'
      })
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      const allocations = await f.finance.repository.listPaymentPurchaseAllocations()
      expect(
        allocations.filter((a) => a.memberId === f.ids.ion).reduce((n, a) => n + a.amountMinor, 0n)
      ).toBe(800n)
      const fundingRecords = (
        await f.finance.repository.listPaymentRecordsForCycle(cycle.id)
      ).filter((p) => p.memberId === f.ids.ion)
      const last = fundingRecords.at(-1)!
      await expect(
        f.finance.repository.replacePaymentPurchaseAllocations({
          paymentRecordId: last.id,
          cycleId: cycle.id,
          replaceRecordIds: fundingRecords.map((p) => p.id),
          expectedPaymentRevision: paymentFundingRevision([]),
          resolutionMethod: 'utilities_plan',
          allocations: []
        })
      ).rejects.toThrow('Payment funding changed')
      expect(
        (await f.finance.repository.listPaymentPurchaseAllocations())
          .filter((a) => a.memberId === f.ids.ion)
          .reduce((n, a) => n + a.amountMinor, 0n)
      ).toBe(800n)
      const first = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).find(
        (p) => p.amountMinor === 2500n
      )!
      await f.service.updatePayment(first.id, f.ids.ion, 'utilities', '15.00', 'GEL', f.ids.ion)
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      expect(
        (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
          (a) => a.memberId === f.ids.ion
        )
      ).toEqual([])
      await f.service.updatePayment(first.id, f.ids.ion, 'utilities', '25.00', 'GEL', f.ids.ion)
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      await f.service.deletePayment(first.id)
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'named utility payments honor fixed FX and reject a closed period without writing',
  async () => {
    const f = await fixture(2700000n)
    try {
      await f.service.addUtilityBill('Electricity', '40.00', f.ids.stas, 'USD', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const message = {
        memberId: f.ids.ion,
        utilityBillId: bill.id,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'оплатил электричество 4 лари',
        telegramChatId: '-100audit',
        telegramMessageId: '430',
        telegramThreadId: '1',
        telegramUpdateId: '430',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      }
      expect((await f.confirmations.submit(message)).status).toBe('recorded')
      const payment = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).map((p) => [
          p.amountMinor,
          p.currency
        ])
      ).toEqual([[400n, 'GEL']])
      expect(
        (await f.service.generateDashboard(f.period))!.utilityBillingPlan!.categories.reduce(
          (n, c) => n + c.remainingAmount.amountMinor,
          0n
        )
      ).toBe(10400n)
      await f.service.updatePayment(payment.id, f.ids.ion, 'utilities', '6.00', 'GEL', f.ids.ion)
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).map(
          (p) => p.amountMinor
        )
      ).toEqual([600n])
      await f.service.closeCycle(f.period)
      await expect(
        f.finance.repository.savePaymentConfirmation({
          ...message,
          telegramMessageId: '431',
          normalizedText: message.rawText,
          status: 'recorded',
          cycleId: cycle.id,
          memberId: f.ids.ion,
          kind: 'utilities',
          amountMinor: 100n,
          currency: 'GEL',
          explicitAmountMinor: 100n,
          explicitCurrency: 'GEL',
          recordedAt: nowInstant()
        })
      ).rejects.toThrow('closed')
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).map((p) => p.amountMinor)
      ).toEqual([600n])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'late bills cannot reprice purchase funding already established by earlier receipts',
  async () => {
    const f = await fixture()
    try {
      await f.service.ensureExpectedCycle()
      await f.addPurchase('Shared goods', '40.00', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80.00', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const message = {
        memberId: f.ids.ion,
        utilityBillId: bill.id,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'оплатил электричество 25 лари',
        telegramChatId: '-100audit',
        telegramMessageId: '440',
        telegramThreadId: '1',
        telegramUpdateId: '440',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      }
      await f.confirmations.submit(message)
      await f.service.addUtilityBill('Internet', '80.00', f.ids.stas, 'GEL', f.period)
      // Money paid this month settles purchase debt once the month is over.
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      await f.confirmations.submit({
        ...message,
        telegramMessageId: '441',
        rawText: 'доплатил электричество 3 лари',
        messageSentAt: nowInstant().subtract({ hours: 2 })
      })
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      const records = await f.finance.repository.listPaymentRecordsForCycle(cycle.id)
      const first = records.find((p) => p.amountMinor === 2500n)!
      const lastFact = (
        await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
      ).find((p) => p.amountMinor === 300n)!
      expect(records.find((p) => p.amountMinor === 300n)!.fundingPhase! > first.fundingPhase!).toBe(
        true
      )
      await f.service.updatePayment(first.id, f.ids.ion, 'utilities', '24.00', 'GEL', f.ids.ion)
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      await f.service.deleteUtilityVendorPaymentFact(lastFact.id)
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
      await f.service.deletePayment(first.id)
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a saved receipt survives reconciliation failure and retries repair balances without another payment',
  async () => {
    const f = await fixture()
    try {
      await f.service.ensureExpectedCycle()
      await f.addPurchase('Shared goods', '40.00', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80.00', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      let fail = true
      const service = createPaymentConfirmationService({
        householdId: f.householdId,
        repository: f.finance.repository,
        householdConfigurationRepository: f.config.repository,
        financeService: {
          ...f.service,
          reconcilePaymentPurchaseAllocations: async (id) => {
            if (fail) throw new Error('temporary derived-state failure')
            await f.service.reconcilePaymentPurchaseAllocations(id)
          }
        },
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      const message = {
        memberId: f.ids.ion,
        utilityBillId: bill.id,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'оплатил электричество 25 лари',
        telegramChatId: '-100audit',
        telegramMessageId: '450',
        telegramThreadId: '1',
        telegramUpdateId: '450',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      }
      expect(await service.submit(message)).toMatchObject({
        status: 'recorded',
        balanceUpdatePending: true
      })
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toHaveLength(1)
      fail = false
      expect(await service.submit(message)).toMatchObject({ status: 'duplicate' })
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).map((p) => p.amountMinor)
      ).toEqual([2500n])
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toEqual([])
      // Money paid this month settles purchase debt once the month is over.
      expect(
        (await f.service.generateDashboard(f.period))!.members.find(
          (m) => m.memberId === f.ids.ion
        )!.purchaseOffset.amountMinor
      ).toBe(1000n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'generic confirmations link derived provider coverage so deleting the receipt reopens both ledgers',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const result = await f.confirmations.submit({
        memberId: f.ids.ion,
        period: f.period,
        senderTelegramUserId: `audit-ion-${f.householdId}`,
        rawText: 'paid utilities 30 GEL',
        telegramChatId: '-100audit',
        telegramMessageId: 'generic',
        telegramThreadId: '1',
        telegramUpdateId: 'generic',
        attachmentCount: 0,
        messageSentAt: nowInstant()
      })
      expect(result.status).toBe('recorded')
      await f.service.resolveUtilityBillAsPlanned({
        memberId: f.ids.ion,
        periodArg: f.period,
        actorMemberId: f.ids.ion
      })
      const records = await f.finance.repository.listPaymentRecordsForCycle(cycle.id)
      expect(records).toHaveLength(1)
      const facts = await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
      expect(facts.length).toBeGreaterThan(0)
      expect(facts.every((fact) => fact.paymentRecordId === records[0]!.id)).toBe(true)
      await expect(
        f.service.updatePayment(records[0]!.id, f.ids.ion, 'utilities', '10', 'GEL', f.ids.ion)
      ).rejects.toThrow('provider distribution')
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!.amountMinor
      ).toBe(3000n)
      await expect(f.service.deleteUtilityVendorPaymentFact(facts[0]!.id)).rejects.toThrow(
        'entire receipt'
      )
      await f.service.deletePayment(records[0]!.id)
      expect(await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).toEqual([])
      expect(
        (await f.service.generateDashboard(f.period))!
          .utilityBillingPlan!.categories.filter((c) => c.assignedMemberId === f.ids.ion)
          .reduce((n, c) => n + c.remainingAmount.amountMinor, 0n)
      ).toBe(2000n)
    } finally {
      await f.cleanup()
    }
  }
)
integration(
  'a lost plan race retries all dashboard inputs, including bill shares and ledger totals',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      await f.service.generateDashboard(f.period)
      await f.service.addUtilityBill('Gas', '20', f.ids.stas, 'GEL', f.period)
      let winner: FinanceDashboard | null = null
      let injected = false
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'replaceCurrentUtilityBillingPlan')
            return async (
              input: Parameters<FinanceRepository['replaceCurrentUtilityBillingPlan']>[0]
            ) => {
              if (!injected) {
                injected = true
                await f.service.addUtilityBill('Internet', '40', f.ids.stas, 'GEL', f.period)
                winner = await f.service.generateDashboard(f.period)
              }
              return target.replaceCurrentUtilityBillingPlan(input)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const raced = createFinanceCommandService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      const returned = (await raced.generateDashboard(f.period))!
      expect(injected).toBe(true)
      expect(returned.utilityBillingPlan).toEqual(winner!.utilityBillingPlan)
      expect(returned.members.map((m) => m.utilityShare.amountMinor)).toEqual([
        3500n,
        3500n,
        3500n,
        3500n
      ])
      expect(
        returned.ledger
          .filter((e) => e.kind === 'utility')
          .reduce((n, e) => n + e.displayAmount.amountMinor, 0n)
      ).toBe(14000n)
      expect(returned.totalDue.amountMinor).toBe(14000n)
    } finally {
      await f.cleanup()
    }
  }
)
integration(
  'closed periods reject receipt edits, receipt deletions, and provider fact deletions without changing money',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBill('Electricity', '40', f.ids.stas, 'GEL', f.period)
      await f.service.closePaymentPeriod({
        kind: 'utilities',
        periodArg: f.period,
        memberIds: [f.ids.ion],
        actorMemberId: f.ids.ion
      })
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const record = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      const fact = (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id))[0]!
      await f.finance.repository.closeCycle(cycle.id, nowInstant())
      await expect(
        f.finance.repository.updatePaymentRecord({
          paymentId: record.id,
          memberId: f.ids.ion,
          kind: 'utilities',
          amountMinor: 600n,
          currency: 'GEL',
          actorMemberId: f.ids.ion
        })
      ).rejects.toThrow('Closed')
      await expect(f.finance.repository.deletePaymentRecord(record.id)).rejects.toThrow('Closed')
      await expect(f.finance.repository.deleteUtilityVendorPaymentFact(fact.id)).rejects.toThrow(
        'Closed'
      )
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!.amountMinor
      ).toBe(record.amountMinor)
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id))[0]!.amountMinor
      ).toBe(fact.amountMinor)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'planned supplier coverage uses fixed FX when an existing receipt was paid in another currency',
  async () => {
    const f = await fixture(2700000n)
    try {
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'USD', f.period)
      await f.service.addPayment(f.ids.ion, 'utilities', '20', 'USD', f.period)
      await f.service.resolveUtilityBillAsPlanned({
        memberId: f.ids.ion,
        actorMemberId: f.ids.ion,
        periodArg: f.period
      })
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const records = await f.finance.repository.listPaymentRecordsForCycle(cycle.id)
      expect(records.map((r) => [r.amountMinor, r.currency])).toEqual([[2000n, 'USD']])
      expect(
        (await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)).reduce(
          (n, fact) => n + fact.amountMinor,
          0n
        )
      ).toBe(5400n)
    } finally {
      await f.cleanup()
    }
  }
)

function auditMessage(
  f: Awaited<ReturnType<typeof fixture>>,
  memberId: string,
  billId: string,
  amount: string,
  key: string
) {
  return {
    memberId,
    utilityBillId: billId,
    period: f.period,
    senderTelegramUserId: `audit-${memberId === f.ids.ion ? 'ion' : 'stas'}-${f.householdId}`,
    rawText: `paid electricity ${amount} GEL`,
    telegramChatId: '-100audit',
    telegramMessageId: key,
    telegramThreadId: '1',
    telegramUpdateId: key,
    attachmentCount: 0,
    messageSentAt: nowInstant()
  }
}

integration(
  'a historical confirmation retry preserves closed purchase funding and archived totals',
  async () => {
    const f = await fixture()
    try {
      await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const message = auditMessage(f, f.ids.ion, bill.id, '25', 'historical-retry')
      expect((await f.confirmations.submit(message)).status).toBe('recorded')
      const allocations = await f.finance.repository.listPaymentPurchaseAllocations()
      expect(allocations.reduce((n, a) => n + a.amountMinor, 0n)).toBe(500n)
      await f.service.closeCycle(f.period)
      const archive = await f.service.listCycleHistory()
      expect((await f.confirmations.submit(message)).status).toBe('duplicate')
      expect(await f.finance.repository.listPaymentPurchaseAllocations()).toEqual(allocations)
      expect(await f.service.listCycleHistory()).toEqual(archive)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'manual purchase resolutions survive later real receipts from their purchase payer',
  async () => {
    const f = await fixture()
    try {
      const purchase = (await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL'))!
      await f.service.manuallyResolvePurchase({
        purchaseId: purchase.purchaseId,
        allocations: [{ memberId: f.ids.ion, amountMajor: '10' }]
      })
      const manual = (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
        (a) => a.resolutionMethod === 'manual'
      )
      expect(manual).toHaveLength(1)
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      expect(
        (
          await f.confirmations.submit(
            auditMessage(f, f.ids.stas, bill.id, '25', 'manual-preserved')
          )
        ).status
      ).toBe('recorded')
      expect(
        (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
          (a) => a.resolutionMethod === 'manual'
        )
      ).toEqual(manual)
      expect(
        (await f.service.generateDashboard(f.period))!.ledger
          .find((e) => e.id === purchase.purchaseId)!
          .outstandingByMember?.find((m) => m.memberId === f.ids.ion)
      ).toBeUndefined()
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'purchase corrections redistribute funded capacity within actual current shares',
  async () => {
    const f = await fixture()
    try {
      const first = (await f.addPurchase(
        'First',
        '40',
        f.ids.stas,
        'GEL',
        undefined,
        `${f.period}-01`
      ))!
      const second = (await f.addPurchase(
        'Second',
        '40',
        f.ids.stas,
        'GEL',
        undefined,
        `${f.period}-02`
      ))!
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      await f.confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '35', 'purchase-correction'))
      const before = (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
        (a) => a.memberId === f.ids.ion
      )
      expect(before.find((a) => a.purchaseId === first.purchaseId)!.amountMinor).toBe(1000n)
      expect(before.find((a) => a.purchaseId === second.purchaseId)!.amountMinor).toBe(500n)
      await f.service.updatePurchase(first.purchaseId, 'First corrected', '20', 'GEL')
      const allocations = (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
        (a) => a.memberId === f.ids.ion
      )
      expect(allocations.find((a) => a.purchaseId === first.purchaseId)!.amountMinor).toBe(500n)
      expect(allocations.find((a) => a.purchaseId === second.purchaseId)!.amountMinor).toBe(1000n)
      expect(
        (await f.service.generateDashboard(f.period))!.members.reduce(
          (n, m) => n + m.purchaseOffset.amountMinor,
          0n
        )
      ).toBe(0n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'bill changes between pricing and save roll back and recapture without duplicate cash',
  async () => {
    const f = await fixture()
    try {
      await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      let injected = false
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'savePaymentConfirmation')
            return async (input: Parameters<FinanceRepository['savePaymentConfirmation']>[0]) => {
              if (!injected) {
                injected = true
                await f.service.addUtilityBill('Internet', '80', f.ids.stas, 'GEL', f.period)
              }
              return target.savePaymentConfirmation(input)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const confirmations = createPaymentConfirmationService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        financeService: f.service,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      expect(
        (await confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '25', 'pricing-race')))
          .status
      ).toBe('recorded')
      const records = await f.finance.repository.listPaymentRecordsForCycle(cycle.id)
      expect(records).toHaveLength(1)
      expect(records[0]!.purchaseFundingContext!.baseMinor).toBe('4000')
      expect(await f.finance.repository.listPaymentPurchaseAllocations()).toEqual([])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'period closure recovers pending balances and refuses to freeze a persistent failure',
  async () => {
    const f = await fixture()
    try {
      await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      let fail = true
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'replacePaymentPurchaseAllocations')
            return async (
              input: Parameters<FinanceRepository['replacePaymentPurchaseAllocations']>[0]
            ) => {
              if (fail) throw new Error('temporary failure')
              return target.replacePaymentPurchaseAllocations(input)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const service = createFinanceCommandService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      const confirmations = createPaymentConfirmationService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        financeService: service,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      expect(
        await confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '25', 'closure-pending'))
      ).toMatchObject({ status: 'recorded', balanceUpdatePending: true })
      expect((await service.generateDashboard(f.period))!.balanceUpdatePending).toBe(true)
      await expect(service.closeCycle(f.period)).rejects.toThrow('temporary failure')
      expect((await f.finance.repository.getCycleByPeriod(f.period))!.closedAt).toBeNull()
      expect(
        await f.finance.repository.closeCyclesBeforePeriod('2999-01', nowInstant())
      ).not.toContain(cycle.id)
      expect((await f.finance.repository.getCycleByPeriod(f.period))!.closedAt).toBeNull()
      fail = false
      await service.closeCycle(f.period)
      expect(
        (await f.finance.repository.listPaymentPurchaseAllocations()).reduce(
          (n, a) => n + a.amountMinor,
          0n
        )
      ).toBe(500n)
      expect((await f.finance.repository.getCycleByPeriod(f.period))!.closedAt).not.toBeNull()
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'prepared future rent receipts fund purchases and use fixed FX across dashboard, instructions and history',
  async () => {
    const f = await fixture(2700000n)
    try {
      const purchase = (await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL'))!
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ paymentBalanceAdjustmentPolicy: 'rent' })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const date = nowInstant().toZonedDateTimeISO('Asia/Tbilisi').add({ months: 1 })
      const future = `${date.year}-${String(date.month).padStart(2, '0')}`
      await f.finance.repository.openCycle(future, 'GEL')
      await f.finance.repository.saveRentRule(future, 10000n, 'USD')
      await f.service.addPayment(f.ids.ion, 'rent', '35', 'USD', future)
      const allocations = await f.finance.repository.listPaymentPurchaseAllocations()
      expect(
        allocations.find((a) => a.purchaseId === purchase.purchaseId && a.memberId === f.ids.ion)!
          .amountMinor
      ).toBe(1000n)
      const dashboard = (await f.service.generateDashboard(future))!
      expect(dashboard.members.find((m) => m.memberId === f.ids.ion)!.paid.amountMinor).toBe(9450n)
      expect(
        dashboard.rentBillingState.memberSummaries.find((m) => m.memberId === f.ids.ion)!.paid
          .amountMinor
      ).toBe(9450n)
      expect(dashboard.ledger.find((e) => e.kind === 'payment')!.displayAmount.amountMinor).toBe(
        9450n
      )
      await f.service.closeCycle(future)
      expect(
        (await f.service.listCycleHistory()).find((h) => h.period === future)!.totalPaid.amountMinor
      ).toBe(9450n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a concurrent purchase correction cannot be overwritten by stale allocation replacement',
  async () => {
    const f = await fixture()
    try {
      const first = (await f.addPurchase(
        'First',
        '40',
        f.ids.stas,
        'GEL',
        undefined,
        `${f.period}-01`
      ))!
      const second = (await f.addPurchase(
        'Second',
        '40',
        f.ids.stas,
        'GEL',
        undefined,
        `${f.period}-02`
      ))!
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      await f.confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '35', 'allocation-race'))
      const record = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      let injected = false
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'replacePaymentPurchaseAllocations')
            return async (
              input: Parameters<FinanceRepository['replacePaymentPurchaseAllocations']>[0]
            ) => {
              if (!injected) {
                injected = true
                await f.service.updatePurchase(first.purchaseId, 'First corrected', '20', 'GEL')
              }
              return target.replacePaymentPurchaseAllocations(input)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const service = createFinanceCommandService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      await service.reconcilePaymentPurchaseAllocations(record.id)
      const allocations = (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
        (a) => a.memberId === f.ids.ion
      )
      expect(injected).toBe(true)
      expect(allocations.find((a) => a.purchaseId === first.purchaseId)!.amountMinor).toBe(500n)
      expect(allocations.find((a) => a.purchaseId === second.purchaseId)!.amountMinor).toBe(1000n)
      // Money paid this month settles purchase debt once the month is over.
      expect(
        (await service.generateDashboard(f.period))!.members.find((m) => m.memberId === f.ids.ion)!
          .purchaseOffset.amountMinor
      ).toBe(1500n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'manual resolution rejects excess and closed-period mutations without partial writes',
  async () => {
    const f = await fixture()
    try {
      const purchase = (await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL'))!
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      await expect(
        f.service.manuallyResolvePurchase({
          purchaseId: purchase.purchaseId,
          allocations: [{ memberId: f.ids.ion, amountMajor: '11' }]
        })
      ).rejects.toThrow('exceeds')
      expect(await f.finance.repository.listPaymentPurchaseAllocations()).toEqual([])
      await f.service.closeCycle(f.period)
      await expect(
        f.finance.repository.createManualPurchaseAllocations({
          cycleId: cycle.id,
          purchaseId: purchase.purchaseId,
          allocations: [{ memberId: f.ids.ion, amountMinor: 1000n }],
          recordedAt: nowInstant()
        })
      ).rejects.toThrow('Closed')
      expect(await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).toEqual([])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a manual allocation committed at fingerprint capture replaces stale cached purchase capacity',
  async () => {
    const f = await fixture()
    try {
      const purchase = (await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL'))!
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const confirmations = createPaymentConfirmationService({
        householdId: f.householdId,
        repository: f.finance.repository,
        householdConfigurationRepository: f.config.repository,
        financeService: {
          ...f.service,
          reconcilePaymentPurchaseAllocations: async () => {
            throw new Error('temporary failure')
          }
        },
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      expect(
        await confirmations.submit(
          auditMessage(f, f.ids.ion, bill.id, '25', 'cached-capacity-race')
        )
      ).toMatchObject({ status: 'recorded', balanceUpdatePending: true })
      const record = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      let injected = false
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'getPaymentPricingRevision')
            return async (cycleId: string) => {
              if (!injected) {
                injected = true
                await target.createManualPurchaseAllocations({
                  cycleId,
                  purchaseId: purchase.purchaseId,
                  allocations: [{ memberId: f.ids.ion, amountMinor: 1000n }],
                  recordedAt: nowInstant()
                })
              }
              return target.getPaymentPricingRevision(cycleId)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const service = createFinanceCommandService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      await service.reconcilePaymentPurchaseAllocations(record.id)
      const allocations = (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
        (a) => a.memberId === f.ids.ion
      )
      expect(injected).toBe(true)
      expect(allocations.map((a) => [a.resolutionMethod, a.amountMinor])).toEqual([
        ['manual', 1000n]
      ])
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toEqual([])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'legacy receipts without pricing are preserved before purchase deletion and remaining debt is repaired',
  async () => {
    const f = await fixture()
    try {
      const first = (await f.addPurchase(
        'First',
        '40',
        f.ids.stas,
        'GEL',
        undefined,
        `${f.period}-01`
      ))!
      const second = (await f.addPurchase(
        'Second',
        '40',
        f.ids.stas,
        'GEL',
        undefined,
        `${f.period}-02`
      ))!
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      await f.confirmations.submit(
        auditMessage(f, f.ids.ion, bill.id, '35', 'legacy-purchase-delete')
      )
      const record = (await f.finance.repository.listPaymentRecordsForCycle(cycle.id))[0]!
      await f.client.db
        .update(schema.paymentRecords)
        .set({ purchaseFundingContext: null, purchaseReconciliationPending: 0 })
        .where(eq(schema.paymentRecords.id, record.id))
      expect(await f.service.deletePurchase(first.purchaseId)).toBe(true)
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toHaveLength(1)
      await f.service.generateDashboard(f.period)
      const allocations = (await f.finance.repository.listPaymentPurchaseAllocations()).filter(
        (a) => a.memberId === f.ids.ion
      )
      expect(allocations).toHaveLength(1)
      expect(allocations[0]!.purchaseId).toBe(second.purchaseId)
      expect(allocations[0]!.amountMinor).toBe(1000n)
      expect(
        (await f.finance.repository.getPaymentRecord(record.id))!.purchaseFundingContext
      ).toBeDefined()
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'refreshing an explicit prepared period recovers its pending receipts and later purchase corrections',
  async () => {
    const f = await fixture()
    try {
      const purchase = (await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL'))!
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ paymentBalanceAdjustmentPolicy: 'rent' })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const date = nowInstant().toZonedDateTimeISO('Asia/Tbilisi').add({ months: 1 })
      const future = `${date.year}-${String(date.month).padStart(2, '0')}`
      await f.finance.repository.openCycle(future, 'GEL')
      await f.finance.repository.saveRentRule(future, 10000n, 'GEL')
      const cycle = (await f.finance.repository.getCycleByPeriod(future))!
      let fail = true
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'replacePaymentPurchaseAllocations')
            return async (
              input: Parameters<FinanceRepository['replacePaymentPurchaseAllocations']>[0]
            ) => {
              if (fail) throw new Error('temporary failure')
              return target.replacePaymentPurchaseAllocations(input)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const service = createFinanceCommandService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        exchangeRateProvider: {
          getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
        }
      })
      await service.addPayment(f.ids.ion, 'rent', '35', 'GEL', future)
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toHaveLength(1)
      fail = false
      expect((await service.generateDashboard(future))!.balanceUpdatePending).not.toBe(true)
      expect((await f.finance.repository.listPaymentPurchaseAllocations())[0]!.amountMinor).toBe(
        1000n
      )
      await f.service.updatePurchase(purchase.purchaseId, 'Groceries corrected', '20', 'GEL')
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toHaveLength(1)
      expect((await service.ensureDashboardMaterialized(future))!.balanceUpdatePending).not.toBe(
        true
      )
      expect((await f.finance.repository.listPaymentPurchaseAllocations())[0]!.amountMinor).toBe(
        500n
      )
      expect(await f.finance.repository.listPendingPaymentReconciliations(cycle.id)).toEqual([])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'successive named installments use the issued remainder once and keep a valid top-up on the same plan',
  async () => {
    const f = await fixture()
    try {
      await f.service.addUtilityBill('Electricity', '40', f.ids.stas, 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(cycle.id))[0]!
      const before = (await f.service.generateDashboard(f.period))!.utilityBillingPlan!
      const issued = before.categories.find((c) => c.assignedMemberId === f.ids.ion)!
      expect(issued.remainingAmount.amountMinor).toBe(1000n)
      await f.confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '4', 'installment-first'))
      const afterFirst = (await f.service.generateDashboard(f.period))!.utilityBillingPlan!
      expect(
        afterFirst.categories.find((c) => c.assignedMemberId === f.ids.ion)!.remainingAmount
          .amountMinor
      ).toBe(600n)
      const stored = (await f.finance.repository.listUtilityBillingPlansForCycle(cycle.id)).find(
        (p) => p.id === before.id
      )!
      expect(
        stored.payload.categories.find((c) => c.assignedMemberId === f.ids.ion)!
          .remainingAmountMinor
      ).toBe('1000')
      await f.confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '6', 'installment-final'))
      const facts = await f.finance.repository.listUtilityVendorPaymentFactsForCycle(cycle.id)
      expect(
        facts
          .filter((p) => p.payerMemberId === f.ids.ion)
          .every((p) => p.matchedPlan && p.planId === before.id)
      ).toBe(true)
      const after = (await f.service.generateDashboard(f.period))!.utilityBillingPlan!
      expect(after.id).toBe(before.id)
      expect(after.version).toBe(before.version)
      expect(
        after.categories.find((c) => c.assignedMemberId === f.ids.ion)!.remainingAmount.amountMinor
      ).toBe(0n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a utilities payment recorded after its month closed clears the purchase debt the next plan charged again',
  async () => {
    setSystemTime(new Date('2026-11-02T09:00:00Z'))
    const f = await fixture()
    const suggested = (
      dashboard: Awaited<ReturnType<typeof f.service.generateDashboard>>,
      period: string,
      memberId: string
    ) =>
      dashboard!.paymentPeriods
        ?.find((summary) => summary.period === period)
        ?.kinds.find((summary) => summary.kind === 'utilities')
        ?.unresolvedMembers.find((member) => member.memberId === memberId)
        ?.suggestedAmount.toMajorString() ?? null
    try {
      // Stas buys for everyone, so alisa owes him 10 until a utilities payment settles it.
      await f.addPurchase('Groceries', '40.00', f.ids.stas, 'GEL')
      await f.service.addUtilityBills(
        [{ billName: 'Gas', amountMajor: '200.00' }],
        f.ids.stas,
        'GEL',
        '2026-11'
      )
      expect(suggested(await f.service.generateDashboard('2026-11'), '2026-11', f.ids.alisa)).toBe(
        '60.00'
      )

      // She pays November's gas on time, but nobody records it before December starts.
      setSystemTime(new Date('2026-12-06T09:00:00Z'))
      await f.service.ensureExpectedCycle()
      await f.service.addUtilityBills(
        [{ billName: 'Gas', amountMajor: '200.00' }],
        f.ids.stas,
        'GEL',
        '2026-12'
      )
      const before = await f.service.generateDashboard('2026-12')
      expect((await f.finance.repository.getCycleByPeriod('2026-11'))!.closedAt).not.toBeNull()
      expect(suggested(before, '2026-11', f.ids.alisa)).toBe('60.00')
      // November still asks her for its 60, debt included, so December does not ask again.
      expect(suggested(before, '2026-12', f.ids.alisa)).toBe('50.00')

      const result = await f.service.closePaymentPeriod({
        periodArg: '2026-11',
        kind: 'utilities',
        memberIds: [f.ids.alisa],
        actorMemberId: f.ids.stas
      })
      expect(result?.closedMembers.map((member) => member.memberId)).toEqual([f.ids.alisa])
      expect(result?.redrawnOpenPeriod).toBe('2026-12')

      const after = await f.service.generateDashboard('2026-12')
      expect(suggested(after, '2026-11', f.ids.alisa)).toBeNull()
      expect(suggested(after, '2026-12', f.ids.alisa)).toBe('50.00')
      // November's plan already spent all 30 of Stas's credit (20 instead of 50); the
      // others' unpaid shares of it are still collected as November's, not again here.
      expect(suggested(after, '2026-12', f.ids.stas)).toBe('50.00')
      expect(
        after!.members
          .find((m) => m.memberId === f.ids.alisa)!
          .overduePayments.flatMap((overdue) => overdue.periods)
      ).not.toContain('2026-11')
    } finally {
      setSystemTime()
      await f.cleanup()
    }
  }
)

integration(
  'a payment stuck in reconciliation keeps only its own month open, not the whole household down',
  async () => {
    setSystemTime(new Date('2026-11-10T09:00:00Z'))
    const f = await fixture()
    try {
      await f.addPurchase('Groceries', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Electricity', '80', f.ids.stas, 'GEL', f.period)
      const november = (await f.finance.repository.getCycleByPeriod(f.period))!
      const bill = (await f.finance.repository.listUtilityBillsForCycle(november.id))[0]!
      let fail = true
      const repo = new Proxy(f.finance.repository, {
        get(target, prop) {
          if (prop === 'replacePaymentPurchaseAllocations')
            return async (
              input: Parameters<FinanceRepository['replacePaymentPurchaseAllocations']>[0]
            ) => {
              if (fail) throw new Error('temporary failure')
              return target.replacePaymentPurchaseAllocations(input)
            }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      const loggedErrors: Array<{ event?: string; paymentId?: string; period?: string }> = []
      const exchangeRateProvider: ExchangeRateProvider = {
        getRate: async (input) => ({ ...input, rateMicros: 1000000n, source: 'nbg' })
      }
      const service = createFinanceCommandService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        exchangeRateProvider,
        logger: { error: (payload) => loggedErrors.push(payload) }
      })
      const confirmations = createPaymentConfirmationService({
        householdId: f.householdId,
        repository: repo,
        householdConfigurationRepository: f.config.repository,
        financeService: service,
        exchangeRateProvider
      })
      expect(
        await confirmations.submit(auditMessage(f, f.ids.ion, bill.id, '25', 'stuck-at-rollover'))
      ).toMatchObject({ status: 'recorded', balanceUpdatePending: true })

      setSystemTime(new Date('2026-12-06T09:00:00Z'))
      const december = await service.ensureExpectedCycle()

      expect(december.period).toBe('2026-12')
      expect((await f.finance.repository.getCycleByPeriod('2026-11'))!.closedAt).toBeNull()
      expect(loggedErrors).toMatchObject([
        { event: 'finance.pending_reconciliation_failed', period: '2026-11' }
      ])

      fail = false
      await service.ensureExpectedCycle()
      expect((await f.finance.repository.getCycleByPeriod('2026-11'))!.closedAt).not.toBeNull()
      expect(
        (await f.finance.repository.listPaymentPurchaseAllocations()).reduce(
          (n, a) => n + a.amountMinor,
          0n
        )
      ).toBe(500n)
    } finally {
      setSystemTime()
      await f.cleanup()
    }
  }
)

integration(
  'a mark-paid tap waiting on a partial receipt rechecks the quote under the cycle lock',
  async () => {
    const f = await fixture()
    try {
      await f.service.setRent('400', 'GEL', f.period)
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      const dashboard = (await f.service.generateDashboard(f.period))!
      const expectedRevision = dashboard.paymentPeriods![0]!.kinds.find(
        (k) => k.kind === 'rent'
      )!.revision!
      expect(expectedRevision).toHaveLength(8)
      let attempt: Promise<unknown> | undefined
      await f.client.db.transaction(async (tx) => {
        await tx
          .select()
          .from(schema.billingCycles)
          .where(eq(schema.billingCycles.id, cycle.id))
          .for('update')
        await tx.insert(schema.paymentRecords).values({
          householdId: f.householdId,
          cycleId: cycle.id,
          memberId: f.ids.ion,
          kind: 'rent',
          amountMinor: 4000n,
          currency: 'GEL',
          recordedAt: new Date()
        })
        attempt = f.service.closePaymentPeriod({
          periodArg: f.period,
          kind: 'rent',
          memberIds: [f.ids.ion],
          actorMemberId: f.ids.ion,
          expectedRevision
        })
        expect(
          await Promise.race([attempt.then(() => false), Bun.sleep(100).then(() => true)])
        ).toBe(true)
      })
      await expect(attempt!).rejects.toMatchObject({ reason: 'state_changed' })
      expect(
        (await f.finance.repository.listPaymentRecordsForCycle(cycle.id)).map(
          (row) => row.amountMinor
        )
      ).toEqual([4000n])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a purchase deletion can lock its cycle while a mark-paid operation waits for the purchase',
  async () => {
    const f = await fixture()
    try {
      const purchase = await f.addPurchase('Sponges', '16', f.ids.ion, 'GEL')
      const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
      let close: Promise<string> | undefined
      await f.client.db.transaction(async (tx) => {
        await tx
          .select()
          .from(schema.purchaseMessages)
          .where(eq(schema.purchaseMessages.id, purchase.purchaseId))
          .for('update')
        close = f.finance.repository.withPaymentClose!(f.period, async () => 'entered')
        expect(await Promise.race([close, Bun.sleep(100).then(() => 'waiting')])).toBe('waiting')
        await tx
          .select()
          .from(schema.billingCycles)
          .where(eq(schema.billingCycles.id, cycle.id))
          .for('update', { noWait: true })
      })
      expect(await close).toBe('entered')
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'the first FX quote and a simultaneous mark-paid operation acquire the cycle before the currency pair',
  async () => {
    const f = await fixture()
    try {
      const repo = f.finance.repository
      const cycle = (await repo.getCycleByPeriod(f.period))!
      const rate = {
        cycleId: cycle.id,
        sourceCurrency: 'USD' as const,
        targetCurrency: 'GEL' as const,
        rateMicros: 2700000n,
        effectiveDate: f.period + '-01',
        source: 'nbg' as const
      }
      let refresh: Promise<unknown> | undefined
      await repo.withPaymentClose!(f.period, async (locked) => {
        refresh = repo.saveCycleExchangeRate(rate)
        expect(
          await Promise.race([refresh.then(() => false), Bun.sleep(100).then(() => true)])
        ).toBe(true)
        expect(await locked.saveCycleExchangeRate(rate)).toEqual(rate)
      })
      expect(await refresh).toEqual(rate)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a review share change saves exactly the preview and its confirmation together',
  async () => {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: true })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const { purchaseId } = await f.addPurchase('Soap', '40.03', f.ids.stas, 'GEL')
      const request = {
        purchaseId,
        memberId: f.ids.ion,
        billingPeriod: f.period,
        position: { kind: 'percent' as const, basisPoints: 2500 }
      }
      const preview = await f.service.previewPurchasePosition(request)
      expect(preview.shareMinor).toBe(1000n)
      expect([...preview.shares.values()].reduce((a, b) => a + b, 0n)).toBe(4003n)
      await expect(
        f.service.previewPurchasePosition({ ...request, memberId: f.ids.stas })
      ).rejects.toThrow()
      const other = { ...request, memberId: f.ids.alisa, position: { kind: 'out' as const } }
      const stale = await f.service.previewPurchasePosition(other)
      await f.service.changePurchasePosition({ ...request, revision: preview.revision })
      const rows = await f.client.db
        .select()
        .from(schema.purchaseReviews)
        .where(eq(schema.purchaseReviews.householdId, f.householdId))
      expect(rows).toMatchObject([
        { memberId: f.ids.ion, status: 'confirmed', seenShareMinor: 1000n }
      ])
      await expect(
        f.service.changePurchasePosition({ ...other, revision: stale.revision })
      ).rejects.toMatchObject({ reason: 'state_changed' })
      const updated = await f.service.previewPurchasePosition(other)
      await f.client.db
        .update(schema.purchaseReviewBills)
        .set({ status: 'released', releasedAt: new Date() })
        .where(eq(schema.purchaseReviewBills.householdId, f.householdId))
      await expect(
        f.service.changePurchasePosition({ ...other, revision: updated.revision })
      ).rejects.toMatchObject({ reason: 'state_changed' })
      const stored = await f.finance.repository.getParsedPurchase(purchaseId)
      for (const [id, minor] of preview.shares)
        expect(stored?.participants?.find((p) => p.memberId === id)?.shareAmountMinor).toBe(minor)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a review on a voluntary purchase changes the chip-in answer and stores the check',
  async () => {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: true })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const { purchaseId } = await f.addPurchase('Shovel', '30', f.ids.stas, 'GEL')
      await f.service.chipIns.execute(f.ids.stas, { action: 'start', purchaseId })
      const request = {
        purchaseId,
        memberId: f.ids.ion,
        billingPeriod: f.period,
        position: { kind: 'equal' as const }
      }
      const preview = await f.service.previewPurchasePosition(request)
      expect(preview.shareMinor).toBe(1000n)
      await f.service.changePurchasePosition({ ...request, revision: preview.revision })
      expect((await f.finance.repository.getChipIn(purchaseId))?.choices[0]?.choice).toEqual({
        kind: 'equal'
      })
      await f.service.chipIns.execute(f.ids.dima, {
        action: 'choose',
        purchaseId,
        choice: { kind: 'declined' }
      })
      const rows = await f.client.db
        .select()
        .from(schema.purchaseReviews)
        .where(eq(schema.purchaseReviews.householdId, f.householdId))
      expect(rows).toHaveLength(2)
      expect(rows.find((r) => r.memberId === f.ids.ion)?.seenShareMinor).toBe(1000n)
      expect(rows.find((r) => r.memberId === f.ids.dima)?.seenShareMinor).toBe(0n)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a review keeps an away housemate’s original share when another member opts out',
  async () => {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: true })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const { purchaseId } = await f.addPurchase('Soap', '40', f.ids.stas, 'GEL', {
        mode: 'equal',
        participants: Object.values(f.ids).map((memberId) => ({ memberId, included: true }))
      })
      await f.client.db
        .update(schema.members)
        .set({ lifecycleStatus: 'away' })
        .where(eq(schema.members.id, f.ids.dima))
      const input = {
        purchaseId,
        billingPeriod: f.period,
        memberId: f.ids.ion,
        position: { kind: 'out' as const }
      }
      const preview = await f.service.previewPurchasePosition(input)
      expect(preview.deltas.has(f.ids.dima)).toBe(false)
      await f.service.changePurchasePosition({ ...input, revision: preview.revision })
      const saved = await f.finance.repository.getParsedPurchase(purchaseId)
      expect(
        saved?.participants?.find((row) => row.memberId === f.ids.dima)?.shareAmountMinor
      ).toBe(1000n)
      expect(saved?.participants?.find((row) => row.memberId === f.ids.ion)?.included).toBe(false)
      expect(preview.shares.get(f.ids.stas)).toBe(1500n)
      await f.client.db
        .update(schema.members)
        .set({ lifecycleStatus: 'away' })
        .where(eq(schema.members.id, f.ids.stas))
      await expect(f.service.previewPurchasePosition(input)).rejects.toThrow()
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'utilities wait for the last approval, then one release survives repeated reads',
  async () => {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: true, utilitiesReminderDay: 1 })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const { purchaseId } = await f.addPurchase('Soap', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Gas', '160', f.ids.stas, 'GEL', f.period)
      const held = await f.service.generateDashboard(f.period)
      expect(held?.purchaseReview?.kind).toBe('utilities')
      expect(held?.utilityBillingPlan).toBeNull()
      expect((await f.service.refreshUtilityBillingPlan(f.period))?.utilityBillingPlan).toBeNull()
      await expect(
        f.service.closePaymentPeriod({
          periodArg: f.period,
          kind: 'utilities',
          memberIds: [f.ids.ion],
          actorMemberId: f.ids.ion
        })
      ).rejects.toMatchObject({ reason: 'state_changed' })
      const gas = held!.ledger.find((row) => row.kind === 'utility')!
      await f.service.recordUtilityVendorPayment({
        periodArg: f.period,
        payerMemberId: f.ids.ion,
        actorMemberId: f.ids.ion,
        utilityBillId: gas.id,
        amountArg: '5.00'
      })
      const afterReceipt = await f.service.generateDashboard(f.period)
      expect(afterReceipt?.purchaseReview?.kind).toBe('utilities')
      expect(afterReceipt?.utilityBillingPlan).toBeNull()
      expect(
        (
          await f.finance.repository.listUtilityVendorPaymentFactsForCycle(
            (await f.finance.repository.getCycleByPeriod(f.period))!.id
          )
        ).map((r) => r.amountMinor)
      ).toEqual([500n])
      const repo = f.finance.repository.purchaseReviews!
      const review = createPurchaseReviewService(repo)
      for (const memberId of Object.values(f.ids)) {
        const viewer = { memberId, billingPeriod: f.period }
        const list = await review.list(viewer)
        if (list.status !== 'pending') throw new Error(list.status)
        const item = list.items.find((p) => p.purchaseId === purchaseId)!
        expect(
          (
            await review.confirm({
              ...viewer,
              purchaseId,
              expectedShareMinor: item.shareMinor,
              expectedCoreVersion: item.coreVersion
            })
          ).status
        ).toBe('saved')
        expect(
          (
            await review.signOff({
              ...viewer,
              totalShareMinor: list.totalShareMinor!,
              currency: list.currency,
              fingerprint: list.fingerprint
            })
          ).status
        ).toBe('saved')
      }
      expect(await repo.getBill(f.period)).toMatchObject({
        status: 'released',
        publishPending: true
      })
      const released = await f.service.generateDashboard(f.period)
      expect(released?.purchaseReview).toBeUndefined()
      expect(released?.utilityBillingPlan).toBeTruthy()
      const bill = await repo.getBill(f.period)
      expect(bill).toMatchObject({ status: 'released', publishPending: true })
      await expect(f.service.closeCycle(f.period)).rejects.toMatchObject({
        reason: 'state_changed'
      })
      await f.service.generateDashboard(f.period)
      expect(await repo.getBill(f.period)).toEqual(bill)
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a rent review leaves utility bills available and disabling it releases rent',
  async () => {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({
          purchaseReviewEnabled: true,
          paymentBalanceAdjustmentPolicy: 'rent',
          utilitiesReminderDay: 1,
          rentWarningDay: 1
        })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      await f.service.setRent('400', 'GEL', f.period)
      await f.addPurchase('Soap', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Gas', '160', f.ids.stas, 'GEL', f.period)
      const held = await f.service.generateDashboard(f.period)
      expect(held?.purchaseReview?.kind).toBe('rent')
      expect(held?.utilityBillingPlan).toBeTruthy()
      await expect(
        f.service.closePaymentPeriod({
          periodArg: f.period,
          kind: 'rent',
          memberIds: [f.ids.ion],
          actorMemberId: f.ids.ion
        })
      ).rejects.toMatchObject({ reason: 'state_changed' })
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: false })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      expect((await f.service.generateDashboard(f.period))?.purchaseReview).toBeUndefined()
      expect(await f.finance.repository.purchaseReviews!.getBill(f.period)).toMatchObject({
        status: 'released',
        publishPending: true
      })
    } finally {
      await f.cleanup()
    }
  }
)

integration('an already issued utility plan is not held when review is enabled later', async () => {
  const f = await fixture()
  try {
    await f.addPurchase('Soap', '40', f.ids.stas, 'GEL')
    await f.service.addUtilityBill('Gas', '160', f.ids.stas, 'GEL', f.period)
    const issued = (await f.service.generateDashboard(f.period))!.utilityBillingPlan!
    await f.client.db
      .update(schema.householdBillingSettings)
      .set({ purchaseReviewEnabled: true })
      .where(eq(schema.householdBillingSettings.householdId, f.householdId))
    const next = await f.service.generateDashboard(f.period)
    expect(next?.purchaseReview).toBeUndefined()
    expect(next?.utilityBillingPlan?.id).toBe(issued.id)
    expect(await f.finance.repository.purchaseReviews!.getBill(f.period)).toMatchObject({
      status: 'released',
      publishPending: false
    })
  } finally {
    await f.cleanup()
  }
})

integration(
  'the next month leaves an outstanding review open and excludes it from overdue amounts',
  async () => {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: true, utilitiesReminderDay: 1 })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      await f.addPurchase('Soap', '40', f.ids.stas, 'GEL')
      await f.service.addUtilityBill('Gas', '160', f.ids.stas, 'GEL', f.period)
      expect((await f.service.generateDashboard(f.period))?.purchaseReview?.kind).toBe('utilities')
      const next = nowInstant()
        .toZonedDateTimeISO('Asia/Tbilisi')
        .add({ months: 1 })
        .toPlainDate()
        .toString()
        .slice(0, 7)
      await f.finance.repository.openCycle(next, 'GEL')
      await f.finance.repository.closeCyclesBeforePeriod(next, nowInstant())
      expect((await f.finance.repository.getCycleByPeriod(f.period))?.closedAt).toBeNull()
      const later = await f.service.generateDashboard(next)
      expect(later!.members.map((m) => m.purchaseOffset.amountMinor)).toEqual([0n, 0n, 0n, 0n])
      expect(later!.ledger.find((e) => e.kind === 'purchase')?.reviewPending).toBe(true)
      expect(
        (await f.service.capturePaymentFundingContext(f.ids.ion, 'utilities', next, 'GEL'))?.debts
      ).toEqual([])
      expect(
        later?.paymentPeriods?.find((p) => p.period === f.period)?.kinds.map((k) => k.kind)
      ).toEqual(['rent'])
      expect(
        later!.members.flatMap((m) => m.overduePayments).filter((item) => item.kind === 'utilities')
      ).toEqual([])
    } finally {
      await f.cleanup()
    }
  }
)

integration(
  'a second publisher waits for delivery and takes over after a failed send',
  async () => {
    const f = await fixture()
    const { repository, close } = createDbProcessedBotMessageRepository(databaseUrl!)
    const key = {
      householdId: f.householdId,
      source: 'payment-instruction',
      sourceMessageKey: 'test'
    }
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    try {
      const first = repository
        .deliverOnce(key, async () => {
          started.resolve()
          await finish.promise
          throw new Error('send failed')
        })
        .catch(() => null)
      await started.promise
      const next = repository.deliverOnce(key, async () => 'delivered')
      try {
        expect(await Promise.race([next, Bun.sleep(100).then(() => 'waiting')])).toBe('waiting')
      } finally {
        finish.resolve()
      }
      expect(await first).toBeNull()
      expect(await next).toEqual({ sent: true, result: 'delivered' })
      expect(await repository.deliverOnce(key, async () => 'again')).toEqual({ sent: false })
    } finally {
      await close()
      await f.cleanup()
    }
  }
)

integration(
  'a reviewed USD purchase is ready to sign on utility close day before rent locks',
  async () => {
    setSystemTime(new Date('2026-11-01T10:00:00Z'))
    try {
      const f = await fixture(2700000n, 2900000n)
      try {
        await f.client.db
          .update(schema.householdBillingSettings)
          .set({ purchaseReviewEnabled: true, utilitiesReminderDay: 1, rentWarningDay: 17 })
          .where(eq(schema.householdBillingSettings.householdId, f.householdId))
        await f.service.setRent('400', 'USD', f.period)
        await f.addPurchase('Soap', '40', f.ids.stas, 'USD')
        await f.service.generateDashboard(f.period)
        const list = await createPurchaseReviewService(f.finance.repository.purchaseReviews!).list({
          billingPeriod: f.period,
          memberId: f.ids.ion
        })
        expect(list).toMatchObject({ status: 'pending', totalShareMinor: 2700n })
        const cycle = (await f.finance.repository.getCycleByPeriod(f.period))!
        expect(await f.finance.repository.getCycleExchangeRate(cycle.id, 'USD', 'GEL')).toBeNull()
        setSystemTime(new Date('2026-11-17T10:00:00Z'))
        const later = await f.service.generateDashboard(f.period)
        expect(later?.rentFxRateMicros).toBe(2900000n)
        expect(later?.ledger.find((row) => row.kind === 'purchase')?.fxRateMicros).toBe(2700000n)
        await f.finance.repository.openCycle('2026-12', 'GEL')
        const december = (await f.finance.repository.getCycleByPeriod('2026-12'))!
        await f.finance.repository.saveCycleExchangeRate({
          cycleId: december.id,
          sourceCurrency: 'USD',
          targetCurrency: 'GEL',
          rateMicros: 3100000n,
          effectiveDate: '2026-12-17',
          source: 'nbg'
        })
        const next = await f.service.generateDashboard('2026-12')
        expect(next?.ledger.find((row) => row.kind === 'purchase')?.fxRateMicros).toBe(2700000n)
      } finally {
        await f.cleanup()
      }
    } finally {
      setSystemTime()
    }
  }
)

integration('a pending chip-in still accepts the reviewed amount next month', async () => {
  setSystemTime(new Date('2026-11-02T10:00:00Z'))
  try {
    const f = await fixture()
    try {
      await f.client.db
        .update(schema.householdBillingSettings)
        .set({ purchaseReviewEnabled: true, utilitiesReminderDay: 1 })
        .where(eq(schema.householdBillingSettings.householdId, f.householdId))
      const { purchaseId } = await f.addPurchase('Shovel', '30', f.ids.stas, 'GEL')
      await f.service.chipIns.execute(f.ids.stas, { action: 'start', purchaseId })
      expect((await f.service.generateDashboard(f.period))?.purchaseReview?.kind).toBe('utilities')
      setSystemTime(new Date('2026-12-03T10:00:00Z'))
      await f.service.ensureExpectedCycle()
      const input = {
        purchaseId,
        memberId: f.ids.ion,
        billingPeriod: f.period,
        position: { kind: 'equal' as const }
      }
      const preview = await f.service.previewPurchasePosition(input)
      const saved = await f.service.changePurchasePosition({ ...input, revision: preview.revision })
      expect(saved.shareMinor).toBe(1000n)
    } finally {
      await f.cleanup()
    }
  } finally {
    setSystemTime()
  }
})

import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'
import { decideAiRequest, type AiBudgetState, type AiRequestDecision } from '@household/domain'

import { createDbAiBudgetRepository } from './ai-budget-repository'
import { createIsolatedSchema } from './isolated-schema.test-fixture'

const databaseUrl = process.env.DATABASE_URL
const testIfDatabase = databaseUrl ? test : test.skip

async function withBudget(
  run: (tools: {
    open: (options?: {
      statementTimeoutMs: number
    }) => ReturnType<typeof createDbAiBudgetRepository>
    days: () => Promise<Record<string, bigint>>
    /** Takes the budget lock as another process would; returns its release. */
    holdLock: () => Promise<() => Promise<void>>
  }) => Promise<void>
) {
  const isolated = await createIsolatedSchema(databaseUrl!, [
    'ai_spend_days',
    'ai_settings',
    'ai_budget_reports'
  ])
  const client = isolated.connect(() => createDbClient(databaseUrl!, { dedicated: true, max: 1 }))
  try {
    await run({
      open: (options) => isolated.connect(() => createDbAiBudgetRepository(databaseUrl!, options)),
      holdLock: async () => {
        const locked = Promise.withResolvers<void>()
        const done = Promise.withResolvers<void>()
        const holder = isolated.connect(() =>
          createDbClient(databaseUrl!, { dedicated: true, max: 1 })
        )
        const held = holder.db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ai_budget'))`)
          locked.resolve()
          await done.promise
        })
        await locked.promise
        return async () => {
          done.resolve()
          await held
          await holder.close()
        }
      },
      days: async () =>
        Object.fromEntries(
          (await client.db.select().from(schema.aiSpendDays)).map((row) => [
            row.day,
            row.spentMicroUsd
          ])
        )
    })
  } finally {
    await client.close()
    await isolated.drop()
  }
}

const day = '2026-12-05'
const take = (amountMicroUsd: bigint) => (): AiRequestDecision => ({
  status: 'reserved',
  model: 'gpt-6-luna',
  amountMicroUsd,
  economyBecause: null
})
// Worst case: Terra 10000 micro-dollars, Luna 1000.
const decide = (state: AiBudgetState) =>
  decideAiRequest(state, {
    role: 'assistant',
    maxInputTokens: () => 4000,
    maxOutputTokens: 1000
  })

testIfDatabase('sums spend by UTC day and month, starting from the defaults', async () => {
  await withBudget(async ({ open, days }) => {
    const { repository, close } = open()
    for (const [spentOn, amount] of [
      ['2026-11-30', 1n],
      ['2026-12-01', 10n],
      ['2026-12-31', 100n],
      ['2026-12-31', 200n],
      ['2027-01-01', 1000n]
    ] as const) {
      await repository.reserve(() => spentOn, take(amount))
    }

    expect(await repository.getState('2026-12-31')).toEqual({
      mainModel: 'gpt-6.1-terra',
      monthlyLimitMicroUsd: 1_000_000n,
      revision: 0,
      monthSpentMicroUsd: 310n,
      daySpentMicroUsd: 300n
    })
    expect(await repository.getState('2027-01-02')).toMatchObject({
      monthSpentMicroUsd: 1000n,
      daySpentMicroUsd: 0n
    })

    const refusal = { status: 'refused', period: 'day' } as const
    expect(
      await repository.reserve(
        () => day,
        () => refusal
      )
    ).toEqual({
      decision: refusal,
      revision: 0,
      day
    })
    expect(Object.keys(await days())).not.toContain(day)
    await close()
  })
})

testIfDatabase('concurrent requests from two processes choose models within the caps', async () => {
  await withBudget(async ({ open, days }) => {
    const clients = [open(), open()]
    const results = await Promise.all(
      Array.from({ length: 70 }, (_, index) =>
        clients[index % 2]!.repository.reserve(() => day, decide)
      )
    )
    const count = (key: string) =>
      results.filter(({ decision }) =>
        decision.status === 'reserved' ? decision.model === key : decision.status === key
      ).length
    expect([count('gpt-6.1-terra'), count('gpt-6-luna'), count('refused')]).toEqual([10, 50, 10])
    expect(await days()).toEqual({ [day]: 150_000n })
    await Promise.all(clients.map((client) => client.close()))
  })
})

testIfDatabase('settles down or up, and keeps spend and settings across a restart', async () => {
  await withBudget(async ({ open, days }) => {
    const before = open()
    await before.repository.reserve(() => day, take(40n))
    await before.repository.reserve(() => day, take(40n))
    await before.repository.settle({ day, reservedMicroUsd: 40n, actualMicroUsd: 5n })
    await before.repository.settle({ day, reservedMicroUsd: 40n, actualMicroUsd: 50n })
    await before.repository.updateSettings({ mainModel: 'gpt-6.2-sol' })
    await before.repository.updateSettings({ monthlyLimitMicroUsd: 2_500_000n })
    // Saving the sheet without touching these is not a change.
    await before.repository.updateSettings({
      mainModel: 'gpt-6.2-sol',
      monthlyLimitMicroUsd: 2_500_000n
    })
    await before.close()

    const after = open()
    expect(await days()).toEqual({ [day]: 55n })
    expect(await after.repository.getState(day)).toEqual({
      mainModel: 'gpt-6.2-sol',
      monthlyLimitMicroUsd: 2_500_000n,
      revision: 2,
      monthSpentMicroUsd: 55n,
      daySpentMicroUsd: 55n
    })
    await after.close()
  })
})

testIfDatabase('the limit pauses and resumes the very next request', async () => {
  await withBudget(async ({ open }) => {
    const bot = open()
    const admin = open()
    await bot.repository.reserve(() => day, take(80_000n))
    const next = async () => {
      const { decision } = await bot.repository.reserve(() => day, decide)
      return decision.status === 'reserved' ? decision.model : decision.period
    }

    expect(await next()).toBe('gpt-6.1-terra')
    await admin.repository.updateSettings({ monthlyLimitMicroUsd: 500_000n })
    expect(await next()).toBe('day')
    await admin.repository.updateSettings({ monthlyLimitMicroUsd: 1_000_000n })
    expect(await next()).toBe('gpt-6.1-terra')
    await Promise.all([bot.close(), admin.close()])
  })
})

testIfDatabase('reports an event once per period and settings', async () => {
  await withBudget(async ({ open }) => {
    const { repository, close } = open()
    const report = (event: 'economy' | 'paused', period: string, revision = 0) =>
      repository.reportOnce({ event, period, revision })

    expect((await Promise.all([report('paused', day), report('paused', day)])).toSorted()).toEqual([
      false,
      true
    ])
    expect(await report('economy', day)).toBe(true)
    expect(await report('paused', '2026-12')).toBe(true)
    expect(await report('paused', '2026-12-06')).toBe(true)
    expect(await report('paused', day, 1)).toBe(true)
    expect(await report('paused', day, 1)).toBe(false)
    await close()
  })
})

testIfDatabase('books a request to the day it was let through, not the day it queued', async () => {
  await withBudget(async ({ open, days, holdLock }) => {
    const { repository, close } = open()
    let today = '2026-12-31'
    const release = await holdLock()
    const waiting = repository.reserve(() => today, take(7n))
    await Bun.sleep(50)
    today = '2027-01-01'
    await release()

    expect((await waiting).day).toBe('2027-01-01')
    expect(await days()).toEqual({ '2027-01-01': 7n })
    await close()
  })
})

testIfDatabase('gives up on a lock that is never released, and recovers', async () => {
  await withBudget(async ({ open, days, holdLock }) => {
    const { repository, close } = open({ statementTimeoutMs: 100 })
    await repository.reserve(() => day, take(40n))
    const release = await holdLock()
    await expect(repository.reserve(() => day, take(1n))).rejects.toThrow()
    await expect(
      repository.settle({ day, reservedMicroUsd: 40n, actualMicroUsd: 5n })
    ).rejects.toThrow()
    await release()

    // Neither refusal left a trace, and the unsettled request still counts in full.
    expect(await days()).toEqual({ [day]: 40n })
    await repository.reserve(() => day, take(1n))
    expect(await days()).toEqual({ [day]: 41n })
    await close()
  })
})

import { and, eq, gte, lt, sql } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'
import {
  AI_DEFAULT_MODEL,
  AI_DEFAULT_MONTHLY_LIMIT_MICRO_USD,
  isAiModel,
  type AiBudgetState
} from '@household/domain'
import type { AiBudgetRepository } from '@household/ports'

const { aiBudgetReports, aiSettings, aiSpendDays } = schema

type Database = ReturnType<typeof createDbClient>['db']
type Executor = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

async function readSettings(executor: Executor) {
  const [row] = await executor.select().from(aiSettings).limit(1)
  return {
    mainModel: isAiModel(row?.mainModel) ? row.mainModel : AI_DEFAULT_MODEL,
    monthlyLimitMicroUsd: row?.monthlyLimitMicroUsd ?? AI_DEFAULT_MONTHLY_LIMIT_MICRO_USD,
    revision: row?.revision ?? 0
  }
}

async function readState(executor: Executor, day: string): Promise<AiBudgetState> {
  const monthStart = `${day.slice(0, 7)}-01`
  const settings = await readSettings(executor)
  const [spent] = await executor
    .select({
      month: sql<string>`coalesce(sum(${aiSpendDays.spentMicroUsd}), 0)`,
      day: sql<string>`coalesce(sum(${aiSpendDays.spentMicroUsd}) filter (where ${aiSpendDays.day} = ${day}), 0)`
    })
    .from(aiSpendDays)
    .where(
      and(
        gte(aiSpendDays.day, monthStart),
        lt(aiSpendDays.day, sql`(${monthStart}::date + interval '1 month')::date`)
      )
    )
  return {
    ...settings,
    monthSpentMicroUsd: BigInt(spent!.month),
    daySpentMicroUsd: BigInt(spent!.day)
  }
}

/** Longer than any healthy wait for the lock, short enough not to hold up a chat. */
const STATEMENT_TIMEOUT_MS = 3_000

export function createDbAiBudgetRepository(
  databaseUrl: string,
  options: { statementTimeoutMs?: number } = {}
): {
  repository: AiBudgetRepository
  close: () => Promise<void>
} {
  const { db, close } = createDbClient(databaseUrl)

  // Every write holds this lock: the caps cover sums over rows that may not exist yet.
  const timeout = String(options.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS)
  async function lock(tx: Executor) {
    await tx.execute(sql`select set_config('statement_timeout', ${timeout}, true)`)
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ai_budget'))`)
  }

  const repository: AiBudgetRepository = {
    getState: (day) => readState(db, day),

    reserve(today, decide) {
      return db.transaction(async (tx) => {
        await lock(tx)
        const day = today()
        const state = await readState(tx, day)
        const decision = decide(state)
        if (decision.status === 'reserved') {
          await tx
            .insert(aiSpendDays)
            .values({ day, spentMicroUsd: decision.amountMicroUsd })
            .onConflictDoUpdate({
              target: aiSpendDays.day,
              set: { spentMicroUsd: sql`${aiSpendDays.spentMicroUsd} + ${decision.amountMicroUsd}` }
            })
        }
        return { decision, revision: state.revision, day }
      })
    },

    async settle(input) {
      const delta = input.actualMicroUsd - input.reservedMicroUsd
      await db.transaction(async (tx) => {
        await lock(tx)
        await tx
          .update(aiSpendDays)
          .set({ spentMicroUsd: sql`${aiSpendDays.spentMicroUsd} + ${delta}` })
          .where(eq(aiSpendDays.day, input.day))
      })
    },

    async updateSettings(input) {
      await db.transaction(async (tx) => {
        await lock(tx)
        const current = await readSettings(tx)
        const mainModel = input.mainModel ?? current.mainModel
        const monthlyLimitMicroUsd = input.monthlyLimitMicroUsd ?? current.monthlyLimitMicroUsd
        if (
          mainModel === current.mainModel &&
          monthlyLimitMicroUsd === current.monthlyLimitMicroUsd
        ) {
          return
        }
        const next = { mainModel, monthlyLimitMicroUsd, revision: current.revision + 1 }
        await tx
          .insert(aiSettings)
          .values(next)
          .onConflictDoUpdate({
            target: aiSettings.id,
            set: { ...next, updatedAt: sql`now()` }
          })
      })
    },

    async reportOnce(input) {
      const reported = await db
        .insert(aiBudgetReports)
        .values({
          event: input.event,
          period: input.period,
          settingsRevision: input.revision
        })
        .onConflictDoNothing()
        .returning({ event: aiBudgetReports.event })
      return reported.length > 0
    }
  }

  return { repository, close }
}

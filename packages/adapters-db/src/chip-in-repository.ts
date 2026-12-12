import { and, asc, eq, sql } from 'drizzle-orm'
import { createDbClient, schema } from '@household/db'
import type { ChipInAsk, ChipInChoice } from '@household/domain'
import { isDeepStrictEqual } from 'node:util'
import { FinanceWriteRefusedError, type ChipInWrite, type ChipInRepository } from '@household/ports'

type Db = Pick<ReturnType<typeof createDbClient>['db'], 'select' | 'insert' | 'delete' | 'update'>

/** The columns that store a chip-in ask. */
export function chipInAskColumns(ask: ChipInAsk) {
  return {
    askKind: ask.kind,
    askDenominator: ask.kind === 'fraction' ? ask.denominator : null,
    askAmountMinor: ask.kind === 'amount' ? ask.amountMinor : null
  }
}

function askOf(row: typeof schema.purchaseChipIns.$inferSelect): ChipInAsk {
  if (row.askKind === 'fraction' && row.askDenominator !== null)
    return { kind: 'fraction', denominator: row.askDenominator }
  if (row.askKind === 'amount' && row.askAmountMinor !== null)
    return { kind: 'amount', amountMinor: row.askAmountMinor }
  return { kind: 'none' }
}

function choiceOf(row: typeof schema.purchaseChipInChoices.$inferSelect): ChipInChoice {
  if (row.choice === 'amount' && row.amountMinor !== null)
    return { kind: 'amount', amountMinor: row.amountMinor }
  return row.choice === 'equal' ? { kind: 'equal' } : { kind: 'declined' }
}

export function createChipInRepository(db: Db, householdId: string): ChipInRepository {
  const chipIns = schema.purchaseChipIns
  const choices = schema.purchaseChipInChoices
  const owned = (purchaseId: string) =>
    and(eq(chipIns.householdId, householdId), eq(chipIns.purchaseMessageId, purchaseId))

  return {
    async getChipIn(purchaseId) {
      const [row] = await db.select().from(chipIns).where(owned(purchaseId)).limit(1)
      if (!row) return null
      const answers = await db
        .select()
        .from(choices)
        .where(eq(choices.purchaseMessageId, purchaseId))
        .orderBy(asc(choices.updatedAt), asc(choices.memberId))
      return {
        purchaseId: row.purchaseMessageId,
        ask: askOf(row),
        choices: answers.map((answer) => ({
          memberId: answer.memberId,
          choice: choiceOf(answer),
          updatedAt: answer.updatedAt.toISOString()
        })),
        createdAt: row.createdAt.toISOString()
      }
    },

    async listChipInPurchaseIds() {
      const rows = await db
        .select({ purchaseId: chipIns.purchaseMessageId })
        .from(chipIns)
        .where(eq(chipIns.householdId, householdId))
      return rows.map((row) => row.purchaseId)
    },

    async startChipIn(input) {
      const inserted = await db
        .insert(chipIns)
        .values({
          purchaseMessageId: input.purchaseId,
          householdId,
          ...chipInAskColumns(input.ask)
        })
        .onConflictDoNothing()
        .returning({ id: chipIns.purchaseMessageId })
      return inserted.length === 1
    },

    async setChipInAsk(input) {
      await db
        .update(chipIns)
        .set({ ...chipInAskColumns(input.ask), updatedAt: sql`now()` })
        .where(owned(input.purchaseId))
    },

    async setChipInChoice(input) {
      const [chipIn] = await db
        .select({ id: chipIns.purchaseMessageId })
        .from(chipIns)
        .where(owned(input.purchaseId))
        .limit(1)
      if (!chipIn) return
      if (input.choice === null) {
        await db
          .delete(choices)
          .where(
            and(
              eq(choices.purchaseMessageId, input.purchaseId),
              eq(choices.memberId, input.memberId)
            )
          )
        return
      }
      const values = {
        choice: input.choice.kind,
        amountMinor: input.choice.kind === 'amount' ? input.choice.amountMinor : null
      }
      await db
        .insert(choices)
        .values({ purchaseMessageId: input.purchaseId, memberId: input.memberId, ...values })
        .onConflictDoUpdate({
          target: [choices.purchaseMessageId, choices.memberId],
          set: { ...values, updatedAt: sql`now()` }
        })
    },

    async deleteChipIn(purchaseId) {
      const rows = await db
        .delete(chipIns)
        .where(owned(purchaseId))
        .returning({ id: chipIns.purchaseMessageId })
      return rows.length === 1
    }
  }
}

/** Runs under the purchase and cycle locks, in the transaction replacing its split. */
export async function applyChipInWrite(
  tx: Db,
  householdId: string,
  purchaseId: string,
  period: string | null,
  write: ChipInWrite
) {
  const changed = () => new FinanceWriteRefusedError('Chip-in changed', 'state_changed')
  if (!period || period < write.openPeriod) throw changed()
  const cycles = await tx
    .select({ period: schema.billingCycles.period, closedAt: schema.billingCycles.closedAt })
    .from(schema.billingCycles)
    .where(
      and(
        eq(schema.billingCycles.householdId, householdId),
        sql`${schema.billingCycles.period} in (${write.openPeriod}, ${period})`
      )
    )
  if (!cycles.some((c) => c.period === write.openPeriod) || cycles.some((c) => c.closedAt !== null))
    throw changed()

  const active = await tx
    .select({ id: schema.members.id })
    .from(schema.members)
    .where(
      and(eq(schema.members.householdId, householdId), eq(schema.members.lifecycleStatus, 'active'))
    )
    .orderBy(schema.members.id)
    .for('share')
  if (
    !isDeepStrictEqual(
      active.map((m) => m.id),
      write.activeMemberIds.toSorted()
    )
  )
    throw changed()
  const repo = createChipInRepository(tx, householdId)
  if (!isDeepStrictEqual(await repo.getChipIn(purchaseId), write.previous)) throw changed()
  const { change } = write
  switch (change.action) {
    case 'start':
      if (!(await repo.startChipIn({ purchaseId, ask: change.ask }))) throw changed()
      break
    case 'ask':
      await repo.setChipInAsk({ purchaseId, ask: change.ask })
      break
    case 'choose':
      await repo.setChipInChoice({ purchaseId, memberId: change.memberId, choice: change.choice })
      break
    case 'stop':
      if (!(await repo.deleteChipIn(purchaseId))) throw changed()
      break
  }
}

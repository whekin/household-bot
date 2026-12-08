import { and, asc, eq, sql } from 'drizzle-orm'
import { createDbClient, schema } from '@household/db'
import type { ChipInAsk, ChipInChoice } from '@household/domain'
import type { ChipInRepository } from '@household/ports'

type Db = ReturnType<typeof createDbClient>['db']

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

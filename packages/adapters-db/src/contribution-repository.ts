import { and, eq } from 'drizzle-orm'
import { createDbClient, schema } from '@household/db'
import type { ContributionRepository, UtilityContribution } from '@household/ports'

type Db = ReturnType<typeof createDbClient>['db']
type StoredShare = { memberId: string; amountMinor: string }

function map(row: typeof schema.utilityContributions.$inferSelect): UtilityContribution {
  return {
    id: row.id,
    memberId: row.memberId,
    amountMinor: row.amountMinor,
    currency: row.currency as UtilityContribution['currency'],
    period: row.period,
    note: row.note,
    shares: (row.shares as StoredShare[]).map((share) => ({
      memberId: share.memberId,
      amountMinor: BigInt(share.amountMinor)
    })),
    vendorPaymentFactId: row.vendorPaymentFactId,
    createdAt: row.createdAt.toISOString()
  }
}

/** The stored form of a contribution's per-member split. */
export const storedShares = (shares: UtilityContribution['shares']): StoredShare[] =>
  shares.map((share) => ({ memberId: share.memberId, amountMinor: share.amountMinor.toString() }))

const sameShares = (left: UtilityContribution['shares'], right: UtilityContribution['shares']) =>
  left.length === right.length &&
  left.every(
    (share, index) =>
      share.memberId === right[index]!.memberId && share.amountMinor === right[index]!.amountMinor
  )

export function createContributionRepository(db: Db, householdId: string): ContributionRepository {
  const table = schema.utilityContributions
  return {
    async listContributions() {
      return (
        await db
          .select()
          .from(table)
          .where(eq(table.householdId, householdId))
          .orderBy(table.createdAt, table.id)
      ).map(map)
    },
    async addContribution(input) {
      const inserted = await db
        .insert(table)
        .values({
          id: input.id,
          householdId,
          memberId: input.memberId,
          amountMinor: input.amountMinor,
          currency: input.currency,
          period: input.period,
          note: input.note,
          shares: storedShares(input.shares)
        })
        .onConflictDoNothing()
        .returning()
      if (inserted[0]) return map(inserted[0])
      const [existing] = await db
        .select()
        .from(table)
        .where(and(eq(table.id, input.id), eq(table.householdId, householdId)))
      if (!existing) throw new Error('Contribution identifier already used')
      const record = map(existing)
      if (
        record.memberId !== input.memberId ||
        record.amountMinor !== input.amountMinor ||
        record.currency !== input.currency ||
        record.period !== input.period ||
        record.note !== input.note ||
        !sameShares(record.shares, input.shares)
      )
        throw new Error('Contribution identifier already used for different details')
      return record
    },
    async deleteContribution(id) {
      const rows = await db
        .delete(table)
        .where(and(eq(table.householdId, householdId), eq(table.id, id)))
        .returning({ id: table.id })
      return rows.length === 1
    }
  }
}

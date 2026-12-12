import { and, eq } from 'drizzle-orm'
import { createDbClient, schema } from '@household/db'
import type { ContributionRepository, UtilityContribution } from '@household/ports'
import { FinanceWriteRefusedError } from '@household/ports'

type Db = Omit<ReturnType<typeof createDbClient>['db'], '$client'>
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
    async addContribution(input, expected) {
      const inserted = await db.transaction(async (tx) => {
        if (expected) {
          // A bill payment saving its gift locks the same month: one waits for the other.
          const [cycle] = await tx
            .select({
              id: schema.billingCycles.id,
              period: schema.billingCycles.period,
              closedAt: schema.billingCycles.closedAt
            })
            .from(schema.billingCycles)
            .where(
              and(
                eq(schema.billingCycles.householdId, householdId),
                eq(schema.billingCycles.id, expected.cycleId)
              )
            )
            .for('update')
          if (!cycle) throw new Error('The month is missing')
          const [already] = await tx
            .select({ id: table.id })
            .from(table)
            .where(and(eq(table.id, input.id), eq(table.householdId, householdId)))
          if (!already) {
            // The month may have closed since the check: a closed bill takes no more.
            if (cycle.closedAt || cycle.period !== input.period)
              throw new FinanceWriteRefusedError(
                'The bill changed meanwhile; check the new amounts',
                'state_changed'
              )
            const facts = await tx
              .select({ id: schema.utilityVendorPaymentFacts.id })
              .from(schema.utilityVendorPaymentFacts)
              .where(
                and(
                  eq(schema.utilityVendorPaymentFacts.householdId, householdId),
                  eq(schema.utilityVendorPaymentFacts.cycleId, expected.cycleId)
                )
              )
            const contributions = await tx
              .select({ id: table.id })
              .from(table)
              .where(and(eq(table.householdId, householdId), eq(table.period, input.period)))
            const same = (now: readonly { id: string }[], then: readonly string[]) =>
              now.length === then.length && now.every((row) => then.includes(row.id))
            if (!same(facts, expected.factIds) || !same(contributions, expected.contributionIds))
              throw new FinanceWriteRefusedError(
                'The bill changed meanwhile; check the new amounts',
                'state_changed'
              )
          }
        }
        return tx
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
      })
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

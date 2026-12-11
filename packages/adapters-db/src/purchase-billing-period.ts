import type { createDbClient } from '@household/db'
import { schema } from '@household/db'
import { instantFromDatabaseValue, purchaseBillingPeriod, type Instant } from '@household/domain'
import { and, eq, inArray } from 'drizzle-orm'

// A client or a transaction: it only reads, or takes row locks.
type Db = Pick<ReturnType<typeof createDbClient>['db'], 'select'>
type Writer = Pick<ReturnType<typeof createDbClient>['db'], 'select' | 'insert'>

/**
 * The bill (YYYY-MM) a purchase confirmed at `at` goes into, under the household's
 * close day as it is right now. Stored on the purchase when it is confirmed, so a
 * later change of settings never moves it. Null when the household has no settings
 * yet; readers then fall back to the same rule.
 */
export async function billingPeriodForPurchaseConfirmedAt(
  db: Db,
  householdId: string,
  at: Instant
): Promise<string | null> {
  const rows = await db
    .select({
      timezone: schema.householdBillingSettings.timezone,
      closeDay: schema.householdBillingSettings.utilitiesReminderDay
    })
    .from(schema.householdBillingSettings)
    .where(eq(schema.householdBillingSettings.householdId, householdId))
    .limit(1)
  const settings = rows[0]
  return settings
    ? purchaseBillingPeriod({
        recordedAt: at,
        timezone: settings.timezone,
        closeDay: settings.closeDay
      }).toString()
    : null
}

/**
 * The bill a purchase is in, as the finance service reads it: its override, else the
 * bill stored when it was confirmed, else the one its recording time falls into. Null
 * only when the household has no settings.
 */
export async function purchaseEffectiveBillingPeriod(
  db: Db,
  householdId: string,
  purchase: { billingPeriod: string | null; billingPeriodOverride: string | null; recordedAt: Date }
): Promise<string | null> {
  return (
    purchase.billingPeriodOverride ??
    purchase.billingPeriod ??
    billingPeriodForPurchaseConfirmedAt(
      db,
      householdId,
      instantFromDatabaseValue(purchase.recordedAt)!
    )
  )
}

/**
 * Share-locks the purchase review rows of the bills a purchase write changes the items
 * of, in period order. Taken right after the purchase row and before `billing_cycles`
 * (HOUSEBOT-101 lock order), so a release deciding on those bills (`withBillReview`,
 * which holds the row exclusively) either sees this write committed or makes it wait
 * until the bill is out.
 *
 * By default only existing rows are locked. A bill with no row yet needs none:
 * `withBillReview` creates and locks the row before it reads anything, so a write that
 * found no row either committed before the release's reads, and is seen, or commits
 * after them, and is then a change after the release like any other (the correction
 * path).
 *
 * `ensure` creates missing rows first. A write that also records a review
 * (`writePurchaseReview` with `purchaseLock: 'update'`) needs it: creating the row later,
 * after its `billing_cycles` locks, could wait on another check's uncommitted insert of
 * the same row while that check waits on those cycles.
 */
export async function shareLockPurchaseReviewBills(
  db: Writer,
  householdId: string,
  billingPeriods: readonly (string | null)[],
  options: { ensure?: boolean } = {}
): Promise<void> {
  const periods = [
    ...new Set(billingPeriods.filter((period): period is string => period !== null))
  ].sort()
  if (periods.length === 0) return
  if (options.ensure) {
    await db
      .insert(schema.purchaseReviewBills)
      .values(periods.map((billingPeriod) => ({ householdId, billingPeriod })))
      .onConflictDoNothing({
        target: [schema.purchaseReviewBills.householdId, schema.purchaseReviewBills.billingPeriod]
      })
  }
  await db
    .select({ billingPeriod: schema.purchaseReviewBills.billingPeriod })
    .from(schema.purchaseReviewBills)
    .where(
      and(
        eq(schema.purchaseReviewBills.householdId, householdId),
        inArray(schema.purchaseReviewBills.billingPeriod, periods)
      )
    )
    .orderBy(schema.purchaseReviewBills.billingPeriod)
    .for('share')
}

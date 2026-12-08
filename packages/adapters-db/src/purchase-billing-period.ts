import type { createDbClient } from '@household/db'
import { schema } from '@household/db'
import { purchaseBillingPeriod, type Instant } from '@household/domain'
import { eq } from 'drizzle-orm'

// A client or a transaction: it only reads.
type Db = Pick<ReturnType<typeof createDbClient>['db'], 'select'>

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

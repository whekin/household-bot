import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { createDbClient, schema } from '@household/db'
import {
  DomainError,
  instantFromDatabaseValue,
  instantToDate,
  Money,
  purchaseSplitShares,
  type CurrencyCode
} from '@household/domain'
import type {
  PurchaseReviewBillItem,
  PurchaseReviewBillRefusal,
  PurchaseReviewBillRow,
  PurchaseReviewBillScope,
  PurchaseReviewRepository,
  PurchaseReviewRow,
  PurchaseReviewSignOffRow,
  SavePurchaseReviewInput,
  SavePurchaseReviewResult
} from '@household/ports'

import { purchaseEffectiveBillingPeriod } from './purchase-billing-period'

type Db = Omit<ReturnType<typeof createDbClient>['db'], '$client'>
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

const reviews = schema.purchaseReviews
const signOffs = schema.purchaseReviewSignoffs
const bills = schema.purchaseReviewBills
const purchases = schema.purchaseMessages

function reviewOf(row: typeof reviews.$inferSelect): PurchaseReviewRow {
  return {
    purchaseId: row.purchaseMessageId,
    memberId: row.memberId,
    coreVersion: row.coreVersion,
    seenShareMinor: row.seenShareMinor,
    status: row.status === 'disputed' ? 'disputed' : 'confirmed',
    note: row.note,
    updatedAt: instantFromDatabaseValue(row.updatedAt)!
  }
}

function signOffOf(row: typeof signOffs.$inferSelect): PurchaseReviewSignOffRow {
  return {
    billingPeriod: row.billingPeriod,
    memberId: row.memberId,
    fingerprint: row.fingerprint,
    totalShareMinor: row.totalShareMinor,
    signedAt: instantFromDatabaseValue(row.signedAt)!
  }
}

function billOf(row: typeof bills.$inferSelect): PurchaseReviewBillRow {
  return {
    billingPeriod: row.billingPeriod,
    status: row.status === 'released' ? 'released' : 'pending',
    releasedAt: instantFromDatabaseValue(row.releasedAt),
    publishPending: row.publishPending,
    ...(row.purchaseRate ? { purchaseRate: row.purchaseRate } : {}),
    card:
      row.cardChatId && row.cardMessageId
        ? { chatId: row.cardChatId, threadId: row.cardThreadId, messageId: row.cardMessageId }
        : null
  }
}

/**
 * The bill's review row, created pending when missing, locked shared (a check or a
 * sign-off) or exclusively (a release).
 */
async function lockReviewBill(
  tx: Tx,
  householdId: string,
  billingPeriod: string,
  mode: 'share' | 'update'
) {
  await tx
    .insert(bills)
    .values({ householdId, billingPeriod })
    .onConflictDoNothing({ target: [bills.householdId, bills.billingPeriod] })
  const [row] = await tx
    .select()
    .from(bills)
    .where(and(eq(bills.householdId, householdId), eq(bills.billingPeriod, billingPeriod)))
    .for(mode)
  return row!
}

/**
 * Locks the bill's review row shared, then its month (`billing_cycles`), and says why
 * the bill no longer takes checks, if it does not. A month not opened yet is open.
 *
 * With `existing`, the row is not created: the caller's transaction must have created
 * and locked it already (`shareLockPurchaseReviewBills` with `ensure`).
 */
async function openReviewBill(
  tx: Tx,
  householdId: string,
  billingPeriod: string,
  options: { existing?: boolean } = {}
): Promise<PurchaseReviewBillRefusal | null> {
  const bill = options.existing
    ? (
        await tx
          .select()
          .from(bills)
          .where(and(eq(bills.householdId, householdId), eq(bills.billingPeriod, billingPeriod)))
          .for('share')
      )[0]
    : await lockReviewBill(tx, householdId, billingPeriod, 'share')
  if (!bill) {
    throw new Error(
      `Purchase review row for ${billingPeriod} must be created and locked first ` +
        '(shareLockPurchaseReviewBills with ensure, right after the purchase row)'
    )
  }
  if (bill.status === 'released') return { status: 'released' }
  const [cycle] = await tx
    .select({ closedAt: schema.billingCycles.closedAt })
    .from(schema.billingCycles)
    .where(
      and(
        eq(schema.billingCycles.householdId, householdId),
        eq(schema.billingCycles.period, billingPeriod)
      )
    )
    .for('share')
  return cycle?.closedAt ? { status: 'closed' } : null
}

async function memberInHousehold(tx: Tx, householdId: string, memberId: string) {
  const [row] = await tx
    .select({ id: schema.members.id })
    .from(schema.members)
    .where(and(eq(schema.members.householdId, householdId), eq(schema.members.id, memberId)))
    .limit(1)
  return row !== undefined
}

async function reviewSettings(tx: Tx, householdId: string) {
  const [settings] = await tx
    .select()
    .from(schema.householdBillingSettings)
    .where(eq(schema.householdBillingSettings.householdId, householdId))
    .for('share')
  return {
    enabled:
      settings?.purchaseReviewEnabled === true &&
      settings.paymentBalanceAdjustmentPolicy !== 'separate',
    kind:
      settings?.paymentBalanceAdjustmentPolicy === 'rent'
        ? ('rent' as const)
        : ('utilities' as const),
    currency: settings?.settlementCurrency ?? 'GEL',
    timezone: settings?.timezone ?? 'Asia/Tbilisi',
    closeDay: settings?.utilitiesReminderDay ?? 1
  }
}

type ParticipantRow = { memberId: string; included: number; shareAmountMinor: bigint | null }

async function activeMemberIds(tx: Tx, householdId: string) {
  const rows = await tx
    .select({ id: schema.members.id })
    .from(schema.members)
    .where(
      and(eq(schema.members.householdId, householdId), eq(schema.members.lifecycleStatus, 'active'))
    )
  return rows.map((row) => row.id)
}

/**
 * Each member's share of a purchase now, in the purchase's currency, read the way the
 * settlement reads it: the ticked members' fixed amounts when any is set, else an even
 * split between the ticked ones (remainder by ascending member id), and for a purchase
 * with nobody ticked an even split between the household's active members. Null when a
 * stored share is negative.
 */
function purchaseSharesNow(
  purchase: { amountMinor: bigint; currency: string },
  participants: readonly ParticipantRow[],
  activeIds: readonly string[]
): Map<string, bigint> | null {
  const ticked = participants.filter((row) => row.included !== 0)
  const total = Money.fromMinor(purchase.amountMinor, purchase.currency as CurrencyCode)
  const fixed = ticked.filter((row) => row.shareAmountMinor !== null)
  try {
    if (fixed.length > 0) {
      return purchaseSplitShares({
        total,
        split: {
          mode: 'custom_amounts',
          shares: new Map(fixed.map((row) => [row.memberId, row.shareAmountMinor!]))
        }
      })
    }
    const includedIds = ticked.length > 0 ? ticked.map((row) => row.memberId) : activeIds
    if (includedIds.length === 0) return new Map()
    return purchaseSplitShares({ total, split: { mode: 'equal', includedIds } })
  } catch (error) {
    if (error instanceof DomainError) return null
    throw error
  }
}

async function participantRows(tx: Tx, purchaseIds: readonly string[]) {
  if (purchaseIds.length === 0) return []
  return tx
    .select({
      purchaseId: schema.purchaseMessageParticipants.purchaseMessageId,
      memberId: schema.purchaseMessageParticipants.memberId,
      included: schema.purchaseMessageParticipants.included,
      shareAmountMinor: schema.purchaseMessageParticipants.shareAmountMinor
    })
    .from(schema.purchaseMessageParticipants)
    .where(inArray(schema.purchaseMessageParticipants.purchaseMessageId, [...purchaseIds]))
}

/**
 * Saves a member's check of a purchase inside `tx`.
 *
 * Lock order: the purchase row, then the bill's review row, then `billing_cycles`.
 *
 * - `purchaseLock: 'share'` (a plain confirm or objection): other members' checks of the
 *   same purchase do not wait for each other, and an edit waits for this write or makes
 *   it stale.
 * - `purchaseLock: 'update'`, for a write that also changes the purchase or its split:
 *   the row is taken exclusively up front, so two such writes queue instead of both
 *   holding a share lock and deadlocking on the upgrade. It is `FOR NO KEY UPDATE`, the
 *   lock an `UPDATE` takes, so rows that only reference the purchase (participants,
 *   reviews, payment allocations) can still be inserted meanwhile. Such a write locks
 *   `billing_cycles` before it gets here, so it must have created and share-locked the
 *   bill's review row right after the purchase row (`shareLockPurchaseReviewBills` with
 *   `ensure`, or the finance write's `ensureReviewBill`); this mode only re-reads it and
 *   throws when it is missing.
 *
 * The client's core version and share are checked against the purchase as stored, and
 * the share stored is the one computed here.
 */
export async function writePurchaseReview(
  tx: Tx,
  householdId: string,
  input: SavePurchaseReviewInput,
  options: { purchaseLock: 'share' | 'update' } = { purchaseLock: 'share' }
): Promise<SavePurchaseReviewResult> {
  const [purchase] = await tx
    .select({
      id: purchases.id,
      coreVersion: purchases.coreVersion,
      amountMinor: purchases.parsedAmountMinor,
      currency: purchases.parsedCurrency,
      billingPeriod: purchases.billingPeriod,
      billingPeriodOverride: purchases.billingPeriodOverride,
      recordedAt: purchases.ingestedAt
    })
    .from(purchases)
    .where(
      and(
        eq(purchases.householdId, householdId),
        eq(purchases.id, input.purchaseId),
        eq(purchases.processingStatus, 'confirmed')
      )
    )
    .for(options.purchaseLock === 'update' || input.memberDecision ? 'no key update' : 'share')
  if (!purchase || purchase.amountMinor === null || purchase.currency === null) {
    return { status: 'not_found' }
  }
  if (!(await memberInHousehold(tx, householdId, input.memberId))) return { status: 'not_found' }

  // The bill it is in, as the finance service reads it; the client's only when the
  // household has no settings to place it by.
  const billingPeriod =
    (await purchaseEffectiveBillingPeriod(tx, householdId, purchase)) ?? input.billingPeriod
  const participants = await participantRows(tx, [purchase.id])
  const active = await activeMemberIds(tx, householdId)
  if (
    input.memberDecision &&
    (!active.includes(input.memberId) || !(await reviewSettings(tx, householdId)).enabled)
  )
    return { status: 'not_found' }
  const shares = purchaseSharesNow(
    { amountMinor: purchase.amountMinor, currency: purchase.currency },
    participants,
    active
  )
  if (!shares) return { status: 'invalid' }
  const shareMinor = shares.get(input.memberId) ?? 0n
  // Checked before the bill is touched: a purchase moved to another bill is stale, and
  // locks or creates nothing of either bill.
  if (
    purchase.coreVersion !== input.expectedCoreVersion ||
    shareMinor !== input.expectedShareMinor ||
    billingPeriod !== input.billingPeriod
  ) {
    return { status: 'stale', coreVersion: purchase.coreVersion, shareMinor, billingPeriod }
  }

  const refusal = await openReviewBill(tx, householdId, billingPeriod, {
    existing: options.purchaseLock === 'update'
  })
  if (refusal) return refusal

  // An implicit equal split must survive later changes in household membership.
  // The member decision took NO KEY UPDATE before reading the participant rows.
  if (input.memberDecision && participants.length === 0) {
    await tx.insert(schema.purchaseMessageParticipants).values(
      active.map((memberId) => ({
        purchaseMessageId: purchase.id,
        memberId,
        included: 1
      }))
    )
  }
  const values = {
    coreVersion: purchase.coreVersion,
    seenShareMinor: shareMinor,
    status: input.status,
    note: input.note,
    updatedAt: sql`now()`
  }
  const [row] = await tx
    .insert(reviews)
    .values({
      purchaseMessageId: input.purchaseId,
      memberId: input.memberId,
      householdId,
      ...values
    })
    .onConflictDoUpdate({ target: [reviews.purchaseMessageId, reviews.memberId], set: values })
    .returning()
  return { status: 'saved', review: reviewOf(row!) }
}

export function createPurchaseReviewRepository(
  db: Db,
  householdId: string
): PurchaseReviewRepository {
  const billKey = (billingPeriod: string) =>
    and(eq(bills.householdId, householdId), eq(bills.billingPeriod, billingPeriod))
  const signOffKey = (billingPeriod: string, memberId: string) =>
    and(
      eq(signOffs.householdId, householdId),
      eq(signOffs.billingPeriod, billingPeriod),
      eq(signOffs.memberId, memberId)
    )

  async function listReviews(
    reader: Db | Tx,
    purchaseIds: readonly string[]
  ): Promise<readonly PurchaseReviewRow[]> {
    if (purchaseIds.length === 0) return []
    const rows = await reader
      .select()
      .from(reviews)
      .where(
        and(
          eq(reviews.householdId, householdId),
          inArray(reviews.purchaseMessageId, [...purchaseIds])
        )
      )
    return rows.map(reviewOf)
  }

  /** Read after the bill's lock, so every committed change to its items is seen. */
  async function listBillPurchases(
    tx: Tx,
    billingPeriod: string
  ): Promise<readonly PurchaseReviewBillItem[]> {
    const rows = await tx
      .select({
        id: purchases.id,
        description: purchases.parsedItemDescription,
        occurredAt: purchases.messageSentAt,
        coreVersion: purchases.coreVersion,
        payerMemberId: purchases.payerMemberId,
        amountMinor: purchases.parsedAmountMinor,
        currency: purchases.parsedCurrency,
        splitMode: purchases.participantSplitMode,
        billingPeriod: purchases.billingPeriod,
        billingPeriodOverride: purchases.billingPeriodOverride,
        recordedAt: purchases.ingestedAt
      })
      .from(purchases)
      .where(
        and(
          eq(purchases.householdId, householdId),
          eq(purchases.processingStatus, 'confirmed'),
          or(
            eq(
              sql`coalesce(${purchases.billingPeriodOverride}, ${purchases.billingPeriod})`,
              billingPeriod
            ),
            and(isNull(purchases.billingPeriodOverride), isNull(purchases.billingPeriod))
          )
        )
      )
      .orderBy(purchases.id)
    const items: typeof rows = []
    for (const row of rows) {
      if ((await purchaseEffectiveBillingPeriod(tx, householdId, row)) === billingPeriod)
        items.push(row)
    }
    const participants = await participantRows(
      tx,
      items.map((row) => row.id)
    )
    const activeIds = await activeMemberIds(tx, householdId)
    const chipIns = new Set(
      items.length === 0
        ? []
        : (
            await tx
              .select({ id: schema.purchaseChipIns.purchaseMessageId })
              .from(schema.purchaseChipIns)
              .where(
                inArray(
                  schema.purchaseChipIns.purchaseMessageId,
                  items.map((row) => row.id)
                )
              )
          ).map((row) => row.id)
    )
    return items.flatMap((row) => {
      if (row.amountMinor === null || row.currency === null) return []
      const own = participants.filter((participant) => participant.purchaseId === row.id)
      return [
        {
          purchaseId: row.id,
          description: row.description,
          occurredAt: instantFromDatabaseValue(row.occurredAt ?? row.recordedAt)!,
          coreVersion: row.coreVersion,
          payerMemberId: row.payerMemberId,
          amountMinor: row.amountMinor,
          currency: row.currency,
          splitMode: row.splitMode === 'custom_amounts' ? 'custom_amounts' : 'equal',
          participants: own.map((participant) => ({
            memberId: participant.memberId,
            included: participant.included !== 0,
            shareAmountMinor: participant.shareAmountMinor
          })),
          shares: purchaseSharesNow(
            { amountMinor: row.amountMinor, currency: row.currency },
            own,
            activeIds
          ),
          chipIn: chipIns.has(row.id),
          movedFrom:
            row.billingPeriodOverride && row.billingPeriod !== billingPeriod
              ? row.billingPeriod
              : null
        }
      ]
    })
  }

  async function listSignOffs(reader: Db | Tx, billingPeriod: string) {
    const rows = await reader
      .select()
      .from(signOffs)
      .where(and(eq(signOffs.householdId, householdId), eq(signOffs.billingPeriod, billingPeriod)))
    return rows.map(signOffOf)
  }

  async function saveSignOff(
    tx: Tx,
    input: Parameters<PurchaseReviewRepository['saveSignOff']>[0]
  ): ReturnType<PurchaseReviewRepository['saveSignOff']> {
    if (!(await memberInHousehold(tx, householdId, input.memberId))) {
      return { status: 'not_found' as const }
    }
    const refusal = await openReviewBill(tx, householdId, input.billingPeriod)
    if (refusal) return refusal
    const values = {
      fingerprint: input.fingerprint,
      totalShareMinor: input.totalShareMinor,
      signedAt: sql`now()`
    }
    const [row] = await tx
      .insert(signOffs)
      .values({
        householdId,
        billingPeriod: input.billingPeriod,
        memberId: input.memberId,
        ...values
      })
      .onConflictDoUpdate({
        target: [signOffs.householdId, signOffs.billingPeriod, signOffs.memberId],
        set: values
      })
      .returning()
    return { status: 'saved' as const, signOff: signOffOf(row!) }
  }

  return {
    listReviews(purchaseIds) {
      return listReviews(db, purchaseIds)
    },

    saveReview(input) {
      return db.transaction((tx) => writePurchaseReview(tx, householdId, input))
    },

    deleteReview(input) {
      return db.transaction(async (tx) => {
        const [purchase] = await tx
          .select({
            billingPeriod: purchases.billingPeriod,
            billingPeriodOverride: purchases.billingPeriodOverride,
            recordedAt: purchases.ingestedAt
          })
          .from(purchases)
          .where(and(eq(purchases.householdId, householdId), eq(purchases.id, input.purchaseId)))
          .for('share')
        if (!purchase) return { status: 'not_found' as const }
        // Null only without household settings, when no bill can have been reviewed.
        const billingPeriod = await purchaseEffectiveBillingPeriod(tx, householdId, purchase)
        if (billingPeriod) {
          const refusal = await openReviewBill(tx, householdId, billingPeriod)
          if (refusal) return refusal
        }
        const rows = await tx
          .delete(reviews)
          .where(
            and(
              eq(reviews.householdId, householdId),
              eq(reviews.purchaseMessageId, input.purchaseId),
              eq(reviews.memberId, input.memberId)
            )
          )
          .returning({ memberId: reviews.memberId })
        return { status: rows.length > 0 ? ('deleted' as const) : ('not_found' as const) }
      })
    },

    listSignOffs(billingPeriod) {
      return listSignOffs(db, billingPeriod)
    },

    async getSignOff(input) {
      const [row] = await db
        .select()
        .from(signOffs)
        .where(signOffKey(input.billingPeriod, input.memberId))
        .limit(1)
      return row ? signOffOf(row) : null
    },

    saveSignOff(input) {
      return db.transaction((tx) => saveSignOff(tx, input))
    },

    deleteSignOff(input) {
      return db.transaction(async (tx) => {
        const refusal = await openReviewBill(tx, householdId, input.billingPeriod)
        if (refusal) return refusal
        const rows = await tx
          .delete(signOffs)
          .where(signOffKey(input.billingPeriod, input.memberId))
          .returning({ memberId: signOffs.memberId })
        return { status: rows.length > 0 ? ('deleted' as const) : ('not_found' as const) }
      })
    },

    async savePurchaseRate(billingPeriod, rate) {
      const [row] = await db
        .update(bills)
        .set({ purchaseRate: rate })
        .where(and(billKey(billingPeriod), isNull(bills.purchaseRate), eq(bills.status, 'pending')))
        .returning({ rate: bills.purchaseRate })
      const locked = row?.rate ?? (await this.getBill(billingPeriod))?.purchaseRate
      if (!locked) throw new Error('Review no longer pending')
      return locked
    },
    async listPurchaseRates() {
      const rows = await db
        .select({ period: bills.billingPeriod, rate: bills.purchaseRate })
        .from(bills)
        .where(eq(bills.householdId, householdId))
      return new Map(rows.flatMap((row) => (row.rate ? [[row.period, row.rate] as const] : [])))
    },
    async listOutstandingBills() {
      const cycles = schema.billingCycles
      const rows = await db
        .select({ bill: bills })
        .from(bills)
        .innerJoin(
          cycles,
          and(eq(cycles.householdId, bills.householdId), eq(cycles.period, bills.billingPeriod))
        )
        .where(
          and(
            eq(bills.householdId, householdId),
            isNull(cycles.closedAt),
            or(eq(bills.status, 'pending'), eq(bills.publishPending, true))
          )
        )
        .orderBy(bills.billingPeriod)
      return rows.map((row) => billOf(row.bill))
    },
    async listBillsWithCard() {
      const rows = await db
        .select()
        .from(bills)
        .where(and(eq(bills.householdId, householdId), isNotNull(bills.cardMessageId)))
        .orderBy(bills.billingPeriod)
      return rows.map(billOf)
    },
    async getBill(billingPeriod) {
      const [row] = await db.select().from(bills).where(billKey(billingPeriod)).limit(1)
      return row ? billOf(row) : null
    },

    async ensureBill(billingPeriod) {
      await db
        .insert(bills)
        .values({ householdId, billingPeriod })
        .onConflictDoNothing({ target: [bills.householdId, bills.billingPeriod] })
      const [row] = await db.select().from(bills).where(billKey(billingPeriod)).limit(1)
      return billOf(row!)
    },

    withBillReview(billingPeriod, work) {
      return db.transaction(async (tx) => {
        const bill = billOf(await lockReviewBill(tx, householdId, billingPeriod, 'update'))
        const scope: PurchaseReviewBillScope = {
          bill,
          async context() {
            const settings = await reviewSettings(tx, householdId)
            const [cycle] = await tx
              .select()
              .from(schema.billingCycles)
              .where(
                and(
                  eq(schema.billingCycles.householdId, householdId),
                  eq(schema.billingCycles.period, billingPeriod)
                )
              )
              .for('share')
            const currency = cycle?.currency ?? settings.currency
            const rates =
              cycle && settings.kind === 'rent'
                ? await tx
                    .select()
                    .from(schema.billingCycleExchangeRates)
                    .where(
                      and(
                        eq(schema.billingCycleExchangeRates.cycleId, cycle.id),
                        eq(schema.billingCycleExchangeRates.targetCurrency, currency)
                      )
                    )
                : []
            const [card] = await tx
              .select({ id: schema.telegramPaymentCards.id })
              .from(schema.telegramPaymentCards)
              .where(
                and(
                  eq(schema.telegramPaymentCards.householdId, householdId),
                  eq(schema.telegramPaymentCards.period, billingPeriod),
                  eq(schema.telegramPaymentCards.kind, settings.kind)
                )
              )
              .limit(1)
            const [plan] =
              cycle && settings.kind === 'utilities'
                ? await tx
                    .select({ id: schema.utilityBillingPlans.id })
                    .from(schema.utilityBillingPlans)
                    .where(
                      and(
                        eq(schema.utilityBillingPlans.cycleId, cycle.id),
                        sql`jsonb_array_length(${schema.utilityBillingPlans.payload}->'categories') > 0`
                      )
                    )
                    .limit(1)
                : []
            const byCurrency = new Map(rates.map((row) => [row.sourceCurrency, row.rateMicros]))
            const rate = bill.purchaseRate
            if (rate?.target === currency) byCurrency.set(rate.source, BigInt(rate.micros))
            return {
              ...settings,
              issued: Boolean(card || plan),
              currency,
              closed: Boolean(cycle?.closedAt),
              reviewerIds: await activeMemberIds(tx, householdId),
              rates: byCurrency
            }
          },
          saveSignOff: (input) => saveSignOff(tx, { ...input, billingPeriod }),
          listPurchases: () => listBillPurchases(tx, billingPeriod),
          listReviews: (purchaseIds) => listReviews(tx, purchaseIds),
          listSignOffs: () => listSignOffs(tx, billingPeriod),
          async releaseBill(input) {
            const rows = await tx
              .update(bills)
              .set({
                status: 'released',
                releasedAt: instantToDate(input.at),
                publishPending: input.publishPending,
                updatedAt: sql`now()`
              })
              .where(and(billKey(billingPeriod), eq(bills.status, 'pending')))
              .returning({ billingPeriod: bills.billingPeriod })
            return rows.length > 0
          }
        }
        return work(scope)
      })
    },

    async setPublishPending(input) {
      await db
        .update(bills)
        .set({ publishPending: input.publishPending, updatedAt: sql`now()` })
        .where(billKey(input.billingPeriod))
    },

    async setCard(input) {
      await db
        .update(bills)
        .set({
          cardChatId: input.card?.chatId ?? null,
          cardThreadId: input.card?.threadId ?? null,
          cardMessageId: input.card?.messageId ?? null,
          updatedAt: sql`now()`
        })
        .where(billKey(input.billingPeriod))
    }
  }
}

export function createDbPurchaseReviewRepository(
  databaseUrl: string,
  householdId: string
): { repository: PurchaseReviewRepository; close: () => Promise<void> } {
  const { db, close } = createDbClient(databaseUrl)
  return { repository: createPurchaseReviewRepository(db, householdId), close }
}

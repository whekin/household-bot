import { createHash } from 'node:crypto'
import { and, asc, count, eq, gte, inArray, isNotNull, like, lt, or, sql } from 'drizzle-orm'

import { createDbClient, schema } from '@household/db'
import {
  convertMoney,
  instantFromDate,
  instantToDate,
  Money,
  purchaseBillingPeriod,
  Temporal,
  type CurrencyCode
} from '@household/domain'
import type { YearWrappedCharge, YearWrappedRepository } from '@household/ports'

// Human review is mandatory. Also veto obvious financial reminders even if approved.
const paymentReminder =
  /долг|долж(?:ен|на|ны|но|ник)|задолж|просроч|оплат|заплат|плат[её]ж|не\s*вн[её]с|пеня|пени|debt|owe[sd]?\b|overdue|past\s+due|payment|paid\s+late|not\s+paid|hasn.t\s+paid|unpaid|arrears|ვალი|დავალიან|გადახდ|ვადაგადაცილ/iu

/** Reads one household's year for the New Year post (HOUSEBOT-093). Delivery and prediction state live separately from the facts. */
export function createDbYearWrappedRepository(databaseUrl: string): {
  repository: YearWrappedRepository
  close: () => Promise<void>
} {
  const { db, close } = createDbClient(databaseUrl)
  const purchases = schema.purchaseMessages
  const messages = schema.topicMessages

  const deliveries = schema.wrappedDeliveries
  const predictions = schema.wrappedPredictions
  const group = schema.householdTelegramChats
  const linkedGroup = and(
    eq(group.householdId, messages.householdId),
    eq(group.telegramChatId, messages.telegramChatId),
    inArray(group.telegramChatType, ['group', 'supergroup'])
  )
  const repository: YearWrappedRepository = {
    async claimDelivery(key) {
      return db.transaction(async (tx) => {
        // Serialize both parts before checking for a greeting, even when neither row exists.
        await tx
          .select({ id: schema.households.id })
          .from(schema.households)
          .where(eq(schema.households.id, key.householdId))
          .for('update')
        const parts = await tx
          .select({ part: deliveries.part, confirmed: deliveries.confirmed })
          .from(deliveries)
          .where(and(eq(deliveries.householdId, key.householdId), eq(deliveries.year, key.year)))
        if (parts.some((row) => row.part === key.part && row.confirmed)) return 'confirmed'
        if (key.part === 'album' && parts.some((row) => row.part === 'greeting')) return 'blocked'
        // A null retry time seals the claim, including after a crash or ambiguous send.
        const [claimed] = await tx
          .insert(deliveries)
          .values(key)
          .onConflictDoUpdate({
            target: [deliveries.householdId, deliveries.year, deliveries.part],
            set: { retryAt: null },
            setWhere: sql`${deliveries.retryAt} <= clock_timestamp()`
          })
          .returning({ part: deliveries.part })
        return claimed ? 'claimed' : 'blocked'
      })
    },
    async finishDelivery(key, result) {
      await db
        .update(deliveries)
        .set(
          result === 'confirmed'
            ? { confirmed: 1 }
            : { retryAt: sql`clock_timestamp() + interval '5 minutes'` }
        )
        .where(
          and(
            eq(deliveries.householdId, key.householdId),
            eq(deliveries.year, key.year),
            eq(deliveries.part, key.part)
          )
        )
    },
    async assignPrediction({ householdId, year, memberId, predictionCount }) {
      if (predictionCount < 1) throw new Error('Empty prediction catalog')
      return db.transaction(async (tx) => {
        // Serialize first draws even when there are no assignments to lock yet.
        await tx
          .select({ id: schema.households.id })
          .from(schema.households)
          .where(eq(schema.households.id, householdId))
          .for('update')
        const draws = await tx
          .select({
            memberId: predictions.memberId,
            slot: predictions.slot,
            status: schema.members.lifecycleStatus
          })
          .from(predictions)
          .innerJoin(schema.members, eq(schema.members.id, predictions.memberId))
          .where(and(eq(predictions.householdId, householdId), eq(predictions.year, year)))
        const own = draws.find((draw) => draw.memberId === memberId)
        if (own) return own.slot
        const slots = Array.from({ length: predictionCount }, (_, slot) => ({
          slot,
          current: 0,
          total: 0
        }))
        for (const draw of draws) {
          const usage = slots[draw.slot]
          if (!usage) continue
          usage.total++
          if (draw.status !== 'left') usage.current++
        }
        // Prefer unused slots, then former members' slots, then the least shared.
        const { slot } = slots.sort((a, b) => a.current - b.current || a.total - b.total)[0]!
        await tx.insert(predictions).values({ householdId, year, memberId, slot })
        return slot
      })
    },
    loadFacts({ householdId, year, timezone, quoteApprovals, namesBot }) {
      const localNewYear = (of: number) =>
        instantToDate(
          Temporal.PlainDate.from({ year: of, month: 1, day: 1 })
            .toZonedDateTime(timezone)
            .toInstant()
        )
      const from = localNewYear(year)
      const until = localNewYear(year + 1)
      const local = (at: Date) => instantFromDate(at).toZonedDateTimeISO(timezone)
      const monthOf = (at: Date) => local(at).toPlainDate().toString().slice(0, 7)

      return db.transaction(
        async (tx) => {
          const members = await tx
            .select({
              id: schema.members.id,
              displayName: schema.members.displayName,
              telegramUserId: schema.members.telegramUserId,
              status: schema.members.lifecycleStatus
            })
            .from(schema.members)
            .where(eq(schema.members.householdId, householdId))
            .orderBy(asc(schema.members.joinedAt), asc(schema.members.id))
          const memberByTelegramId = new Map(members.map((m) => [m.telegramUserId, m.id]))

          const [settings] = await tx
            .select({
              timezone: schema.householdBillingSettings.timezone,
              settlementCurrency: schema.householdBillingSettings.settlementCurrency,
              closeDay: schema.householdBillingSettings.utilitiesReminderDay
            })
            .from(schema.householdBillingSettings)
            .where(eq(schema.householdBillingSettings.householdId, householdId))

          const cycles = await tx
            .select({
              id: schema.billingCycles.id,
              period: schema.billingCycles.period,
              currency: schema.billingCycles.currency
            })
            .from(schema.billingCycles)
            .where(eq(schema.billingCycles.householdId, householdId))
            .orderBy(asc(schema.billingCycles.period))
          const cycleByPeriod = new Map(cycles.map((cycle) => [cycle.period, cycle]))
          const rates = await tx
            .select({
              cycleId: schema.billingCycleExchangeRates.cycleId,
              source: schema.billingCycleExchangeRates.sourceCurrency,
              target: schema.billingCycleExchangeRates.targetCurrency,
              micros: schema.billingCycleExchangeRates.rateMicros
            })
            .from(schema.billingCycleExchangeRates)
            .innerJoin(
              schema.billingCycles,
              eq(schema.billingCycles.id, schema.billingCycleExchangeRates.cycleId)
            )
            .where(eq(schema.billingCycles.householdId, householdId))
          // A foreign purchase is priced at the rate its bill's review fixed, when it did.
          const reviewRates = new Map(
            (
              await tx
                .select({
                  period: schema.purchaseReviewBills.billingPeriod,
                  rate: schema.purchaseReviewBills.purchaseRate
                })
                .from(schema.purchaseReviewBills)
                .where(eq(schema.purchaseReviewBills.householdId, householdId))
            ).map((row) => [row.period, row.rate])
          )

          // As the finance service settles it, except that a month whose rate was never
          // stored stays unconverted instead of borrowing another month's rate.
          const charge = (
            amountMinor: bigint,
            currency: string,
            period: string,
            kind: 'bill' | 'purchase'
          ): YearWrappedCharge => {
            const entered = Money.fromMinor(amountMinor, currency as CurrencyCode)
            const cycle = cycleByPeriod.get(period)
            const target = (cycle?.currency ?? settings?.settlementCurrency) as
              | CurrencyCode
              | undefined
            const review = kind === 'purchase' ? reviewRates.get(period) : null
            const micros =
              review && review.source === currency && review.target === target
                ? BigInt(review.micros)
                : rates.find(
                    (rate) =>
                      rate.cycleId === cycle?.id &&
                      rate.source === currency &&
                      rate.target === target
                  )?.micros
            const settled =
              // A December purchase may wait for a bill that has not opened yet.
              currency === target
                ? entered
                : target && micros
                  ? convertMoney(entered, target, micros)
                  : null
            const plain = (money: Money) => ({
              amountMinor: money.amountMinor,
              currency: money.currency
            })
            return { entered: plain(entered), settled: settled ? plain(settled) : null }
          }

          const rentRules = await tx
            .select()
            .from(schema.rentRules)
            .where(eq(schema.rentRules.householdId, householdId))
            .orderBy(asc(schema.rentRules.effectiveFromPeriod))
          // Bills only: plans, payments and reimbursements repeat the same money.
          const bills = await tx
            .select({
              period: schema.billingCycles.period,
              amountMinor: schema.utilityBills.amountMinor,
              currency: schema.utilityBills.currency
            })
            .from(schema.utilityBills)
            .innerJoin(
              schema.billingCycles,
              eq(schema.billingCycles.id, schema.utilityBills.cycleId)
            )
            .where(
              and(
                eq(schema.utilityBills.householdId, householdId),
                like(schema.billingCycles.period, `${year}-%`)
              )
            )
            .orderBy(asc(schema.utilityBills.createdAt), asc(schema.utilityBills.id))

          // The same purchases the ledger counts (finance-repository listParsedPurchases).
          const boughtAt = sql`coalesce(${purchases.messageSentAt}, ${purchases.ingestedAt})`
          const purchaseRows = await tx
            .select({
              messageSentAt: purchases.messageSentAt,
              ingestedAt: purchases.ingestedAt,
              payerMemberId: purchases.payerMemberId,
              senderMemberId: purchases.senderMemberId,
              amountMinor: purchases.parsedAmountMinor,
              currency: purchases.parsedCurrency,
              description: purchases.parsedItemDescription,
              billingPeriod: purchases.billingPeriod,
              billingPeriodOverride: purchases.billingPeriodOverride
            })
            .from(purchases)
            .where(
              and(
                eq(purchases.householdId, householdId),
                isNotNull(purchases.payerMemberId),
                isNotNull(purchases.parsedAmountMinor),
                isNotNull(purchases.parsedCurrency),
                or(
                  eq(purchases.processingStatus, 'parsed'),
                  eq(purchases.processingStatus, 'confirmed')
                ),
                sql`${boughtAt} >= ${from.toISOString()}::timestamptz`,
                sql`${boughtAt} < ${until.toISOString()}::timestamptz`
              )
            )
            .orderBy(boughtAt, asc(purchases.id))

          const events = schema.householdChoreEvents
          const chores = await tx
            .select({ memberId: events.memberId, count: count() })
            .from(events)
            .where(
              and(
                eq(events.householdId, householdId),
                eq(events.kind, 'done'),
                isNotNull(events.memberId),
                gte(events.occurredAt, from),
                lt(events.occurredAt, until)
              )
            )
            .groupBy(events.memberId)
            .orderBy(asc(events.memberId))

          const jobThreads = new Set(
            (
              await tx
                .select({ threadId: schema.householdTopicBindings.telegramThreadId })
                .from(schema.householdTopicBindings)
                .where(eq(schema.householdTopicBindings.householdId, householdId))
            ).map((row) => row.threadId)
          )
          // Private chats with the bot are stored too; only the group's messages count.
          const messageRows = await tx
            .select({
              threadId: messages.telegramThreadId,
              messageId: messages.telegramMessageId,
              senderTelegramUserId: messages.senderTelegramUserId,
              isBot: messages.isBot,
              text: messages.rawText,
              sentAt: messages.messageSentAt
            })
            .from(messages)
            .innerJoin(group, linkedGroup)
            .where(
              and(
                eq(messages.householdId, householdId),
                gte(messages.messageSentAt, from),
                lt(messages.messageSentAt, until)
              )
            )

          const anonymous = schema.anonymousMessages
          const [anonymousCount] = await tx
            .select({ count: count() })
            .from(anonymous)
            .where(
              and(
                eq(anonymous.householdId, householdId),
                eq(anonymous.moderationStatus, 'posted'),
                gte(anonymous.createdAt, from),
                lt(anonymous.createdAt, until)
              )
            )

          const quotes =
            quoteApprovals.length === 0
              ? []
              : await tx
                  .select({ id: messages.id, text: messages.rawText })
                  .from(messages)
                  .innerJoin(group, linkedGroup)
                  .where(
                    and(
                      eq(messages.householdId, householdId),
                      eq(messages.isBot, 1),
                      inArray(
                        messages.id,
                        quoteApprovals.map(({ id }) => id)
                      )
                    )
                  )

          return {
            members: members
              .filter((member) => member.status === 'active')
              .map(({ id, displayName }) => ({ id, displayName })),
            months: cycles
              .filter((cycle) => cycle.period.startsWith(`${year}-`))
              .map(({ period }) => {
                const rule = rentRules.findLast(
                  (candidate) =>
                    candidate.effectiveFromPeriod <= period &&
                    (candidate.effectiveToPeriod === null || candidate.effectiveToPeriod >= period)
                )
                return {
                  period,
                  rent: rule ? charge(rule.amountMinor, rule.currency, period, 'bill') : null,
                  utilities: bills
                    .filter((bill) => bill.period === period)
                    .map((bill) => charge(bill.amountMinor, bill.currency, period, 'bill'))
                }
              }),
            purchases: purchaseRows.map((row) => {
              const billedIn =
                row.billingPeriodOverride ??
                row.billingPeriod ??
                purchaseBillingPeriod({
                  recordedAt: instantFromDate(row.ingestedAt),
                  timezone: settings?.timezone ?? timezone,
                  closeDay: settings?.closeDay ?? 3
                }).toString()
              return {
                ...charge(row.amountMinor!, row.currency!, billedIn, 'purchase'),
                period: monthOf(row.messageSentAt ?? row.ingestedAt),
                payerMemberId: row.payerMemberId!,
                recordedByMemberId: row.senderMemberId,
                recordedHour: local(row.ingestedAt).hour,
                description: row.description
              }
            }),
            choresDone: chores.map((row) => ({ memberId: row.memberId!, count: row.count })),
            messages: messageRows
              .map((row) => ({ ...row, sentAt: row.sentAt! }))
              .sort(
                (a, b) =>
                  a.sentAt.getTime() - b.sentAt.getTime() ||
                  Number(a.messageId) - Number(b.messageId)
              )
              .map((row) => ({
                threadId: row.threadId,
                jobTopic: row.threadId !== null && jobThreads.has(row.threadId),
                isBot: row.isBot === 1,
                memberId: row.isBot
                  ? null
                  : (memberByTelegramId.get(row.senderTelegramUserId ?? '') ?? null),
                namesBot: row.isBot === 0 && namesBot(row.text),
                period: monthOf(row.sentAt),
                sentAtEpochSeconds: Math.floor(row.sentAt.getTime() / 1000)
              })),
            anonymousMessages: anonymousCount?.count ?? 0,
            quotes: quoteApprovals.flatMap(({ id, sha256 }) => {
              const text = quotes.find((quote) => quote.id === id.toLowerCase())?.text
              if (!text || paymentReminder.test(text.normalize('NFKC'))) return []
              return createHash('sha256').update(text).digest('hex') === sha256 ? [text] : []
            })
          }
        },
        { accessMode: 'read only', isolationLevel: 'repeatable read' }
      )
    }
  }

  return { repository, close: async () => close() }
}

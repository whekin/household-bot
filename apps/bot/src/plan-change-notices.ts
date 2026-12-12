import { CONTRIBUTION_PLAN_ID } from '@household/application'
import type { FinanceCommandService, FinanceDashboard } from '@household/application'
import { formatMoneyDisplay, formatMonthDisplay, Temporal } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  FinanceRepository,
  FinanceUtilityBillingPlanRecord,
  HouseholdConfigurationRepository,
  TelegramPaymentCardRepository
} from '@household/ports'

import { frozenPlanFromRecord } from './frozen-plan-card'
import { topicThreadFor } from './household-topics'
import { escapeHtml } from './html'
import type { BotLocale } from './i18n'
import { planChangeNoticeCopy } from './i18n/plan-change-notice'
import { isPlanCard, type LivePaymentCardService } from './live-payment-cards'

// A redraw is announced once it has been quiet for this long, so a burst of edits
// (three people leaving a purchase one after another) becomes one message. Short:
// the one who just paid is waiting for it, and the background tick adds up to a minute.
const SETTLE_SECONDS = 30
const MAX_NAMED_PURCHASES = 3

export interface PlanChangeNoticeTransport {
  sendMessage(input: {
    chatId: string
    threadId: string | null
    text: string
    replyToMessageId: string | null
  }): Promise<void>
  /** Draws the month's plan card and posts it; null when there is no picture to draw. */
  sendBillCard?(input: {
    chatId: string
    threadId: string | null
    locale: BotLocale
    period: string
    dashboard: FinanceDashboard
  }): Promise<{ messageId: string } | null>
}

type Plan = FinanceUtilityBillingPlanRecord

/** The month's utilities amount per member, as the plan states it. */
const monthAmountMinor = (plan: Plan) =>
  new Map(
    plan.payload.memberSummaries.map((summary) => [
      summary.memberId,
      BigInt(summary.vendorPaidMinor) + BigInt(summary.assignedThisCycleMinor)
    ])
  )

// One person can still owe the same total after two providers trade places.
// Compare open assignments, ignoring presentation order and bills already paid.
function assignedBills(plan: Plan, memberId: string) {
  return plan.payload.categories
    .filter((row) => row.assignedMemberId === memberId)
    .map((row) => ({
      id: row.utilityBillId,
      name: row.billName,
      minor: BigInt(row.remainingAmountMinor ?? row.assignedAmountMinor)
    }))
    .filter((row) => row.minor > 0n)
    .sort((a, b) => a.id.localeCompare(b.id))
}

function reassigned(plan: Plan, next: Plan, memberId: string) {
  const from = assignedBills(plan, memberId)
  const to = assignedBills(next, memberId)
  // A payment reduces the outstanding total and is already reflected on the live card.
  const total = (rows: typeof from) => rows.reduce((sum, row) => sum + row.minor, 0n)
  return (
    from.length > 0 &&
    total(from) === total(to) &&
    (from.length !== to.length ||
      from.some(
        (row, i) => row.id !== to[i]?.id || row.name !== to[i]?.name || row.minor !== to[i]?.minor
      ))
  )
}

const latestOf = (plans: readonly Plan[], keep: (plan: Plan) => boolean = () => true) =>
  plans.filter(keep).toSorted((left, right) => right.version - left.version)[0] ?? null

const isStanding = (plan: Plan) => plan.status === 'active' || plan.status === 'settled'

/**
 * Tells the household when the open month's utilities split changes after it was
 * shown: a purchase added or left, a bill edited, a payment off the plan.
 *
 * A change only drops the plan (marks it superseded); the next dashboard build draws
 * the new one. This tick does that build itself once things have been quiet for a
 * couple of minutes, so a change no one looks at still reaches the card. It then
 * claims the new version in the database (once, across processes) and posts what
 * moved for whom.
 *
 * When amounts moved, the cards already in the chat keep the amounts they asked for,
 * shrunk to a short reference (someone may have paid by them and not marked it yet),
 * and a new card goes to the payments topic with the notice under it. Otherwise the
 * cards are simply redrawn.
 *
 * Nothing is announced before the month's amounts were shown anywhere (no live
 * card): until then each version is quietly taken as the baseline.
 */
export function createPlanChangeNoticeService(options: {
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdTargets' | 'getHouseholdTopicBinding'
  >
  financeRepositoryForHousehold: (
    householdId: string
  ) => Pick<
    FinanceRepository,
    'listUtilityBillingPlansForCycle' | 'markUtilityBillingPlanAnnounced'
  >
  financeServiceForHousehold: (
    householdId: string
  ) => Pick<FinanceCommandService, 'getOpenCycle' | 'generateDashboard'>
  livePaymentCardService: Pick<LivePaymentCardService, 'refresh' | 'register' | 'freeze'> | null
  paymentCardRepository: Pick<TelegramPaymentCardRepository, 'listPaymentCards'> | null
  transport: PlanChangeNoticeTransport
  now?: () => Temporal.Instant
  logger?: Logger
}): { tick(): Promise<void> } {
  const now = options.now ?? (() => Temporal.Now.instant())
  // Per process: when this process first saw the month's newest plan dropped with no
  // replacement, and whether it already drew one. A drop has no timestamp of its own,
  // and a cycle whose build draws nothing new (no bills left) must not rebuild forever.
  const droppedSeen = new Map<string, { planId: string; at: Temporal.Instant; built: boolean }>()
  let running: Promise<void> | null = null
  const quietSince = (at: Temporal.Instant) =>
    Temporal.Instant.compare(at.add({ seconds: SETTLE_SECONDS }), now()) <= 0

  async function checkHousehold(target: {
    householdId: string
    telegramChatId: string
    locale: BotLocale
  }) {
    const finance = options.financeRepositoryForHousehold(target.householdId)
    const service = options.financeServiceForHousehold(target.householdId)
    // The month the bot treats as current, even when next month was opened early.
    const cycle = await service.getOpenCycle()
    if (!cycle) return
    const plans = await finance.listUtilityBillingPlansForCycle(cycle.id)
    const newest = latestOf(plans)
    if (!newest) return
    const key = `${target.householdId}:${cycle.id}`
    if (isStanding(newest)) {
      droppedSeen.delete(key)
      if (newest.announcedAt || !quietSince(newest.createdAt)) return
    } else {
      // Dropped (a purchase or bill changed) and not redrawn yet: no one opened the
      // app since. Wait for things to go quiet, then draw it here, once per version.
      const seen = droppedSeen.get(key)
      if (seen?.planId !== newest.id) {
        droppedSeen.set(key, { planId: newest.id, at: now(), built: false })
        return
      }
      if (seen.built || !quietSince(seen.at)) return
    }

    // Build first: it draws the replacement plan if the last one was dropped, and a
    // failure here leaves nothing claimed, so the next tick simply tries again.
    const dashboard = await service.generateDashboard(cycle.period)
    // Only a build that went through counts as the one redraw of a dropped version.
    const seen = droppedSeen.get(key)
    if (seen?.planId === newest.id) seen.built = true
    if (!dashboard) return
    const fresh = await finance.listUtilityBillingPlansForCycle(cycle.id)
    const current = latestOf(fresh, isStanding) ?? latestOf(fresh)
    if (!current || current.announcedAt) return
    const announced = latestOf(fresh, (plan) => Boolean(plan.announcedAt))

    const cards = options.paymentCardRepository
      ? await options.paymentCardRepository.listPaymentCards({
          householdId: target.householdId,
          kind: 'utilities',
          period: cycle.period
        })
      : []

    // Claim before telling anyone: a message that may have gone out is never repeated.
    if (!(await finance.markUtilityBillingPlanAnnounced(current.id, now()))) return

    // Baseline: the first version this month, or nothing was shown yet.
    const shown = announced !== null && cards.length > 0 && isStanding(current)
    const before = announced ? monthAmountMinor(announced) : new Map<string, bigint>()
    const after = monthAmountMinor(current)
    const moved = shown
      ? [...new Set([...before.keys(), ...after.keys()])].filter(
          (id) =>
            (before.get(id) ?? 0n) !== (after.get(id) ?? 0n) || reassigned(announced, current, id)
        )
      : []
    // Where the notice goes: the payments topic, or the main chat without one.
    const topic =
      moved.length > 0
        ? {
            telegramThreadId: await topicThreadFor(
              options.householdConfigurationRepository,
              target.householdId,
              'payments'
            )
          }
        : null
    const nameOf = (memberId: string) =>
      dashboard.members.find((member) => member.memberId === memberId)?.displayName ?? '—'

    // Plan cards sent before this version was drawn asked for the old amounts. A card
    // sent since (a /bill while the change settled) already shows the new ones: when
    // one is in the payments topic, it takes the notice and nothing new is posted.
    const outdated = cards.filter(
      (entry) =>
        isPlanCard(entry) && Temporal.Instant.compare(entry.createdAt, current.createdAt) < 0
    )
    const freshInTopic = cards.some(
      (entry) =>
        isPlanCard(entry) &&
        !outdated.includes(entry) &&
        entry.telegramChatId === target.telegramChatId &&
        entry.telegramThreadId === topic?.telegramThreadId
    )
    const replacement =
      topic && announced && outdated.length > 0 && !freshInTopic
        ? await postReplacement({
            target,
            threadId: topic.telegramThreadId,
            period: cycle.period,
            dashboard,
            cards: outdated,
            frozen: frozenPlanFromRecord({ plan: announced, period: cycle.period, nameOf })
          })
        : null

    // The rest (payment instructions, cards sent since) are still redrawn.
    const refreshed =
      (replacement ? cards.some((entry) => !outdated.includes(entry)) : cards.length > 0) &&
      options.livePaymentCardService
        ? await options.livePaymentCardService
            .refresh({
              householdId: target.householdId,
              kind: 'utilities',
              period: cycle.period,
              dashboard
            })
            .catch((error: unknown) => {
              options.logger?.warn(
                {
                  event: 'plan_change_notice.card_refresh_failed',
                  householdId: target.householdId,
                  error
                },
                'Could not refresh the utilities cards after a plan change'
              )
              return [] as readonly string[]
            })
        : []

    if (!topic || !announced) return

    const card =
      replacement ??
      cards
        .filter(
          (entry) =>
            entry.telegramChatId === target.telegramChatId &&
            entry.telegramThreadId === topic.telegramThreadId &&
            refreshed.includes(entry.telegramMessageId)
        )
        .toSorted((left, right) => Temporal.Instant.compare(right.updatedAt, left.updatedAt))[0]
        ?.telegramMessageId ??
      null

    await options.transport.sendMessage({
      chatId: target.telegramChatId,
      threadId: topic.telegramThreadId,
      text: noticeText({
        locale: target.locale,
        period: cycle.period,
        currency: current.currency,
        announced,
        current,
        moved,
        before,
        after,
        dashboard,
        cardUpdated: card !== null
      }),
      replyToMessageId: card
    })
  }

  /**
   * Sends the new plan card to the payments topic, then shrinks the cards already out
   * to the amounts they asked for. Null when no card went out: the caller then
   * redraws the old cards instead.
   */
  async function postReplacement(input: {
    target: { householdId: string; telegramChatId: string; locale: BotLocale }
    threadId: string | null
    period: string
    dashboard: FinanceDashboard
    cards: Parameters<LivePaymentCardService['freeze']>[0]['cards']
    frozen: Parameters<LivePaymentCardService['freeze']>[0]['plan']
  }): Promise<string | null> {
    const cardService = options.livePaymentCardService
    const sendBillCard = options.transport.sendBillCard
    if (!cardService || !sendBillCard) return null
    const replacement = (messageId: string) => ({
      chatId: input.target.telegramChatId,
      threadId: input.threadId,
      messageId
    })
    let messageId: string
    try {
      const sent = await sendBillCard({
        chatId: input.target.telegramChatId,
        threadId: input.threadId,
        locale: input.target.locale,
        period: input.period,
        dashboard: input.dashboard
      })
      if (!sent) return null
      messageId = sent.messageId
    } catch (error) {
      options.logger?.warn(
        {
          event: 'plan_change_notice.replacement_failed',
          householdId: input.target.householdId,
          error
        },
        'Could not post the new utilities card after a plan change'
      )
      return null
    }
    // The card is out: from here a failure is logged, and the notice still replies to it.
    try {
      // The old cards first: registering the new one would freeze them with the new amounts.
      await cardService.freeze({
        cards: input.cards,
        plan: input.frozen,
        replacement: replacement(messageId)
      })
    } catch (error) {
      options.logger?.warn(
        { event: 'plan_change_notice.freeze_failed', householdId: input.target.householdId, error },
        'Could not shrink the old utilities cards after a plan change'
      )
    }
    try {
      await cardService.register({
        householdId: input.target.householdId,
        kind: 'utilities',
        period: input.period,
        surface: 'bill-photo',
        locale: input.target.locale,
        telegramChatId: input.target.telegramChatId,
        telegramThreadId: input.threadId,
        telegramMessageId: messageId,
        dashboard: input.dashboard
      })
    } catch (error) {
      options.logger?.warn(
        {
          event: 'plan_change_notice.register_failed',
          householdId: input.target.householdId,
          error
        },
        'The new utilities card went out, but will not be redrawn'
      )
    }
    return messageId
  }

  async function run() {
    const targets = await options.householdConfigurationRepository.listHouseholdTargets()
    for (const target of targets) {
      try {
        await checkHousehold(target)
      } catch (error) {
        options.logger?.error(
          { event: 'plan_change_notice.failed', householdId: target.householdId, error },
          'Could not announce a utilities plan change'
        )
      }
    }
  }

  return {
    tick() {
      running ??= run().finally(() => {
        running = null
      })
      return running
    }
  }
}

function noticeText(input: {
  locale: BotLocale
  period: string
  currency: string
  announced: Plan
  current: Plan
  moved: readonly string[]
  before: ReadonlyMap<string, bigint>
  after: ReadonlyMap<string, bigint>
  dashboard: FinanceDashboard
  cardUpdated: boolean
}): string {
  const t = planChangeNoticeCopy[input.locale]
  const { dashboard } = input
  const money = (minor: bigint) => formatMoneyDisplay(minor, input.currency, input.locale)
  const nameOf = (memberId: string) =>
    dashboard.members.find((member) => member.memberId === memberId)?.displayName ?? '—'
  // Transfers between members ride in the same id list; they are not purchases.
  const purchaseEntry = (id: string) =>
    dashboard.ledger.find((entry) => entry.id === id && entry.kind === 'purchase') ?? null
  const isTransfer = (id: string) =>
    dashboard.ledger.some((entry) => entry.id === id && entry.kind === 'transfer')
  // Contributions are not in the ledger: their ids carry a mark, and their movements
  // carry who and how much.
  const isContribution = (id: string) => id.startsWith(CONTRIBUTION_PLAN_ID)
  const contributionOf = (id: string) =>
    dashboard.balanceMovements?.find(
      (movement) =>
        movement.kind === 'contribution' &&
        `${CONTRIBUTION_PLAN_ID}${movement.sourceId}` === id &&
        movement.memberId === movement.byMemberId
    ) ?? null
  const named = (ids: readonly string[]) => {
    const names = ids.flatMap((id) => {
      const entry = purchaseEntry(id)
      if (!entry) return []
      const title = entry.title === 'Shared purchase' ? t.untitledPurchase : entry.title
      return [`«${title}»${entry.actorDisplayName ? ` (${entry.actorDisplayName})` : ''}`]
    })
    const shown = names.slice(0, MAX_NAMED_PURCHASES).join(', ')
    return names.length > MAX_NAMED_PURCHASES
      ? `${shown} +${names.length - MAX_NAMED_PURCHASES}`
      : shown
  }

  const beforeIds = new Set(input.announced.payload.purchaseIds)
  const afterIds = new Set(input.current.payload.purchaseIds)
  const newIds = [...afterIds].filter((id) => !beforeIds.has(id) && !isTransfer(id))
  const contributions = newIds.flatMap((id) => {
    const movement = isContribution(id) ? contributionOf(id) : null
    return movement ? [movement] : []
  })
  const added = newIds.filter((id) => !isContribution(id))
  // A removed purchase is gone from the ledger, so it can only be counted.
  const gone = [...beforeIds].filter((id) => !afterIds.has(id) && !isTransfer(id))
  const removed = gone.filter((id) => !isContribution(id))
  const cancelled = gone.filter(isContribution)
  const billTotals = (plan: Plan) =>
    [
      ...new Map(
        plan.payload.categories.map((category) => [category.utilityBillId, category.billTotalMinor])
      ).entries()
    ]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .join(';')

  const causes: string[] = contributions.map((movement) =>
    t.contribution(
      nameOf(movement.memberId),
      money(movement.sourceAmountMinor ?? movement.amountMinor),
      movement.title
    )
  )
  if (added.length > 0) {
    const names = named(added)
    causes.push(
      names
        ? added.length === 1
          ? t.addedPurchase(names)
          : t.addedPurchases(names)
        : t.addedCount(added.length)
    )
  }
  if (removed.length > 0) causes.push(t.removedCount(removed.length))
  if (cancelled.length > 0) causes.push(t.contributionCancelled(cancelled.length))
  if (billTotals(input.announced) !== billTotals(input.current)) causes.push(t.billsChanged)
  const sameTotal = input.moved.filter((id) => input.before.get(id) === input.after.get(id))
  if (sameTotal.length) causes.push(t.assignmentsChanged)
  if (causes.length === 0) causes.push(t.otherChange)
  if (contributions.length > 0) causes.push(t.contributionExplained)

  // What each member gave the others this month under a plan; the plan's amount holds
  // it. A plan lists earlier months' contributions too, settled there, so the month
  // filters; under the rent policy the utilities plan holds none.
  const ownContributionMinor = (plan: Plan, memberId: string) =>
    (dashboard.paymentBalanceAdjustmentPolicy === 'utilities'
      ? (dashboard.balanceMovements ?? [])
      : []
    )
      .filter(
        (movement) =>
          movement.kind === 'contribution' &&
          movement.period === input.period &&
          movement.memberId === memberId &&
          movement.byMemberId === memberId &&
          (plan.payload.purchaseIds ?? []).includes(`${CONTRIBUTION_PLAN_ID}${movement.sourceId}`)
      )
      .reduce((sum, movement) => sum + movement.amountMinor, 0n)
  const memberLine = (id: string) => {
    if (sameTotal.includes(id)) {
      const bills = (plan: Plan) =>
        assignedBills(plan, id)
          .map((row) => row.name + ' ' + money(row.minor))
          .join(', ')
      return t.memberLine(nameOf(id), bills(input.announced), bills(input.current))
    }
    const ownBefore = ownContributionMinor(input.announced, id)
    const ownAfter = ownContributionMinor(input.current, id)
    // The plan clamps and rounds, so an amount can fall short of the contribution.
    const ownBill = (amount: bigint, own: bigint) => (amount > own ? amount - own : 0n)
    const before = ownBill(input.before.get(id) ?? 0n, ownBefore)
    const after = ownBill(input.after.get(id) ?? 0n, ownAfter)
    if (ownAfter <= 0n) return t.memberLine(nameOf(id), money(before), money(after))
    return t.contributorLine(
      nameOf(id),
      money(before),
      before === after ? null : money(after),
      money(ownAfter)
    )
  }

  return [
    `<b>${escapeHtml(t.title(formatMonthDisplay(input.period, input.locale)))}</b>`,
    ...causes.map(escapeHtml),
    '',
    escapeHtml(t.amountsHeading),
    ...input.moved.map((id) => escapeHtml(memberLine(id))),
    '',
    escapeHtml(input.cardUpdated ? t.cardUpdated : t.seeBill)
  ].join('\n')
}

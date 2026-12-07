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

import { escapeHtml } from './html'
import type { BotLocale } from './i18n'
import { planChangeNoticeCopy } from './i18n/plan-change-notice'
import type { LivePaymentCardService } from './live-payment-cards'

// A redraw is announced once it has been quiet for this long, so a burst of edits
// (three people leaving a purchase one after another) becomes one message.
const SETTLE_MINUTES = 2
const MAX_NAMED_PURCHASES = 3

export interface PlanChangeNoticeTransport {
  sendMessage(input: {
    chatId: string
    threadId: string
    text: string
    replyToMessageId: string | null
  }): Promise<void>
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
 * claims the new version in the database (once, across processes), refreshes the
 * live cards and posts what moved for whom.
 *
 * Nothing is announced before the month's amounts were shown anywhere (no live
 * card): until then each version is quietly taken as the baseline.
 */
export function createPlanChangeNoticeService(options: {
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'listReminderTargets' | 'getHouseholdTopicBinding'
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
  livePaymentCardService: Pick<LivePaymentCardService, 'refresh'> | null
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
    Temporal.Instant.compare(at.add({ minutes: SETTLE_MINUTES }), now()) <= 0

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

    const refreshed =
      cards.length > 0 && options.livePaymentCardService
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

    // Baseline: the first version this month, or nothing was shown yet.
    if (!announced || cards.length === 0 || !isStanding(current)) return

    const before = monthAmountMinor(announced)
    const after = monthAmountMinor(current)
    const moved = [...new Set([...before.keys(), ...after.keys()])].filter(
      (id) => (before.get(id) ?? 0n) !== (after.get(id) ?? 0n)
    )
    if (moved.length === 0) return

    const topic = await options.householdConfigurationRepository.getHouseholdTopicBinding(
      target.householdId,
      'payments'
    )
    if (!topic) return

    const card =
      cards
        .filter(
          (entry) =>
            entry.telegramChatId === target.telegramChatId &&
            entry.telegramThreadId === topic.telegramThreadId &&
            refreshed.includes(entry.telegramMessageId)
        )
        .toSorted((left, right) => Temporal.Instant.compare(right.updatedAt, left.updatedAt))[0] ??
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
      replyToMessageId: card?.telegramMessageId ?? null
    })
  }

  async function run() {
    const targets = await options.householdConfigurationRepository.listReminderTargets()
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
  if (causes.length === 0) causes.push(t.otherChange)

  return [
    `<b>${escapeHtml(t.title(formatMonthDisplay(input.period, input.locale)))}</b>`,
    ...causes.map(escapeHtml),
    '',
    escapeHtml(t.amountsHeading),
    ...input.moved.map((id) =>
      escapeHtml(
        t.memberLine(
          nameOf(id),
          money(input.before.get(id) ?? 0n),
          money(input.after.get(id) ?? 0n)
        )
      )
    ),
    '',
    escapeHtml(input.cardUpdated ? t.cardUpdated : t.seeBill)
  ].join('\n')
}

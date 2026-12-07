import type { FinanceDashboard } from '@household/application'
import { formatDayDisplay, formatMoneyDisplay } from '@household/domain'

import type { BotLocale } from './i18n'
import { billImageCopy } from './i18n/bill-image'
import { purchaseBalanceLine } from './purchase-balance-line'

// Past this many the picture grows too tall to read in a chat; the rest is counted.
// Few enough rows that the picture stays short: Telegram shrinks a tall one, and its
// text with it. The full list is in the mini app's statement.
const MAX_PURCHASE_ROWS = 8

export interface BillImageMember {
  memberId: string
  name: string
  /** The member's share, less their part of what others gave toward it this month. */
  shareMinor: bigint
  /** What this bill's purchases add (+) or take off (−); null when purchases go elsewhere. */
  purchasesMinor: bigint | null
  /** What the member gave toward the others' part of this bill; outside their own amount. */
  ownContributionMinor: bigint
  /** The rest of the purchase balance, from before this bill; null when purchases go elsewhere. */
  carryMinor: bigint | null
  /** The plan rounds parts to whole lari: how far that moved this member's amount. */
  roundingMinor: bigint
  /** What the member pays toward this month's bills, paid or not, their own contribution included. */
  amountMinor: bigint
  status: 'paid' | 'nothing' | null
  /** Why the columns do not add up to the amount, when they do not. */
  note: string | null
}

export interface BillImagePurchase {
  title: string
  payerName: string | null
  amountMinor: bigint
  /** Everyone's part when the purchase was split equally between all members. */
  eachMinor: bigint | null
  /** Who was charged what otherwise, the payer's own part included. */
  parts: readonly { name: string; amountMinor: bigint }[]
}

export interface BillImageView {
  locale: BotLocale
  currency: string
  title: string
  subtitle: string
  members: readonly BillImageMember[]
  columns: { purchases: boolean; carry: boolean; rounding: boolean }
  /**
   * Who paid toward the others' part of the bill this month (a one-off, told apart
   * from the rows), how much, and how much less each of the others pays when the
   * parts are equal.
   */
  contributors: readonly { name: string; amountMinor: bigint; eachMinor: bigint | null }[]
  purchases: {
    count: number
    totalMinor: bigint
    /** Who paid for this bill's purchases, biggest spender first. */
    payers: readonly { name: string; amountMinor: bigint }[]
    equal: readonly BillImagePurchase[]
    other: readonly BillImagePurchase[]
    hidden: { count: number; totalMinor: bigint } | null
  } | null
}

/**
 * What each member gave toward the others' part of the open month's bill: a gift with a
 * bill payment, or a contribution on its own. Only members who gave are listed, and none
 * when the household settles balances in rent: then the utilities plan does not hold it.
 */
export function ownContributionsByMember(dashboard: FinanceDashboard): Map<string, bigint> {
  const own = new Map<string, bigint>()
  if (dashboard.paymentBalanceAdjustmentPolicy !== 'utilities') return own
  for (const movement of dashboard.balanceMovements ?? []) {
    if (
      movement.kind !== 'contribution' ||
      movement.period !== dashboard.period ||
      movement.byMemberId !== movement.memberId
    ) {
      continue
    }
    own.set(movement.memberId, (own.get(movement.memberId) ?? 0n) + movement.amountMinor)
  }
  for (const [memberId, amountMinor] of own) {
    if (amountMinor <= 0n) own.delete(memberId)
  }
  return own
}

/**
 * Who paid toward the others' part this month, in plan order: how much, and how much
 * less each of the others pays when the parts are equal (null when they are not).
 */
export function contributionTreats(
  dashboard: FinanceDashboard
): { memberId: string; amountMinor: bigint; eachMinor: bigint | null }[] {
  return [...ownContributionsByMember(dashboard)].map(([memberId, amountMinor]) => {
    const parts = new Map<string, bigint>()
    for (const movement of dashboard.balanceMovements ?? []) {
      if (
        movement.kind === 'contribution' &&
        movement.period === dashboard.period &&
        movement.byMemberId === memberId &&
        movement.memberId !== memberId
      ) {
        parts.set(movement.memberId, (parts.get(movement.memberId) ?? 0n) - movement.amountMinor)
      }
    }
    const each = [...parts.values()]
    return {
      memberId,
      amountMinor,
      eachMinor: each.length > 0 && each.every((part) => part === each[0]) ? each[0]! : null
    }
  })
}

/** Each member's share of one purchase, the payer's own part included; null for not charged. */
function purchaseShares(
  entry: FinanceDashboard['ledger'][number],
  memberIds: readonly string[]
): Map<string, bigint | null> {
  // The dashboard lists the other members' shares; the payer keeps the remainder.
  const others = new Map(
    (entry.originalShareByMember ?? []).map((share) => [share.memberId, share.amount.amountMinor])
  )
  const payer = entry.payerMemberId ?? entry.memberId
  const othersMinor = [...others.values()].reduce((sum, value) => sum + value, 0n)
  const shares = new Map<string, bigint | null>()
  for (const memberId of memberIds) {
    if (memberId === payer) {
      const own = entry.displayAmount.amountMinor - othersMinor
      shares.set(memberId, own > 0n ? own : null)
    } else {
      const share = others.get(memberId) ?? null
      shares.set(memberId, share !== null && share > 0n ? share : null)
    }
  }
  return shares
}

/**
 * What the /bill picture shows for the open month's utilities: per member, the share,
 * what this bill's purchases add or take off, what carries over from before, and the
 * amount to pay; then the purchases behind it. Null when there is no plan to draw.
 */
export function buildBillImageView(input: {
  dashboard: FinanceDashboard
  locale: BotLocale
}): BillImageView | null {
  const { dashboard, locale } = input
  const plan = dashboard.utilityBillingPlan
  if (!plan || plan.memberSummaries.length === 0) return null

  const t = billImageCopy[locale]
  const currency = dashboard.currency
  const money = (minor: bigint) => formatMoneyDisplay(minor, currency, locale)
  const memberById = new Map(dashboard.members.map((member) => [member.memberId, member]))
  const nameById = new Map(
    plan.memberSummaries.map((summary) => [summary.memberId, summary.displayName])
  )
  const memberIds = plan.memberSummaries.map((summary) => summary.memberId)
  // Purchases shift utilities only under this policy; otherwise they settle elsewhere.
  const withPurchases = dashboard.paymentBalanceAdjustmentPolicy === 'utilities'

  const entries = withPurchases
    ? dashboard.ledger
        .filter((entry) => entry.kind === 'purchase' && entry.billingPeriod === dashboard.period)
        .toSorted((left, right) => (left.occurredAt ?? '').localeCompare(right.occurredAt ?? ''))
    : []
  const netById = new Map(memberIds.map((id) => [id, 0n]))
  const purchases = entries.map((entry): BillImagePurchase => {
    const shares = purchaseShares(entry, memberIds)
    const payer = entry.payerMemberId ?? entry.memberId
    for (const memberId of memberIds) {
      const paid = memberId === payer ? entry.displayAmount.amountMinor : 0n
      netById.set(memberId, (netById.get(memberId) ?? 0n) + (shares.get(memberId) ?? 0n) - paid)
    }
    const charged = memberIds.flatMap((memberId) => {
      const share = shares.get(memberId) ?? null
      return share === null ? [] : [{ name: nameById.get(memberId) ?? '—', amountMinor: share }]
    })
    const equal =
      charged.length === memberIds.length &&
      charged.every((part) => part.amountMinor === charged[0]!.amountMinor)
    return {
      title: entry.title === 'Shared purchase' ? t.untitledPurchase : entry.title,
      payerName: payer ? (nameById.get(payer) ?? entry.actorDisplayName) : null,
      amountMinor: entry.displayAmount.amountMinor,
      eachMinor: equal ? charged[0]!.amountMinor : null,
      parts: equal ? [] : charged
    }
  })

  const contributionById = new Map<string, bigint>()
  for (const movement of dashboard.balanceMovements ?? []) {
    if (movement.kind !== 'contribution' || movement.period !== dashboard.period) continue
    if (movement.byMemberId === movement.memberId) continue
    contributionById.set(
      movement.memberId,
      (contributionById.get(movement.memberId) ?? 0n) + movement.amountMinor
    )
  }
  const ownContributionById = ownContributionsByMember(dashboard)

  const members = plan.memberSummaries.map((summary): BillImageMember => {
    const member = memberById.get(summary.memberId)
    const baseShareMinor = member?.utilityShare.amountMinor ?? summary.fairShare.amountMinor
    const amountMinor = summary.vendorPaid.amountMinor + summary.assignedThisCycle.amountMinor
    const offsetMinor = member?.purchaseOffset.amountMinor ?? 0n
    const purchasesMinor = withPurchases ? (netById.get(summary.memberId) ?? 0n) : null
    // What others gave lowers the share itself: the contribution is told once, apart.
    const contributionMinor = withPurchases ? (contributionById.get(summary.memberId) ?? 0n) : 0n
    const shareMinor = baseShareMinor + contributionMinor
    // A contribution moves the plan like a purchase balance, so the amount holds it; the
    // row shows the member's own bill and the contribution beside it.
    const ownContributionMinor = ownContributionById.get(summary.memberId) ?? 0n
    const carryMinor =
      purchasesMinor === null
        ? null
        : offsetMinor - purchasesMinor - contributionMinor - ownContributionMinor
    const roundingMinor = summary.rounding?.amountMinor ?? 0n
    const adds =
      shareMinor + (purchasesMinor ?? 0n) + (carryMinor ?? 0n) + roundingMinor ===
      amountMinor - ownContributionMinor
    // The plan routes whole bills and clamps at zero, and it may be locked before a
    // late change: then the row needs the same words the text card uses.
    const explanation =
      adds || !member
        ? null
        : purchaseBalanceLine({
            locale,
            currency,
            policy: dashboard.paymentBalanceAdjustmentPolicy,
            memberSummaries: plan.memberSummaries,
            memberId: summary.memberId,
            utilityShare: member.utilityShare,
            liveOffset: member.purchaseOffset
          })
    return {
      memberId: summary.memberId,
      name: summary.displayName,
      shareMinor,
      purchasesMinor,
      ownContributionMinor,
      carryMinor,
      roundingMinor,
      amountMinor,
      status:
        summary.assignedThisCycle.amountMinor <= 0n && summary.vendorPaid.amountMinor > 0n
          ? 'paid'
          : amountMinor <= 0n
            ? 'nothing'
            : null,
      note: explanation ? explanation.replace(/^🛒\s*/, '') : null
    }
  })

  const totalMinor = members.reduce((sum, member) => sum + member.amountMinor, 0n)
  const dueDate = plan.dueDate ? formatDayDisplay(plan.dueDate, locale) : null
  // The biggest purchases, kept in the order they were made.
  const biggest = new Set(
    purchases
      .toSorted((left, right) =>
        left.amountMinor === right.amountMinor ? 0 : left.amountMinor > right.amountMinor ? -1 : 1
      )
      .slice(0, MAX_PURCHASE_ROWS)
  )
  const shown = purchases.filter((purchase) => biggest.has(purchase))
  const hidden = purchases.filter((purchase) => !biggest.has(purchase))
  const paidBy = new Map<string, bigint>()
  for (const purchase of purchases) {
    const name = purchase.payerName ?? '—'
    paidBy.set(name, (paidBy.get(name) ?? 0n) + purchase.amountMinor)
  }
  const payers = [...paidBy]
    .map(([name, amountMinor]) => ({ name, amountMinor }))
    .toSorted((left, right) =>
      left.amountMinor === right.amountMinor ? 0 : left.amountMinor > right.amountMinor ? -1 : 1
    )
  const sum = (list: readonly BillImagePurchase[]) =>
    list.reduce((total, purchase) => total + purchase.amountMinor, 0n)

  return {
    locale,
    currency,
    title: t.title(dashboard.period),
    subtitle: t.subtitle(money(totalMinor), dueDate),
    members,
    contributors: contributionTreats(dashboard).map((treat) => ({
      name: nameById.get(treat.memberId) ?? '—',
      amountMinor: treat.amountMinor,
      eachMinor: treat.eachMinor
    })),
    columns: {
      purchases: members.some((member) => (member.purchasesMinor ?? 0n) !== 0n),
      carry: members.some((member) => (member.carryMinor ?? 0n) !== 0n),
      rounding: members.some((member) => member.roundingMinor !== 0n)
    },
    purchases:
      purchases.length === 0
        ? null
        : {
            count: purchases.length,
            totalMinor: sum(purchases),
            payers,
            equal: shown.filter((purchase) => purchase.eachMinor !== null),
            other: shown.filter((purchase) => purchase.eachMinor === null),
            hidden: hidden.length > 0 ? { count: hidden.length, totalMinor: sum(hidden) } : null
          }
  }
}

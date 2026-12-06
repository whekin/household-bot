import { formatMoneyDisplay, Money, type CurrencyCode } from '@household/domain'

import type { BotLocale } from './i18n'
import { paymentCardCopy } from './i18n/payment-cards'

export type PurchaseBalancePolicy = 'utilities' | 'rent' | 'separate'

export interface PurchasePlanMemberSummary {
  memberId: string
  fairShare: Money
  vendorPaid: Money
  assignedThisCycle: Money
}

// Below a whole lari a carry is rounding between shares, not something to tell people about.
const PURCHASE_TAIL_MIN_MINOR = 100n

/**
 * How shared purchases shaped one member's utilities amount, as a `🛒` line.
 *
 * In utilities mode the plan already folds purchases in: a member's target is
 * their utility share plus what they owe on purchases (or minus what they are
 * owed). The line spells that sum out, so the amount beside the name reads as
 * arithmetic instead of a separate debt. It is read from the plan, not the live
 * balance: the live balance also counts purchases made after the plan locked.
 *
 * Wording stays in the third person: the line is read by the whole household.
 */
export function purchaseBalanceLine(input: {
  locale: BotLocale
  currency: CurrencyCode
  policy: PurchaseBalancePolicy
  memberSummaries: readonly PurchasePlanMemberSummary[] | null
  memberId: string
  utilityShare: Money | null
  liveOffset: Money | null
}): string | null {
  const copy = paymentCardCopy[input.locale]
  const money = (minor: bigint) =>
    formatMoneyDisplay(minor < 0n ? -minor : minor, input.currency, input.locale)
  const liveMinor = input.liveOffset?.amountMinor ?? 0n

  if (input.policy !== 'utilities') {
    if (liveMinor === 0n) {
      return null
    }
    if (input.policy === 'rent') {
      return liveMinor > 0n
        ? copy.purchasesDueViaRent(money(liveMinor))
        : copy.purchasesCreditViaRent(money(liveMinor))
    }
    return liveMinor > 0n
      ? copy.purchasesDueSeparately(money(liveMinor))
      : copy.purchasesCreditSeparately(money(liveMinor))
  }

  const planSummary =
    input.memberSummaries?.find((summary) => summary.memberId === input.memberId) ?? null
  if (!planSummary || !input.utilityShare) {
    // Outside the plan (it locked before this purchase): only a later cycle can carry it.
    if (liveMinor === 0n) {
      return null
    }
    return liveMinor > 0n
      ? copy.purchasesDueNextMonth(money(liveMinor))
      : copy.purchasesCreditNextMonth(money(liveMinor))
  }

  const shareMinor = input.utilityShare.amountMinor
  const targetMinor = planSummary.fairShare.amountMinor

  // The target clamps at zero: purchases covered the whole share and the
  // household still owes this member the rest, which only a later cycle can repay.
  if (targetMinor === 0n && shareMinor > 0n) {
    // A member who owes on purchases was not covered by them: the plan simply
    // has nothing for them, so there is no arithmetic to show.
    if (liveMinor > 0n) {
      return null
    }
    const covered = copy.shareCoveredByPurchases(money(shareMinor))
    // Before anyone pays, the live balance is still the plan's input, so the
    // remainder is exact. Afterwards a purchase may have come in after the plan locked.
    const nothingPaidYet = (input.memberSummaries ?? []).every(
      (summary) => summary.vendorPaid.amountMinor === 0n
    )
    if (!nothingPaidYet) {
      return liveMinor < 0n ? `${covered}, ${copy.restReturnsUnknown}` : covered
    }
    // Nothing paid and no credit: the target is zero for some other reason.
    if (liveMinor === 0n) {
      return null
    }
    const restMinor = -liveMinor - shareMinor
    return restMinor >= PURCHASE_TAIL_MIN_MINOR
      ? `${covered}, ${copy.restReturns(money(restMinor))}`
      : covered
  }

  const purchasesMinor = targetMinor - shareMinor
  if (purchasesMinor === 0n) {
    // The plan carried no purchases for this member, yet a balance is left once
    // their own row is settled: it came after the plan locked and only the next
    // cycle can carry it. While their row is open the live balance still shifts
    // with everyone else's payments, so nothing is said yet.
    const rowSettled =
      planSummary.assignedThisCycle.amountMinor === 0n && planSummary.vendorPaid.amountMinor > 0n
    if (!rowSettled || liveMinor === 0n) {
      return null
    }
    return liveMinor > 0n
      ? copy.purchasesDueNextMonth(money(liveMinor))
      : copy.purchasesCreditNextMonth(money(liveMinor))
  }

  const base = copy.shareWithPurchases(
    money(shareMinor),
    purchasesMinor > 0n ? '+' : '−',
    money(purchasesMinor)
  )
  // The plan routes whole bills, so a member can be handed less or more than
  // their target. The gap carries into the next cycle.
  const nowMinor = planSummary.vendorPaid.amountMinor + planSummary.assignedThisCycle.amountMinor
  const deltaMinor = nowMinor - targetMinor
  if (deltaMinor > -PURCHASE_TAIL_MIN_MINOR && deltaMinor < PURCHASE_TAIL_MIN_MINOR) {
    return base
  }
  return `${base} ${
    deltaMinor < 0n
      ? copy.restNextMonth(money(targetMinor), money(nowMinor))
      : copy.extraReturnsNextMonth(money(targetMinor), money(nowMinor))
  }`
}

/** Whether any member's utilities amount this cycle was moved by shared purchases. */
export function planIncludesPurchases(input: {
  policy: PurchaseBalancePolicy
  memberSummaries: readonly PurchasePlanMemberSummary[] | null
  members: readonly { memberId: string; utilityShare: Money }[]
}): boolean {
  if (input.policy !== 'utilities' || !input.memberSummaries) {
    return false
  }
  const shareById = new Map(
    input.members.map((member) => [member.memberId, member.utilityShare.amountMinor])
  )
  return input.memberSummaries.some((summary) => {
    const shareMinor = shareById.get(summary.memberId)
    return shareMinor !== undefined && summary.fairShare.amountMinor !== shareMinor
  })
}

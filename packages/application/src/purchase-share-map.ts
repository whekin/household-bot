import { Money, splitEvenlyByMember } from '@household/domain'
import type { FinanceParsedPurchaseRecord } from '@household/ports'

export function buildPurchaseShareMap(input: {
  purchase: Pick<FinanceParsedPurchaseRecord, 'amountMinor' | 'participants'> & { currency: string }
  amount: Money
  activePurchaseParticipantIds: readonly string[]
}): ReadonlyMap<string, Money> {
  const shares = new Map<string, Money>()
  const explicitParticipants =
    input.purchase.participants?.filter((participant) => participant.included !== false) ?? []

  if (explicitParticipants.length > 0) {
    const explicitShares = explicitParticipants.filter(
      (participant) => participant.shareAmountMinor !== null
    )
    if (explicitShares.length > 0) {
      const currency = input.amount.currency
      for (const participant of explicitShares)
        shares.set(participant.memberId, Money.zero(currency))
      // In the purchase's own currency the stored shares are the bill's shares as they are.
      if (input.purchase.currency === currency) {
        for (const participant of explicitShares)
          shares.set(participant.memberId, Money.fromMinor(participant.shareAmountMinor!, currency))
        return shares
      }
      // In another currency they are converted at the purchase's own rate: the part of
      // the converted total they cover, split in their proportions, members in id order.
      // Shares that add up to the price split the converted total exactly.
      const ordered = explicitShares
        .filter((participant) => participant.shareAmountMinor! > 0n)
        .sort((left, right) =>
          left.memberId < right.memberId ? -1 : left.memberId > right.memberId ? 1 : 0
        )
      const covered = ordered.reduce((sum, participant) => sum + participant.shareAmountMinor!, 0n)
      const price = input.purchase.amountMinor
      const coveredMinor =
        price > 0n ? (input.amount.amountMinor * covered * 2n + price) / (price * 2n) : 0n
      if (coveredMinor > 0n) {
        const parts = Money.fromMinor(coveredMinor, currency).splitByWeights(
          ordered.map((participant) => participant.shareAmountMinor!)
        )
        ordered.forEach((participant, index) => shares.set(participant.memberId, parts[index]!))
      }
      return shares
    }

    return splitEvenlyByMember(
      input.amount,
      explicitParticipants.map((participant) => participant.memberId)
    )
  }

  return splitEvenlyByMember(input.amount, input.activePurchaseParticipantIds)
}

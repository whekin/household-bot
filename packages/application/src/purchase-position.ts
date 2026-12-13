import { createHash } from 'node:crypto'
import {
  changeOwnPurchasePosition,
  chipInShares,
  Money,
  percentOfMinor,
  purchaseSplitShares,
  type ChipInChoice,
  type PurchasePosition,
  type PurchaseSplitState
} from '@household/domain'
import type {
  FinanceParsedPurchaseRecord,
  PurchaseChipIn,
  HouseholdMemberRecord
} from '@household/ports'
import { countedChoices } from './chip-in-service'

export type PurchasePositionRequest = {
  purchaseId: string
  billingPeriod: string
  memberId: string
  position: PurchasePosition | { kind: 'percent'; basisPoints: number }
}
export interface PurchasePositionPreview {
  revision: string
  shareMinor: bigint
  shares: ReadonlyMap<string, bigint>
  deltas: ReadonlyMap<string, bigint>
  currency: FinanceParsedPurchaseRecord['currency']
}

export function calculatePurchasePosition(
  request: PurchasePositionRequest,
  purchase: FinanceParsedPurchaseRecord,
  members: readonly HouseholdMemberRecord[],
  chipIn: PurchaseChipIn | null
) {
  const { memberId } = request
  const payerId = purchase.payerMemberId
  const activeIds = members
    .filter((m) => m.status === 'active')
    .map((m) => m.id)
    .sort()
  if (memberId === payerId || !activeIds.includes(memberId) || !activeIds.includes(payerId))
    throw new Error('This member cannot change the share')
  const total = Money.fromMinor(purchase.amountMinor, purchase.currency)
  const included = (purchase.participants ?? []).filter((p) => p.included !== false)
  const fixed = included.filter((p) => p.shareAmountMinor !== null)
  const split: PurchaseSplitState = fixed.length
    ? {
        mode: 'custom_amounts',
        shares: new Map(fixed.map((p) => [p.memberId, p.shareAmountMinor!]))
      }
    : { mode: 'equal', includedIds: included.length ? included.map((p) => p.memberId) : activeIds }
  const before = purchaseSplitShares({ total, split })
  const preserved = new Map([...before].filter(([id]) => !activeIds.includes(id)))
  let position: PurchasePosition =
    request.position.kind === 'percent'
      ? {
          kind: 'amount',
          amountMinor: percentOfMinor(total.amountMinor, request.position.basisPoints)
        }
      : request.position
  let next: PurchaseSplitState
  let answer: ChipInChoice | undefined
  if (chipIn) {
    answer = position.kind === 'out' ? { kind: 'declined' } : position
    const choices = countedChoices(
      purchase,
      members,
      chipIn.choices.filter((c) => c.memberId !== memberId),
      true
    )
    choices.set(memberId, answer)
    next = {
      mode: 'custom_amounts',
      shares: chipInShares({ totalMinor: total.amountMinor, payerId, ask: chipIn.ask, choices })
    }
  } else {
    if (split.mode === 'custom_amounts' && position.kind === 'equal') {
      const count = new Set([...before.keys(), payerId, memberId]).size
      position = { kind: 'amount', amountMinor: total.amountMinor / BigInt(count) }
    }
    if (split.mode === 'equal' && preserved.size) {
      const rest = Money.fromMinor(
        total.amountMinor - [...preserved.values()].reduce((a, b) => a + b, 0n),
        total.currency
      )
      const editable = changeOwnPurchasePosition({
        total: rest,
        payerId,
        memberId,
        split: {
          mode: 'equal',
          includedIds: split.includedIds.filter((id) => activeIds.includes(id))
        },
        position
      })
      next = {
        mode: 'custom_amounts',
        shares: new Map([...preserved, ...purchaseSplitShares({ total: rest, split: editable })])
      }
    } else next = changeOwnPurchasePosition({ total, payerId, memberId, split, position })
  }
  const shares = purchaseSplitShares({ total, split: next })
  const ids = [...new Set([...activeIds, ...before.keys(), ...shares.keys()])].sort()
  const deltas = new Map<string, bigint>()
  for (const id of ids) {
    const delta = (shares.get(id) ?? 0n) - (before.get(id) ?? 0n)
    if (delta !== 0n) deltas.set(id, delta)
  }
  const revision = createHash('sha256')
    .update(
      JSON.stringify(
        [
          purchase.id,
          request.billingPeriod,
          purchase.coreVersion,
          purchase.currency,
          payerId,
          memberId,
          split.mode,
          next.mode,
          answer,
          ids.map((id) => [id, activeIds.includes(id), before.get(id), shares.get(id)])
        ],
        (_, value) => (typeof value === 'bigint' ? value.toString() : value)
      )
    )
    .digest('hex')
  const preview: PurchasePositionPreview = {
    revision,
    shares,
    deltas,
    currency: purchase.currency,
    shareMinor: shares.get(memberId) ?? 0n
  }
  return {
    preview,
    preserved,
    answer,
    activeIds,
    split: {
      mode: next.mode,
      participants: ids.map((id) => {
        if (next.mode === 'equal') return { memberId: id, included: next.includedIds.includes(id) }
        const minor = shares.get(id) ?? 0n
        return minor > 0n
          ? {
              memberId: id,
              included: true,
              shareAmountMajor: Money.fromMinor(minor, purchase.currency).toMajorString()
            }
          : { memberId: id, included: false }
      })
    }
  }
}

import type { BillingPeriod } from './billing-period'
import type { BillingCycleId, MemberId, PurchaseEntryId } from './ids'
import type { Money } from './money'

export type UtilitySplitMode = 'equal' | 'weighted_by_days'
export type PurchaseSplitMode = 'equal' | 'custom_amounts'

export interface SettlementMemberInput {
  memberId: MemberId
  active: boolean
  participatesInRent?: boolean
  participatesInUtilities?: boolean
  participatesInPurchases?: boolean
  rentWeight?: number
  utilityDays?: number
}

export interface SettlementPurchaseInput {
  purchaseId: PurchaseEntryId
  payerId: MemberId
  amount: Money
  description?: string
  splitMode?: PurchaseSplitMode
  participants?: readonly {
    memberId: MemberId
    shareAmount?: Money
  }[]
}

export interface SettlementInput {
  cycleId: BillingCycleId
  period: BillingPeriod
  rent: Money
  utilities: Money
  utilitySplitMode: UtilitySplitMode
  members: readonly SettlementMemberInput[]
  purchases: readonly SettlementPurchaseInput[]
  /**
   * What each member is owed (positive) or owes (negative) from everything before
   * this settlement: purchases, transfers and past over- or under-payments. It lowers
   * (or raises) the member's purchase offset one for one.
   */
  balancesCarriedIn?: readonly {
    memberId: MemberId
    amount: Money
  }[]
}

export interface SettlementMemberLine {
  memberId: MemberId
  rentShare: Money
  utilityShare: Money
  purchaseOffset: Money
  netDue: Money
  explanations: readonly string[]
}

export interface SettlementResult {
  cycleId: BillingCycleId
  period: BillingPeriod
  lines: readonly SettlementMemberLine[]
  totalDue: Money
}

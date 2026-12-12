import type { ChipInAsk, ChipInChoice } from '@household/domain'

/**
 * A purchase the others chip in on by choice: the payer's ask and each member's answer.
 * The purchase's own split is worked out from these and saved on the purchase.
 */
export interface PurchaseChipIn {
  purchaseId: string
  ask: ChipInAsk
  choices: readonly { memberId: string; choice: ChipInChoice; updatedAt: string }[]
  createdAt: string
}

export interface ChipInRepository {
  getChipIn(purchaseId: string): Promise<PurchaseChipIn | null>
  listChipInPurchaseIds(): Promise<readonly string[]>
  /** False when the purchase already has one. */
  startChipIn(input: { purchaseId: string; ask: ChipInAsk }): Promise<boolean>
  setChipInAsk(input: { purchaseId: string; ask: ChipInAsk }): Promise<void>
  /** A null choice takes the member's answer back. */
  setChipInChoice(input: {
    purchaseId: string
    memberId: string
    choice: ChipInChoice | null
  }): Promise<void>
  deleteChipIn(purchaseId: string): Promise<boolean>
}

/** Preconditions and answer to persist in the same transaction as the purchase split. */
export interface ChipInWrite {
  openPeriod: string
  coreVersion: number
  activeMemberIds: readonly string[]
  previous: PurchaseChipIn | null
  change:
    | { action: 'start' | 'ask'; ask: ChipInAsk }
    | { action: 'choose'; memberId: string; choice: ChipInChoice | null }
    | { action: 'stop' }
}

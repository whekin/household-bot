import type { Instant } from '@household/domain'

export interface OverduePaymentDigestRecord {
  householdId: string
  localDate: string
  status: 'sending' | 'sent'
  telegramChatId: string | null
  telegramMessageId: string | null
  claimedAt: Instant
  sentAt: Instant | null
  clearedAt: Instant | null
}

/**
 * The daily "still unpaid" message: at most one per household per local day. A claim
 * is never taken over, even if its worker died: a missed day is better than a double post.
 */
export interface OverduePaymentDigestRepository {
  /** True when this caller may send the day's digest. */
  claimDigest(input: { householdId: string; localDate: string }): Promise<boolean>
  /** Gives up a claim whose send Telegram rejected, so a later tick can retry. */
  releaseDigest(input: { householdId: string; localDate: string }): Promise<void>
  markDigestSent(input: {
    householdId: string
    localDate: string
    telegramChatId: string
    telegramMessageId: string
    sentAt: Instant
  }): Promise<void>
  /**
   * Sent digests whose message is still in the chat, oldest first; with
   * `beforeLocalDate`, only the ones from earlier days.
   */
  listDigestsInChat(input: {
    householdId: string
    beforeLocalDate?: string
  }): Promise<OverduePaymentDigestRecord[]>
  markDigestCleared(input: {
    householdId: string
    localDate: string
    clearedAt: Instant
  }): Promise<void>
}

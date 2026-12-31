import type { CurrencyCode } from '@household/domain'

export interface YearWrappedMoney {
  amountMinor: bigint
  currency: CurrencyCode
}

/** An amount as entered, and in its month's settlement currency; null without a stored rate. */
export interface YearWrappedCharge {
  entered: YearWrappedMoney
  settled: YearWrappedMoney | null
}

/** Plain facts of one household's year; what is worth telling is decided from them later. */
export interface YearWrappedFacts {
  /** Active members, the longest-living first. */
  members: readonly { id: string; displayName: string }[]
  /** The billing cycles of the year, in order. `period` is YYYY-MM everywhere. */
  months: readonly {
    period: string
    rent: YearWrappedCharge | null
    utilities: readonly YearWrappedCharge[]
  }[]
  purchases: readonly (YearWrappedCharge & {
    /** The local month it was bought in, not the bill it went into. */
    period: string
    payerMemberId: string
    recordedByMemberId: string | null
    /** Local hour (0-23) it was written down. */
    recordedHour: number
    description: string | null
  })[]
  choresDone: readonly { memberId: string; count: number }[]
  /** The group chat's stored messages in order, without their text. */
  messages: readonly {
    threadId: string | null
    /** The thread is bound to a job (purchases, payments, chores, feedback). */
    jobTopic: boolean
    isBot: boolean
    /** Null for the bot and for people who are not members. */
    memberId: string | null
    namesBot: boolean
    period: string
    sentAtEpochSeconds: number
  }[]
  /** Posted anonymous messages of the whole household; never who wrote them. */
  anonymousMessages: number
  /** The hand-picked bot replies, in the order they were asked for. */
  quotes: readonly string[]
}

export interface WrappedQuoteApproval {
  id: string
  sha256: string
}

interface DeliveryKey {
  householdId: string
  year: number
  part: 'album' | 'greeting'
}

export interface YearWrappedRepository {
  claimDelivery(key: DeliveryKey): Promise<'claimed' | 'confirmed' | 'blocked'>
  finishDelivery(key: DeliveryKey, result: 'confirmed' | 'refused'): Promise<void>
  assignPrediction(input: {
    householdId: string
    year: number
    memberId: string
    predictionCount: number
  }): Promise<number>

  loadFacts(input: {
    householdId: string
    year: number
    timezone: string
    quoteApprovals: readonly WrappedQuoteApproval[]
    namesBot: (messageText: string) => boolean
  }): Promise<YearWrappedFacts>
}

import type { AiBudgetMode, AiModel } from '@household/domain'

export interface MiniAppSession {
  authorized: boolean
  member?: {
    id: string
    householdId: string
    householdName: string
    displayName: string
    status: 'active' | 'away' | 'left'
    isAdmin: boolean
    preferredLocale: 'en' | 'ru' | null
    householdDefaultLocale: 'en' | 'ru'
  }
  telegramUser?: {
    firstName: string | null
    username: string | null
    languageCode: string | null
  }
  onboarding?: {
    status: 'join_required' | 'pending' | 'open_from_group'
    householdName?: string
    householdDefaultLocale?: 'en' | 'ru'
  }
}

export interface MiniAppLocalePreference {
  scope: 'member' | 'household'
  effectiveLocale: 'en' | 'ru'
  memberPreferredLocale: 'en' | 'ru' | null
  householdDefaultLocale: 'en' | 'ru'
}

export interface MiniAppPendingMember {
  telegramUserId: string
  displayName: string
  username: string | null
  languageCode: string | null
}

export interface MiniAppMemberPresenceDaysRecord {
  householdId: string
  memberId: string
  period: string
  daysPresent: number
}

export interface MiniAppMember {
  id: string
  displayName: string
  status: 'active' | 'away' | 'left'
  rentShareWeight: number
  isAdmin: boolean
  daysPresent?: number
}

export interface MiniAppBillingSettings {
  householdId: string
  settlementCurrency: 'USD' | 'GEL'
  paymentBalanceAdjustmentPolicy: 'utilities' | 'rent' | 'separate'
  purchaseReviewEnabled: boolean
  rentAmountMinor: string | null
  rentCurrency: 'USD' | 'GEL'
  rentDueDay: number
  rentWarningDay: number
  utilitiesDueDay: number
  utilitiesReminderDay: number
  preferredUtilityPayerMemberId: string | null
  timezone: string
  rentPaymentDestinations: readonly MiniAppRentPaymentDestination[] | null
}

export interface MiniAppRentPaymentDestination {
  label: string
  recipientName: string | null
  bankName: string | null
  account: string
  note: string | null
  link: string | null
}

export interface MiniAppAssistantConfig {
  householdId: string
  assistantContext: string | null
  assistantTone: string | null
}

export interface MiniAppAiBudget {
  mainModel: AiModel
  monthlyLimitMicroUsd: string
  monthSpentMicroUsd: string
  mode: AiBudgetMode
}

export interface MiniAppNotificationSettings {
  householdId: string
  periodEvents: boolean
  planEvents: boolean
  purchaseEvents: boolean
  paymentEvents: boolean
}

export interface MiniAppUtilityCategory {
  id: string
  householdId: string
  slug: string
  name: string
  sortOrder: number
  isActive: boolean
  providerName: string | null
  customerNumber: string | null
  paymentLink: string | null
  note: string | null
}

export interface MiniAppTopicBinding {
  role: 'purchase' | 'feedback' | 'payments' | 'chores'
  telegramThreadId: string
  topicName: string | null
}

/** Where one member stands on a bill under review. */
export interface MiniAppPurchaseReviewMember {
  memberId: string
  displayName: string
  toReview: number
  signOffOwed: boolean
  objections: number
}

/** A bill whose purchases can be reviewed now, as the viewer stands on it. */
export interface MiniAppPurchaseReviewSummary {
  period: string
  kind: 'rent' | 'utilities'
  /** The close day has passed: the list is final and the bill waits for everyone. */
  closed: boolean
  /** The day later purchases start going into the next bill, YYYY-MM-DD. */
  closesOn: string
  purchases: number
  toReview: number
  shareRose: number
  signedOff: boolean
  canSignOff: boolean
  myObjections: number
  objectionsToMine: number
  members: readonly MiniAppPurchaseReviewMember[]
  /** A purchase whose split must be fixed before anyone can check anything. */
  broken: { title: string | null; canFix: boolean } | null
}

export interface MiniAppPurchaseReviewItem {
  purchaseId: string
  version: number
  title: string | null
  occurredAt: string
  payerMemberId: string | null
  payerDisplayName: string
  paidByViewer: boolean
  payerActive: boolean
  amountMajor: string
  currency: 'USD' | 'GEL'
  state: 'to_review' | 'share_rose' | 'confirmed' | 'disputed'
  changedSinceReview: boolean
  /** The share the viewer agreed to, on the purchase as it is now. */
  agreedShareMajor: string | null
  shareMajor: string
  billShareMajor: string | null
  split: 'equal' | 'amounts'
  chipIn: boolean
  movedFrom: string | null
  /** Whether the members who pay for it have all agreed to their parts. */
  agreed: boolean
  shares: readonly { memberId: string; displayName: string; shareMajor: string }[]
  objections: readonly { memberId: string; displayName: string; note: string | null }[]
}

export interface MiniAppPendingPurchaseReview {
  status: 'pending'
  period: string
  nextPeriod: string
  kind: 'rent' | 'utilities'
  currency: 'USD' | 'GEL'
  fingerprint: string
  closed: boolean
  /** The day later purchases start going into the next bill, YYYY-MM-DD. */
  closesOn: string
  signedOff: boolean
  canSignOff: boolean
  /** Null until the bill's exchange rate is fixed, on the close day. */
  totalShareMajor: string | null
  paidMajor: string | null
  /** Positive is added to the viewer's bill, negative comes off it. */
  balanceMajor: string | null
  members: readonly MiniAppPurchaseReviewMember[]
  items: readonly MiniAppPurchaseReviewItem[]
}

export type MiniAppPurchaseReview =
  | MiniAppPendingPurchaseReview
  | {
      status: 'released' | 'closed' | 'disabled' | 'not_found' | 'invalid'
      period: string
      broken?: { purchaseId: string; title: string | null; paidByViewer: boolean }
    }

export interface MiniAppSharePreview {
  revision: string
  shareMajor: string
  changes: readonly {
    memberId: string
    displayName: string
    shareMajor: string
    deltaMajor: string
  }[]
}

export interface MiniAppShareOptions {
  currency: 'USD' | 'GEL'
  priceMajor: string
  shareMajor: string
  maxMajor: string
  equal: MiniAppSharePreview | null
  out: MiniAppSharePreview
}

export interface MiniAppDashboard {
  purchaseReviews?: readonly MiniAppPurchaseReviewSummary[]
  balanceUpdatePending?: boolean
  purchaseReview?: {
    kind: 'rent' | 'utilities'
    period: string
  }
  period: string
  currency: 'USD' | 'GEL'
  timezone: string
  rentWarningDay: number
  rentDueDay: number
  utilitiesReminderDay: number
  utilitiesDueDay: number
  paymentBalanceAdjustmentPolicy: 'utilities' | 'rent' | 'separate'
  rentPaymentDestinations: readonly MiniAppRentPaymentDestination[] | null
  totalDueMajor: string
  totalPaidMajor: string
  totalRemainingMajor: string
  billingStage: 'utilities' | 'rent' | 'idle'
  rentSourceAmountMajor: string
  rentSourceCurrency: 'USD' | 'GEL'
  rentDisplayAmountMajor: string
  rentFxRateMicros: string | null
  rentFxEffectiveDate: string | null
  utilityBillingPlan?: {
    version: number
    status: 'active' | 'diverged' | 'superseded' | 'settled'
    dueDate: string
    updatedFromVersion: number | null
    reason: string | null
    categories: readonly {
      utilityBillId: string
      billName: string
      billTotalMajor: string
      assignedAmountMajor: string
      remainingAmountMajor: string
      assignedMemberId: string
      assignedDisplayName: string
      paidAmountMajor: string
      isFullAssignment: boolean
      splitGroupId: string | null
    }[]
    memberSummaries: readonly {
      memberId: string
      displayName: string
      fairShareMajor: string
      vendorPaidMajor: string
      assignedThisCycleMajor: string
      projectedDeltaAfterPlanMajor: string
      /** Rounding to whole lari moved this member's amount by this much; absent is none. */
      roundingMajor?: string
    }[]
    vendorPayments?: readonly {
      id: string
      utilityBillId: string | null
      billName: string
      payerMemberId: string
      payerDisplayName: string
      amountMajor: string
      /** How much of it was given to the others; absent or "0.00" when none. */
      giftMajor?: string
      recordedByMemberId?: string | null
      fromPaymentRecord?: boolean
      matchedPlan: boolean
      recordedAt: string
    }[]
  } | null
  rentBillingState: {
    dueDate: string
    paymentDestinations: readonly MiniAppRentPaymentDestination[] | null
    memberSummaries: readonly {
      memberId: string
      displayName: string
      dueMajor: string
      paidMajor: string
      remainingMajor: string
    }[]
  }
  utilityCategories?: readonly {
    slug: string
    name: string
    providerName: string | null
    customerNumber: string | null
    paymentLink: string | null
    note: string | null
  }[]
  members: {
    memberId: string
    displayName: string
    status?: 'active' | 'away' | 'left'
    daysPresent?: number
    predictedUtilityShareMajor: string | null
    rentShareMajor: string
    utilityShareMajor: string
    purchaseOffsetMajor: string
    netDueMajor: string
    paidMajor: string
    remainingMajor: string
    overduePayments: readonly {
      kind: 'rent' | 'utilities'
      amountMajor: string
      periods: readonly string[]
    }[]
    explanations: readonly string[]
  }[]
  paymentPeriods?: {
    period: string
    utilityTotalMajor: string
    hasOverdueBalance: boolean
    isCurrentPeriod: boolean
    kinds: {
      revision?: string
      kind: 'rent' | 'utilities'
      totalDueMajor: string
      totalPaidMajor: string
      totalRemainingMajor: string
      unresolvedMembers: {
        memberId: string
        displayName: string
        suggestedAmountMajor: string
        baseDueMajor: string
        paidMajor: string
        remainingMajor: string
        effectivelySettled: boolean
      }[]
    }[]
  }[]
  cycleHistory?: readonly {
    period: string
    currency: 'USD' | 'GEL'
    source: 'frozen' | 'legacy'
    totalDueMajor: string
    totalPaidMajor: string
    totalRemainingMajor: string
    rentTotalMajor: string
    utilityTotalMajor: string
    purchaseVolumeMajor: string
    purchaseCount: number
    members: readonly {
      memberId: string
      displayName: string
      rentShareMajor: string
      utilityShareMajor: string
      paidMajor: string
      remainingMajor: string
    }[]
    purchaseContributors: readonly {
      memberId: string
      displayName: string
      amountMajor: string
      purchaseCount: number
    }[]
  }[]
  ledger: {
    id: string
    kind: 'purchase' | 'utility' | 'payment'
    title: string
    memberId: string | null
    paymentKind: 'rent' | 'utilities' | null
    isRoundingAdjustment?: boolean
    amountMajor: string
    currency: 'USD' | 'GEL'
    displayAmountMajor: string
    displayCurrency: 'USD' | 'GEL'
    fxRateMicros: string | null
    fxEffectiveDate: string | null
    actorDisplayName: string | null
    occurredAt: string | null
    purchaseSplitMode?: 'equal' | 'custom_amounts'
    /** The bill (YYYY-MM) this purchase goes into. */
    billingPeriod?: string
    /** An admin counted it in a bill other than the one the close day gives. */
    billingPeriodOverridden?: boolean
    resolutionStatus?: 'unresolved' | 'resolved'
    resolvedAt?: string | null
    outstandingByMember?: readonly {
      memberId: string
      amountMajor: string
    }[]
    purchaseParticipants?: readonly {
      memberId: string
      included: boolean
      /** As entered, in the purchase's currency: what editing starts from. */
      shareAmountMajor: string | null
      /** As the bill counts it, in the bill's currency: what is shown. */
      displayShareAmountMajor?: string | null
    }[]
    payerMemberId?: string
    createdByMemberId?: string | null
    hasRecordedAllocations?: boolean
  }[]
  notifications: {
    id: string
    summaryText: string
    scheduledFor: string
    status: 'scheduled' | 'sent' | 'cancelled'
    deliveryMode: 'topic' | 'dm_all' | 'dm_selected'
    dmRecipientMemberIds: readonly string[]
    dmRecipientDisplayNames: readonly string[]
    creatorMemberId: string
    creatorDisplayName: string
    assigneeMemberId: string | null
    assigneeDisplayName: string | null
    canCancel: boolean
    canEdit: boolean
  }[]
}

/** Amounts are signed major strings: plus raises what the member pays, minus lowers it. */
export interface MiniAppBalanceStatementItem {
  kind: 'purchase' | 'transfer' | 'settled_outside' | 'contribution'
  sourceId: string | null
  /** A contribution's note, when it has one. */
  title: string | null
  /** Signed effect on this member; a contribution is + for the contributor, − for the rest. */
  amountMajor: string
  /** The whole purchase (or contribution) and who paid it, when the ledger still lists it. */
  purchaseAmountMajor: string | null
  /** The buyer, or the contributor. */
  payerMemberId: string | null
  payerDisplayName: string | null
  occurredAt: string | null
}

export interface MiniAppBalanceStatementMonth {
  period: string
  openingMajor: string
  closingMajor: string
  /** Shares in others' purchases (+) minus what others owed for the member's own (−). */
  purchasesMajor: string
  transfersMajor: string
  settledOutsideMajor: string
  /** Utilities contributions: + for the member's own, − for others' shares in them. */
  contributionsMajor: string
  /** Closed months only: what the member paid against their own base share. */
  settled: {
    kind: 'utilities' | 'rent'
    shareMajor: string
    paidMajor: string
    remainingMajor: string
    /** −(paid + remaining − share): paying above the share settles purchases. */
    amountMajor: string
  } | null
  items: readonly MiniAppBalanceStatementItem[]
}

/**
 * Each member's purchase balance month by month. Per month, opening + purchases +
 * transfers + settledOutside + contributions + settled.amount = closing; the last month is the open
 * bill and its closing is the member's balance.
 */
export interface MiniAppBalanceStatement {
  period: string
  currency: 'USD' | 'GEL'
  policy: 'utilities' | 'rent' | 'separate'
  members: readonly {
    memberId: string
    displayName: string
    balanceMajor: string
    /** Oldest first. */
    months: readonly MiniAppBalanceStatementMonth[]
  }[]
}

export interface MiniAppHouseholdFact {
  key: string
  title: string
  body: string
  updatedAt: string
}

export interface MiniAppAdminSettingsPayload {
  householdName: string
  settings: MiniAppBillingSettings
  assistantConfig: MiniAppAssistantConfig
  notificationSettings: MiniAppNotificationSettings
  topics: readonly MiniAppTopicBinding[]
  categories: readonly MiniAppUtilityCategory[]
  facts: readonly MiniAppHouseholdFact[]
  members: readonly MiniAppMember[]
  /** Null when the bot runs without AI. */
  aiBudget: MiniAppAiBudget | null
}

export interface MiniAppAdminCycleState {
  cycle: {
    id: string
    period: string
    currency: 'USD' | 'GEL'
  } | null
  rentRule: {
    amountMinor: string
    currency: 'USD' | 'GEL'
  } | null
  utilityBills: readonly {
    id: string
    billName: string
    amountMinor: string
    currency: 'USD' | 'GEL'
    createdByMemberId: string | null
    createdAt: string
  }[]
}

/**
 * Money a member puts into a utilities bill on top of their own share, with no refund:
 * their amount for that bill goes up by it, everyone else's goes down by `shares`.
 */
export interface MiniAppContribution {
  id: string
  memberId: string
  displayName: string
  amountMinor: string
  currency: 'USD' | 'GEL'
  /** The bill it goes into, YYYY-MM. */
  period: string
  note: string | null
  createdAt: string
  canDelete: boolean
  /** How much each other member's amount goes down, as the server split it. */
  shares: readonly {
    memberId: string
    displayName: string
    amountMinor: string
  }[]
}

export interface MiniAppContributions {
  contributions: readonly MiniAppContribution[]
  /** Bills a new contribution may go into: the open one first, then the next. */
  periods: readonly string[]
}

/** How much the payer asks of each member at most. */
export type MiniAppChipInAsk =
  | { kind: 'none' }
  | { kind: 'fraction'; denominator: number }
  | { kind: 'amount'; amountMajor: string }

export type MiniAppChipInAnswer = 'payer' | 'equal' | 'amount' | 'declined' | 'pending'

export type MiniAppChipInChoice =
  | { kind: 'equal' }
  | { kind: 'declined' }
  | { kind: 'amount'; amountMajor: string }
  | null

/** A purchase the others chip in on by choice, as the viewer sees it. */
export type MiniAppChipIn = {
  purchaseId: string
  description: string | null
  amountMajor: string
  currency: 'USD' | 'GEL'
  payerMemberId: string
  payerDisplayName: string
  billingPeriod: string | null
  /** Answers change only while the purchase's bill is open. */
  open: boolean
  ask: MiniAppChipInAsk
  /** The most one member is asked for; null when there is no limit. */
  capMajor: string | null
  /** The payer first, then everyone living here. */
  members: {
    memberId: string
    displayName: string
    answer: MiniAppChipInAnswer
    shareMajor: string
  }[]
  collectedMajor: string
  /** What one more member on "equal" would pay now. */
  equalNextMajor: string
  replacement?: { equalMajor: string; maxOwnMajor: string }
  /** What "equal" comes to if everyone joined. */
  equalAllMajor: string
}

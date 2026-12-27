import type { CurrencyCode, Instant, SupportedLocale } from '@household/domain'
import type { HouseholdTarget } from './reminders'

export const HOUSEHOLD_TOPIC_ROLES = ['purchase', 'feedback', 'payments', 'chores'] as const
export const HOUSEHOLD_MEMBER_LIFECYCLE_STATUSES = ['active', 'away', 'left'] as const
export const HOUSEHOLD_PAYMENT_BALANCE_ADJUSTMENT_POLICIES = [
  'utilities',
  'rent',
  'separate'
] as const

export type HouseholdTopicRole = (typeof HOUSEHOLD_TOPIC_ROLES)[number]
export type HouseholdMemberLifecycleStatus = (typeof HOUSEHOLD_MEMBER_LIFECYCLE_STATUSES)[number]
export type HouseholdPaymentBalanceAdjustmentPolicy =
  (typeof HOUSEHOLD_PAYMENT_BALANCE_ADJUSTMENT_POLICIES)[number]

export interface HouseholdTelegramChatRecord {
  householdId: string
  householdName: string
  telegramChatId: string
  telegramChatType: string
  title: string | null
  defaultLocale: SupportedLocale
}

export interface HouseholdTopicBindingRecord {
  householdId: string
  role: HouseholdTopicRole
  telegramThreadId: string
  topicName: string | null
}

export interface HouseholdJoinTokenRecord {
  householdId: string
  householdName: string
  token: string
  createdByTelegramUserId: string | null
}

export interface HouseholdPendingMemberRecord {
  householdId: string
  householdName: string
  telegramUserId: string
  displayName: string
  username: string | null
  languageCode: string | null
  householdDefaultLocale: SupportedLocale
}

export interface HouseholdMemberRecord {
  id: string
  householdId: string
  telegramUserId: string
  displayName: string
  status: HouseholdMemberLifecycleStatus
  preferredLocale: SupportedLocale | null
  householdDefaultLocale: SupportedLocale
  rentShareWeight: number
  isAdmin: boolean
}

export interface HouseholdMemberPresenceDaysRecord {
  householdId: string
  memberId: string
  period: string
  daysPresent: number
}

export interface HouseholdRentPaymentDestination {
  label: string
  recipientName: string | null
  bankName: string | null
  account: string
  note: string | null
  link: string | null
}

export interface HouseholdBillingSettingsRecord {
  householdId: string
  settlementCurrency: CurrencyCode
  paymentBalanceAdjustmentPolicy?: HouseholdPaymentBalanceAdjustmentPolicy
  rentAmountMinor: bigint | null
  rentCurrency: CurrencyCode
  rentDueDay: number
  rentWarningDay: number
  utilitiesDueDay: number
  utilitiesReminderDay: number
  preferredUtilityPayerMemberId: string | null
  timezone: string
  rentPaymentDestinations: readonly HouseholdRentPaymentDestination[] | null
  /** Each member checks the bill's purchases before it goes out (HOUSEBOT-101); off when absent. */
  purchaseReviewEnabled?: boolean
}

export interface HouseholdAssistantConfigRecord {
  householdId: string
  assistantContext: string | null
  assistantTone: string | null
}

export interface HouseholdFactRecord {
  id: string
  householdId: string
  key: string
  title: string
  body: string
  updatedByMemberId: string | null
  createdAt: Instant
  updatedAt: Instant
}

export interface HouseholdUtilityCategoryRecord {
  id: string
  householdId: string
  slug: string
  name: string
  sortOrder: number
  isActive: boolean
  providerName?: string | null
  customerNumber?: string | null
  paymentLink?: string | null
  note?: string | null
}

export interface RegisterTelegramHouseholdChatInput {
  householdName: string
  telegramChatId: string
  telegramChatType: string
  title?: string
}

export type RegisterTelegramHouseholdChatResult =
  | {
      status: 'created' | 'existing'
      household: HouseholdTelegramChatRecord
    }
  /** The bot serves one household, and it is registered in another chat. */
  | { status: 'other_household_registered' }

export interface HouseholdConfigurationRepository {
  registerTelegramHouseholdChat(
    input: RegisterTelegramHouseholdChatInput
  ): Promise<RegisterTelegramHouseholdChatResult>
  getTelegramHouseholdChat(telegramChatId: string): Promise<HouseholdTelegramChatRecord | null>
  getHouseholdChatByHouseholdId(householdId: string): Promise<HouseholdTelegramChatRecord | null>
  bindHouseholdTopic(input: {
    householdId: string
    role: HouseholdTopicRole
    telegramThreadId: string
    topicName?: string
  }): Promise<HouseholdTopicBindingRecord>
  getHouseholdTopicBinding(
    householdId: string,
    role: HouseholdTopicRole
  ): Promise<HouseholdTopicBindingRecord | null>
  findHouseholdTopicByTelegramContext(input: {
    telegramChatId: string
    telegramThreadId: string
  }): Promise<HouseholdTopicBindingRecord | null>
  listHouseholdTopicBindings(householdId: string): Promise<readonly HouseholdTopicBindingRecord[]>
  /** Topics the bot still has to rename in Telegram, with the chat they are in. */
  listPendingTopicRenames(): Promise<
    readonly (HouseholdTopicBindingRecord & { telegramChatId: string; pendingName: string })[]
  >
  /**
   * The rename is over: `renamedTo` is the topic's name now, or null when Telegram
   * refused and the topic keeps its old name.
   */
  settleTopicRename(input: {
    householdId: string
    role: HouseholdTopicRole
    /** The binding the rename was for; a binding changed meanwhile is left alone. */
    telegramThreadId: string
    pendingName: string
    renamedTo: string | null
  }): Promise<void>
  clearHouseholdTopicBindings(householdId: string): Promise<void>
  listHouseholdTargets(): Promise<readonly HouseholdTarget[]>
  upsertHouseholdJoinToken(input: {
    householdId: string
    token: string
    createdByTelegramUserId?: string
  }): Promise<HouseholdJoinTokenRecord>
  getHouseholdJoinToken(householdId: string): Promise<HouseholdJoinTokenRecord | null>
  getHouseholdByJoinToken(token: string): Promise<HouseholdTelegramChatRecord | null>
  upsertPendingHouseholdMember(input: {
    householdId: string
    telegramUserId: string
    displayName: string
    username?: string
    languageCode?: string
  }): Promise<HouseholdPendingMemberRecord>
  getPendingHouseholdMember(
    householdId: string,
    telegramUserId: string
  ): Promise<HouseholdPendingMemberRecord | null>
  findPendingHouseholdMemberByTelegramUserId(
    telegramUserId: string
  ): Promise<HouseholdPendingMemberRecord | null>
  ensureHouseholdMember(input: {
    householdId: string
    telegramUserId: string
    displayName: string
    status?: HouseholdMemberLifecycleStatus
    preferredLocale?: SupportedLocale | null
    rentShareWeight?: number
    isAdmin?: boolean
  }): Promise<HouseholdMemberRecord>
  getHouseholdMember(
    householdId: string,
    telegramUserId: string
  ): Promise<HouseholdMemberRecord | null>
  listHouseholdMembers(householdId: string): Promise<readonly HouseholdMemberRecord[]>
  getHouseholdBillingSettings(householdId: string): Promise<HouseholdBillingSettingsRecord>
  getHouseholdAssistantConfig?(householdId: string): Promise<HouseholdAssistantConfigRecord>
  updateHouseholdBillingSettings(input: {
    householdId: string
    settlementCurrency?: CurrencyCode
    paymentBalanceAdjustmentPolicy?: HouseholdPaymentBalanceAdjustmentPolicy
    rentAmountMinor?: bigint | null
    rentCurrency?: CurrencyCode
    rentDueDay?: number
    rentWarningDay?: number
    utilitiesDueDay?: number
    utilitiesReminderDay?: number
    preferredUtilityPayerMemberId?: string | null
    timezone?: string
    rentPaymentDestinations?: readonly HouseholdRentPaymentDestination[] | null
    purchaseReviewEnabled?: boolean
  }): Promise<HouseholdBillingSettingsRecord>
  updateHouseholdAssistantConfig?(input: {
    householdId: string
    assistantContext?: string | null
    assistantTone?: string | null
  }): Promise<HouseholdAssistantConfigRecord>
  listHouseholdUtilityCategories(
    householdId: string
  ): Promise<readonly HouseholdUtilityCategoryRecord[]>
  upsertHouseholdUtilityCategory(input: {
    householdId: string
    slug?: string
    name: string
    sortOrder: number
    isActive: boolean
    providerName?: string | null
    customerNumber?: string | null
    paymentLink?: string | null
    note?: string | null
  }): Promise<HouseholdUtilityCategoryRecord>
  listHouseholdMembersByTelegramUserId(
    telegramUserId: string
  ): Promise<readonly HouseholdMemberRecord[]>
  listPendingHouseholdMembers(householdId: string): Promise<readonly HouseholdPendingMemberRecord[]>
  approvePendingHouseholdMember(input: {
    householdId: string
    telegramUserId: string
    isAdmin?: boolean
  }): Promise<HouseholdMemberRecord | null>
  rejectPendingHouseholdMember(input: {
    householdId: string
    telegramUserId: string
  }): Promise<boolean>
  updateHouseholdDefaultLocale(
    householdId: string,
    locale: SupportedLocale
  ): Promise<HouseholdTelegramChatRecord>
  updateHouseholdName?(
    householdId: string,
    householdName: string
  ): Promise<HouseholdTelegramChatRecord>
  updateMemberPreferredLocale(
    householdId: string,
    telegramUserId: string,
    locale: SupportedLocale
  ): Promise<HouseholdMemberRecord | null>
  updateHouseholdMemberDisplayName(
    householdId: string,
    memberId: string,
    displayName: string
  ): Promise<HouseholdMemberRecord | null>
  promoteHouseholdAdmin(
    householdId: string,
    memberId: string
  ): Promise<HouseholdMemberRecord | null>
  demoteHouseholdAdmin(householdId: string, memberId: string): Promise<HouseholdMemberRecord | null>
  updateHouseholdMemberRentShareWeight(
    householdId: string,
    memberId: string,
    rentShareWeight: number
  ): Promise<HouseholdMemberRecord | null>
  updateHouseholdMemberStatus(
    householdId: string,
    memberId: string,
    status: HouseholdMemberLifecycleStatus
  ): Promise<HouseholdMemberRecord | null>
  listHouseholdMemberPresenceDays?(
    householdId: string,
    period?: string
  ): Promise<readonly HouseholdMemberPresenceDaysRecord[]>
  upsertHouseholdMemberPresenceDays?(input: {
    householdId: string
    memberId: string
    period: string
    daysPresent: number
  }): Promise<HouseholdMemberPresenceDaysRecord | null>
  deleteHouseholdMemberPresenceDays?(
    householdId: string,
    memberId: string,
    period: string
  ): Promise<boolean>
  listHouseholdFacts?(householdId: string): Promise<readonly HouseholdFactRecord[]>
  upsertHouseholdFact?(input: {
    householdId: string
    key: string
    title: string
    body: string
    updatedByMemberId?: string | null
  }): Promise<HouseholdFactRecord>
  deleteHouseholdFact?(householdId: string, key: string): Promise<boolean>
}

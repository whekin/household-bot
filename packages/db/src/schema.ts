import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core'

export const households = pgTable('households', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  defaultLocale: text('default_locale').default('ru').notNull(),
  assistantContext: text('assistant_context'),
  assistantTone: text('assistant_tone'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
})

export const householdBillingSettings = pgTable(
  'household_billing_settings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    settlementCurrency: text('settlement_currency').default('GEL').notNull(),
    paymentBalanceAdjustmentPolicy: text('payment_balance_adjustment_policy')
      .default('utilities')
      .notNull(),
    rentAmountMinor: bigint('rent_amount_minor', { mode: 'bigint' }),
    rentCurrency: text('rent_currency').default('USD').notNull(),
    rentDueDay: integer('rent_due_day').default(20).notNull(),
    rentWarningDay: integer('rent_warning_day').default(17).notNull(),
    utilitiesDueDay: integer('utilities_due_day').default(4).notNull(),
    utilitiesReminderDay: integer('utilities_reminder_day').default(3).notNull(),
    preferredUtilityPayerMemberId: uuid('preferred_utility_payer_member_id'),
    timezone: text('timezone').default('Asia/Tbilisi').notNull(),
    rentPaymentDestinations: jsonb('rent_payment_destinations'),
    // Each member checks the bill's purchases before it goes out (HOUSEBOT-101).
    purchaseReviewEnabled: boolean('purchase_review_enabled').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdUnique: uniqueIndex('household_billing_settings_household_unique').on(
      table.householdId
    )
  })
)

export const householdUtilityCategories = pgTable(
  'household_utility_categories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    isActive: integer('is_active').default(1).notNull(),
    providerName: text('provider_name'),
    customerNumber: text('customer_number'),
    paymentLink: text('payment_link'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdSlugUnique: uniqueIndex('household_utility_categories_household_slug_unique').on(
      table.householdId,
      table.slug
    ),
    householdSortIdx: index('household_utility_categories_household_sort_idx').on(
      table.householdId,
      table.sortOrder
    )
  })
)

export const householdFacts = pgTable(
  'household_facts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    updatedByMemberId: uuid('updated_by_member_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdKeyUnique: uniqueIndex('household_facts_household_key_unique').on(
      table.householdId,
      table.key
    )
  })
)

export const householdTelegramChats = pgTable(
  'household_telegram_chats',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramChatType: text('telegram_chat_type').notNull(),
    title: text('title'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdUnique: uniqueIndex('household_telegram_chats_household_unique').on(table.householdId),
    chatUnique: uniqueIndex('household_telegram_chats_chat_unique').on(table.telegramChatId)
  })
)

export const householdTopicBindings = pgTable(
  'household_topic_bindings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    telegramThreadId: text('telegram_thread_id').notNull(),
    topicName: text('topic_name'),
    // A name the bot still has to give the topic in Telegram: set when a topic changes
    // role, cleared once renamed or refused.
    pendingName: text('pending_name'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdRoleUnique: uniqueIndex('household_topic_bindings_household_role_unique').on(
      table.householdId,
      table.role
    ),
    householdThreadUnique: uniqueIndex('household_topic_bindings_household_thread_unique').on(
      table.householdId,
      table.telegramThreadId
    ),
    householdRoleIdx: index('household_topic_bindings_household_role_idx').on(
      table.householdId,
      table.role
    )
  })
)

export const householdJoinTokens = pgTable(
  'household_join_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    token: text('token').notNull(),
    createdByTelegramUserId: text('created_by_telegram_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdUnique: uniqueIndex('household_join_tokens_household_unique').on(table.householdId),
    tokenUnique: uniqueIndex('household_join_tokens_token_unique').on(table.token)
  })
)

export const householdPendingMembers = pgTable(
  'household_pending_members',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    telegramUserId: text('telegram_user_id').notNull(),
    displayName: text('display_name').notNull(),
    username: text('username'),
    languageCode: text('language_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdUserUnique: uniqueIndex('household_pending_members_household_user_unique').on(
      table.householdId,
      table.telegramUserId
    ),
    telegramUserIdx: index('household_pending_members_telegram_user_idx').on(table.telegramUserId)
  })
)

export const telegramPendingActions = pgTable(
  'telegram_pending_actions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    telegramUserId: text('telegram_user_id').notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    action: text('action').notNull(),
    payload: jsonb('payload')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    chatUserActionUnique: uniqueIndex('telegram_pending_actions_chat_user_action_unique').on(
      table.telegramChatId,
      table.telegramUserId,
      table.action
    ),
    userActionIdx: index('telegram_pending_actions_user_action_idx').on(
      table.telegramUserId,
      table.action
    )
  })
)

export const members = pgTable(
  'members',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    telegramUserId: text('telegram_user_id').notNull(),
    displayName: text('display_name').notNull(),
    lifecycleStatus: text('lifecycle_status').default('active').notNull(),
    preferredLocale: text('preferred_locale'),
    rentShareWeight: integer('rent_share_weight').default(1).notNull(),
    isAdmin: integer('is_admin').default(0).notNull(),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdIdx: index('members_household_idx').on(table.householdId),
    householdTgUserUnique: uniqueIndex('members_household_tg_user_unique').on(
      table.householdId,
      table.telegramUserId
    )
  })
)

export const memberPresenceDays = pgTable(
  'member_presence_days',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    period: text('period').notNull(),
    daysPresent: integer('days_present').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdMemberPeriodUnique: uniqueIndex(
      'member_presence_days_household_member_period_unique'
    ).on(table.householdId, table.memberId, table.period),
    householdPeriodIdx: index('member_presence_days_household_period_idx').on(
      table.householdId,
      table.period
    ),
    householdMemberIdx: index('member_presence_days_household_member_idx').on(
      table.householdId,
      table.memberId
    )
  })
)

export const billingCycles = pgTable(
  'billing_cycles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    period: text('period').notNull(),
    currency: text('currency').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdPeriodUnique: uniqueIndex('billing_cycles_household_period_unique').on(
      table.householdId,
      table.period
    ),
    householdPeriodIdx: index('billing_cycles_household_period_idx').on(
      table.householdId,
      table.period
    )
  })
)

export const rentRules = pgTable(
  'rent_rules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    effectiveFromPeriod: text('effective_from_period').notNull(),
    effectiveToPeriod: text('effective_to_period'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdFromPeriodUnique: uniqueIndex('rent_rules_household_from_period_unique').on(
      table.householdId,
      table.effectiveFromPeriod
    ),
    householdFromPeriodIdx: index('rent_rules_household_from_period_idx').on(
      table.householdId,
      table.effectiveFromPeriod
    )
  })
)

export const billingCycleExchangeRates = pgTable(
  'billing_cycle_exchange_rates',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    sourceCurrency: text('source_currency').notNull(),
    targetCurrency: text('target_currency').notNull(),
    rateMicros: bigint('rate_micros', { mode: 'bigint' }).notNull(),
    effectiveDate: date('effective_date').notNull(),
    source: text('source').default('nbg').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    cyclePairUnique: uniqueIndex('billing_cycle_exchange_rates_cycle_pair_unique').on(
      table.cycleId,
      table.sourceCurrency,
      table.targetCurrency
    ),
    cycleIdx: index('billing_cycle_exchange_rates_cycle_idx').on(table.cycleId)
  })
)

export const utilityBills = pgTable(
  'utility_bills',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    billName: text('bill_name').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    dueDate: date('due_date'),
    source: text('source').default('manual').notNull(),
    createdByMemberId: uuid('created_by_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    cycleIdx: index('utility_bills_cycle_idx').on(table.cycleId),
    householdCycleIdx: index('utility_bills_household_cycle_idx').on(
      table.householdId,
      table.cycleId
    )
  })
)

export const presenceOverrides = pgTable(
  'presence_overrides',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    utilityDays: integer('utility_days').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    cycleMemberUnique: uniqueIndex('presence_overrides_cycle_member_unique').on(
      table.cycleId,
      table.memberId
    ),
    cycleIdx: index('presence_overrides_cycle_idx').on(table.cycleId)
  })
)

export const purchaseMessages = pgTable(
  'purchase_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id').references(() => billingCycles.id, {
      onDelete: 'set null'
    }),
    senderMemberId: uuid('sender_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    payerMemberId: uuid('payer_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    senderTelegramUserId: text('sender_telegram_user_id').notNull(),
    senderDisplayName: text('sender_display_name'),
    rawText: text('raw_text').notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: text('telegram_message_id').notNull(),
    // Position in a message that names several purchases, each saved on its own.
    messageItem: integer('message_item').default(0).notNull(),
    telegramThreadId: text('telegram_thread_id').notNull(),
    telegramUpdateId: text('telegram_update_id').notNull(),
    messageSentAt: timestamp('message_sent_at', { withTimezone: true }),
    parsedAmountMinor: bigint('parsed_amount_minor', { mode: 'bigint' }),
    parsedCurrency: text('parsed_currency'),
    parsedItemDescription: text('parsed_item_description'),
    participantSplitMode: text('participant_split_mode').default('equal').notNull(),
    parserMode: text('parser_mode'),
    parserConfidence: integer('parser_confidence'),
    needsReview: integer('needs_review').default(1).notNull(),
    parserError: text('parser_error'),
    processingStatus: text('processing_status').default('pending').notNull(),
    // The bill (YYYY-MM) this purchase goes into: the one still open when it was
    // confirmed, fixed then so later settings changes do not move it.
    billingPeriod: text('billing_period'),
    // An admin's choice of a different bill, overriding `billingPeriod`.
    billingPeriodOverride: text('billing_period_override'),
    // Bumped when what the purchase is changes (amount, currency, payer, bill): every
    // review of it then needs doing again. A re-split or a new description does not.
    coreVersion: integer('core_version').default(1).notNull(),
    ingestedAt: timestamp('ingested_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdThreadIdx: index('purchase_messages_household_thread_idx').on(
      table.householdId,
      table.telegramThreadId
    ),
    cycleIdx: index('purchase_messages_cycle_idx').on(table.cycleId),
    senderIdx: index('purchase_messages_sender_idx').on(table.senderTelegramUserId),
    tgMessageUnique: uniqueIndex('purchase_messages_household_tg_message_unique').on(
      table.householdId,
      table.telegramChatId,
      table.telegramMessageId,
      table.messageItem
    ),
    tgUpdateUnique: uniqueIndex('purchase_messages_household_tg_update_unique').on(
      table.householdId,
      table.telegramUpdateId,
      table.messageItem
    )
  })
)

export const purchaseMessageParticipants = pgTable(
  'purchase_message_participants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    purchaseMessageId: uuid('purchase_message_id')
      .notNull()
      .references(() => purchaseMessages.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    included: integer('included').default(1).notNull(),
    shareAmountMinor: bigint('share_amount_minor', { mode: 'bigint' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    purchaseMemberUnique: uniqueIndex('purchase_message_participants_purchase_member_unique').on(
      table.purchaseMessageId,
      table.memberId
    ),
    purchaseIdx: index('purchase_message_participants_purchase_idx').on(table.purchaseMessageId),
    memberIdx: index('purchase_message_participants_member_idx').on(table.memberId)
  })
)

export const purchaseTopicMessages = pgTable(
  'purchase_topic_messages',
  {
    purchaseMessageId: uuid('purchase_message_id').primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramThreadId: text('telegram_thread_id').notNull(),
    telegramMessageId: text('telegram_message_id').notNull(),
    status: text('status').default('sent').notNull(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdIdx: index('purchase_topic_messages_household_idx').on(table.householdId),
    telegramMessageUnique: uniqueIndex('purchase_topic_messages_telegram_message_unique').on(
      table.telegramChatId,
      table.telegramThreadId,
      table.telegramMessageId
    )
  })
)

export const wrappedDeliveries = pgTable(
  'wrapped_deliveries',
  {
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    year: integer('year').notNull(),
    part: text('part').notNull(),
    confirmed: integer('confirmed').default(0).notNull(),
    retryAt: timestamp('retry_at', { withTimezone: true })
  },
  (table) => ({
    partUnique: uniqueIndex('wrapped_delivery_part_unique').on(
      table.householdId,
      table.year,
      table.part
    )
  })
)

export const wrappedPredictions = pgTable(
  'wrapped_predictions',
  {
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    year: integer('year').notNull(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    slot: integer('slot').notNull()
  },
  (table) => ({
    memberUnique: uniqueIndex('wrapped_prediction_member_unique').on(
      table.householdId,
      table.year,
      table.memberId
    )
  })
)

export const processedBotMessages = pgTable(
  'processed_bot_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    sourceMessageKey: text('source_message_key').notNull(),
    payloadHash: text('payload_hash'),
    processedAt: timestamp('processed_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    sourceMessageUnique: uniqueIndex('processed_bot_messages_source_message_unique').on(
      table.householdId,
      table.source,
      table.sourceMessageKey
    )
  })
)

// One row per household per local day: the daily "still unpaid" message. 'sending'
// rows older than a few minutes are abandoned claims; 'sent' rows are never reclaimed,
// and keep the message id so the next day's digest can delete this one.
export const overduePaymentDigests = pgTable(
  'overdue_payment_digests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    localDate: text('local_date').notNull(),
    status: text('status').notNull().default('sending'),
    telegramChatId: text('telegram_chat_id'),
    telegramMessageId: text('telegram_message_id'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).defaultNow().notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    clearedAt: timestamp('cleared_at', { withTimezone: true })
  },
  (table) => ({
    householdDateUnique: uniqueIndex('overdue_payment_digests_household_date_unique').on(
      table.householdId,
      table.localDate
    )
  })
)

export const adHocNotifications = pgTable(
  'ad_hoc_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    creatorMemberId: uuid('creator_member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    assigneeMemberId: uuid('assignee_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    originalRequestText: text('original_request_text').notNull(),
    notificationText: text('notification_text').notNull(),
    timezone: text('timezone').notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    timePrecision: text('time_precision').notNull(),
    deliveryMode: text('delivery_mode').notNull(),
    dmRecipientMemberIds: jsonb('dm_recipient_member_ids')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    status: text('status').default('scheduled').notNull(),
    sourceTelegramChatId: text('source_telegram_chat_id'),
    sourceTelegramThreadId: text('source_telegram_thread_id'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledByMemberId: uuid('cancelled_by_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    dueIdx: index('ad_hoc_notifications_due_idx').on(table.status, table.scheduledFor),
    householdStatusIdx: index('ad_hoc_notifications_household_status_idx').on(
      table.householdId,
      table.status,
      table.scheduledFor
    ),
    creatorIdx: index('ad_hoc_notifications_creator_idx').on(table.creatorMemberId),
    assigneeIdx: index('ad_hoc_notifications_assignee_idx').on(table.assigneeMemberId)
  })
)

export const scheduledDispatches = pgTable(
  'scheduled_dispatches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    timezone: text('timezone').notNull(),
    status: text('status').default('scheduled').notNull(),
    provider: text('provider').notNull(),
    providerDispatchId: text('provider_dispatch_id'),
    adHocNotificationId: uuid('ad_hoc_notification_id').references(() => adHocNotifications.id, {
      onDelete: 'cascade'
    }),
    period: text('period'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    dueIdx: index('scheduled_dispatches_due_idx').on(table.status, table.dueAt),
    householdKindIdx: index('scheduled_dispatches_household_kind_idx').on(
      table.householdId,
      table.kind,
      table.status
    ),
    adHocNotificationUnique: uniqueIndex('scheduled_dispatches_ad_hoc_notification_unique').on(
      table.adHocNotificationId
    )
  })
)

export const topicMessages = pgTable(
  'topic_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramThreadId: text('telegram_thread_id'),
    telegramMessageId: text('telegram_message_id'),
    telegramUpdateId: text('telegram_update_id'),
    senderTelegramUserId: text('sender_telegram_user_id'),
    senderDisplayName: text('sender_display_name'),
    isBot: integer('is_bot').default(0).notNull(),
    rawText: text('raw_text').notNull(),
    messageSentAt: timestamp('message_sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdThreadSentIdx: index('topic_messages_household_thread_sent_idx').on(
      table.householdId,
      table.telegramChatId,
      table.telegramThreadId,
      table.messageSentAt
    ),
    householdChatSentIdx: index('topic_messages_household_chat_sent_idx').on(
      table.householdId,
      table.telegramChatId,
      table.messageSentAt
    ),
    householdMessageUnique: uniqueIndex('topic_messages_household_tg_message_unique').on(
      table.householdId,
      table.telegramChatId,
      table.telegramMessageId
    ),
    householdUpdateUnique: uniqueIndex('topic_messages_household_tg_update_unique').on(
      table.householdId,
      table.telegramUpdateId
    )
  })
)

export const anonymousMessages = pgTable(
  'anonymous_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    submittedByMemberId: uuid('submitted_by_member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    rawText: text('raw_text').notNull(),
    sanitizedText: text('sanitized_text'),
    moderationStatus: text('moderation_status').notNull(),
    moderationReason: text('moderation_reason'),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: text('telegram_message_id').notNull(),
    telegramUpdateId: text('telegram_update_id').notNull(),
    postedChatId: text('posted_chat_id'),
    postedThreadId: text('posted_thread_id'),
    postedMessageId: text('posted_message_id'),
    failureReason: text('failure_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    postedAt: timestamp('posted_at', { withTimezone: true })
  },
  (table) => ({
    householdUpdateUnique: uniqueIndex('anonymous_messages_household_tg_update_unique').on(
      table.householdId,
      table.telegramUpdateId
    ),
    memberCreatedIdx: index('anonymous_messages_member_created_idx').on(
      table.submittedByMemberId,
      table.createdAt
    ),
    statusCreatedIdx: index('anonymous_messages_status_created_idx').on(
      table.moderationStatus,
      table.createdAt
    )
  })
)

export const paymentConfirmations = pgTable(
  'payment_confirmations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id').references(() => billingCycles.id, { onDelete: 'set null' }),
    memberId: uuid('member_id').references(() => members.id, { onDelete: 'set null' }),
    senderTelegramUserId: text('sender_telegram_user_id').notNull(),
    rawText: text('raw_text').notNull(),
    normalizedText: text('normalized_text').notNull(),
    detectedKind: text('detected_kind'),
    explicitAmountMinor: bigint('explicit_amount_minor', { mode: 'bigint' }),
    explicitCurrency: text('explicit_currency'),
    resolvedAmountMinor: bigint('resolved_amount_minor', { mode: 'bigint' }),
    resolvedCurrency: text('resolved_currency'),
    status: text('status').notNull(),
    reviewReason: text('review_reason'),
    attachmentCount: integer('attachment_count').default(0).notNull(),
    sourceKey: text('source_key').notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: text('telegram_message_id').notNull(),
    telegramThreadId: text('telegram_thread_id').notNull(),
    telegramUpdateId: text('telegram_update_id').notNull(),
    messageSentAt: timestamp('message_sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdSourceKeyUnique: uniqueIndex('payment_confirmations_household_source_key_unique').on(
      table.householdId,
      table.telegramChatId,
      table.sourceKey
    ),
    householdUpdateIdx: index('payment_confirmations_household_tg_update_idx').on(
      table.householdId,
      table.telegramUpdateId
    ),
    householdStatusIdx: index('payment_confirmations_household_status_idx').on(
      table.householdId,
      table.status
    ),
    memberCreatedIdx: index('payment_confirmations_member_created_idx').on(
      table.memberId,
      table.createdAt
    )
  })
)

export const paymentRecords = pgTable(
  'payment_records',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    kind: text('kind').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    confirmationId: uuid('confirmation_id').references(() => paymentConfirmations.id, {
      onDelete: 'set null'
    }),
    idempotencyKey: text('idempotency_key'),
    fundingPhase: bigint('funding_phase', { mode: 'bigint' }),
    purchaseFundingContext: jsonb('purchase_funding_context'),
    purchaseReconciliationPending: integer('purchase_reconciliation_pending').default(0).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    reconciliationIdx: index('payment_records_reconciliation_idx').on(
      table.householdId,
      table.cycleId,
      table.purchaseReconciliationPending
    ),
    cycleMemberIdx: index('payment_records_cycle_member_idx').on(table.cycleId, table.memberId),
    cycleKindIdx: index('payment_records_cycle_kind_idx').on(table.cycleId, table.kind),
    confirmationUnique: uniqueIndex('payment_records_confirmation_unique').on(table.confirmationId),
    idempotencyUnique: uniqueIndex('payment_records_idempotency_unique').on(table.idempotencyKey)
  })
)

export const utilityBillingPlans = pgTable(
  'utility_billing_plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    dueDate: date('due_date').notNull(),
    currency: text('currency').notNull(),
    maxCategoriesPerMemberApplied: integer('max_categories_per_member_applied').notNull(),
    updatedFromPlanId: uuid('updated_from_plan_id'),
    reason: text('reason'),
    payload: jsonb('payload')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // When the household was told about this version (or it became the baseline that
    // later changes are compared against). Claimed once, so a change is announced once.
    announcedAt: timestamp('announced_at', { withTimezone: true })
  },
  (table) => ({
    cycleVersionUnique: uniqueIndex('utility_billing_plans_cycle_version_unique').on(
      table.cycleId,
      table.version
    ),
    cycleStatusIdx: index('utility_billing_plans_cycle_status_idx').on(table.cycleId, table.status),
    householdCreatedIdx: index('utility_billing_plans_household_created_idx').on(
      table.householdId,
      table.createdAt
    ),
    currentPlanUnique: uniqueIndex('utility_billing_plans_cycle_current_unique')
      .on(table.cycleId)
      .where(sql`status in ('active', 'settled')`)
  })
)

export const utilityVendorPaymentFacts = pgTable(
  'utility_vendor_payment_facts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id').references(() => utilityBillingPlans.id, {
      onDelete: 'set null'
    }),
    utilityBillId: uuid('utility_bill_id').references(() => utilityBills.id, {
      onDelete: 'set null'
    }),
    billName: text('bill_name').notNull(),
    payerMemberId: uuid('payer_member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    plannedForMemberId: uuid('planned_for_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    planVersion: integer('plan_version'),
    matchedPlan: integer('matched_plan').default(0).notNull(),
    recordedByMemberId: uuid('recorded_by_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    // Set for facts derived from a payment record, so deleting that payment
    // takes its derived state with it.
    paymentRecordId: uuid('payment_record_id').references(() => paymentRecords.id, {
      onDelete: 'cascade'
    }),
    idempotencyKey: text('idempotency_key'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    cycleIdx: index('utility_vendor_payment_facts_cycle_idx').on(table.cycleId),
    planIdx: index('utility_vendor_payment_facts_plan_idx').on(table.planId),
    billIdx: index('utility_vendor_payment_facts_bill_idx').on(table.utilityBillId),
    payerIdx: index('utility_vendor_payment_facts_payer_idx').on(table.payerMemberId),
    paymentIdx: index('utility_vendor_payment_facts_payment_idx').on(table.paymentRecordId),
    idempotencyUnique: uniqueIndex('utility_vendor_payment_facts_idempotency_unique').on(
      table.idempotencyKey
    )
  })
)

export const utilityReimbursementFacts = pgTable(
  'utility_reimbursement_facts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    fromMemberId: uuid('from_member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    toMemberId: uuid('to_member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    plannedFromMemberId: uuid('planned_from_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    plannedToMemberId: uuid('planned_to_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    planVersion: integer('plan_version'),
    matchedPlan: integer('matched_plan').default(0).notNull(),
    recordedByMemberId: uuid('recorded_by_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    cycleIdx: index('utility_reimbursement_facts_cycle_idx').on(table.cycleId),
    fromIdx: index('utility_reimbursement_facts_from_idx').on(table.fromMemberId),
    toIdx: index('utility_reimbursement_facts_to_idx').on(table.toMemberId)
  })
)

export const memberRepayments = pgTable(
  'member_repayments',
  {
    id: uuid('id').primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    fromMemberId: uuid('from_member_id').references(() => members.id, { onDelete: 'restrict' }),
    toMemberId: uuid('to_member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    occurredOn: date('occurred_on').notNull(),
    status: text('status').notNull(),
    requestId: uuid('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdIdx: index('member_repayments_household_idx').on(table.householdId, table.createdAt),
    amountCheck: check('member_repayments_positive_amount', sql`${table.amountMinor} > 0`),
    currencyCheck: check('member_repayments_currency', sql`${table.currency} in ('GEL', 'USD')`),
    shapeCheck: check(
      'member_repayments_shape',
      sql`(${table.kind} = 'request' and ${table.fromMemberId} is null and ${table.requestId} is null and ${table.status} in ('open', 'closed')) or (${table.kind} = 'transfer' and ${table.fromMemberId} is not null and ${table.fromMemberId} <> ${table.toMemberId} and ${table.status} in ('pending', 'confirmed', 'cancelled'))`
    )
  })
)

export const utilityContributions = pgTable(
  'utility_contributions',
  {
    id: uuid('id').primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    period: text('period').notNull(),
    note: text('note'),
    /** [{ memberId, amountMinor }]: how much each other member's amount goes down. */
    shares: jsonb('shares').notNull(),
    /**
     * Set when the contribution is what a bill payment came to beyond the payer's own
     * share: removing that payment takes the contribution with it.
     */
    vendorPaymentFactId: uuid('vendor_payment_fact_id').references(
      () => utilityVendorPaymentFacts.id,
      { onDelete: 'cascade' }
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdIdx: index('utility_contributions_household_idx').on(
      table.householdId,
      table.createdAt
    ),
    vendorPaymentIdx: index('utility_contributions_vendor_payment_idx').on(
      table.vendorPaymentFactId
    ),
    amountCheck: check('utility_contributions_positive_amount', sql`${table.amountMinor} > 0`),
    currencyCheck: check(
      'utility_contributions_currency',
      sql`${table.currency} in ('GEL', 'USD')`
    ),
    periodCheck: check('utility_contributions_period', sql`${table.period} ~ '^[0-9]{4}-[0-9]{2}$'`)
  })
)

/** A purchase the others chip in on by choice; the payer's ask. */
export const purchaseChipIns = pgTable(
  'purchase_chip_ins',
  {
    purchaseMessageId: uuid('purchase_message_id')
      .primaryKey()
      .references(() => purchaseMessages.id, { onDelete: 'cascade' }),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    askKind: text('ask_kind').notNull(),
    askDenominator: integer('ask_denominator'),
    askAmountMinor: bigint('ask_amount_minor', { mode: 'bigint' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdIdx: index('purchase_chip_ins_household_idx').on(table.householdId),
    askCheck: check(
      'purchase_chip_ins_ask',
      sql`(${table.askKind} = 'none' and ${table.askDenominator} is null and ${table.askAmountMinor} is null)
        or (${table.askKind} = 'fraction' and ${table.askDenominator} between 2 and 6 and ${table.askAmountMinor} is null)
        or (${table.askKind} = 'amount' and ${table.askDenominator} is null and ${table.askAmountMinor} > 0)`
    )
  })
)

/** Each member's answer to a chip-in: equal, an amount of their own, or no. */
export const purchaseChipInChoices = pgTable(
  'purchase_chip_in_choices',
  {
    purchaseMessageId: uuid('purchase_message_id')
      .notNull()
      .references(() => purchaseChipIns.purchaseMessageId, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    choice: text('choice').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.purchaseMessageId, table.memberId] }),
    choiceCheck: check(
      'purchase_chip_in_choices_choice',
      sql`(${table.choice} in ('equal', 'declined') and ${table.amountMinor} is null)
        or (${table.choice} = 'amount' and ${table.amountMinor} > 0)`
    )
  })
)

export const paymentPurchaseAllocations = pgTable(
  'payment_purchase_allocations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    paymentRecordId: uuid('payment_record_id')
      .notNull()
      .references(() => paymentRecords.id, { onDelete: 'cascade' }),
    purchaseId: uuid('purchase_id').references(() => purchaseMessages.id, { onDelete: 'cascade' }),
    transferId: uuid('transfer_id').references(() => memberRepayments.id, { onDelete: 'restrict' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    resolutionCycleId: uuid('resolution_cycle_id').references(() => billingCycles.id, {
      onDelete: 'set null'
    }),
    resolutionMethod: text('resolution_method'),
    resolutionPlanId: uuid('resolution_plan_id').references(() => utilityBillingPlans.id, {
      onDelete: 'set null'
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    sourceCheck: check(
      'payment_allocations_one_source',
      sql`num_nonnulls(${table.purchaseId}, ${table.transferId}) = 1`
    ),
    paymentIdx: index('payment_purchase_allocations_payment_idx').on(table.paymentRecordId),
    purchaseMemberIdx: index('payment_purchase_allocations_purchase_member_idx').on(
      table.purchaseId,
      table.memberId
    ),
    resolutionCycleIdx: index('payment_purchase_allocations_resolution_cycle_idx').on(
      table.resolutionCycleId
    )
  })
)

export const householdNotificationSettings = pgTable(
  'household_notification_settings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    periodEvents: integer('period_events').default(1).notNull(),
    planEvents: integer('plan_events').default(1).notNull(),
    purchaseEvents: integer('purchase_events').default(1).notNull(),
    paymentEvents: integer('payment_events').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdUnique: uniqueIndex('household_notification_settings_household_unique').on(
      table.householdId
    )
  })
)

export const householdAuditEvents = pgTable(
  'household_audit_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    actorMemberId: uuid('actor_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    actorDisplayName: text('actor_display_name').notNull(),
    eventType: text('event_type').notNull(),
    category: text('category').notNull(),
    summaryText: text('summary_text').notNull(),
    metadata: jsonb('metadata')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    deliveryStatus: text('delivery_status').default('pending').notNull(),
    deliveredTelegramChatId: text('delivered_telegram_chat_id'),
    deliveredTelegramThreadId: text('delivered_telegram_thread_id'),
    deliveredTelegramMessageId: text('delivered_telegram_message_id'),
    deliveryError: text('delivery_error'),
    // Set only for events that must be announced once, such as a month becoming fully paid.
    dedupeKey: text('dedupe_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdDedupeUnique: uniqueIndex('household_audit_events_household_dedupe_unique').on(
      table.householdId,
      table.dedupeKey
    ),
    householdCreatedIdx: index('household_audit_events_household_created_idx').on(
      table.householdId,
      table.createdAt
    ),
    householdCategoryIdx: index('household_audit_events_household_category_idx').on(
      table.householdId,
      table.category,
      table.createdAt
    ),
    actorIdx: index('household_audit_events_actor_idx').on(table.actorMemberId)
  })
)

export const telegramPaymentCards = pgTable(
  'telegram_payment_cards',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    period: text('period').notNull(),
    surface: text('surface').notNull(),
    locale: text('locale').notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramThreadId: text('telegram_thread_id'),
    telegramMessageId: text('telegram_message_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    messageUnique: uniqueIndex('telegram_payment_cards_message_unique').on(
      table.telegramChatId,
      table.telegramMessageId
    ),
    householdPeriodIdx: index('telegram_payment_cards_household_period_idx').on(
      table.householdId,
      table.kind,
      table.period
    )
  })
)

export const settlements = pgTable(
  'settlements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => billingCycles.id, { onDelete: 'cascade' }),
    inputHash: text('input_hash').notNull(),
    totalDueMinor: bigint('total_due_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).defaultNow().notNull(),
    metadata: jsonb('metadata')
      .default(sql`'{}'::jsonb`)
      .notNull()
  },
  (table) => ({
    cycleUnique: uniqueIndex('settlements_cycle_unique').on(table.cycleId),
    householdComputedIdx: index('settlements_household_computed_idx').on(
      table.householdId,
      table.computedAt
    )
  })
)

export const settlementLines = pgTable(
  'settlement_lines',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    settlementId: uuid('settlement_id')
      .notNull()
      .references(() => settlements.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'restrict' }),
    rentShareMinor: bigint('rent_share_minor', { mode: 'bigint' }).notNull(),
    utilityShareMinor: bigint('utility_share_minor', { mode: 'bigint' }).notNull(),
    purchaseOffsetMinor: bigint('purchase_offset_minor', { mode: 'bigint' }).notNull(),
    netDueMinor: bigint('net_due_minor', { mode: 'bigint' }).notNull(),
    explanations: jsonb('explanations')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    settlementMemberUnique: uniqueIndex('settlement_lines_settlement_member_unique').on(
      table.settlementId,
      table.memberId
    ),
    settlementIdx: index('settlement_lines_settlement_idx').on(table.settlementId)
  })
)

export type Household = typeof households.$inferSelect
export type HouseholdBillingSettings = typeof householdBillingSettings.$inferSelect
export type HouseholdTelegramChat = typeof householdTelegramChats.$inferSelect
export type HouseholdTopicBinding = typeof householdTopicBindings.$inferSelect
export type HouseholdUtilityCategory = typeof householdUtilityCategories.$inferSelect
export type Member = typeof members.$inferSelect
export type BillingCycle = typeof billingCycles.$inferSelect
export type BillingCycleExchangeRate = typeof billingCycleExchangeRates.$inferSelect
export type UtilityBill = typeof utilityBills.$inferSelect
export type PurchaseMessage = typeof purchaseMessages.$inferSelect
export type PurchaseTopicMessage = typeof purchaseTopicMessages.$inferSelect
export type TopicMessage = typeof topicMessages.$inferSelect
export type AnonymousMessage = typeof anonymousMessages.$inferSelect
export type PaymentConfirmation = typeof paymentConfirmations.$inferSelect
export type PaymentRecord = typeof paymentRecords.$inferSelect
export type UtilityBillingPlan = typeof utilityBillingPlans.$inferSelect
export type UtilityVendorPaymentFact = typeof utilityVendorPaymentFacts.$inferSelect
export type UtilityReimbursementFact = typeof utilityReimbursementFacts.$inferSelect
export type PaymentPurchaseAllocation = typeof paymentPurchaseAllocations.$inferSelect
export type HouseholdNotificationSettings = typeof householdNotificationSettings.$inferSelect
export type HouseholdAuditEvent = typeof householdAuditEvents.$inferSelect
export type Settlement = typeof settlements.$inferSelect

// One thing the house does now and then. `posted_*` is the message that announced its
// current due date; it is cleared once that message is settled or retired.
export const householdChores = pgTable(
  'household_chores',
  {
    id: uuid('id').primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    intervalDays: integer('interval_days'),
    dueDate: date('due_date').notNull(),
    // The last day a one-off chore may be done on, inclusive; null without one.
    deadline: date('deadline_date'),
    lastDoneAt: timestamp('last_done_at', { withTimezone: true }),
    lastDoneByMemberId: uuid('last_done_by_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    // Who took it on for the current due date; cleared once done, skipped or moved.
    takenByMemberId: uuid('taken_by_member_id').references(() => members.id, {
      onDelete: 'set null'
    }),
    takenAt: timestamp('taken_at', { withTimezone: true }),
    // When the bot asked again under the card: nobody took it, or the taker has not
    // finished. Once each per due date (and per taking); cleared with what they nudge.
    nudgedOpenAt: timestamp('nudged_open_at', { withTimezone: true }),
    nudgedTakerAt: timestamp('nudged_taker_at', { withTimezone: true }),
    // Bumped by every change the member sees; the mini app completes only the version it showed.
    version: integer('version').default(0).notNull(),
    // The post's own ID, also carried by its «Готово» button: a send stores or gives back
    // only its own claim, and a button completes only the occurrence it was posted for.
    postedClaimId: text('posted_claim_id'),
    postedDueDate: date('posted_due_date'),
    postedChatId: text('posted_chat_id'),
    // The topic the card went to: its nudges answer it there.
    postedThreadId: text('posted_thread_id'),
    postedMessageId: text('posted_message_id'),
    // When the card went up: a late card is not asked about the moment it appears.
    postedAt: timestamp('posted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    householdDueIdx: index('household_chores_household_due_idx').on(
      table.householdId,
      table.dueDate
    ),
    intervalCheck: check(
      'household_chores_interval_check',
      sql`${table.intervalDays} is null or ${table.intervalDays} between 1 and 365`
    )
  })
)

export type HouseholdChore = typeof householdChores.$inferSelect

// What happened to a chore and who did it, kept after the chore itself is gone: who
// does how much is read from here. `title` is the chore's name at the time.
export const householdChoreEvents = pgTable(
  'household_chore_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    choreId: uuid('chore_id').notNull(),
    title: text('title').notNull(),
    memberId: uuid('member_id').references(() => members.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull()
  },
  (table) => ({
    householdOccurredIdx: index('household_chore_events_household_occurred_idx').on(
      table.householdId,
      table.occurredAt
    ),
    kindCheck: check(
      'household_chore_events_kind_check',
      sql`${table.kind} in ('taken', 'released', 'done', 'skipped')`
    )
  })
)

/**
 * A member's check of one purchase before the bill (HOUSEBOT-101): confirmed or
 * disputed, for the purchase as it was (`core_version`) and the share they saw.
 */
export const purchaseReviews = pgTable(
  'purchase_reviews',
  {
    purchaseMessageId: uuid('purchase_message_id')
      .notNull()
      .references(() => purchaseMessages.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    coreVersion: integer('core_version').notNull(),
    seenShareMinor: bigint('seen_share_minor', { mode: 'bigint' }).notNull(),
    status: text('status').notNull(),
    note: text('note'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.purchaseMessageId, table.memberId] }),
    householdIdx: index('purchase_reviews_household_idx').on(table.householdId),
    memberIdx: index('purchase_reviews_member_idx').on(table.memberId),
    statusCheck: check(
      'purchase_reviews_status',
      sql`${table.status} in ('confirmed', 'disputed')`
    ),
    shareCheck: check('purchase_reviews_share', sql`${table.seenShareMinor} >= 0`)
  })
)

/** A member's approval of a bill's whole purchase list, as it stood (its fingerprint). */
export const purchaseReviewSignoffs = pgTable(
  'purchase_review_signoffs',
  {
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    billingPeriod: text('billing_period').notNull(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    totalShareMinor: bigint('total_share_minor', { mode: 'bigint' }).notNull(),
    signedAt: timestamp('signed_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.householdId, table.billingPeriod, table.memberId] }),
    memberIdx: index('purchase_review_signoffs_member_idx').on(table.memberId),
    shareCheck: check('purchase_review_signoffs_share', sql`${table.totalShareMinor} >= 0`),
    periodCheck: check(
      'purchase_review_signoffs_period',
      sql`${table.billingPeriod} ~ '^[0-9]{4}-[0-9]{2}$'`
    )
  })
)

/**
 * A bill waiting for its purchase review, released once. `publish_pending` keeps the
 * intent to post the plan, so a reminder that ran while it waited cannot swallow it.
 */
export const purchaseReviewBills = pgTable(
  'purchase_review_bills',
  {
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    billingPeriod: text('billing_period').notNull(),
    status: text('status').default('pending').notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    publishPending: boolean('publish_pending').default(false).notNull(),
    // A reviewed purchase may lock before rent in the same currency pair.
    purchaseRate: jsonb('purchase_rate').$type<{
      source: string
      target: string
      micros: string
      effectiveDate: string
    }>(),
    // The live status card in the payments topic.
    cardChatId: text('card_chat_id'),
    cardThreadId: text('card_thread_id'),
    cardMessageId: text('card_message_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.householdId, table.billingPeriod] }),
    statusCheck: check(
      'purchase_review_bills_status',
      sql`(${table.status} = 'pending' and ${table.releasedAt} is null)
        or (${table.status} = 'released' and ${table.releasedAt} is not null)`
    ),
    periodCheck: check(
      'purchase_review_bills_period',
      sql`${table.billingPeriod} ~ '^[0-9]{4}-[0-9]{2}$'`
    )
  })
)

/**
 * What the shared OpenAI key cost on each UTC day, in millionths of a dollar. Requests
 * in flight count at their worst case, and stay there if their real cost is never learned.
 */
export const aiSpendDays = pgTable(
  'ai_spend_days',
  {
    day: date('day').primaryKey(),
    spentMicroUsd: bigint('spent_micro_usd', { mode: 'bigint' }).notNull()
  },
  (table) => ({
    spentCheck: check('ai_spend_days_spent', sql`${table.spentMicroUsd} >= 0`)
  })
)

/** One row for the one OpenAI key, or none while an admin has not changed the defaults. */
export const aiSettings = pgTable(
  'ai_settings',
  {
    id: integer('id').default(1).primaryKey(),
    mainModel: text('main_model').notNull(),
    monthlyLimitMicroUsd: bigint('monthly_limit_micro_usd', { mode: 'bigint' }).notNull(),
    revision: integer('revision').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    singleRow: check('ai_settings_single_row', sql`${table.id} = 1`),
    limitCheck: check('ai_settings_limit', sql`${table.monthlyLimitMicroUsd} > 0`)
  })
)

/** Budget events the operator has already heard about: once per day or month and settings. */
export const aiBudgetReports = pgTable(
  'ai_budget_reports',
  {
    event: text('event').notNull(),
    period: text('period').notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    reportedAt: timestamp('reported_at', { withTimezone: true }).defaultNow().notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.event, table.period, table.settingsRevision] })
  })
)

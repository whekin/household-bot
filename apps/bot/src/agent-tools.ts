import {
  buildMemberPaymentGuidance,
  hasExplicitMoneyUnit,
  hasInvalidMoneyAmount,
  paymentKindSummaryForRecording,
  type FinanceCommandService,
  type FinanceDashboard
} from '@household/application'
import {
  BillingPeriod,
  CURRENCIES,
  HOUSEHOLD_FACT_LIMIT,
  Money,
  householdFactKey,
  normalizeHouseholdFact,
  nowInstant,
  Temporal,
  type Instant
} from '@household/domain'
import type { Context } from 'grammy'
import type { Logger } from '@household/observability'
import type {
  FinanceMemberRecord,
  FinancePaymentKind,
  HouseholdBillingSettingsRecord,
  HouseholdConfigurationRepository,
  HouseholdFactRecord,
  TelegramPendingActionRepository,
  TopicMessageHistoryRepository
} from '@household/ports'

import {
  agentActionReplyMarkup,
  shortAgentActionId,
  upsertAgentActionPendingAction,
  type AgentActionPayload,
  type AgentActionType
} from './agent-confirmations'
import type {
  NotificationDraftPublisher,
  NotificationDraftPublishStatus
} from './ad-hoc-notifications'
import type { AssistantConversationMemoryStore } from './assistant-state'
import { getBotTranslations, type BotLocale } from './i18n'
import { reviewDone } from './purchase-review-content'
import {
  createAgentPaymentProposal,
  inferActivePaymentKind,
  utilityBillKinds
} from './payment-proposals'
import {
  parseCurrentMessageAmounts,
  publishAgentPaymentProposal,
  type PaymentTopicRecord
} from './payment-topic-ingestion'
import type { PurchaseInterpretation } from './openai-purchase-interpreter'
import {
  handlePurchaseMessageResult,
  type PurchaseMessageIngestionRepository,
  type PurchaseTopicRecord
} from './purchase-topic-ingestion'
import {
  ToolSessionAbortedError,
  type ToolSessionToolDefinition,
  type ToolSessionCall,
  type ToolSessionResult,
  type ToolSessionToolResult
} from './openai-tool-session'
import { explainShare, listLedger, listLedgerToolDefinition } from './agent-ledger-tools'
import {
  choreToolDefinitions,
  listChoresForAgent,
  proposeChoreChange,
  type ChoreAgentAccess
} from './chore-agent-tools'

export interface AgentMessageRecord {
  updateId: number
  chatId: string
  messageId: string
  threadId: string | null
  senderTelegramUserId: string
  senderDisplayName: string | null
  rawText: string
  attachmentCount: number
  messageSentAt: Instant
}

export interface AgentToolContext {
  householdId: string
  locale: BotLocale
  topicRole: 'payments' | 'purchase' | 'feedback' | 'chores' | 'generic'
  senderMember: FinanceMemberRecord
  record: AgentMessageRecord
  ctx: Context
  financeService: FinanceCommandService
  householdConfigurationRepository: HouseholdConfigurationRepository
  promptRepository: TelegramPendingActionRepository
  purchaseRepository?: PurchaseMessageIngestionRepository
  notificationDraftPublisher?: NotificationDraftPublisher
  historyRepository?: TopicMessageHistoryRepository
  memoryStore?: AssistantConversationMemoryStore
  commandCatalog: string | null
  /** Household chores, when the bot keeps them. */
  chores?: ChoreAgentAccess
  /**
   * Set once this turn posted a confirmation card: a member has one pending card per chat,
   * so a second one would quietly replace the first.
   */
  confirmationCardPosted?: boolean
  postCard: (
    text: string,
    replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
  ) => Promise<void>
  logger?: Logger
}

function formatMoney(money: Money): string {
  return `${money.toMajorString()} ${money.currency}`
}

function formatMinor(amountMinor: bigint, currency: string): string {
  const known = CURRENCIES.find((entry) => entry === currency)
  return known ? formatMoney(Money.fromMinor(amountMinor, known)) : '—'
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * An LLM-provided amount is only trusted when the sender actually typed it:
 * either as amount+currency, or as a bare number in the message text.
 */
export function explicitAmountFromMessage(input: {
  rawText: string
  amountMajor: string
  currency: 'GEL' | 'USD'
}): Money | null {
  if (hasInvalidMoneyAmount(input.rawText)) return null
  let amount: Money
  try {
    amount = Money.fromMajor(input.amountMajor.replace(',', '.'), input.currency)
  } catch {
    return null
  }

  if (amount.amountMinor <= 0n) {
    return null
  }

  const withCurrency = parseCurrentMessageAmounts(input.rawText).some(
    (candidate) =>
      candidate.currency === input.currency && candidate.amountMinor === amount.amountMinor
  )
  if (withCurrency) {
    return amount
  }

  const major = amount.toMajorString()
  const numberVariants = [major, major.replace('.', ','), major.replace(/\.00$/, '')]
  if (hasExplicitMoneyUnit(input.rawText)) return null

  const bareNumber = numberVariants.some((variant) =>
    new RegExp(`(?:^|[^\\d.,])${escapeRegExp(variant)}(?:[^\\d.,]|$)`).test(input.rawText)
  )

  return bareNumber ? amount : null
}

function toPaymentTopicRecord(record: AgentMessageRecord, householdId: string): PaymentTopicRecord {
  return {
    updateId: record.updateId,
    chatId: record.chatId,
    messageId: record.messageId,
    threadId: record.threadId ?? '',
    senderTelegramUserId: record.senderTelegramUserId,
    rawText: record.rawText,
    attachmentCount: record.attachmentCount,
    messageSentAt: record.messageSentAt,
    householdId
  }
}

function toPurchaseTopicRecord(
  record: AgentMessageRecord,
  householdId: string
): PurchaseTopicRecord {
  return {
    updateId: record.updateId,
    chatId: record.chatId,
    messageId: record.messageId,
    threadId: record.threadId ?? '',
    senderTelegramUserId: record.senderTelegramUserId,
    ...(record.senderDisplayName ? { senderDisplayName: record.senderDisplayName } : {}),
    rawText: record.rawText,
    messageSentAt: record.messageSentAt,
    householdId
  }
}

function readStringArgument(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function readStringArrayArgument(
  args: Record<string, unknown>,
  key: string
): readonly string[] | null {
  const value = args[key]
  if (!Array.isArray(value)) {
    return null
  }

  const entries = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return entries.length > 0 ? entries : null
}

function readPaymentKindArgument(
  args: Record<string, unknown>,
  key: string
): FinancePaymentKind | null {
  const value = args[key]
  return value === 'rent' || value === 'utilities' ? value : null
}

function readCurrencyArgument(args: Record<string, unknown>, key: string): 'GEL' | 'USD' | null {
  const value = args[key]
  return value === 'GEL' || value === 'USD' ? value : null
}

function memberSummaries(dashboard: FinanceDashboard) {
  return dashboard.members.map((member) => ({
    memberId: member.memberId,
    name: member.displayName,
    status: member.status ?? 'active',
    totalDue: formatMoney(member.netDue),
    paid: formatMoney(member.paid),
    remaining: formatMoney(member.remaining)
  }))
}

/** Largest-remainder split of an amount by member weights; deterministic by input order. */
export function splitMoneyByWeights(
  total: Money,
  weights: readonly { memberId: string; weight: number }[]
): ReadonlyMap<string, Money> {
  const result = new Map<string, Money>()
  const positive = weights.filter((entry) => entry.weight > 0)
  const totalWeight = positive.reduce((sum, entry) => sum + entry.weight, 0)
  if (totalWeight <= 0) {
    return result
  }

  const scale = 1_000_000n
  let allocated = 0n
  const shares = positive.map((entry) => {
    const exact =
      (total.amountMinor * BigInt(Math.round(entry.weight * Number(scale)))) /
      BigInt(Math.round(totalWeight * Number(scale)))
    allocated += exact
    return { memberId: entry.memberId, minor: exact }
  })

  let remainder = total.amountMinor - allocated
  for (let index = 0; remainder > 0n && index < shares.length; index += 1) {
    shares[index]!.minor += 1n
    remainder -= 1n
  }

  for (const share of shares) {
    result.set(share.memberId, Money.fromMinor(share.minor, total.currency))
  }

  return result
}

/** Due date of a payment kind within a period, clamped to the month length. */
export function paymentKindDueDate(
  period: string,
  kind: FinancePaymentKind,
  settings: { rentDueDay: number; utilitiesDueDay: number }
): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(period)
  if (!match) {
    return null
  }

  const year = Number(match[1])
  const month = Number(match[2])
  const dueDay = kind === 'rent' ? settings.rentDueDay : settings.utilitiesDueDay
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${period}-${String(Math.min(dueDay, daysInMonth)).padStart(2, '0')}`
}

async function getBillStatus(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<unknown> {
  const period = readStringArgument(args, 'period')
  if (args.period !== undefined) {
    try {
      BillingPeriod.fromString(period ?? '')
    } catch {
      return { error: 'invalid_period', instruction: 'Ask for a billing period in YYYY-MM format.' }
    }
  }
  const [dashboard, settings] = await Promise.all([
    context.financeService
      .generateDashboard(period ?? undefined)
      .then((dashboard) =>
        dashboard || !period ? dashboard : context.financeService.preparePaymentPeriod(period)
      ),
    context.householdConfigurationRepository.getHouseholdBillingSettings(context.householdId)
  ])
  if (!dashboard) {
    return { error: period ? 'payment_period_unavailable' : 'no_open_billing_cycle' }
  }

  const today = nowInstant().toZonedDateTimeISO(dashboard.timezone).toPlainDate().toString()
  const paymentPeriods = (dashboard.paymentPeriods ?? [])
    .map((period) => {
      const kinds = period.kinds
        .filter(
          (k) =>
            dashboard.purchaseReview?.billingPeriod !== period.period ||
            dashboard.purchaseReview.kind !== k.kind
        )
        .map((kind) => paymentKindSummaryForRecording(dashboard, period.period, kind.kind) ?? kind)
        .filter((kind) => period.isCurrentPeriod || kind.totalRemaining.amountMinor > 0n)
        .map((kind) => {
          const dueDate =
            period.isCurrentPeriod && kind.kind === 'rent'
              ? dashboard.rentBillingState.dueDate
              : (period.isCurrentPeriod && dashboard.utilityBillingPlan?.dueDate) ||
                paymentKindDueDate(period.period, kind.kind, settings)
          const overdue =
            kind.totalRemaining.amountMinor > 0n && dueDate !== null && dueDate < today
          const daysOverdue =
            overdue && dueDate !== null
              ? Temporal.PlainDate.from(dueDate).until(Temporal.PlainDate.from(today)).days
              : 0

          return {
            kind: kind.kind,
            dueDate,
            overdue,
            daysOverdue,
            due: formatMoney(kind.totalDue),
            paid: formatMoney(kind.totalPaid),
            remaining: formatMoney(kind.totalRemaining),
            unpaidMembers: kind.unresolvedMembers.map((member) => ({
              memberId: member.memberId,
              name: member.displayName,
              amountToPay: formatMoney(member.suggestedAmount),
              remaining: formatMoney(member.remaining)
            }))
          }
        })

      return {
        period: period.period,
        isCurrentPeriod: period.isCurrentPeriod,
        hasOverdueBalance: kinds.some((kind) => kind.overdue),
        kinds
      }
    })
    .filter((period) => period.isCurrentPeriod || period.kinds.length > 0)

  const rentInForeignCurrency = dashboard.rentSourceAmount.currency !== dashboard.currency
  const rentFxLockDate = paymentKindDueDate(dashboard.period, 'rent', {
    rentDueDay: settings.rentWarningDay,
    utilitiesDueDay: settings.utilitiesDueDay
  })
  const rentFxFixed = !rentInForeignCurrency || (rentFxLockDate !== null && today >= rentFxLockDate)
  const members = await context.financeService.listMembers()
  const explainMemberId = readStringArgument(args, 'explain_member_id')
  const explainedMember = members.find((member) => member.id === explainMemberId)
  if (explainMemberId && !explainedMember) {
    return { error: 'unknown_member_id' }
  }
  const rentParticipantIds = new Set(
    dashboard.members
      .filter((member) => member.rentShare.amountMinor > 0n)
      .map((member) => member.memberId)
  )
  const rentSourceShares = splitMoneyByWeights(
    dashboard.rentSourceAmount,
    members
      .filter((member) => rentParticipantIds.has(member.id))
      .map((member) => ({ memberId: member.id, weight: member.rentShareWeight }))
  )

  return {
    today,
    currentPeriod: dashboard.period,
    ...(explainedMember ? { explanation: explainShare(dashboard, explainedMember) } : {}),
    ...(dashboard.purchaseReview
      ? {
          purchaseReview: {
            kind: dashboard.purchaseReview.kind,
            billingPeriod: dashboard.purchaseReview.billingPeriod,
            waitingFor: dashboard.purchaseReview.pendingIds.map(
              (id) => members.find((member) => member.id === id)?.displayName ?? id
            )
          }
        }
      : {}),
    billingStage: dashboard.billingStage,
    settlementCurrency: dashboard.currency,
    utilitiesPlanStatus: dashboard.utilityBillingPlan?.status ?? 'not_ready',
    rent:
      dashboard.purchaseReview?.kind === 'rent'
        ? { status: 'review_pending' }
        : {
            sourceTotal: formatMoney(dashboard.rentSourceAmount),
            settlementTotal: formatMoney(dashboard.rentDisplayAmount),
            fxRateStatus: rentFxFixed
              ? 'fixed'
              : `provisional_until_${rentFxLockDate ?? 'unknown'} — quote per-member rent in the source currency until then`,
            perMemberSource: [...rentSourceShares.entries()].map(([memberId, amount]) => ({
              memberId,
              name: members.find((member) => member.id === memberId)?.displayName ?? memberId,
              amount: formatMoney(amount)
            }))
          },
    paymentPeriods,
    members: dashboard.purchaseReview ? undefined : memberSummaries(dashboard),
    householdTotals: dashboard.purchaseReview
      ? undefined
      : {
          note: 'aggregate across the household; members usually only care about their own share',
          due: formatMoney(dashboard.totalDue),
          paid: formatMoney(dashboard.totalPaid),
          remaining: formatMoney(dashboard.totalRemaining)
        }
  }
}

async function getPaymentInstructions(context: AgentToolContext): Promise<unknown> {
  const [dashboard, settings, categories] = await Promise.all([
    context.financeService.generateDashboard(),
    context.householdConfigurationRepository.getHouseholdBillingSettings(context.householdId),
    context.householdConfigurationRepository.listHouseholdUtilityCategories(context.householdId)
  ])
  if (!dashboard) {
    return { error: 'no_open_billing_cycle' }
  }

  if (dashboard.balanceUpdatePending)
    return {
      error: 'balance_update_pending',
      paymentSaved: true,
      nextStep: 'Refresh the dashboard before quoting another payment amount.'
    }

  const destinations =
    dashboard.rentBillingState.paymentDestinations ?? dashboard.rentPaymentDestinations ?? []
  const guidanceForMember = (memberId: string, kind: FinancePaymentKind) => {
    const line = dashboard.members.find((member) => member.memberId === memberId)
    if (!line) {
      return null
    }

    const summary = paymentKindSummaryForRecording(dashboard, dashboard.period, kind)
    const guidance = buildMemberPaymentGuidance({
      kind,
      period: dashboard.period,
      memberLine: line,
      settings,
      paymentKindSummary: summary
    })
    return {
      payNow: formatMoney(guidance.proposalAmount),
      remaining: formatMoney(guidance.totalRemaining),
      paid: guidance.totalRemaining.amountMinor <= 0n,
      dueDate: guidance.dueDate,
      windowOpen: guidance.paymentWindowOpen
    }
  }

  return {
    period: dashboard.period,
    rent:
      dashboard.purchaseReview?.kind === 'rent'
        ? { status: 'review_pending' }
        : {
            destinations: destinations.map((destination) => ({
              label: destination.label,
              recipient: destination.recipientName,
              bank: destination.bankName,
              account: destination.account,
              note: destination.note,
              link: destination.link
            })),
            perMember: dashboard.members.map((member) => ({
              memberId: member.memberId,
              name: member.displayName,
              ...guidanceForMember(member.memberId, 'rent')
            }))
          },
    utilities:
      dashboard.purchaseReview?.kind === 'utilities'
        ? { status: 'review_pending' }
        : {
            providers: categories
              .filter((category) => category.isActive)
              .map((category) => ({
                name: category.name,
                provider: category.providerName,
                customerNumber: category.customerNumber,
                paymentLink: category.paymentLink,
                note: category.note
              })),
            balanceUpdatePending: dashboard.balanceUpdatePending ?? false,
            assignedBills:
              dashboard.utilityBillingPlan?.categories.map((category) => ({
                utilityBillId: category.utilityBillId,
                bill: category.billName,
                assignedTo: category.assignedMemberId,
                amount: formatMoney(category.remainingAmount),
                remaining: formatMoney(category.remainingAmount),
                paid: category.remainingAmount.amountMinor <= 0n
              })) ?? [],
            perMember: dashboard.members.map((member) => ({
              memberId: member.memberId,
              name: member.displayName,
              ...guidanceForMember(member.memberId, 'utilities')
            }))
          }
  }
}

function agentCapabilities(isAdmin: boolean, chores: boolean): string {
  return [
    'Answer questions about the household bill, balances, due dates, and payment instructions.',
    'Record rent/utilities payments as confirmation cards (including payments made for several members or reported for another member).',
    'Record shared purchases as confirmation cards.',
    'Edit or delete saved payments and purchases and change purchase participants — always via a confirmation card.',
    'Schedule one-off household notifications from any chat or topic (as confirmation cards).',
    ...(chores
      ? [
          'List household chores and propose creating, editing, taking, releasing or completing them.'
        ]
      : []),
    'Cancel a pending proposal.',
    ...(isAdmin
      ? [
          'Admins can propose period-specific rent changes; an admin confirmation is always required.'
        ]
      : []),
    'Supported changes are limited to the listed tools; household members make agreements and press confirmation buttons themselves.'
  ].join('\n')
}

type RentSettingsContext = {
  defaultAmount: string | null
  periods: readonly {
    period: string
    amount: string | null
    source: 'household_default' | 'period_override' | 'unconfigured'
  }[]
}

function rentPeriodSource(
  amount: Money | null,
  defaultAmount: Money | null
): RentSettingsContext['periods'][number]['source'] {
  if (!amount) return 'unconfigured'
  if (
    defaultAmount &&
    amount.amountMinor === defaultAmount.amountMinor &&
    amount.currency === defaultAmount.currency
  ) {
    return 'household_default'
  }
  return 'period_override'
}

async function getRentSettings(
  context: AgentToolContext,
  args: Record<string, unknown>,
  preloaded?: {
    settings: HouseholdBillingSettingsRecord
    dashboard: FinanceDashboard | null
  }
): Promise<RentSettingsContext | { error: string }> {
  const [settings, dashboard] = preloaded
    ? [preloaded.settings, preloaded.dashboard]
    : await Promise.all([
        context.householdConfigurationRepository.getHouseholdBillingSettings(context.householdId),
        context.financeService.generateDashboard()
      ])
  const defaultAmount =
    settings.rentAmountMinor !== null
      ? Money.fromMinor(settings.rentAmountMinor, settings.rentCurrency)
      : null

  if (args.periods !== undefined && !Array.isArray(args.periods)) {
    return { error: 'periods_must_be_an_array' }
  }
  const requestedPeriods = readStringArrayArgument(args, 'periods')
  let periods: string[]
  try {
    periods = requestedPeriods
      ? [...new Set(requestedPeriods.map((period) => BillingPeriod.fromString(period).toString()))]
      : dashboard
        ? [dashboard.period, BillingPeriod.fromString(dashboard.period).next().toString()]
        : []
  } catch {
    return { error: 'invalid_period_use_yyyy_mm' }
  }
  if (periods.length > 12) {
    return { error: 'too_many_periods' }
  }

  const states = await Promise.all(
    periods.map((period) => context.financeService.getAdminCycleState(period))
  )
  return {
    defaultAmount: defaultAmount ? formatMoney(defaultAmount) : null,
    periods: periods.map((period, index) => {
      const state = states[index]
      const exactRule = state?.rentRule
        ? Money.fromMinor(state.rentRule.amountMinor, state.rentRule.currency)
        : null
      const amount =
        period === dashboard?.period
          ? exactRule || defaultAmount || dashboard.rentSourceAmount.amountMinor > 0n
            ? dashboard.rentSourceAmount
            : null
          : (exactRule ?? defaultAmount)
      return {
        period,
        amount: amount ? formatMoney(amount) : null,
        source: rentPeriodSource(amount, defaultAmount)
      }
    })
  }
}

async function getHouseholdInfo(context: AgentToolContext): Promise<unknown> {
  const [settings, members, dashboard] = await Promise.all([
    context.householdConfigurationRepository.getHouseholdBillingSettings(context.householdId),
    context.financeService.listMembers(),
    context.financeService.generateDashboard()
  ])
  const rentSettings = await getRentSettings(context, {}, { settings, dashboard })

  return {
    settings: {
      settlementCurrency: settings.settlementCurrency,
      defaultRentAmount:
        settings.rentAmountMinor !== null
          ? formatMoney(Money.fromMinor(settings.rentAmountMinor, settings.rentCurrency))
          : null,
      rentDueDay: settings.rentDueDay,
      rentWarningDay: settings.rentWarningDay,
      utilitiesDueDay: settings.utilitiesDueDay,
      utilitiesReminderDay: settings.utilitiesReminderDay,
      paymentBalanceAdjustmentPolicy: settings.paymentBalanceAdjustmentPolicy ?? 'utilities',
      timezone: settings.timezone
    },
    currentPeriod: dashboard?.period ?? null,
    billingStage: dashboard?.billingStage ?? null,
    rentSettings,
    members: members.map((member) => ({
      memberId: member.id,
      name: member.displayName,
      isAdmin: member.isAdmin,
      status: dashboard?.members.find((line) => line.memberId === member.id)?.status ?? 'active',
      isSender: member.id === context.senderMember.id
    })),
    botCapabilities: agentCapabilities(context.senderMember.isAdmin, Boolean(context.chores)),
    availableCommands: context.commandCatalog
  }
}

function messageCoversAllMembers(rawText: string): boolean {
  return (
    /(^|[^\p{L}\p{N}_])за\s+(?:нас\s+)?вс[её]х(?:\s+нас)?($|[^\p{L}\p{N}_])/iu.test(rawText) ||
    /\b(?:for\s+(?:everyone|everybody|all)|all\s+of\s+us)\b/iu.test(rawText)
  )
}

const PAID_IN_ADVANCE = /заранее|впер[её]д|напер[её]д|авансом|in advance|ahead of time/iu
const NAMES_A_MONTH =
  /январ|феврал|март|апрел|(?<!\p{L})ма[йяюе](?!\p{L})|июн|июл|август|сентябр|октябр|ноябр|декабр|следующ|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|next)[a-z]*\b|\b20\d\d-\d\d\b/iu

/** Months in which any of these members still owes, this month's rent included from day one. */
function openPaymentMonths(
  dashboard: FinanceDashboard,
  kind: FinancePaymentKind,
  memberIds: readonly string[]
): string[] {
  const periods = new Set([
    dashboard.period,
    ...(dashboard.paymentPeriods ?? []).map((entry) => entry.period)
  ])
  return [...periods]
    .filter((period) =>
      paymentKindSummaryForRecording(dashboard, period, kind)?.unresolvedMembers.some((member) =>
        memberIds.includes(member.memberId)
      )
    )
    .toSorted()
}

async function proposePayment(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const settings = await context.householdConfigurationRepository.getHouseholdBillingSettings(
    context.householdId
  )
  const members = await context.financeService.listMembers()
  const payerMemberId = readStringArgument(args, 'payer_member_id') ?? context.senderMember.id
  const payer = members.find((member) => member.id === payerMemberId)
  if (!payer) {
    return { result: { error: 'unknown_payer_member_id' } }
  }

  const explicitCoveredMemberIds = readStringArrayArgument(args, 'covered_member_ids') ?? []
  const coveredMemberIds = [
    ...new Set([
      ...explicitCoveredMemberIds,
      ...(messageCoversAllMembers(context.record.rawText)
        ? members.map((member) => member.id).filter((memberId) => memberId !== payerMemberId)
        : [])
    ])
  ].filter((memberId) => memberId !== payerMemberId)
  if (coveredMemberIds.some((memberId) => !members.some((member) => member.id === memberId))) {
    return { result: { error: 'unknown_covered_member_id' } }
  }

  const currency = readCurrencyArgument(args, 'currency') ?? settings.settlementCurrency
  const amountMajor = readStringArgument(args, 'amount_major')
  const perMemberAmountMajor = readStringArgument(args, 'per_member_amount_major')
  const explicitAmount = amountMajor
    ? explicitAmountFromMessage({ rawText: context.record.rawText, amountMajor, currency })
    : null
  const perMemberAmount = perMemberAmountMajor
    ? explicitAmountFromMessage({
        rawText: context.record.rawText,
        amountMajor: perMemberAmountMajor,
        currency
      })
    : null

  if (hasInvalidMoneyAmount(context.record.rawText)) return { result: { error: 'invalid_amount' } }
  const writtenAmounts = parseCurrentMessageAmounts(context.record.rawText)
  if (
    hasExplicitMoneyUnit(context.record.rawText) &&
    /\d/.test(context.record.rawText) &&
    writtenAmounts.length === 0
  )
    return { result: { error: 'invalid_amount' } }
  if (amountMajor && !explicitAmount && hasExplicitMoneyUnit(context.record.rawText))
    return {
      result: {
        error: 'amount_does_not_match_message',
        observedAmounts: writtenAmounts.map(
          (a) => Money.fromMinor(a.amountMinor, a.currency).toMajorString() + ' ' + a.currency
        )
      }
    }
  const exactAmount =
    explicitAmount ??
    (!amountMajor && writtenAmounts.length === 1
      ? Money.fromMinor(writtenAmounts[0]!.amountMinor, writtenAmounts[0]!.currency)
      : null)
  if (!amountMajor && writtenAmounts.length > 1)
    return { result: { error: 'multiple_amounts_choose_reported_transfer' } }
  let kind = readPaymentKindArgument(args, 'kind')
  const utilityBillId = readStringArgument(args, 'utility_bill_id')
  const memberIds = [payerMemberId, ...coveredMemberIds]
  let period = args.period === undefined ? undefined : (readStringArgument(args, 'period') ?? '')
  if (period === undefined) {
    const dashboard = await context.financeService.generateDashboard()
    kind ??= inferActivePaymentKind({ dashboard, memberIds, settings })
    if (dashboard && kind) {
      // No month named: take one only when nothing else is open. The card shows it.
      const open = openPaymentMonths(dashboard, kind, memberIds)
      const isOnCurrentPlan = dashboard.utilityBillingPlan?.categories.some(
        (category) => category.utilityBillId === utilityBillId
      )
      if (utilityBillId && isOnCurrentPlan) {
        period = dashboard.period
      } else if (open.length > 1) {
        return {
          result: {
            error: 'several_unpaid_months',
            months: open,
            instruction: 'Ask which of these months it was for, in one short question.'
          }
        }
      } else if (open.length === 1) {
        period = open[0]
      } else if (
        // A sum for a named utility can top up a settled bill; a held bill says so itself.
        !(
          kind === 'utilities' &&
          exactAmount &&
          utilityBillKinds(context.record.rawText).length > 0
        ) &&
        dashboard.purchaseReview?.kind !== kind &&
        !dashboard.balanceUpdatePending
      ) {
        return {
          result: {
            error: 'no_unpaid_month',
            kind,
            currentMonth: dashboard.period,
            instruction:
              'Nothing was posted: everyone this covers has already paid. Say so and ask which month it was for.'
          }
        }
      }
    }
  } else if (
    kind === 'rent' &&
    PAID_IN_ADVANCE.test(context.record.rawText) &&
    !NAMES_A_MONTH.test(context.record.rawText)
  ) {
    const dashboard = await context.financeService.generateDashboard()
    if (
      dashboard &&
      period > dashboard.period &&
      openPaymentMonths(dashboard, kind, memberIds).includes(dashboard.period)
    ) {
      return {
        result: {
          error: 'current_month_rent_unpaid',
          month: dashboard.period,
          instruction: 'Nothing was posted. Ask whether it was for this month or for a later one.'
        }
      }
    }
  }
  const proposal = await createAgentPaymentProposal({
    householdId: context.householdId,
    payerMemberId,
    additionalMemberIds: coveredMemberIds,
    kind,
    ...(utilityBillId ? { utilityBillId } : {}),
    rawText: context.record.rawText,
    ...(period !== undefined ? { period } : {}),
    explicitAmount: exactAmount,
    perMemberAmount,
    financeService: context.financeService,
    householdConfigurationRepository: context.householdConfigurationRepository
  })

  const isThirdParty = payerMemberId !== context.senderMember.id
  const published = await publishAgentPaymentProposal({
    ctx: context.ctx,
    locale: context.locale,
    record: toPaymentTopicRecord(context.record, context.householdId),
    proposal,
    payerTelegramUserId: payer.telegramUserId ?? null,
    payerDisplayName: payer.displayName,
    isThirdParty,
    promptRepository: context.promptRepository,
    ...(context.historyRepository ? { historyRepository: context.historyRepository } : {}),
    ...(context.memoryStore ? { memoryStore: context.memoryStore } : {})
  })

  const amountIgnored = Boolean(amountMajor) && !explicitAmount && coveredMemberIds.length === 0
  return {
    result: {
      status: published.status,
      ...(published.reason ? { reason: published.reason } : {}),
      ...(amountIgnored ? { note: 'amount_not_found_in_message_used_billing_guidance' } : {}),
      nothingRecordedYet: published.status === 'card_posted'
    },
    cardPosted: published.status !== 'no_action'
  }
}

/** One card per purchase: more than this in a message is a list to send in parts. */
const MAX_PURCHASES_PER_MESSAGE = 5

async function proposePurchases(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const { purchaseRepository } = context
  if (!purchaseRepository) {
    return { result: { error: 'purchase_recording_unavailable' } }
  }

  const items = Array.isArray(args.items) ? args.items : []
  if (items.length === 0) {
    return { result: { error: 'items_required' } }
  }
  if (items.length > MAX_PURCHASES_PER_MESSAGE) {
    return {
      result: {
        error: 'too_many_purchases',
        instruction: `Nothing was posted. Ask to send at most ${MAX_PURCHASES_PER_MESSAGE} purchases per message.`
      }
    }
  }

  const [settings, members] = await Promise.all([
    context.householdConfigurationRepository.getHouseholdBillingSettings(context.householdId),
    context.financeService.listMembers()
  ])
  const payerMemberId = readStringArgument(args, 'payer_member_id') ?? context.senderMember.id
  if (!members.some((member) => member.id === payerMemberId)) {
    return { result: { error: 'unknown_payer_member_id' } }
  }

  // Everything is checked before the first card, so one bad item cannot leave half a list.
  const interpretations: PurchaseInterpretation[] = []
  for (const [index, raw] of items.entries()) {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const interpretation = interpretPurchase(context, item, {
      payerMemberId,
      members,
      settlementCurrency: settings.settlementCurrency
    })
    if (typeof interpretation === 'string') {
      return { result: { error: interpretation, item: index + 1, nothingPosted: true } }
    }
    interpretations.push(interpretation)
  }

  const outcomes: Array<{ item: string | null; status: string }> = []
  for (const [messageItem, interpretation] of interpretations.entries()) {
    const record = { ...toPurchaseTopicRecord(context.record, context.householdId), messageItem }
    let status: string
    try {
      const result = await purchaseRepository.saveWithInterpretation(record, interpretation)
      await handlePurchaseMessageResult(
        context.ctx,
        record,
        result,
        context.locale,
        context.logger,
        context.historyRepository,
        purchaseRepository
      )
      status = result.status
    } catch (error) {
      context.logger?.error(
        { event: 'agent.purchase_item_failed', messageItem, err: error },
        'A purchase was not proposed'
      )
      status = 'failed'
    }
    outcomes.push({ item: interpretation.itemDescription, status })
  }

  const failed = outcomes.filter((outcome) => outcome.status === 'failed')
  if (failed.length > 0) {
    // Said here and not by the model: its next answer may never come.
    const items = failed.map((outcome) => outcome.item).join(', ')
    try {
      await context.postCard(getBotTranslations(context.locale).agent.purchasesNotPosted(items))
    } catch (error) {
      throw new ToolSessionAbortedError('The member was not told about failed purchases', {
        cause: error
      })
    }
  }
  return {
    result: { purchases: outcomes, nothingRecordedYet: true },
    cardPosted: outcomes.some((outcome) => outcome.status !== 'duplicate'),
    settled: true
  }
}

/**
 * Several propose_purchase calls in one answer are one list, unless different members paid:
 * the tool takes one payer. Returns null when they cannot be joined.
 */
export function mergePurchaseCalls(senderMemberId: string) {
  return (
    name: string,
    first: Record<string, unknown>,
    next: Record<string, unknown>
  ): Record<string, unknown> | null => {
    const payer = (args: Record<string, unknown>) =>
      readStringArgument(args, 'payer_member_id') ?? senderMemberId
    return name === 'propose_purchase' &&
      Array.isArray(first.items) &&
      Array.isArray(next.items) &&
      payer(first) === payer(next)
      ? // Only the whole list again is a repeat: a single equal item may be a second purchase.
        JSON.stringify(first.items) === JSON.stringify(next.items)
        ? first
        : { ...first, items: [...first.items, ...next.items] }
      : null
  }
}

/** Tools that only read lose nothing when they are not run. */
function isReadingTool(name: string): boolean {
  return /^(?:get|list)_/.test(name)
}

const REPORTING_TOOLS = ['propose_payment', 'propose_purchase']

/** Whether a card for `posted` leaves out what an earlier, refused call was about. */
function isAnotherReport(
  refused: ToolSessionCall,
  posted: ToolSessionCall,
  senderMemberId: string
): boolean {
  if (refused.name !== posted.name) return true
  const payer = (call: ToolSessionCall) =>
    readStringArgument(call.arguments, 'payer_member_id') ?? senderMemberId
  if (payer(refused) !== payer(posted)) return true
  if (refused.name === 'propose_purchase') {
    const count = ({ arguments: { items } }: ToolSessionCall) =>
      Array.isArray(items) ? items.length : 0
    return count(refused) > count(posted)
  }
  // An argument added on the second try is a correction; a different one is another payment.
  return ['kind', 'utility_bill_id'].some((key) => {
    const [before, now] = [refused, posted].map((call) => readStringArgument(call.arguments, key))
    return Boolean(before && now && before !== now)
  })
}

/**
 * Whether the card that ended the turn hides another change the member asked for. A refusal
 * in an earlier answer counts only among payments and purchases: with other tools the model
 * has usually just found the right one.
 */
export function leavesChangeUndone(session: ToolSessionResult, senderMemberId: string): boolean {
  const { cardFrom, droppedCalls = [], unansweredCalls = [] } = session
  return (
    droppedCalls.some((name) => !isReadingTool(name)) ||
    (cardFrom !== undefined &&
      REPORTING_TOOLS.includes(cardFrom.name) &&
      unansweredCalls.some(
        (call) =>
          REPORTING_TOOLS.includes(call.name) && isAnotherReport(call, cardFrom, senderMemberId)
      ))
  )
}

function interpretPurchase(
  context: AgentToolContext,
  item: Record<string, unknown>,
  household: {
    payerMemberId: string
    members: readonly FinanceMemberRecord[]
    settlementCurrency: 'GEL' | 'USD'
  }
): PurchaseInterpretation | string {
  const description = readStringArgument(item, 'description')
  const amountMajor = readStringArgument(item, 'amount_major')
  if (!description || !amountMajor) {
    return 'description_and_amount_required'
  }

  const currency = readCurrencyArgument(item, 'currency') ?? household.settlementCurrency
  const explicitAmount = explicitAmountFromMessage({
    rawText: context.record.rawText,
    amountMajor,
    currency
  })

  let amount = explicitAmount
  if (!amount) {
    try {
      amount = Money.fromMajor(amountMajor.replace(',', '.'), currency)
    } catch {
      return 'invalid_amount'
    }
  }

  if (amount.amountMinor <= 0n) {
    return 'invalid_amount'
  }

  const participantMemberIds = readStringArrayArgument(item, 'participant_member_ids')
  if (participantMemberIds?.some((id) => !household.members.some((member) => member.id === id))) {
    return 'unknown_participant_member_id'
  }

  return {
    decision: 'purchase',
    amountMinor: amount.amountMinor,
    currency: amount.currency,
    itemDescription: description,
    payerMemberId: household.payerMemberId,
    amountSource: explicitAmount ? 'explicit' : 'calculated',
    calculationExplanation: explicitAmount
      ? null
      : readStringArgument(item, 'calculation_explanation'),
    participantMemberIds: participantMemberIds ?? null,
    confidence: 95,
    parserMode: 'llm',
    clarificationQuestion: null
  }
}

async function requestConfirmedAction(
  context: AgentToolContext,
  actionType: AgentActionType,
  summaryText: string,
  params: Record<string, unknown>,
  resultText?: string
): Promise<ToolSessionToolResult> {
  if (context.confirmationCardPosted) {
    return {
      result: {
        error: 'one_card_at_a_time',
        hint: 'One change per turn: say the rest can be asked for after this card is confirmed.'
      }
    }
  }
  const t = getBotTranslations(context.locale).agent
  const payload: AgentActionPayload = {
    actionId: shortAgentActionId(),
    actionType,
    householdId: context.householdId,
    requesterTelegramUserId: context.record.senderTelegramUserId,
    locale: context.locale,
    summaryText,
    ...(resultText ? { resultText } : {}),
    params
  }

  await upsertAgentActionPendingAction({
    promptRepository: context.promptRepository,
    telegramChatId: context.record.chatId,
    payload
  })
  await context.postCard(
    t.actionPrompt(summaryText),
    agentActionReplyMarkup(context.locale, payload.actionId)
  )
  context.confirmationCardPosted = true

  return {
    result: { status: 'confirmation_card_posted', nothingChangedYet: true },
    cardPosted: true
  }
}

const FACT_BODY_BUDGET = 6000

export function householdFactToolsAvailable(repository: HouseholdConfigurationRepository): boolean {
  return Boolean(repository.listHouseholdFacts)
}

async function listFacts(
  context: AgentToolContext
): Promise<readonly HouseholdFactRecord[] | null> {
  const list = context.householdConfigurationRepository.listHouseholdFacts
  if (!list) {
    return null
  }

  return list.call(context.householdConfigurationRepository, context.householdId)
}

async function getHouseholdFacts(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<unknown> {
  const facts = await listFacts(context)
  if (facts === null) {
    return { error: 'facts_unavailable' }
  }

  const requestedKeys = readStringArrayArgument(args, 'keys')
  const wanted = requestedKeys?.map((key) => householdFactKey(key)).filter(Boolean) ?? null
  const selected = wanted ? facts.filter((fact) => wanted.includes(fact.key)) : facts
  const missing = wanted ? wanted.filter((key) => !facts.some((fact) => fact.key === key)) : []

  let budget = FACT_BODY_BUDGET
  let truncated = false
  const entries: Array<{ key: string; title: string; body: string }> = []
  for (const fact of selected) {
    if (budget <= 0) {
      truncated = true
      break
    }
    entries.push({
      key: fact.key,
      title: fact.title,
      body: fact.body.slice(0, budget)
    })
    budget -= fact.body.length
  }

  return {
    facts: entries,
    ...(missing.length > 0 ? { missing } : {}),
    ...(truncated ? { truncated: true } : {})
  }
}

async function setHouseholdFactTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const title = readStringArgument(args, 'title')
  const body = readStringArgument(args, 'body')
  if (!title || !body) {
    return { result: { error: 'title_and_body_required' } }
  }

  const fact = normalizeHouseholdFact({
    key: readStringArgument(args, 'key'),
    title,
    body
  })
  if (!fact) {
    return { result: { error: 'key_must_be_a_latin_slug' } }
  }

  const facts = await listFacts(context)
  if (facts === null) {
    return { result: { error: 'facts_unavailable' } }
  }

  const existing = facts.find((entry) => entry.key === fact.key)
  if (!existing && facts.length >= HOUSEHOLD_FACT_LIMIT) {
    return { result: { error: 'fact_limit_reached' } }
  }

  const summary = getBotTranslations(context.locale).agent.summarizeSetHouseholdFact(
    fact.title,
    fact.body,
    existing?.body ?? null
  )
  return requestConfirmedAction(context, 'set_household_fact', summary, {
    key: fact.key,
    title: fact.title,
    body: fact.body,
    actorMemberId: context.senderMember.id
  })
}

async function deleteHouseholdFactTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const requestedKey = readStringArgument(args, 'key')
  const key = requestedKey ? householdFactKey(requestedKey) : ''
  if (!key) {
    return { result: { error: 'key_required' } }
  }

  const facts = await listFacts(context)
  if (facts === null) {
    return { result: { error: 'facts_unavailable' } }
  }

  const existing = facts.find((entry) => entry.key === key)
  if (!existing) {
    return { result: { error: 'unknown_fact_key', knownKeys: facts.map((fact) => fact.key) } }
  }

  const summary = getBotTranslations(context.locale).agent.summarizeDeleteHouseholdFact(
    existing.title
  )
  return requestConfirmedAction(context, 'delete_household_fact', summary, { key })
}

async function proposePeriodRent(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  if (!context.senderMember.isAdmin) {
    return { result: { error: 'admin_required' } }
  }

  const amountMajor = readStringArgument(args, 'amount_major')
  const currency = readCurrencyArgument(args, 'currency')
  const requestedPeriods = readStringArrayArgument(args, 'periods')
  if (!amountMajor || !currency || !requestedPeriods) {
    return { result: { error: 'amount_currency_and_periods_required' } }
  }

  let amount: Money
  try {
    amount = Money.fromMajor(amountMajor.replace(',', '.'), currency)
  } catch {
    return { result: { error: 'invalid_amount' } }
  }
  if (amount.amountMinor <= 0n) {
    return { result: { error: 'amount_must_be_positive' } }
  }

  let periods: string[]
  try {
    periods = [
      ...new Set(requestedPeriods.map((period) => BillingPeriod.fromString(period).toString()))
    ]
  } catch {
    return { result: { error: 'invalid_period_use_yyyy_mm' } }
  }
  if (periods.length > 12) {
    return { result: { error: 'too_many_periods' } }
  }

  const normalizedAmount = amount.toMajorString()
  const summary = getBotTranslations(context.locale).agent.summarizeSetPeriodRent(
    normalizedAmount,
    currency,
    periods
  )
  return requestConfirmedAction(context, 'set_period_rent', summary, {
    amountMajor: normalizedAmount,
    currency,
    periods
  })
}

async function updatePaymentTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const paymentId = readStringArgument(args, 'payment_id')
  const amountMajor = readStringArgument(args, 'amount_major')
  if (!paymentId || !amountMajor) {
    return { result: { error: 'payment_id_and_amount_required' } }
  }

  const payment = await context.financeService.getPayment(paymentId)
  if (!payment) {
    return { result: { error: 'payment_not_found' } }
  }

  if (payment.isRoundingAdjustment) {
    let requested: Money
    try {
      requested = Money.fromMajor(amountMajor, payment.currency)
    } catch {
      return { result: { error: 'invalid_amount' } }
    }
    if (requested.amountMinor > 200n)
      return {
        result: {
          error: 'rounding_adjustment_not_actual_transfer',
          instruction:
            'This entry is a small automatic rounding adjustment, not the reported transfer. Do not turn it into a larger payment. Check existing bill payments and clarify whether a separate additional transfer needs recording.'
        }
      }
  }

  if (payment.memberId !== context.senderMember.id && !context.senderMember.isAdmin) {
    return { result: { error: 'not_allowed_only_own_payments_or_admin' } }
  }

  const members = await context.financeService.listMembers()
  const memberId = readStringArgument(args, 'member_id') ?? payment.memberId
  const member = members.find((candidate) => candidate.id === memberId)
  if (!member) {
    return { result: { error: 'unknown_member_id' } }
  }

  const kind = readPaymentKindArgument(args, 'kind') ?? payment.kind
  const currency = readCurrencyArgument(args, 'currency') ?? payment.currency
  const t = getBotTranslations(context.locale).agent
  return requestConfirmedAction(
    context,
    'update_payment',
    t.summarizeUpdatePayment(member.displayName, kind, amountMajor, currency),
    { paymentId, memberId, kind, amountMajor, currency }
  )
}

async function deletePaymentTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const paymentId = readStringArgument(args, 'payment_id')
  if (!paymentId) {
    return { result: { error: 'payment_id_required' } }
  }

  const payment = await context.financeService.getPayment(paymentId)
  if (!payment) {
    return { result: { error: 'payment_not_found' } }
  }

  if (payment.memberId !== context.senderMember.id && !context.senderMember.isAdmin) {
    return { result: { error: 'not_allowed_only_own_payments_or_admin' } }
  }

  const members = await context.financeService.listMembers()
  const member = members.find((candidate) => candidate.id === payment.memberId)
  const amount = Money.fromMinor(payment.amountMinor, payment.currency)
  const t = getBotTranslations(context.locale).agent
  return requestConfirmedAction(
    context,
    'delete_payment',
    t.summarizeDeletePayment(
      member?.displayName ?? payment.memberId,
      payment.kind,
      amount.toMajorString(),
      amount.currency
    ),
    { paymentId }
  )
}

async function loadEditablePurchase(context: AgentToolContext, purchaseId: string) {
  const purchase = await context.financeService.getPurchase(purchaseId)
  if (!purchase) {
    return null
  }

  if (purchase.payerMemberId !== context.senderMember.id && !context.senderMember.isAdmin) {
    return 'forbidden' as const
  }

  return purchase
}

async function updatePurchaseTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const purchaseId = readStringArgument(args, 'purchase_id')
  if (!purchaseId) {
    return { result: { error: 'purchase_id_required' } }
  }

  const purchase = await loadEditablePurchase(context, purchaseId)
  if (!purchase) {
    return { result: { error: 'purchase_not_found' } }
  }
  if (purchase === 'forbidden') {
    return { result: { error: 'not_allowed_only_own_purchases_or_admin' } }
  }

  const existingAmount = Money.fromMinor(purchase.amountMinor, purchase.currency)
  const description =
    readStringArgument(args, 'description') ?? purchase.description ?? 'shared purchase'
  const amountMajor = readStringArgument(args, 'amount_major') ?? existingAmount.toMajorString()
  const currency = readCurrencyArgument(args, 'currency') ?? purchase.currency
  const payerMemberId = readStringArgument(args, 'payer_member_id')
  if (
    payerMemberId &&
    !(await context.financeService.listMembers()).some((member) => member.id === payerMemberId)
  ) {
    return { result: { error: 'unknown_payer_member_id' } }
  }

  const t = getBotTranslations(context.locale).agent
  return requestConfirmedAction(
    context,
    'update_purchase',
    t.summarizeUpdatePurchase(description, amountMajor, currency),
    { purchaseId, description, amountMajor, currency, payerMemberId }
  )
}

async function deletePurchaseTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const purchaseId = readStringArgument(args, 'purchase_id')
  if (!purchaseId) {
    return { result: { error: 'purchase_id_required' } }
  }

  const purchase = await loadEditablePurchase(context, purchaseId)
  if (!purchase) {
    return { result: { error: 'purchase_not_found' } }
  }
  if (purchase === 'forbidden') {
    return { result: { error: 'not_allowed_only_own_purchases_or_admin' } }
  }

  const amount = Money.fromMinor(purchase.amountMinor, purchase.currency)
  const t = getBotTranslations(context.locale).agent
  return requestConfirmedAction(
    context,
    'delete_purchase',
    t.summarizeDeletePurchase(
      purchase.description ?? 'shared purchase',
      amount.toMajorString(),
      amount.currency
    ),
    { purchaseId }
  )
}

async function setPurchaseParticipantsTool(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  const purchaseId = readStringArgument(args, 'purchase_id')
  const participantMemberIds = readStringArrayArgument(args, 'participant_member_ids')
  if (!purchaseId || !participantMemberIds) {
    return { result: { error: 'purchase_id_and_participants_required' } }
  }

  const purchase = await loadEditablePurchase(context, purchaseId)
  if (!purchase) {
    return { result: { error: 'purchase_not_found' } }
  }
  if (purchase === 'forbidden') {
    return { result: { error: 'not_allowed_only_own_purchases_or_admin' } }
  }

  const members = await context.financeService.listMembers()
  const participants = participantMemberIds.map((memberId) =>
    members.find((member) => member.id === memberId)
  )
  if (participants.some((member) => member === undefined)) {
    return { result: { error: 'unknown_participant_member_id' } }
  }

  const amount = Money.fromMinor(purchase.amountMinor, purchase.currency)
  const t = getBotTranslations(context.locale).agent
  return requestConfirmedAction(
    context,
    'set_purchase_participants',
    t.summarizeSetPurchaseParticipants(
      purchase.description ?? 'shared purchase',
      (participants as FinanceMemberRecord[]).map((member) => member.displayName).join(', ')
    ),
    {
      purchaseId,
      description: purchase.description ?? 'shared purchase',
      amountMajor: amount.toMajorString(),
      currency: amount.currency,
      participantMemberIds: [...participantMemberIds]
    }
  )
}

async function cancelPendingProposal(context: AgentToolContext): Promise<ToolSessionToolResult> {
  const t = getBotTranslations(context.locale).agent
  const cancellableActions = [
    'payment_topic_confirmation',
    'payment_topic_clarification',
    'agent_action'
  ] as const
  let cancelled: (typeof cancellableActions)[number] | null = null
  for (const action of cancellableActions) {
    const pending = await context.promptRepository.getPendingAction(
      context.record.chatId,
      context.record.senderTelegramUserId,
      action
    )
    if (pending) {
      cancelled = action
      break
    }
  }

  if (!cancelled) {
    return { result: { status: 'nothing_to_cancel' }, settled: true }
  }

  await context.promptRepository.clearPendingAction(
    context.record.chatId,
    context.record.senderTelegramUserId,
    cancelled
  )
  await context.postCard(t.pendingProposalCancelled)
  return { result: { status: 'cancelled' }, cardPosted: true }
}

// Bare status codes make the model invent explanations ("the service is down"),
// so every failure carries the next step in plain language.
const NOTIFICATION_FAILURE_GUIDANCE: Record<
  Exclude<NotificationDraftPublishStatus, 'card_posted'>,
  string
> = {
  missing_schedule: 'No usable date or time. Ask the member when the reminder should fire.',
  invalid_past: 'That moment is already in the past. Ask the member for a future date or time.',
  household_not_resolved:
    'This chat is not linked to a household, so reminders cannot be scheduled here.',
  unknown_assignee:
    'assignee_member_id is not a member of this household. Retry with an id from the member list, or omit it.'
}

async function proposeNotification(
  context: AgentToolContext,
  args: Record<string, unknown>
): Promise<ToolSessionToolResult> {
  if (!context.notificationDraftPublisher) {
    return {
      result: {
        scheduled: false,
        error: 'notifications_unavailable',
        guidance: 'Reminders are not configured for this bot. Say you cannot schedule reminders.'
      }
    }
  }

  const text = readStringArgument(args, 'text')
  const localDate = readStringArgument(args, 'local_date')
  if (!text || !localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    return { result: { error: 'text_and_local_date_required' } }
  }

  const hour = typeof args.hour === 'number' && Number.isInteger(args.hour) ? args.hour : null
  const minute =
    typeof args.minute === 'number' && Number.isInteger(args.minute) ? args.minute : null
  if (hour !== null && (hour < 0 || hour > 23)) {
    return { result: { error: 'invalid_hour' } }
  }
  if (minute !== null && (minute < 0 || minute > 59)) {
    return { result: { error: 'invalid_minute' } }
  }

  const assigneeMemberId = readStringArgument(args, 'assignee_member_id')
  const published = await context.notificationDraftPublisher.publish({
    ctx: context.ctx,
    text,
    localDate,
    hour,
    minute,
    assigneeMemberId
  })

  if (published.status === 'card_posted') {
    return {
      result: {
        status: 'card_posted',
        nothingScheduledYet: true
      },
      cardPosted: true
    }
  }

  return {
    result: {
      status: published.status,
      scheduled: false,
      guidance: NOTIFICATION_FAILURE_GUIDANCE[published.status]
    }
  }
}

async function getPurchaseReview(context: AgentToolContext): Promise<unknown> {
  const { purchaseReviews } = context.financeService
  const memberId = context.senderMember.id
  const [summaries, members] = await Promise.all([
    purchaseReviews.overview(memberId),
    context.financeService.listMembers()
  ])
  if (summaries.length === 0) return { status: 'no_review', note: 'No bill waits for a review.' }
  const nameOf = (id: string) => members.find((member) => member.id === id)?.displayName ?? id
  // Sums and titles are the sender's own business: they stay out of the group.
  const isPrivate = context.ctx.chat?.type === 'private'

  return {
    howToReview:
      'In the mini app: the review banner on Home, or the button under /bill and on the review card in the payments topic. You cannot confirm, object or approve for anyone.',
    bills: await Promise.all(
      summaries.map(async (summary) => {
        const list = isPrivate
          ? await purchaseReviews.view({ billingPeriod: summary.billingPeriod, memberId })
          : null
        return {
          billingPeriod: summary.billingPeriod,
          bill: summary.kind,
          billWaitsForReview: summary.closedForPurchases,
          listClosesOn: summary.closesOn,
          purchases: summary.purchaseCount,
          done: summary.members.filter(reviewDone).map((member) => nameOf(member.memberId)),
          waitingFor: summary.members
            .filter((member) => !reviewDone(member))
            .map((member) => nameOf(member.memberId)),
          // Nobody can check anything until whoever paid, or an admin, fixes this purchase.
          ...(summary.broken
            ? {
                purchaseSplitNeedsFixing: isPrivate ? (summary.broken.title ?? true) : true,
                ...(isPrivate ? { senderCanFixIt: summary.broken.canFix } : {})
              }
            : {}),
          hasOpenObjection: summary.members.some((member) => member.objections > 0),
          sender: {
            purchasesToCheck: summary.toReview,
            finalApprovalLeft: summary.canSignOff,
            ...(isPrivate ? { objectionsToTheirPurchases: summary.objectionsToMine } : {}),
            ...(list?.status === 'pending'
              ? {
                  toCheck: list.items
                    .filter((item) => item.state === 'to_review' || item.state === 'share_rose')
                    .map((item) => ({
                      title: item.description,
                      price: formatMinor(item.amountMinor, item.currency),
                      share: formatMinor(item.shareMinor, item.currency)
                    }))
                }
              : {})
          }
        }
      })
    )
  }
}

const MEMBER_ID_NOTE =
  'Member ids come from get_household_info / get_bill_status. Never invent ids.'

export function agentToolDefinitions(input: {
  purchaseToolsAvailable: boolean
  adminToolsAvailable: boolean
  factToolsAvailable: boolean
  choreToolsAvailable?: boolean
}): readonly ToolSessionToolDefinition[] {
  const definitions: ToolSessionToolDefinition[] = [
    {
      name: 'get_bill_status',
      description:
        'Payment status per billing period: rent/utilities due dates, overdue flags, and which members still owe what. Optional period (YYYY-MM) selects that exact period, including upcoming rent. Omit for the date-based default. Includes overdue past periods. explain_member_id adds how that member\'s amount is made up (rent, utilities, purchases, days at home, already paid, rounding): use it for "why is it 47?", "how is this calculated?", for any past month too.',
      parameters: {
        type: 'object',
        properties: { period: { type: 'string' }, explain_member_id: { type: 'string' } },
        additionalProperties: false
      }
    },
    {
      name: 'get_purchase_review',
      description:
        'The check of shared purchases before a bill goes out: which bills are under review, whether the list is closed, who is done and who the bill still waits for, and what the sender has left. Use for questions like "why is there no bill yet", "what do I have to check", "who are we waiting for".',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'get_payment_instructions',
      description:
        'Where and how to pay: rent payment destinations (bank/account/links), utility providers with payment links, and per-member amounts to pay now. Use when someone asks how or where to pay.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'get_household_info',
      description:
        'Household settings (currency, default rent, current/next effective rent, due days, timezone), member list with ids and statuses, bot capabilities, and available commands. The default rent is not necessarily the current-period rent.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'get_rent_settings',
      description:
        'Default rent plus effective rent for exact billing periods, with source household_default or period_override. Always use for questions about whether a rent change was applied, current rent, scheduled future rent, or a quoted rent-update notification. Omit periods for current and next; otherwise pass explicit YYYY-MM periods.',
      parameters: {
        type: 'object',
        properties: {
          periods: { type: 'array', items: { type: 'string' } }
        },
        additionalProperties: false
      }
    },
    listLedgerToolDefinition,
    {
      name: 'propose_payment',
      description: [
        'Post a confirmation card for a completed rent/utilities payment. Nothing is recorded until a person presses Confirm.',
        "payer_member_id: who the payment belongs to (the sender by default). covered_member_ids: others whose shares the payer covered. Amounts default to each member's billed share.",
        'amount_major: only if the sender explicitly wrote the amount in THIS message.',
        'utility_bill_id: for a payment to a named utility provider, partial or on top; get_payment_instructions supplies it.',
        'period: YYYY-MM when the member named a month, or for an advance payment. Otherwise leave it out: the tool takes the only month still open for everyone covered, and names the months when several fit.',
        MEMBER_ID_NOTE
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['rent', 'utilities'] },
          utility_bill_id: { type: 'string' },
          period: { type: 'string' },
          payer_member_id: { type: 'string' },
          covered_member_ids: { type: 'array', items: { type: 'string' } },
          amount_major: { type: 'string' },
          per_member_amount_major: { type: 'string' },
          currency: { type: 'string', enum: ['GEL', 'USD'] }
        },
        additionalProperties: false
      }
    },
    {
      name: 'update_payment',
      description:
        'Ask to change a saved payment (amount, kind, or member). Posts a confirmation card; nothing changes until confirmed. Find payment_id via list_ledger with include_ids. ' +
        MEMBER_ID_NOTE,
      parameters: {
        type: 'object',
        properties: {
          payment_id: { type: 'string' },
          amount_major: { type: 'string' },
          currency: { type: 'string', enum: ['GEL', 'USD'] },
          kind: { type: 'string', enum: ['rent', 'utilities'] },
          member_id: { type: 'string' }
        },
        required: ['payment_id', 'amount_major'],
        additionalProperties: false
      }
    },
    {
      name: 'delete_payment',
      description:
        'Ask to delete a saved payment. Posts a confirmation card; nothing changes until confirmed. Find payment_id via list_ledger with include_ids.',
      parameters: {
        type: 'object',
        properties: { payment_id: { type: 'string' } },
        required: ['payment_id'],
        additionalProperties: false
      }
    },
    {
      name: 'cancel_pending_proposal',
      description:
        "Cancel the sender's own pending payment proposal or pending confirmation card in this chat.",
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'propose_notification',
      description: [
        'Post a confirmation card for a one-off scheduled household notification. Works in any topic and in private chats; nothing is scheduled until a person confirms the card.',
        'Use when a member asks to be reminded about something. text: the notification message to deliver, written out fully.',
        'The assignee (or the requester when there is none) is tagged automatically on delivery, so write text addressed to them and do not add a @mention yourself.',
        'local_date: YYYY-MM-DD in the household timezone, computed from the current local time in the context. hour/minute: 24h local time; omit both when the member gave only a day.',
        MEMBER_ID_NOTE
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          local_date: { type: 'string' },
          hour: { type: 'number' },
          minute: { type: 'number' },
          assignee_member_id: { type: 'string' }
        },
        required: ['text', 'local_date'],
        additionalProperties: false
      }
    }
  ]

  if (input.purchaseToolsAvailable) {
    definitions.push(
      {
        name: 'propose_purchase',
        description: [
          'Post a confirmation card for each completed shared purchase in the message. Nothing is recorded until confirmed.',
          'One item per purchase with its own price ("хлеб 3, молоко 5" is two); several things under one price are one item. Pass all of them in a single call.',
          MEMBER_ID_NOTE
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            payer_member_id: { type: 'string' },
            items: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_PURCHASES_PER_MESSAGE,
              items: {
                type: 'object',
                properties: {
                  description: {
                    type: 'string',
                    description:
                      "What was bought, in the member's own words, language and spelling: the message without the amount, the currency and words like «купил». Never translate, rephrase or correct it (a word may be a pet's or a person's name)."
                  },
                  amount_major: { type: 'string', description: 'From the message' },
                  currency: { type: 'string', enum: ['GEL', 'USD'] },
                  participant_member_ids: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Only when the message says who shares it'
                  },
                  calculation_explanation: {
                    type: 'string',
                    description: 'Only for an amount you computed, e.g. 2×3.50'
                  }
                },
                required: ['description', 'amount_major'],
                additionalProperties: false
              }
            }
          },
          required: ['items'],
          additionalProperties: false
        }
      },
      {
        name: 'update_purchase',
        description:
          'Ask to change a saved purchase (description, amount, payer). Posts a confirmation card. Find purchase_id via list_ledger with include_ids.',
        parameters: {
          type: 'object',
          properties: {
            purchase_id: { type: 'string' },
            description: { type: 'string' },
            amount_major: { type: 'string' },
            currency: { type: 'string', enum: ['GEL', 'USD'] },
            payer_member_id: { type: 'string' }
          },
          required: ['purchase_id'],
          additionalProperties: false
        }
      },
      {
        name: 'delete_purchase',
        description:
          'Ask to delete a saved purchase. Posts a confirmation card. Find purchase_id via list_ledger with include_ids.',
        parameters: {
          type: 'object',
          properties: { purchase_id: { type: 'string' } },
          required: ['purchase_id'],
          additionalProperties: false
        }
      },
      {
        name: 'set_purchase_participants',
        description:
          'Ask to change which members share a saved purchase. Posts a confirmation card. ' +
          MEMBER_ID_NOTE,
        parameters: {
          type: 'object',
          properties: {
            purchase_id: { type: 'string' },
            participant_member_ids: { type: 'array', items: { type: 'string' } }
          },
          required: ['purchase_id', 'participant_member_ids'],
          additionalProperties: false
        }
      }
    )
  }

  if (input.factToolsAvailable) {
    definitions.push(
      {
        name: 'get_household_facts',
        description: [
          'Stored household knowledge that is not accounting data: Wi-Fi credentials, door codes, trash days, landlord contacts, appliance quirks, house rules.',
          'Call this for any household question the finance tools do not answer, and answer only from what it returns — never guess a fact.',
          'Omit keys to read every fact; pass keys to read specific ones.'
        ].join(' '),
        parameters: {
          type: 'object',
          properties: { keys: { type: 'array', items: { type: 'string' } } },
          additionalProperties: false
        }
      },
      {
        name: 'set_household_fact',
        description: [
          'Post a confirmation card that stores or replaces one household fact. Nothing is remembered until a person presses Confirm.',
          'Use when a member tells the bot to remember something ("запомни, пароль от вайфая X"), or corrects a fact you returned.',
          'key: short latin slug identifying the fact (e.g. wifi, trash-day); reuse the existing key when updating. title: short human label. body: the answer itself, written out fully.'
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            title: { type: 'string' },
            body: { type: 'string' }
          },
          required: ['key', 'title', 'body'],
          additionalProperties: false
        }
      },
      {
        name: 'delete_household_fact',
        description:
          'Post a confirmation card that forgets one stored household fact. Nothing changes until confirmed. Find the key via get_household_facts.',
        parameters: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
          additionalProperties: false
        }
      }
    )
  }

  if (input.choreToolsAvailable) {
    definitions.push(...choreToolDefinitions())
  }

  if (input.adminToolsAvailable) {
    definitions.push({
      name: 'propose_period_rent',
      description: [
        'Admin only. Propose a rent amount for one or more specific billing periods. Posts one confirmation card; nothing changes until an admin confirms it.',
        'Use this for temporary monthly rent changes. periods must contain explicit YYYY-MM values. Use get_household_info to identify the current period.'
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          amount_major: { type: 'string' },
          currency: { type: 'string', enum: ['GEL', 'USD'] },
          periods: { type: 'array', items: { type: 'string' } }
        },
        required: ['amount_major', 'currency', 'periods'],
        additionalProperties: false
      }
    })
  }

  return definitions
}

export async function executeAgentTool(
  context: AgentToolContext,
  call: { name: string; arguments: Record<string, unknown> }
): Promise<ToolSessionToolResult> {
  context.logger?.info(
    { event: 'agent.tool', tool: call.name, args: call.arguments },
    'Agent tool call'
  )

  switch (call.name) {
    case 'get_bill_status':
      return { result: await getBillStatus(context, call.arguments) }
    case 'get_purchase_review':
      return { result: await getPurchaseReview(context) }
    case 'get_payment_instructions':
      return { result: await getPaymentInstructions(context) }
    case 'get_household_info':
      return { result: await getHouseholdInfo(context) }
    case 'get_rent_settings':
      return { result: await getRentSettings(context, call.arguments) }
    case 'list_ledger':
      return {
        result: await listLedger(
          {
            financeService: context.financeService,
            timezone: (
              await context.householdConfigurationRepository.getHouseholdBillingSettings(
                context.householdId
              )
            ).timezone
          },
          call.arguments
        )
      }
    case 'propose_payment':
      return proposePayment(context, call.arguments)
    case 'propose_purchase':
      return proposePurchases(context, call.arguments)
    case 'update_payment':
      return updatePaymentTool(context, call.arguments)
    case 'delete_payment':
      return deletePaymentTool(context, call.arguments)
    case 'update_purchase':
      return updatePurchaseTool(context, call.arguments)
    case 'delete_purchase':
      return deletePurchaseTool(context, call.arguments)
    case 'set_purchase_participants':
      return setPurchaseParticipantsTool(context, call.arguments)
    case 'cancel_pending_proposal':
      return cancelPendingProposal(context)
    case 'propose_notification':
      return proposeNotification(context, call.arguments)
    case 'propose_period_rent':
      return proposePeriodRent(context, call.arguments)
    case 'get_household_facts':
      return { result: await getHouseholdFacts(context, call.arguments) }
    case 'set_household_fact':
      return setHouseholdFactTool(context, call.arguments)
    case 'delete_household_fact':
      return deleteHouseholdFactTool(context, call.arguments)
    case 'list_chores':
      return context.chores
        ? {
            result: await listChoresForAgent({
              chores: context.chores,
              householdId: context.householdId,
              memberId: context.senderMember.id
            })
          }
        : { result: { error: 'chores_unavailable' } }
    case 'propose_chore':
    case 'update_chore':
    case 'delete_chore':
    case 'chore_action': {
      if (!context.chores) return { result: { error: 'chores_unavailable' } }
      // As on the card and in the app: someone away or moved out has no say in chores.
      const membership = await context.householdConfigurationRepository.getHouseholdMember(
        context.householdId,
        context.record.senderTelegramUserId
      )
      if (membership?.status !== 'active') return { result: { error: 'members_only' } }
      if (
        call.name === 'chore_action' &&
        call.arguments.action === 'skip' &&
        context.ctx.chat?.type !== 'private'
      )
        return {
          result: {
            error: 'skip_in_app',
            guidance: 'Open the chore in the app to skip this occurrence.'
          }
        }
      const proposal = await proposeChoreChange({
        tool: call.name,
        args: call.arguments,
        chores: context.chores,
        householdId: context.householdId,
        member: context.senderMember,
        locale: context.locale
      })
      return 'error' in proposal
        ? { result: proposal }
        : requestConfirmedAction(
            context,
            proposal.actionType,
            proposal.summary,
            proposal.params,
            proposal.resultText
          )
    }
    default:
      return { result: { error: 'unknown_tool' } }
  }
}

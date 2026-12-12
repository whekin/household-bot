import { resolveReplyLocale } from './bot-locale'
import { escapeHtml } from './html'
import type {
  FinanceCommandService,
  HouseholdAuditNotificationService
} from '@household/application'
import { BillingPeriod, Money, nowInstant } from '@household/domain'
import type { Bot, Context } from 'grammy'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  TelegramPendingActionRepository
} from '@household/ports'

import {
  CHORE_ACTION_TYPES,
  executeChoreAction,
  type ChoreActionType,
  type ChoreAgentAccess
} from './chore-agent-tools'
import { getBotTranslations, type BotLocale } from './i18n'

export const AGENT_ACTION = 'agent_action' as const
const AGENT_CONFIRM_CALLBACK_PREFIX = 'agent:confirm:'
const AGENT_CANCEL_CALLBACK_PREFIX = 'agent:cancel:'
const AGENT_ACTION_TTL_MS = 30 * 60_000

export type AgentActionType =
  | 'update_payment'
  | 'delete_payment'
  | 'update_purchase'
  | 'delete_purchase'
  | 'set_purchase_participants'
  | 'set_period_rent'
  | 'set_household_fact'
  | 'delete_household_fact'
  | ChoreActionType

export interface AgentActionPayload {
  actionId: string
  actionType: AgentActionType
  householdId: string
  requesterTelegramUserId: string
  locale: BotLocale
  summaryText: string
  /** What the card says once confirmed, when «Готово: <summary>» would not read well. */
  resultText?: string
  params: Record<string, unknown>
}

export function canResolveAgentAction(input: {
  payload: AgentActionPayload
  actorTelegramUserId: string
  actorIsAdmin: boolean
}): boolean {
  if (input.payload.actionType === 'set_period_rent') {
    return input.actorIsAdmin
  }
  return input.actorTelegramUserId === input.payload.requesterTelegramUserId || input.actorIsAdmin
}

export function agentActionReplyMarkup(locale: BotLocale, actionId: string) {
  const t = getBotTranslations(locale).agent

  return {
    inline_keyboard: [
      [
        {
          text: t.confirmButton,
          callback_data: `${AGENT_CONFIRM_CALLBACK_PREFIX}${actionId}`
        },
        {
          text: t.cancelButton,
          callback_data: `${AGENT_CANCEL_CALLBACK_PREFIX}${actionId}`
        }
      ]
    ]
  }
}

export function shortAgentActionId(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 16)
}

export async function upsertAgentActionPendingAction(input: {
  promptRepository: TelegramPendingActionRepository
  telegramChatId: string
  payload: AgentActionPayload
}): Promise<void> {
  await input.promptRepository.upsertPendingAction({
    telegramUserId: input.payload.requesterTelegramUserId,
    telegramChatId: input.telegramChatId,
    action: AGENT_ACTION,
    payload: { ...input.payload },
    expiresAt: nowInstant().add({ milliseconds: AGENT_ACTION_TTL_MS })
  })
}

export function parseAgentActionPayload(
  payload: Record<string, unknown>
): AgentActionPayload | null {
  if (
    typeof payload.actionId !== 'string' ||
    typeof payload.householdId !== 'string' ||
    typeof payload.requesterTelegramUserId !== 'string' ||
    typeof payload.summaryText !== 'string' ||
    (payload.locale !== 'en' && payload.locale !== 'ru') ||
    (payload.actionType !== 'update_payment' &&
      payload.actionType !== 'delete_payment' &&
      payload.actionType !== 'update_purchase' &&
      payload.actionType !== 'delete_purchase' &&
      payload.actionType !== 'set_purchase_participants' &&
      payload.actionType !== 'set_period_rent' &&
      payload.actionType !== 'set_household_fact' &&
      payload.actionType !== 'delete_household_fact' &&
      !(CHORE_ACTION_TYPES as readonly unknown[]).includes(payload.actionType)) ||
    !payload.params ||
    typeof payload.params !== 'object' ||
    Array.isArray(payload.params)
  ) {
    return null
  }

  return {
    actionId: payload.actionId,
    actionType: payload.actionType as AgentActionType,
    householdId: payload.householdId,
    requesterTelegramUserId: payload.requesterTelegramUserId,
    locale: payload.locale,
    summaryText: payload.summaryText,
    ...(typeof payload.resultText === 'string' && payload.resultText.trim()
      ? { resultText: payload.resultText }
      : {}),
    params: payload.params as Record<string, unknown>
  }
}

function readString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function readStringArray(params: Record<string, unknown>, key: string): readonly string[] | null {
  const value = params[key]
  if (!Array.isArray(value)) {
    return null
  }

  const entries = value.filter((entry): entry is string => typeof entry === 'string')
  return entries.length === value.length ? entries : null
}

export async function executeAgentAction(
  financeService: FinanceCommandService,
  payload: AgentActionPayload,
  householdConfigurationRepository?: HouseholdConfigurationRepository,
  actorMemberId?: string,
  chores?: ChoreAgentAccess
): Promise<boolean> {
  const params = payload.params
  if ((CHORE_ACTION_TYPES as readonly string[]).includes(payload.actionType)) {
    // Checked again at confirming: whoever asked may have moved out since.
    const requester = await householdConfigurationRepository?.getHouseholdMember(
      payload.householdId,
      payload.requesterTelegramUserId
    )
    if (requester?.status !== 'active') return false
    return chores
      ? executeChoreAction({
          chores,
          householdId: payload.householdId,
          actionType: payload.actionType as ChoreActionType,
          params
        })
      : false
  }

  switch (payload.actionType) {
    case 'set_household_fact': {
      const key = readString(params, 'key')
      const title = readString(params, 'title')
      const body = readString(params, 'body')
      const actorMemberId = readString(params, 'actorMemberId')
      if (!key || !title || !body || !householdConfigurationRepository?.upsertHouseholdFact) {
        return false
      }

      await householdConfigurationRepository.upsertHouseholdFact({
        householdId: payload.householdId,
        key,
        title,
        body,
        updatedByMemberId: actorMemberId
      })
      return true
    }

    case 'delete_household_fact': {
      const key = readString(params, 'key')
      if (!key || !householdConfigurationRepository?.deleteHouseholdFact) {
        return false
      }

      return householdConfigurationRepository.deleteHouseholdFact(payload.householdId, key)
    }

    case 'update_payment': {
      const paymentId = readString(params, 'paymentId')
      const memberId = readString(params, 'memberId')
      const kind = readString(params, 'kind')
      const amountMajor = readString(params, 'amountMajor')
      const currency = readString(params, 'currency')
      if (!paymentId || !memberId || (kind !== 'rent' && kind !== 'utilities') || !amountMajor) {
        return false
      }

      const actor =
        actorMemberId ??
        (await financeService.getMemberByTelegramUserId(payload.requesterTelegramUserId))?.id
      if (!actor) return false
      const updated = await financeService.updatePayment(
        paymentId,
        memberId,
        kind,
        amountMajor,
        currency ?? undefined,
        actor
      )
      return updated !== null
    }

    case 'delete_payment': {
      const paymentId = readString(params, 'paymentId')
      if (!paymentId) {
        return false
      }

      return financeService.deletePayment(paymentId)
    }

    case 'update_purchase': {
      const purchaseId = readString(params, 'purchaseId')
      const description = readString(params, 'description')
      const amountMajor = readString(params, 'amountMajor')
      const currency = readString(params, 'currency')
      const payerMemberId = readString(params, 'payerMemberId')
      if (!purchaseId || !description || !amountMajor) {
        return false
      }

      const updated = await financeService.updatePurchase(
        purchaseId,
        description,
        amountMajor,
        currency ?? undefined,
        undefined,
        payerMemberId ?? undefined
      )
      return updated !== null
    }

    case 'delete_purchase': {
      const purchaseId = readString(params, 'purchaseId')
      if (!purchaseId) {
        return false
      }

      return financeService.deletePurchase(purchaseId)
    }

    case 'set_purchase_participants': {
      const purchaseId = readString(params, 'purchaseId')
      const description = readString(params, 'description')
      const amountMajor = readString(params, 'amountMajor')
      const currency = readString(params, 'currency')
      const participantMemberIds = readStringArray(params, 'participantMemberIds')
      if (!purchaseId || !description || !amountMajor || !participantMemberIds) {
        return false
      }

      const members = await financeService.listMembers()
      const included = new Set(participantMemberIds)
      const updated = await financeService.updatePurchase(
        purchaseId,
        description,
        amountMajor,
        currency ?? undefined,
        {
          mode: 'equal',
          participants: members.map((member) => ({
            memberId: member.id,
            included: included.has(member.id)
          }))
        }
      )
      return updated !== null
    }

    case 'set_period_rent': {
      const amountMajor = readString(params, 'amountMajor')
      const currency = readString(params, 'currency')
      const periods = readStringArray(params, 'periods')
      if (!amountMajor || (currency !== 'USD' && currency !== 'GEL') || !periods?.length) {
        return false
      }

      let normalizedPeriods: readonly string[]
      try {
        const amount = Money.fromMajor(amountMajor, currency)
        if (amount.amountMinor <= 0n) return false
        normalizedPeriods = periods.map((period) => BillingPeriod.fromString(period).toString())
      } catch {
        return false
      }

      for (const period of normalizedPeriods) {
        const updated = await financeService.setRent(amountMajor, currency, period)
        if (!updated) return false
      }
      return true
    }

    default:
      return false
  }
}

async function findAgentActionPayload(input: {
  promptRepository: TelegramPendingActionRepository
  telegramChatId: string
  actorTelegramUserId: string
  actionId: string
}): Promise<AgentActionPayload | null> {
  const actorPending = await input.promptRepository.getPendingAction(
    input.telegramChatId,
    input.actorTelegramUserId,
    AGENT_ACTION
  )
  const actorPayload =
    actorPending?.action === AGENT_ACTION ? parseAgentActionPayload(actorPending.payload) : null
  if (actorPayload?.actionId === input.actionId) {
    return actorPayload
  }

  const found = await input.promptRepository.findPendingActionByPayloadValue?.(
    input.telegramChatId,
    AGENT_ACTION,
    'actionId',
    input.actionId
  )

  const payload = found?.action === AGENT_ACTION ? parseAgentActionPayload(found.payload) : null
  return payload?.actionId === input.actionId ? payload : null
}

export function registerAgentActionCallbacks(
  bot: Bot,
  options: {
    promptRepository: TelegramPendingActionRepository
    financeServiceForHousehold: (householdId: string) => FinanceCommandService
    householdConfigurationRepository?: HouseholdConfigurationRepository
    onHouseholdFactsChanged?: (householdId: string) => void
    auditNotificationService?: HouseholdAuditNotificationService
    chores?: ChoreAgentAccess
    logger?: Logger
  }
): void {
  async function resolveCallbackAction(ctx: Context, actionId: string) {
    if (
      ctx.chat?.type !== 'group' &&
      ctx.chat?.type !== 'supergroup' &&
      ctx.chat?.type !== 'private'
    ) {
      return null
    }

    const actorTelegramUserId = ctx.from?.id?.toString()
    if (!actorTelegramUserId) {
      return null
    }

    const telegramChatId = ctx.chat.id.toString()
    const payload = await findAgentActionPayload({
      promptRepository: options.promptRepository,
      telegramChatId,
      actorTelegramUserId,
      actionId
    })

    return { actorTelegramUserId, telegramChatId, payload }
  }

  // The requester and an admin can race, as can confirm and cancel. Consume
  // only this exact authorized card, leaving a newer proposal untouched.
  async function claim(ctx: Context, chatId: string, payload: AgentActionPayload) {
    const taken = await options.promptRepository.consumePendingActionByPayloadValue?.(
      chatId,
      payload.requesterTelegramUserId,
      AGENT_ACTION,
      'actionId',
      payload.actionId
    )
    if (taken) return true
    await ctx.answerCallbackQuery({
      text: getBotTranslations(payload.locale).agent.actionUnavailable,
      show_alert: true
    })
    return false
  }

  async function actorMember(householdId: string, actorTelegramUserId: string) {
    return options
      .financeServiceForHousehold(householdId)
      .getMemberByTelegramUserId(actorTelegramUserId)
  }

  bot.callbackQuery(new RegExp(`^${AGENT_CONFIRM_CALLBACK_PREFIX}([0-9a-f]+)$`), async (ctx) => {
    const resolved = await resolveCallbackAction(ctx, ctx.match[1] ?? '')
    if (!resolved) {
      return
    }

    if (!resolved.payload) {
      const fallbackT = getBotTranslations(
        await resolveReplyLocale({ ctx, repository: options.householdConfigurationRepository })
      ).agent
      await ctx.answerCallbackQuery({ text: fallbackT.actionUnavailable, show_alert: true })
      return
    }

    const payload = resolved.payload
    const t = getBotTranslations(payload.locale).agent
    const actor = await actorMember(payload.householdId, resolved.actorTelegramUserId)
    const allowed = canResolveAgentAction({
      payload,
      actorTelegramUserId: resolved.actorTelegramUserId,
      actorIsAdmin: actor?.isAdmin === true
    })
    // Chores: whoever confirms must live here too, admin or not.
    const confirmerActive =
      !(CHORE_ACTION_TYPES as readonly string[]).includes(payload.actionType) ||
      (
        await options.householdConfigurationRepository?.getHouseholdMember(
          payload.householdId,
          resolved.actorTelegramUserId
        )
      )?.status === 'active'
    if (!allowed || !confirmerActive) {
      await ctx.answerCallbackQuery({ text: t.notYourAction, show_alert: true })
      return
    }

    if (!(await claim(ctx, resolved.telegramChatId, payload))) return
    let succeeded = false
    try {
      succeeded = await executeAgentAction(
        options.financeServiceForHousehold(payload.householdId),
        payload,
        options.householdConfigurationRepository,
        actor?.id,
        options.chores
      )
    } catch (error) {
      // A chore that changed since the card was drawn is expected, not a fault.
      const log =
        error instanceof Error && error.name === 'ChoreError'
          ? options.logger?.warn.bind(options.logger)
          : options.logger?.error.bind(options.logger)
      log?.(
        { event: 'agent_action.execute_failed', actionType: payload.actionType, error },
        'Agent action execution failed'
      )
    }

    if (succeeded && payload.actionType.endsWith('household_fact')) {
      options.onHouseholdFactsChanged?.(payload.householdId)
    }

    const resultText = succeeded
      ? payload.resultText
        ? `✅ ${payload.resultText}`
        : t.actionConfirmed(payload.summaryText)
      : t.actionFailed
    // A popup takes at most 200 characters; the card below carries the whole text.
    const popup = Array.from(resultText)
    await ctx.answerCallbackQuery({
      text: popup.length > 200 ? `${popup.slice(0, 199).join('')}…` : resultText
    })
    await ctx.editMessageText(escapeHtml(resultText), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] }
    })

    if (succeeded && options.auditNotificationService && actor) {
      await options.auditNotificationService.recordEvent({
        householdId: payload.householdId,
        actorMemberId: actor.id,
        actorDisplayName: actor.displayName,
        eventType: `agent.${payload.actionType}`,
        category:
          payload.actionType === 'set_period_rent' || payload.actionType.endsWith('household_fact')
            ? 'period_events'
            : (CHORE_ACTION_TYPES as readonly string[]).includes(payload.actionType)
              ? 'plan_events'
              : payload.actionType.endsWith('payment')
                ? 'payment_events'
                : 'purchase_events',
        summaryText: resultText,
        metadata: {
          actionId: payload.actionId,
          // The group sees this line even when the request came from a private chat,
          // so a remembered fact is named by its title only.
          summary:
            payload.actionType === 'set_household_fact' && typeof payload.params.title === 'string'
              ? t.summarizeSetHouseholdFact(payload.params.title, null, null)
              : payload.summaryText
        }
      })
    }
  })

  bot.callbackQuery(new RegExp(`^${AGENT_CANCEL_CALLBACK_PREFIX}([0-9a-f]+)$`), async (ctx) => {
    const resolved = await resolveCallbackAction(ctx, ctx.match[1] ?? '')
    if (!resolved) {
      return
    }

    if (!resolved.payload) {
      const fallbackT = getBotTranslations(
        await resolveReplyLocale({ ctx, repository: options.householdConfigurationRepository })
      ).agent
      await ctx.answerCallbackQuery({ text: fallbackT.actionUnavailable, show_alert: true })
      return
    }

    const payload = resolved.payload
    const t = getBotTranslations(payload.locale).agent
    const actor = await actorMember(payload.householdId, resolved.actorTelegramUserId)
    const allowed = canResolveAgentAction({
      payload,
      actorTelegramUserId: resolved.actorTelegramUserId,
      actorIsAdmin: actor?.isAdmin === true
    })
    if (!allowed) {
      await ctx.answerCallbackQuery({ text: t.notYourAction, show_alert: true })
      return
    }

    if (!(await claim(ctx, resolved.telegramChatId, payload))) return
    await ctx.answerCallbackQuery({ text: t.actionCancelled })
    await ctx.editMessageText(escapeHtml(t.actionCancelled), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] }
    })
  })
}

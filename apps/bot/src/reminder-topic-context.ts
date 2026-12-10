import type { FinanceCommandService } from '@household/application'
import type {
  FinanceMemberRecord,
  HouseholdConfigurationRepository,
  HouseholdTopicRole
} from '@household/ports'
import type { Context } from 'grammy'

import { resolveReplyLocale } from './bot-locale'
import type { BotLocale } from './i18n'

export interface ReminderTopicActorContext {
  locale: BotLocale
  householdId: string
  telegramChatId: string
  telegramThreadId: string | null
  actorTelegramUserId: string
  member: FinanceMemberRecord
  // Resolving the actor already had to look this binding up. Handing it back keeps
  // callers from asking the database for the same row a second time.
  topicRole: HouseholdTopicRole | null
}

function callbackMessage(ctx: Context) {
  return ctx.callbackQuery && 'message' in ctx.callbackQuery ? ctx.callbackQuery.message : undefined
}

function messageThreadId(message: ReturnType<typeof callbackMessage>): string | null {
  return message && 'message_thread_id' in message && message.message_thread_id !== undefined
    ? message.message_thread_id.toString()
    : null
}

export async function resolveReminderTopicActorContext(input: {
  ctx: Context
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    | 'findHouseholdTopicByTelegramContext'
    | 'getTelegramHouseholdChat'
    | 'getHouseholdMember'
    | 'getHouseholdChatByHouseholdId'
    | 'listHouseholdMembersByTelegramUserId'
  >
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
}): Promise<ReminderTopicActorContext | null> {
  const message = callbackMessage(input.ctx)
  if (!message || (message.chat.type !== 'group' && message.chat.type !== 'supergroup')) {
    return null
  }

  const actorTelegramUserId = input.ctx.from?.id?.toString()
  if (!actorTelegramUserId) {
    return null
  }

  const telegramChatId = message.chat.id.toString()
  const telegramThreadId = messageThreadId(message)
  // Neither lookup depends on the other, and callbacks are latency-bound.
  const [topicBinding, chatBinding] = await Promise.all([
    telegramThreadId
      ? input.householdConfigurationRepository.findHouseholdTopicByTelegramContext({
          telegramChatId,
          telegramThreadId
        })
      : Promise.resolve(null),
    input.householdConfigurationRepository.getTelegramHouseholdChat(telegramChatId)
  ])
  const householdId = topicBinding?.householdId ?? chatBinding?.householdId ?? null
  if (!householdId) {
    return null
  }

  const householdChat =
    await input.householdConfigurationRepository.getHouseholdChatByHouseholdId(householdId)
  if (!householdChat || householdChat.telegramChatId !== telegramChatId) {
    return null
  }

  // A button press is on a message the bot wrote in the household's chat, so any of its
  // threads will do: a card keeps working after its topic changed role or was unbound
  // (the reminders topic became the chores topic, the notifications topic went away).
  if (topicBinding && topicBinding.householdId !== householdId) {
    return null
  }

  const service = input.financeServiceForHousehold(householdId)
  const [locale, member, membership] = await Promise.all([
    resolveReplyLocale({
      ctx: input.ctx,
      repository: input.householdConfigurationRepository,
      householdId
    }),
    service.getMemberByTelegramUserId(actorTelegramUserId),
    input.householdConfigurationRepository.getHouseholdMember(householdId, actorTelegramUserId)
  ])
  // A former flatmate still in the group keeps a member row, and maybe an admin flag.
  if (!member || membership?.status !== 'active') {
    return null
  }

  return {
    locale,
    householdId,
    telegramChatId,
    telegramThreadId,
    actorTelegramUserId,
    member,
    topicRole: topicBinding?.role ?? null
  }
}

import { Bot, type Context } from 'grammy'
import type { Logger } from '@household/observability'
import type { HouseholdConfigurationRepository } from '@household/ports'

import { resolveReplyLocale } from './bot-locale'
import { buildTelegramHomeMenuReplyMarkup, TELEGRAM_HOME_HELP_CALLBACK } from './home-menu'
import { getBotTranslations } from './i18n'
import { ackCallbackQuery, registerCallbackQueryGuards } from './telegram-callback-guards'
import { tryEditMessageText } from './telegram-message-edit'
import { formatTelegramHelpText, type TelegramHelpOptions } from './telegram-commands'

export interface TelegramBotFeatureCapabilities {
  homeMenuAvailable?: boolean
  miniAppAvailable?: boolean
  anonymousFeedbackAvailable?: boolean
  reminderCommandsAvailable?: boolean
  financeCommandsAvailable?: boolean
  setupCommandsAvailable?: boolean
}

async function shouldShowAdminCommands(options: {
  ctx: Context
  householdConfigurationRepository?: HouseholdConfigurationRepository
}): Promise<boolean> {
  const telegramUserId = options.ctx.from?.id?.toString()
  if (!telegramUserId) {
    return false
  }

  if (options.ctx.chat?.type === 'private') {
    if (!options.householdConfigurationRepository) {
      return false
    }

    const memberships =
      await options.householdConfigurationRepository.listHouseholdMembersByTelegramUserId(
        telegramUserId
      )

    return memberships.some((member) => member.isAdmin)
  }

  const chatId = options.ctx.chat?.id
  const userId = options.ctx.from?.id
  if (!chatId || !userId) {
    return false
  }

  try {
    const membership = await options.ctx.api.getChatMember(chatId, userId)
    return membership.status === 'administrator' || membership.status === 'creator'
  } catch {
    return false
  }
}

export function createTelegramBot(
  token: string,
  logger?: Logger,
  householdConfigurationRepository?: HouseholdConfigurationRepository,
  capabilities: TelegramBotFeatureCapabilities = {}
): Bot {
  const bot = new Bot(token)
  // Registered first so it wraps every callback handler added later.
  registerCallbackQueryGuards({ bot, ...(logger ? { logger } : {}) })
  const helpCapabilities = {
    homeMenuAvailable: capabilities.homeMenuAvailable ?? true,
    miniAppAvailable: capabilities.miniAppAvailable ?? false,
    anonymousFeedbackAvailable: capabilities.anonymousFeedbackAvailable ?? false,
    reminderCommandsAvailable:
      capabilities.reminderCommandsAvailable ?? capabilities.financeCommandsAvailable ?? true,
    financeCommandsAvailable: capabilities.financeCommandsAvailable ?? true,
    setupCommandsAvailable:
      capabilities.setupCommandsAvailable ?? capabilities.homeMenuAvailable ?? true
  } satisfies Pick<
    TelegramHelpOptions,
    | 'homeMenuAvailable'
    | 'miniAppAvailable'
    | 'anonymousFeedbackAvailable'
    | 'reminderCommandsAvailable'
    | 'financeCommandsAvailable'
    | 'setupCommandsAvailable'
  >

  bot.command('help', async (ctx) => {
    const locale = await resolveReplyLocale({
      ctx,
      repository: householdConfigurationRepository
    })
    const includeAdminCommands = await shouldShowAdminCommands({
      ctx,
      ...(householdConfigurationRepository
        ? {
            householdConfigurationRepository
          }
        : {})
    })
    await ctx.reply(
      formatTelegramHelpText(locale, {
        includePrivateCommands: ctx.chat?.type === 'private',
        includeGroupCommands: ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup',
        includeAdminCommands,
        ...helpCapabilities
      }),
      buildTelegramHomeMenuReplyMarkup(getBotTranslations(locale).home.menuButton)
    )
  })
  bot.callbackQuery(TELEGRAM_HOME_HELP_CALLBACK, async (ctx) => {
    await ackCallbackQuery(ctx, undefined, logger)
    const locale = await resolveReplyLocale({
      ctx,
      repository: householdConfigurationRepository
    })
    const includeAdminCommands = await shouldShowAdminCommands({
      ctx,
      ...(householdConfigurationRepository
        ? {
            householdConfigurationRepository
          }
        : {})
    })
    const text = formatTelegramHelpText(locale, {
      includePrivateCommands: ctx.chat?.type === 'private',
      includeGroupCommands: ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup',
      includeAdminCommands,
      ...helpCapabilities
    })
    const replyMarkup = buildTelegramHomeMenuReplyMarkup(getBotTranslations(locale).home.menuButton)
    if (!(await tryEditMessageText(ctx, text, replyMarkup))) {
      await ctx.reply(text, replyMarkup)
    }
  })
  bot.catch((error) => {
    logger?.error(
      {
        event: 'telegram.bot_error',
        updateId: error.ctx?.update.update_id,
        err: error.error
      },
      'Telegram bot error'
    )
  })

  return bot
}

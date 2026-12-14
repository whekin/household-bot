import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  HouseholdMemberRecord,
  ProcessedBotMessageRepository
} from '@household/ports'
import { nowInstant } from '@household/domain'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { escapeHtml } from './html'
import { getBotTranslations, type BotLocale } from './i18n'
import { buildMiniAppDirectLink } from './telegram-deep-links'

/**
 * Joining takes two people who are rarely looking at the same time, so each hears about
 * the other's step in private. Neither call throws: the step itself is already saved.
 */
export interface MembershipNotices {
  /** Someone asked to join: the admins can let them in. */
  requested(input: {
    householdId: string
    telegramUserId: string
    displayName: string
  }): Promise<void>
  /** An admin let them in. */
  approved(
    member: Pick<
      HouseholdMemberRecord,
      'householdId' | 'telegramUserId' | 'preferredLocale' | 'householdDefaultLocale'
    >
  ): Promise<void>
}

export function createMembershipNotices(options: {
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdMembers' | 'getHouseholdChatByHouseholdId'
  >
  processedBotMessageRepository: Pick<ProcessedBotMessageRepository, 'deliverOnce'>
  sendMessage: (input: {
    telegramUserId: string
    text: string
    replyMarkup?: InlineKeyboardMarkup
  }) => Promise<void>
  botUsername?: string
  logger?: Logger
}): MembershipNotices {
  const appButton = (locale: BotLocale): { replyMarkup?: InlineKeyboardMarkup } => {
    const url = buildMiniAppDirectLink(options.botUsername)
    return url
      ? {
          replyMarkup: {
            inline_keyboard: [[{ text: getBotTranslations(locale).setup.openMiniAppButton, url }]]
          }
        }
      : {}
  }
  // The bot may have no chat with them yet; they still see it in the group or the app.
  const missed = (event: string, error: unknown) =>
    options.logger?.warn(
      { event: `membership.${event}_failed`, error },
      'A membership notice was not delivered'
    )

  return {
    async requested({ householdId, telegramUserId, displayName }) {
      try {
        const admins = (
          await options.householdConfigurationRepository.listHouseholdMembers(householdId)
        ).filter((member) => member.isAdmin && member.status === 'active')
        // Opening the link again the same day is the same request.
        const day = nowInstant().toString().slice(0, 10)
        for (const admin of admins) {
          const locale = admin.preferredLocale ?? admin.householdDefaultLocale
          await options.processedBotMessageRepository
            .deliverOnce(
              {
                householdId,
                source: 'membership',
                sourceMessageKey: `requested:${telegramUserId}:${day}:${admin.id}`
              },
              () =>
                options.sendMessage({
                  telegramUserId: admin.telegramUserId,
                  text: getBotTranslations(locale).setup.joinRequestedNotice(
                    escapeHtml(displayName)
                  ),
                  ...appButton(locale)
                })
            )
            .catch((error: unknown) => missed('request_notice', error))
        }
      } catch (error) {
        missed('request_notice', error)
      }
    },

    async approved(member) {
      const locale = member.preferredLocale ?? member.householdDefaultLocale
      try {
        const household =
          await options.householdConfigurationRepository.getHouseholdChatByHouseholdId(
            member.householdId
          )
        if (!household) return
        await options.sendMessage({
          telegramUserId: member.telegramUserId,
          text: getBotTranslations(locale).setup.approvedWelcome(
            escapeHtml(household.householdName)
          ),
          ...appButton(locale)
        })
      } catch (error) {
        missed('approval_notice', error)
      }
    }
  }
}

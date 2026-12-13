import type { ReminderType } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'
import type { FinanceDashboard } from '@household/application'

import { paymentCardCopy } from './i18n/payment-cards'
import { getBotTranslations } from './i18n'
import type { BotLocale } from './i18n'
import {
  buildScheduledPaymentReminderContent,
  type PaymentReminderDispatchKind
} from './payment-reminder-content'
import { buildUtilitiesReminderReplyMarkup } from './reminder-topic-utilities'
import { buildMiniAppDirectLink } from './telegram-deep-links'

export interface ScheduledReminderMessageContent {
  text: string
  parseMode?: 'HTML'
  replyMarkup?: InlineKeyboardMarkup
}

export function buildScheduledReminderMessageContent(input: {
  locale: BotLocale
  reminderType: ReminderType
  period: string
  dashboard?: FinanceDashboard
  miniAppUrl?: string
  botUsername?: string
}): ScheduledReminderMessageContent {
  const kind = input.reminderType === 'utilities' ? 'utilities' : 'rent'
  if (input.dashboard?.purchaseReview?.kind === kind)
    return {
      text: paymentCardCopy[input.locale].reviewPending(input.period, kind),
      parseMode: 'HTML'
    }
  if (
    input.reminderType === 'utilities' &&
    (!input.dashboard?.utilityBillingPlan ||
      input.dashboard.utilityBillingPlan.categories.length === 0)
  ) {
    const t = getBotTranslations(input.locale).reminders
    return {
      text: t.utilities(input.period),
      replyMarkup: buildUtilitiesReminderReplyMarkup(input.locale, {
        ...(input.miniAppUrl
          ? {
              miniAppUrl: input.miniAppUrl
            }
          : {}),
        ...(input.botUsername
          ? {
              botUsername: input.botUsername
            }
          : {}),
        period: input.period
      })
    }
  }

  if (input.dashboard) {
    const dispatchKind: PaymentReminderDispatchKind =
      input.reminderType === 'utilities'
        ? 'utilities'
        : input.reminderType === 'rent-warning'
          ? 'rent_warning'
          : 'rent_due'
    return buildScheduledPaymentReminderContent({
      locale: input.locale,
      kind: input.reminderType === 'utilities' ? 'utilities' : 'rent',
      dispatchKind,
      period: input.period,
      dashboard: input.dashboard,
      viewMode: 'compact',
      ...(input.miniAppUrl ? { miniAppUrl: input.miniAppUrl } : {}),
      ...(input.botUsername ? { botUsername: input.botUsername } : {})
    })
  }

  const t = getBotTranslations(input.locale).reminders
  const dashboardUrl = buildMiniAppDirectLink(input.botUsername)
  const dashboardReplyMarkup = dashboardUrl
    ? ({
        inline_keyboard: [[{ text: t.openDashboardButton, url: dashboardUrl }]]
      } satisfies InlineKeyboardMarkup)
    : null

  switch (input.reminderType) {
    case 'utilities':
      return {
        text: t.utilities(input.period),
        replyMarkup: buildUtilitiesReminderReplyMarkup(input.locale, {
          ...(input.miniAppUrl
            ? {
                miniAppUrl: input.miniAppUrl
              }
            : {}),
          ...(input.botUsername
            ? {
                botUsername: input.botUsername
              }
            : {}),
          period: input.period
        })
      }
    case 'rent-warning':
      return {
        text: t.rentWarning(input.period),
        ...(dashboardReplyMarkup
          ? {
              replyMarkup: dashboardReplyMarkup
            }
          : {})
      }
    case 'rent-due':
      return {
        text: t.rentDue(input.period),
        ...(dashboardReplyMarkup
          ? {
              replyMarkup: dashboardReplyMarkup
            }
          : {})
      }
  }
}

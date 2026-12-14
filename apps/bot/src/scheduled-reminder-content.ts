import type { ReminderType } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'
import type { FinanceDashboard } from '@household/application'

import { getBotTranslations } from './i18n'
import type { BotLocale } from './i18n'
import {
  buildScheduledPaymentReminderContent,
  type PaymentReminderDispatchKind
} from './payment-reminder-content'
import { buildHeldBillNotice } from './purchase-review-content'
import { buildUtilitiesReminderReplyMarkup } from './reminder-topic-utilities'
import { buildMiniAppDirectLink } from './telegram-deep-links'

export interface ScheduledReminderMessageContent {
  text: string
  parseMode?: 'HTML'
  replyMarkup?: InlineKeyboardMarkup
}

/** The month's utility bills are still to be entered, so asking for them makes sense. */
export function noUtilityBillsEntered(dashboard: FinanceDashboard, period: string): boolean {
  return (
    dashboard.paymentPeriods?.find((row) => row.period === period)?.utilityTotal.amountMinor === 0n
  )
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
  const held = input.dashboard?.purchaseReview?.kind === kind
  const billsMissing =
    kind === 'utilities' && input.dashboard && noUtilityBillsEntered(input.dashboard, input.period)
  if (held && !billsMissing)
    return {
      ...buildHeldBillNotice({
        locale: input.locale,
        period: input.period,
        kind,
        botUsername: input.botUsername
      }),
      parseMode: 'HTML'
    }
  if (
    input.reminderType === 'utilities' &&
    (held ||
      !input.dashboard?.utilityBillingPlan ||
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

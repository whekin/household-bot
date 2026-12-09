import type { SupportedLocale } from '@household/domain'

export const REMINDER_TYPES = ['utilities', 'rent-warning', 'rent-due'] as const

export type ReminderType = (typeof REMINDER_TYPES)[number]

/** A household with a group chat, and the settings its scheduled work needs. */
export interface HouseholdTarget {
  householdId: string
  householdName: string
  telegramChatId: string
  locale: SupportedLocale
  timezone: string
  rentDueDay: number
  rentWarningDay: number
  utilitiesDueDay: number
  utilitiesReminderDay: number
}

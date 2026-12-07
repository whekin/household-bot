import type { Instant, SupportedLocale } from '@household/domain'

export type TelegramPaymentCardKind = 'rent' | 'utilities'
// 'bill-photo' is the /bill card sent as a picture with a caption; the rest are text.
export type TelegramPaymentCardSurface = 'bill' | 'bill-photo' | 'reminder' | 'instruction'

export interface TelegramPaymentCardRecord {
  householdId: string
  kind: TelegramPaymentCardKind
  period: string
  surface: TelegramPaymentCardSurface
  locale: SupportedLocale
  telegramChatId: string
  telegramThreadId: string | null
  telegramMessageId: string
  createdAt: Instant
  updatedAt: Instant
}

export interface TelegramPaymentCardRepository {
  findPaymentCard(input: {
    telegramChatId: string
    telegramMessageId: string
  }): Promise<TelegramPaymentCardRecord | null>
  upsertPaymentCard(
    input: Omit<TelegramPaymentCardRecord, 'createdAt' | 'updatedAt'> & {
      updatedAt: Instant
    }
  ): Promise<void>
  listPaymentCards(input: {
    householdId: string
    kind: TelegramPaymentCardKind
    period: string
  }): Promise<readonly TelegramPaymentCardRecord[]>
  deletePaymentCard(input: { telegramChatId: string; telegramMessageId: string }): Promise<void>
}

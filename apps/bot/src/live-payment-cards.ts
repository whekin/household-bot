import type { FinanceCommandService, FinanceDashboard } from '@household/application'
import { nowInstant } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  TelegramPaymentCardKind,
  TelegramPaymentCardRecord,
  TelegramPaymentCardRepository,
  TelegramPaymentCardSurface
} from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { buildBillPhotoContent } from './bill-photo'
import { billViewRow } from './bill-view-row'
import {
  buildFrozenPlanCaption,
  buildFrozenPlanText,
  frozenPlanFromDashboard,
  messageLink,
  renderFrozenPlanImage,
  type FrozenPlan
} from './frozen-plan-card'
import { buildPaymentInstructionContent } from './payment-instruction-content'
import { buildScheduledPaymentReminderContent } from './payment-reminder-content'

// The cards that show the month's utilities plan. A payment instruction is not one.
const PLAN_SURFACES: ReadonlySet<TelegramPaymentCardSurface> = new Set([
  'bill',
  'bill-photo',
  'reminder',
  'reminder-photo'
])

// Message ids only grow within a chat. Two cards registered at once must not freeze
// each other, and an old card registered again must not freeze a newer one.
function sentBefore(messageId: string, otherId: string): boolean {
  if (/^\d+$/.test(messageId) && /^\d+$/.test(otherId)) return BigInt(messageId) < BigInt(otherId)
  return messageId !== otherId
}

export const isPlanCard = (card: { surface: TelegramPaymentCardSurface }) =>
  PLAN_SURFACES.has(card.surface)

export interface LivePaymentCardService {
  /**
   * Starts redrawing a card that was just sent. A utilities plan card replaces the
   * earlier ones for the month in the same chat and topic: they freeze (see `freeze`).
   */
  register(input: {
    householdId: string
    kind: TelegramPaymentCardKind
    period: string
    surface: TelegramPaymentCardSurface
    locale: 'en' | 'ru'
    telegramChatId: string
    telegramThreadId: string | null
    telegramMessageId: string
    /** The dashboard the card was drawn from, so freezing the earlier ones skips a rebuild. */
    dashboard?: FinanceDashboard | null
  }): Promise<void>
  /**
   * Shrinks the cards to the amounts of the given plan, with no buttons and a link to
   * the card that replaced them, and stops redrawing them.
   */
  freeze(input: {
    cards: readonly TelegramPaymentCardRecord[]
    plan: FrozenPlan
    replacement: { chatId: string; threadId: string | null; messageId: string } | null
  }): Promise<void>
  refresh(input: {
    householdId: string
    kind: TelegramPaymentCardKind
    period: string
    // Callers that just mutated the period already hold a fresh dashboard. Reusing it
    // saves a full rebuild — the single most expensive read in the bot.
    dashboard?: FinanceDashboard
  }): Promise<readonly string[]>
}

export function createLivePaymentCardService(options: {
  repository: TelegramPaymentCardRepository
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  editMessage: (input: {
    chatId: string
    messageId: string
    text: string
    parseMode: 'HTML'
    replyMarkup?: InlineKeyboardMarkup
  }) => Promise<void>
  /** Swaps the picture and caption of a photo card (/bill or the scheduled reminder). */
  editPhoto?: (input: {
    chatId: string
    messageId: string
    photo: Uint8Array
    caption: string
    parseMode: 'HTML'
    replyMarkup?: InlineKeyboardMarkup
  }) => Promise<void>
  /** Redraws the daily overdue digest; it never throws. */
  redrawOverdueDigest?: (householdId: string) => Promise<unknown>
  botUsername?: string
  miniAppUrl?: string
  logger?: Logger
}): LivePaymentCardService {
  async function freeze(input: Parameters<LivePaymentCardService['freeze']>[0]) {
    // Cards in the same language share one picture.
    const pictures = new Map<'en' | 'ru', Promise<Uint8Array>>()
    const pictureFor = (locale: 'en' | 'ru') => {
      let picture = pictures.get(locale)
      if (!picture) {
        picture = renderFrozenPlanImage({ locale, plan: input.plan })
        pictures.set(locale, picture)
      }
      return picture
    }
    // One at a time: a burst of edits to one chat runs into Telegram's rate limit.
    for (const card of input.cards) {
      const replacement = input.replacement
      const link =
        replacement && replacement.chatId === card.telegramChatId ? messageLink(replacement) : null
      try {
        if (card.surface === 'bill-photo' || card.surface === 'reminder-photo') {
          if (!options.editPhoto) throw new Error('Photo cards cannot be edited here')
          const caption = buildFrozenPlanCaption({ locale: card.locale, link })
          await options.editPhoto({
            chatId: card.telegramChatId,
            messageId: card.telegramMessageId,
            photo: await pictureFor(card.locale),
            caption: caption.caption,
            parseMode: caption.parseMode,
            replyMarkup: caption.replyMarkup
          })
        } else {
          const content = buildFrozenPlanText({ locale: card.locale, plan: input.plan, link })
          await options.editMessage({
            chatId: card.telegramChatId,
            messageId: card.telegramMessageId,
            text: content.text,
            parseMode: content.parseMode,
            replyMarkup: content.replyMarkup
          })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // Anything else may pass (a rate limit, the network): the card stays live and
        // the next card to replace it tries again.
        if (
          !/message is not modified|message to edit not found|message can't be edited/i.test(
            message
          )
        ) {
          options.logger?.warn(
            {
              event: 'payment_card.freeze_failed',
              householdId: card.householdId,
              period: card.period,
              telegramChatId: card.telegramChatId,
              telegramMessageId: card.telegramMessageId,
              error
            },
            'Could not shrink a replaced payment card'
          )
          continue
        }
      }
      await options.repository.deletePaymentCard({
        telegramChatId: card.telegramChatId,
        telegramMessageId: card.telegramMessageId
      })
    }
  }

  async function refreshCards(
    input: Parameters<LivePaymentCardService['refresh']>[0]
  ): Promise<readonly string[]> {
    const [dashboard, cards] = await Promise.all([
      input.dashboard ??
        options.financeServiceForHousehold(input.householdId).generateDashboard(input.period),
      options.repository.listPaymentCards({
        householdId: input.householdId,
        kind: input.kind,
        period: input.period
      })
    ])
    if (!dashboard) {
      return []
    }

    // Message ids of the cards that now show this dashboard.
    const current: string[] = []
    // Drawing the picture is the slow part; cards in the same language share one.
    const photos = new Map<string, ReturnType<typeof buildBillPhotoContent>>()
    const photoFor = (locale: 'en' | 'ru') => {
      let photo = photos.get(locale)
      if (!photo) {
        photo = buildBillPhotoContent({
          locale,
          period: input.period,
          dashboard,
          ...(options.botUsername ? { botUsername: options.botUsername } : {}),
          ...(options.miniAppUrl ? { miniAppUrl: options.miniAppUrl } : {})
        })
        photos.set(locale, photo)
      }
      return photo
    }
    // Text /bill cards carry the switch row under the content. Only the household view is
    // registered as a live card, so the row is always its [mine, details] variant. The
    // picture card has none: it already is the detailed view.
    const withBillViewRow = (
      card: (typeof cards)[number],
      replyMarkup: InlineKeyboardMarkup | undefined
    ): InlineKeyboardMarkup | undefined =>
      card.surface === 'bill'
        ? {
            inline_keyboard: [
              ...(replyMarkup?.inline_keyboard ?? []),
              billViewRow(card.locale, 'household')
            ]
          }
        : replyMarkup
    await Promise.all(
      cards.map(async (card) => {
        try {
          if (card.surface === 'bill-photo' || card.surface === 'reminder-photo') {
            const photo = await photoFor(card.locale)
            if (!photo || !options.editPhoto) {
              options.logger?.warn(
                {
                  event: 'payment_card.photo_unavailable',
                  householdId: card.householdId,
                  period: card.period,
                  telegramMessageId: card.telegramMessageId
                },
                'Could not redraw a photo payment card'
              )
              return
            }
            const replyMarkup = withBillViewRow(card, photo.replyMarkup)
            await options.editPhoto({
              chatId: card.telegramChatId,
              messageId: card.telegramMessageId,
              photo: photo.photo,
              caption: photo.caption,
              parseMode: photo.parseMode,
              ...(replyMarkup ? { replyMarkup } : {})
            })
          } else {
            const buildContent =
              card.surface === 'instruction'
                ? buildPaymentInstructionContent
                : buildScheduledPaymentReminderContent
            const content = buildContent({
              locale: card.locale,
              kind: card.kind,
              dispatchKind: card.kind === 'utilities' ? 'utilities' : 'rent_due',
              period: card.period,
              dashboard,
              viewMode: 'compact',
              ...(options.botUsername ? { botUsername: options.botUsername } : {}),
              ...(options.miniAppUrl ? { miniAppUrl: options.miniAppUrl } : {})
            })
            const replyMarkup = withBillViewRow(card, content.replyMarkup)
            await options.editMessage({
              chatId: card.telegramChatId,
              messageId: card.telegramMessageId,
              text: content.text,
              parseMode: content.parseMode,
              ...(replyMarkup ? { replyMarkup } : {})
            })
          }
          current.push(card.telegramMessageId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (/message is not modified/i.test(message)) {
            current.push(card.telegramMessageId)
            return
          }
          if (/message to edit not found|message can't be edited/i.test(message)) {
            await options.repository.deletePaymentCard({
              telegramChatId: card.telegramChatId,
              telegramMessageId: card.telegramMessageId
            })
            return
          }
          options.logger?.warn(
            {
              event: 'payment_card.refresh_failed',
              householdId: card.householdId,
              kind: card.kind,
              period: card.period,
              telegramChatId: card.telegramChatId,
              telegramMessageId: card.telegramMessageId,
              error
            },
            'Failed to refresh live payment card'
          )
        }
      })
    )
    return current
  }
  return {
    async register({ dashboard, ...input }) {
      await options.repository.upsertPaymentCard({
        ...input,
        updatedAt: nowInstant()
      })
      if (input.kind !== 'utilities' || !PLAN_SURFACES.has(input.surface)) return

      try {
        const replaced = (
          await options.repository.listPaymentCards({
            householdId: input.householdId,
            kind: input.kind,
            period: input.period
          })
        ).filter(
          (card) =>
            PLAN_SURFACES.has(card.surface) &&
            card.telegramChatId === input.telegramChatId &&
            card.telegramThreadId === input.telegramThreadId &&
            sentBefore(card.telegramMessageId, input.telegramMessageId)
        )
        if (replaced.length === 0) return
        // The earlier cards were redrawn live, so they show what the new one shows.
        const shown =
          dashboard ??
          (await options
            .financeServiceForHousehold(input.householdId)
            .generateDashboard(input.period))
        const plan = shown ? frozenPlanFromDashboard(shown) : null
        if (!plan) return
        await freeze({
          cards: replaced,
          plan,
          replacement: {
            chatId: input.telegramChatId,
            threadId: input.telegramThreadId,
            messageId: input.telegramMessageId
          }
        })
      } catch (error) {
        options.logger?.warn(
          {
            event: 'payment_card.supersede_failed',
            householdId: input.householdId,
            period: input.period,
            error
          },
          'Could not shrink the cards a new one replaced'
        )
      }
    },

    freeze,

    async refresh(input) {
      // A payment changes the overdue digest too, whatever bill and month it was for.
      // Not awaited: redrawing it means another dashboard, a picture and an upload, and
      // the payment's own request should not wait for that. It never throws.
      void options.redrawOverdueDigest?.(input.householdId)
      return refreshCards(input)
    }
  }
}

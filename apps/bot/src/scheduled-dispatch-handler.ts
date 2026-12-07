import type {
  FinanceCommandService,
  HouseholdAuditNotificationService,
  ScheduledDispatchService
} from '@household/application'
import { BillingPeriod, nowInstant } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  AdHocNotificationRepository,
  HouseholdConfigurationRepository,
  HouseholdMemberRecord,
  ReminderType
} from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { buildTopicNotificationText } from './ad-hoc-notifications'
import { buildBillPhotoContent, type BillPhotoContent } from './bill-photo'
import type { LivePaymentCardService } from './live-payment-cards'
import type { PaymentInstructionPublisher } from './payment-instruction-publisher'
import { buildScheduledReminderMessageContent } from './scheduled-reminder-content'

function json(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8'
    }
  })
}

function builtInReminderType(kind: 'utilities' | 'rent_warning' | 'rent_due'): ReminderType {
  switch (kind) {
    case 'utilities':
      return 'utilities'
    case 'rent_warning':
      return 'rent-warning'
    case 'rent_due':
      return 'rent-due'
  }
}

interface DeliveredReminder {
  chatId: string
  threadId: string | null
  messageId: string
}

function parsePositiveInteger(
  value: string | null,
  fallback: number,
  { min, max }: { min: number; max: number }
): number {
  if (!value) {
    return fallback
  }

  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    return fallback
  }

  return Math.min(Math.max(parsed, min), max)
}

export function createScheduledDispatchHandler(options: {
  scheduledDispatchService: ScheduledDispatchService
  adHocNotificationRepository: Pick<
    AdHocNotificationRepository,
    'getNotificationById' | 'markNotificationSent'
  >
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    | 'getHouseholdChatByHouseholdId'
    | 'getHouseholdTopicBinding'
    | 'getHouseholdBillingSettings'
    | 'listHouseholdMembers'
  >
  sendTopicMessage: (input: {
    householdId: string
    chatId: string
    threadId: string | null
    text: string
    parseMode?: 'HTML'
    replyMarkup?: InlineKeyboardMarkup
  }) => Promise<{ telegramMessageId: string } | void>
  /** Sends the utilities reminder as a picture; without it the reminder is text. */
  sendTopicPhoto?: (input: {
    householdId: string
    chatId: string
    threadId: string | null
    photo: Uint8Array
    caption: string
    parseMode: 'HTML'
    replyMarkup?: InlineKeyboardMarkup
  }) => Promise<{ telegramMessageId: string }>
  sendDirectMessage: (input: { telegramUserId: string; text: string }) => Promise<void>
  financeServiceForHousehold?: (householdId: string) => FinanceCommandService
  paymentInstructionPublisher?: PaymentInstructionPublisher
  auditNotificationService?: HouseholdAuditNotificationService
  livePaymentCardService?: LivePaymentCardService
  miniAppUrl?: string
  botUsername?: string
  logger?: Logger
}): {
  handle: (request: Request, dispatchId: string) => Promise<Response>
  handleDueDispatches: (request: Request) => Promise<Response>
} {
  async function sendAdHocNotification(dispatchId: string) {
    const dispatch = await options.scheduledDispatchService.getDispatchById(dispatchId)
    if (
      !dispatch ||
      dispatch.kind !== 'ad_hoc_notification' ||
      !dispatch.adHocNotificationId ||
      dispatch.status !== 'scheduled'
    ) {
      return { outcome: 'noop' as const }
    }

    const currentNow = nowInstant()
    if (dispatch.dueAt.epochMilliseconds > currentNow.epochMilliseconds) {
      return { outcome: 'not_due' as const }
    }

    const claimed = await options.scheduledDispatchService.claimDispatch(dispatch.id)
    if (!claimed) {
      return { outcome: 'duplicate' as const }
    }

    try {
      const notification = await options.adHocNotificationRepository.getNotificationById(
        dispatch.adHocNotificationId
      )
      if (!notification || notification.status !== 'scheduled') {
        await options.scheduledDispatchService.markDispatchSent(dispatch.id, currentNow)
        return { outcome: 'noop' as const }
      }

      if (notification.scheduledFor.epochMilliseconds !== dispatch.dueAt.epochMilliseconds) {
        await options.scheduledDispatchService.releaseDispatch(dispatch.id)
        return { outcome: 'stale' as const }
      }

      if (notification.deliveryMode === 'topic') {
        // A thread id only means something inside its own chat, so the source
        // chat and thread are taken together or not at all.
        const [householdChat, threadId] = notification.sourceTelegramChatId
          ? [notification.sourceTelegramChatId, notification.sourceTelegramThreadId]
          : [
              (
                await options.householdConfigurationRepository.getHouseholdChatByHouseholdId(
                  notification.householdId
                )
              )?.telegramChatId,
              (
                await options.householdConfigurationRepository.getHouseholdTopicBinding(
                  notification.householdId,
                  'reminders'
                )
              )?.telegramThreadId ?? null
            ]

        if (!householdChat) {
          throw new Error(`Household chat not configured for ${notification.householdId}`)
        }

        // A reminder nobody is tagged in is easy to miss, so the assignee — or
        // the member who asked for it — is always mentioned.
        const members = await options.householdConfigurationRepository.listHouseholdMembers(
          notification.householdId
        )
        const mentionMemberId = notification.assigneeMemberId ?? notification.creatorMemberId
        const mentionMember = members.find((member) => member.id === mentionMemberId)
        const content = buildTopicNotificationText({
          notificationText: notification.notificationText,
          mention: mentionMember
            ? {
                telegramUserId: mentionMember.telegramUserId,
                displayName: mentionMember.displayName
              }
            : null
        })
        const sent = await options.sendTopicMessage({
          householdId: notification.householdId,
          chatId: householdChat,
          threadId,
          text: content.text,
          parseMode: content.parseMode
        })

        options.logger?.info(
          {
            event: 'scheduler.ad_hoc_notification.delivered',
            notificationId: notification.id,
            chatId: householdChat,
            threadId,
            usedSourceChat: notification.sourceTelegramChatId !== null,
            telegramMessageId: sent?.telegramMessageId ?? null
          },
          'Ad hoc notification delivered'
        )
      } else {
        const members = await options.householdConfigurationRepository.listHouseholdMembers(
          notification.householdId
        )
        const dmRecipients = notification.dmRecipientMemberIds
          .map((memberId) => members.find((member) => member.id === memberId))
          .filter((member): member is HouseholdMemberRecord => Boolean(member))

        for (const recipient of dmRecipients) {
          await options.sendDirectMessage({
            telegramUserId: recipient.telegramUserId,
            text: notification.notificationText
          })
        }
      }

      await options.adHocNotificationRepository.markNotificationSent(notification.id, currentNow)
      await options.scheduledDispatchService.markDispatchSent(dispatch.id, currentNow)
      return { outcome: 'sent' as const }
    } catch (error) {
      await options.scheduledDispatchService.releaseDispatch(dispatch.id)
      throw error
    }
  }

  async function sendBuiltInReminder(dispatchId: string) {
    const dispatch = await options.scheduledDispatchService.getDispatchById(dispatchId)
    if (
      !dispatch ||
      dispatch.status !== 'scheduled' ||
      (dispatch.kind !== 'utilities' &&
        dispatch.kind !== 'rent_warning' &&
        dispatch.kind !== 'rent_due')
    ) {
      return { outcome: 'noop' as const }
    }

    const currentNow = nowInstant()
    if (dispatch.dueAt.epochMilliseconds > currentNow.epochMilliseconds) {
      return { outcome: 'not_due' as const }
    }

    const claimed = await options.scheduledDispatchService.claimDispatch(dispatch.id)
    if (!claimed) {
      return { outcome: 'duplicate' as const }
    }

    try {
      const [chat, reminderTopic] = await Promise.all([
        options.householdConfigurationRepository.getHouseholdChatByHouseholdId(
          dispatch.householdId
        ),
        options.householdConfigurationRepository.getHouseholdTopicBinding(
          dispatch.householdId,
          'reminders'
        )
      ])

      if (!chat) {
        await options.scheduledDispatchService.markDispatchSent(dispatch.id, currentNow)
        return { outcome: 'noop' as const }
      }

      const period =
        dispatch.period ??
        BillingPeriod.fromInstant(
          dispatch.dueAt.toZonedDateTimeISO(dispatch.timezone).toInstant()
        ).toString()
      // A reminder must go out even when the dashboard is broken (an FX outage once
      // made every rent dashboard throw); it then falls back to minimal content.
      const dashboard = options.financeServiceForHousehold
        ? await options
            .financeServiceForHousehold(dispatch.householdId)
            .generateDashboard(period)
            .catch((error: unknown) => {
              options.logger?.error(
                {
                  event: 'scheduled_dispatch.dashboard_failed',
                  householdId: dispatch.householdId,
                  dispatchId: dispatch.id,
                  kind: dispatch.kind,
                  period,
                  error
                },
                'Dashboard failed while building a scheduled reminder'
              )
              return null
            })
        : null

      if (options.paymentInstructionPublisher) {
        if (
          dispatch.kind === 'rent_due' ||
          (dispatch.kind === 'utilities' &&
            dashboard?.utilityBillingPlan &&
            dashboard.utilityBillingPlan.categories.length > 0)
        ) {
          await options.paymentInstructionPublisher
            .sendPaymentInstruction({
              householdId: dispatch.householdId,
              kind: dispatch.kind === 'utilities' ? 'utilities' : 'rent',
              period
            })
            .catch((error) => {
              options.logger?.warn(
                {
                  event: 'scheduled_dispatch.payment_instruction_failed',
                  householdId: dispatch.householdId,
                  dispatchId: dispatch.id,
                  kind: dispatch.kind,
                  period,
                  error
                },
                'Failed to send payment instruction for scheduled dispatch'
              )
            })
        }
      }

      if (!dashboard && options.financeServiceForHousehold) {
        options.logger?.warn(
          {
            event: 'reminder.rich_content_fallback',
            householdId: dispatch.householdId,
            dispatchId: dispatch.id,
            kind: dispatch.kind,
            period
          },
          'Falling back to minimal scheduled reminder content because dashboard is unavailable.'
        )
      }

      // With a utilities plan the reminder is the /bill statement picture. Without one,
      // usual on the reminder day before any bill is entered, it stays the text prompt.
      const photo =
        dispatch.kind === 'utilities' &&
        options.sendTopicPhoto &&
        dashboard?.utilityBillingPlan &&
        dashboard.utilityBillingPlan.categories.length > 0
          ? await buildBillPhotoContent({
              locale: chat.defaultLocale,
              period,
              dashboard,
              ...(options.miniAppUrl ? { miniAppUrl: options.miniAppUrl } : {}),
              ...(options.botUsername ? { botUsername: options.botUsername } : {})
            }).catch((error: unknown) => {
              options.logger?.warn(
                {
                  event: 'scheduled_dispatch.photo_failed',
                  householdId: dispatch.householdId,
                  dispatchId: dispatch.id,
                  period,
                  error
                },
                'Could not draw the utilities reminder picture; sending text'
              )
              return null
            })
          : null

      const reminderType = builtInReminderType(dispatch.kind)
      const deliverText = async (): Promise<DeliveredReminder | undefined> => {
        const content = buildScheduledReminderMessageContent({
          locale: chat.defaultLocale,
          reminderType,
          period,
          ...(dashboard ? { dashboard } : {}),
          ...(options.miniAppUrl
            ? {
                miniAppUrl: options.miniAppUrl
              }
            : {}),
          ...(options.botUsername
            ? {
                botUsername: options.botUsername
              }
            : {})
        })

        let deliveredMessage: DeliveredReminder | undefined
        if (options.auditNotificationService) {
          const event = await options.auditNotificationService.recordEvent({
            householdId: dispatch.householdId,
            actorMemberId: null,
            actorDisplayName: 'System',
            eventType: `period.${dispatch.kind}`,
            category: 'period_events',
            summaryText: content.text,
            metadata: {
              dispatchId: dispatch.id,
              kind: dispatch.kind,
              period
            },
            ...(content.parseMode ? { parseMode: content.parseMode } : {}),
            ...(content.parseMode
              ? {
                  preserveSummaryText: true as const
                }
              : {}),
            deliveryTopicRole: 'reminders',
            ...(content.replyMarkup
              ? {
                  replyMarkup: content.replyMarkup
                }
              : {})
          })
          if (event?.deliveredTelegramChatId && event.deliveredTelegramMessageId) {
            deliveredMessage = {
              chatId: event.deliveredTelegramChatId,
              threadId: event.deliveredTelegramThreadId,
              messageId: event.deliveredTelegramMessageId
            }
          }
        }
        // The audit feed swallows send errors and skips disabled categories, and a
        // reminder it did not deliver must not be marked sent. Sending directly
        // throws on failure, which releases the dispatch for the next tick.
        if (!deliveredMessage) {
          if (options.auditNotificationService) {
            options.logger?.warn(
              {
                event: 'scheduled_dispatch.audit_delivery_missing',
                householdId: dispatch.householdId,
                dispatchId: dispatch.id,
                kind: dispatch.kind
              },
              'Audit feed did not deliver the reminder; sending it directly'
            )
          }
          const sent = await options.sendTopicMessage({
            householdId: dispatch.householdId,
            chatId: chat.telegramChatId,
            threadId: reminderTopic?.telegramThreadId ?? null,
            text: content.text,
            ...(content.parseMode ? { parseMode: content.parseMode } : {}),
            ...(content.replyMarkup
              ? {
                  replyMarkup: content.replyMarkup
                }
              : {})
          })
          if (sent?.telegramMessageId) {
            deliveredMessage = {
              chatId: chat.telegramChatId,
              threadId: reminderTopic?.telegramThreadId ?? null,
              messageId: sent.telegramMessageId
            }
          }
        }
        return deliveredMessage
      }

      // The picture goes straight to the reminders topic: the audit feed only sends text.
      // A failed send throws, and the caller falls back to the text reminder.
      const deliverPhoto = async (
        content: BillPhotoContent,
        sendTopicPhoto: NonNullable<typeof options.sendTopicPhoto>
      ): Promise<DeliveredReminder> => {
        const threadId = reminderTopic?.telegramThreadId ?? null
        const sent = await sendTopicPhoto({
          householdId: dispatch.householdId,
          chatId: chat.telegramChatId,
          threadId,
          photo: content.photo,
          caption: content.caption,
          parseMode: content.parseMode,
          ...(content.replyMarkup ? { replyMarkup: content.replyMarkup } : {})
        })
        return { chatId: chat.telegramChatId, threadId, messageId: sent.telegramMessageId }
      }

      // A picture Telegram refuses must not hold the reminder back: send the text.
      let deliveredAsPhoto = false
      let deliveredMessage: DeliveredReminder | undefined
      if (photo && options.sendTopicPhoto) {
        try {
          deliveredMessage = await deliverPhoto(photo, options.sendTopicPhoto)
          deliveredAsPhoto = true
        } catch (error) {
          options.logger?.warn(
            { event: 'scheduler.reminder_photo_failed', dispatchId, error },
            'Could not send the reminder picture; sending text instead'
          )
        }
      }
      if (!deliveredAsPhoto) {
        deliveredMessage = await deliverText()
      }

      // The reminder is out: from here a failure must not release the dispatch, or the
      // next tick would send it again.
      if (dashboard && deliveredMessage && options.livePaymentCardService) {
        try {
          await options.livePaymentCardService.register({
            householdId: dispatch.householdId,
            kind: dispatch.kind === 'utilities' ? 'utilities' : 'rent',
            period,
            // Refresh redraws a photo card as a picture; a text edit would fail on it.
            surface: deliveredAsPhoto ? 'reminder-photo' : 'reminder',
            locale: chat.defaultLocale,
            telegramChatId: deliveredMessage.chatId,
            telegramThreadId: deliveredMessage.threadId,
            telegramMessageId: deliveredMessage.messageId,
            dashboard
          })
        } catch (error) {
          options.logger?.error(
            { event: 'scheduler.reminder_card_register_failed', dispatchId, error },
            'Reminder sent, but its live card was not registered'
          )
        }
      }

      await options.scheduledDispatchService.markDispatchSent(dispatch.id, currentNow)
      await options.scheduledDispatchService.reconcileHouseholdBuiltInDispatches(
        dispatch.householdId,
        currentNow.add({ seconds: 1 })
      )
      return {
        outcome: 'sent' as const
      }
    } catch (error) {
      await options.scheduledDispatchService.releaseDispatch(dispatch.id)
      throw error
    }
  }

  async function handleDispatch(dispatchId: string) {
    const dispatch = await options.scheduledDispatchService.getDispatchById(dispatchId)
    if (!dispatch) {
      return {
        dispatchId,
        outcome: 'noop' as const,
        householdId: null,
        kind: null
      }
    }

    const result =
      dispatch.kind === 'ad_hoc_notification'
        ? await sendAdHocNotification(dispatchId)
        : await sendBuiltInReminder(dispatchId)

    options.logger?.info(
      {
        event: 'scheduler.scheduled_dispatch.handle',
        dispatchId,
        householdId: dispatch.householdId,
        kind: dispatch.kind,
        outcome: result.outcome
      },
      'Scheduled dispatch handled'
    )

    return {
      dispatchId,
      outcome: result.outcome,
      householdId: dispatch.householdId,
      kind: dispatch.kind
    }
  }

  return {
    handle: async (_request, dispatchId) => {
      try {
        const result = await handleDispatch(dispatchId)

        return json({
          ok: true,
          dispatchId,
          outcome: result.outcome
        })
      } catch (error) {
        options.logger?.error(
          {
            event: 'scheduler.scheduled_dispatch.failed',
            dispatchId,
            error: error instanceof Error ? error.message : String(error)
          },
          'Scheduled dispatch failed'
        )
        return json(
          {
            ok: false,
            dispatchId,
            error: error instanceof Error ? error.message : 'Unknown error'
          },
          500
        )
      }
    },

    handleDueDispatches: async (request) => {
      const url = new URL(request.url)
      const limit = parsePositiveInteger(url.searchParams.get('limit'), 25, {
        min: 1,
        max: 100
      })

      try {
        const dueDispatches = await options.scheduledDispatchService.listDueDispatches({ limit })
        const results: Array<{
          dispatchId: string
          outcome: string
          householdId: string | null
          kind: string | null
        }> = []

        for (const dispatch of dueDispatches) {
          try {
            results.push(await handleDispatch(dispatch.id))
          } catch (error) {
            options.logger?.error(
              {
                event: 'scheduler.scheduled_dispatch.bulk_failed',
                dispatchId: dispatch.id,
                error: error instanceof Error ? error.message : String(error)
              },
              'Scheduled dispatch failed during bulk run'
            )
            results.push({
              dispatchId: dispatch.id,
              outcome: 'error',
              householdId: dispatch.householdId,
              kind: dispatch.kind
            })
          }
        }

        return json({
          ok: true,
          scanned: dueDispatches.length,
          results
        })
      } catch (error) {
        options.logger?.error(
          {
            event: 'scheduler.scheduled_dispatch.bulk_scan_failed',
            error: error instanceof Error ? error.message : String(error)
          },
          'Scheduled dispatch bulk scan failed'
        )

        return json(
          {
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error'
          },
          500
        )
      }
    }
  }
}

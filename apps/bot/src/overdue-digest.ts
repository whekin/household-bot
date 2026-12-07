import type { FinanceCommandService } from '@household/application'
import { Temporal } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  OverduePaymentDigestRepository
} from '@household/ports'
import { GrammyError } from 'grammy'
import type { InlineKeyboardMarkup } from 'grammy/types'

import type { BotLocale } from './i18n'
import {
  buildOverdueDigest,
  buildOverdueDigestMessage,
  type OverdueDigestImageView
} from './overdue-digest-content'

// Sent once a day, in daytime: after the 09:00 built-in reminders, and never late at night.
const SEND_FROM_HOUR = 10
const SEND_UNTIL_HOUR = 21
const RETRY_AFTER_SEND_FAILURE_MS = 5 * 60_000
const RETRY_AFTER_DASHBOARD_FAILURE_MS = 15 * 60_000

// Telegram answered and said no, so nothing was posted. Any other failure (a timeout,
// a dropped connection) may have posted it anyway.
function rejectedByTelegram(error: unknown): boolean {
  return error instanceof GrammyError
}

export interface OverdueDigestTransport {
  sendPhoto(input: {
    chatId: string
    threadId: string
    photo: Uint8Array
    caption: string
    replyMarkup: InlineKeyboardMarkup
  }): Promise<{ telegramMessageId: string }>
  sendMessage(input: {
    chatId: string
    threadId: string
    text: string
    replyMarkup: InlineKeyboardMarkup
  }): Promise<{ telegramMessageId: string }>
  deleteMessage(input: { chatId: string; messageId: string }): Promise<void>
}

/**
 * Once a due date has passed and someone still owes for that month, post one message
 * a day in the payments topic: who owes what, a picture of it, and a paid button per
 * part. Earlier digests are deleted once today's is out, or once nothing is overdue,
 * so the topic holds at most one. Sent at most once a day: a missed day beats a double post.
 */
export function createOverdueDigestService(options: {
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'listReminderTargets' | 'getHouseholdTopicBinding'
  >
  financeServiceForHousehold: (
    householdId: string
  ) => Pick<FinanceCommandService, 'generateDashboard'>
  repository: OverduePaymentDigestRepository
  transport: OverdueDigestTransport
  renderImage: (view: OverdueDigestImageView) => Promise<Uint8Array>
  now?: () => Temporal.Instant
  logger?: Logger
}): { tick(): Promise<void> } {
  const now = options.now ?? (() => Temporal.Now.instant())
  // Per process: the day each household is finished for, and when to try again after a failure.
  const doneFor = new Map<string, string>()
  const retryAt = new Map<string, number>()
  let running: Promise<void> | null = null

  function inSendWindow(at: Temporal.Instant, timezone: string, localDate: string) {
    const local = at.toZonedDateTimeISO(timezone)
    return (
      local.hour >= SEND_FROM_HOUR &&
      local.hour < SEND_UNTIL_HOUR &&
      local.toPlainDate().toString() === localDate
    )
  }

  async function clearEarlierDigests(context: { householdId: string; localDate: string }) {
    const earlier = await options.repository.listDigestsToClear({
      householdId: context.householdId,
      beforeLocalDate: context.localDate
    })
    for (const digest of earlier) {
      if (digest.telegramChatId && digest.telegramMessageId) {
        try {
          await options.transport.deleteMessage({
            chatId: digest.telegramChatId,
            messageId: digest.telegramMessageId
          })
        } catch (error) {
          options.logger?.warn(
            { event: 'overdue_digest.delete_previous_failed', ...context, error },
            'Could not delete an earlier overdue digest'
          )
          // Gone already, or past Telegram's 48 hours for bots: nothing more to try.
          // Otherwise keep it for the next run.
          if (!rejectedByTelegram(error)) continue
        }
      }
      await options.repository.markDigestCleared({
        householdId: context.householdId,
        localDate: digest.localDate,
        clearedAt: now()
      })
    }
  }

  async function runForHousehold(target: {
    householdId: string
    telegramChatId: string
    locale: BotLocale
    timezone: string
  }): Promise<void> {
    const at = now()
    const localDate = at.toZonedDateTimeISO(target.timezone).toPlainDate().toString()
    if (!inSendWindow(at, target.timezone, localDate)) return
    if (doneFor.get(target.householdId) === localDate) return
    if ((retryAt.get(target.householdId) ?? 0) > at.epochMilliseconds) return
    const context = { householdId: target.householdId, localDate }

    const topic = await options.householdConfigurationRepository.getHouseholdTopicBinding(
      target.householdId,
      'payments'
    )
    if (!topic) {
      options.logger?.info(
        { event: 'overdue_digest.skipped_missing_topic', ...context },
        'No payments topic; overdue digest skipped'
      )
      doneFor.set(target.householdId, localDate)
      return
    }

    let dashboard: Awaited<ReturnType<FinanceCommandService['generateDashboard']>>
    try {
      dashboard = await options.financeServiceForHousehold(target.householdId).generateDashboard()
    } catch (error) {
      options.logger?.error(
        { event: 'overdue_digest.dashboard_failed', ...context, error },
        'Could not build the dashboard for the overdue digest'
      )
      retryAt.set(target.householdId, at.epochMilliseconds + RETRY_AFTER_DASHBOARD_FAILURE_MS)
      return
    }
    const digest = dashboard
      ? buildOverdueDigest(dashboard, Temporal.PlainDate.from(localDate))
      : null
    if (!digest || digest.parts.length === 0) {
      doneFor.set(target.householdId, localDate)
      // Everyone has paid: yesterday's list and its buttons should not linger.
      await clearEarlierDigests(context)
      return
    }

    const message = buildOverdueDigestMessage(digest, target.locale)
    const image = await options.renderImage(message.imageView).catch((error: unknown) => {
      // The text alone still says everything; the picture is a summary of it.
      options.logger?.error(
        { event: 'overdue_digest.render_failed', ...context, error },
        'Overdue digest image failed; sending text only'
      )
      return null
    })
    // Building and drawing take a moment; do not post a minute past the window.
    if (!inSendWindow(now(), target.timezone, localDate)) return

    if (!(await options.repository.claimDigest(context))) {
      doneFor.set(target.householdId, localDate)
      return
    }

    let sent: { telegramMessageId: string }
    try {
      const destination = { chatId: target.telegramChatId, threadId: topic.telegramThreadId }
      sent = image
        ? await options.transport.sendPhoto({
            ...destination,
            photo: image,
            caption: message.photoCaption,
            replyMarkup: message.replyMarkup
          })
        : await options.transport.sendMessage({
            ...destination,
            text: message.caption,
            replyMarkup: message.replyMarkup
          })
    } catch (error) {
      if (rejectedByTelegram(error)) {
        await options.repository.releaseDigest(context)
        options.logger?.error(
          { event: 'overdue_digest.send_failed', ...context, error },
          'Overdue digest was rejected; retrying later'
        )
        retryAt.set(target.householdId, at.epochMilliseconds + RETRY_AFTER_SEND_FAILURE_MS)
      } else {
        // It may be in the chat already; the claim stays so it is not posted twice.
        options.logger?.error(
          { event: 'overdue_digest.send_uncertain', ...context, error },
          'Overdue digest may not have been sent; not retrying today'
        )
        doneFor.set(target.householdId, localDate)
      }
      return
    }
    doneFor.set(target.householdId, localDate)

    try {
      await options.repository.markDigestSent({
        ...context,
        telegramChatId: target.telegramChatId,
        telegramMessageId: sent.telegramMessageId,
        sentAt: now()
      })
    } catch (error) {
      // The claim stays, so nothing is resent; this message just won't be cleared later.
      options.logger?.error(
        { event: 'overdue_digest.mark_sent_failed', ...context, error },
        'Overdue digest sent but not recorded'
      )
    }

    await clearEarlierDigests(context).catch((error: unknown) => {
      options.logger?.warn(
        { event: 'overdue_digest.clear_failed', ...context, error },
        'Could not clear earlier overdue digests'
      )
    })
  }

  async function tickOnce(): Promise<void> {
    const targets = await options.householdConfigurationRepository.listReminderTargets()
    const seen = new Set<string>()
    for (const target of targets) {
      if (seen.has(target.householdId)) continue
      seen.add(target.householdId)
      try {
        await runForHousehold(target)
      } catch (error) {
        options.logger?.error(
          { event: 'overdue_digest.household_failed', householdId: target.householdId, error },
          'Overdue digest failed for a household'
        )
      }
    }
  }

  return {
    // Two triggers can overlap in one process (poller and the scheduler endpoint): share the run.
    tick() {
      running ??= tickOnce().finally(() => {
        running = null
      })
      return running
    }
  }
}

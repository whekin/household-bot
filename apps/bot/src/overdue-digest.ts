import type { FinanceCommandService } from '@household/application'
import { Temporal } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  OverduePaymentDigestRecord,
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

function notModified(error: unknown): boolean {
  return /message is not modified/i.test(error instanceof Error ? error.message : String(error))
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
  editPhoto(input: {
    chatId: string
    messageId: string
    photo: Uint8Array
    caption: string
    replyMarkup: InlineKeyboardMarkup
  }): Promise<void>
  editText(input: {
    chatId: string
    messageId: string
    text: string
    replyMarkup: InlineKeyboardMarkup
  }): Promise<void>
}

/** The digest message in the chat. */
export interface LiveOverdueDigest {
  telegramChatId: string
  telegramMessageId: string
}

export interface OverdueDigestService {
  tick(): Promise<void>
  /**
   * Redraws today's digest from the current bills once a payment changed them, or
   * removes it when nothing is overdue any more. Calls that come in while one runs
   * share a single follow-up run. Resolves to the message it covered, if any.
   */
  redraw(householdId: string): Promise<LiveOverdueDigest | null>
  /** The digest message in the chat now, if any; nothing is redrawn. */
  find(householdId: string): Promise<LiveOverdueDigest | null>
}

const noop = () => {}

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
}): OverdueDigestService {
  const now = options.now ?? (() => Temporal.Now.instant())
  // Per process: the day each household is finished for, and when to try again after a failure.
  const doneFor = new Map<string, string>()
  const retryAt = new Map<string, number>()
  let running: Promise<void> | null = null
  // Per household: the redraw running now, and the one queued behind it.
  const redrawChains = new Map<string, Promise<unknown>>()
  const queuedRedraws = new Map<string, Promise<LiveOverdueDigest | null>>()
  // Per household: how many redraws were asked for, so a post drawn from an older
  // dashboard can tell a payment came in while it was on its way.
  const redrawRequests = new Map<string, number>()

  function inSendWindow(at: Temporal.Instant, timezone: string, localDate: string) {
    const local = at.toZonedDateTimeISO(timezone)
    return (
      local.hour >= SEND_FROM_HOUR &&
      local.hour < SEND_UNTIL_HOUR &&
      local.toPlainDate().toString() === localDate
    )
  }

  async function clearDigest(
    digest: OverduePaymentDigestRecord,
    context: { householdId: string; localDate: string }
  ) {
    if (digest.telegramChatId && digest.telegramMessageId) {
      try {
        await options.transport.deleteMessage({
          chatId: digest.telegramChatId,
          messageId: digest.telegramMessageId
        })
      } catch (error) {
        options.logger?.warn(
          { event: 'overdue_digest.delete_previous_failed', ...context, error },
          'Could not delete an overdue digest'
        )
        // Gone already, or past Telegram's 48 hours for bots: nothing more to try.
        // Otherwise keep it for the next run.
        if (!rejectedByTelegram(error)) return
      }
    }
    await options.repository.markDigestCleared({
      householdId: context.householdId,
      localDate: digest.localDate,
      clearedAt: now()
    })
  }

  async function clearEarlierDigests(context: { householdId: string; localDate: string }) {
    const earlier = await options.repository.listDigestsInChat({
      householdId: context.householdId,
      beforeLocalDate: context.localDate
    })
    for (const digest of earlier) {
      await clearDigest(digest, context)
    }
  }

  async function findLive(householdId: string) {
    // The newest one is the digest people look at; earlier ones are on their way out.
    const live = (await options.repository.listDigestsInChat({ householdId })).at(-1)
    if (!live?.telegramChatId || !live.telegramMessageId) return null
    return {
      record: live,
      shown: { telegramChatId: live.telegramChatId, telegramMessageId: live.telegramMessageId }
    }
  }

  async function redrawOnce(householdId: string): Promise<LiveOverdueDigest | null> {
    const found = await findLive(householdId)
    if (!found) return null
    const { record: live, shown } = found
    const target = (await options.householdConfigurationRepository.listReminderTargets()).find(
      (candidate) => candidate.householdId === householdId
    )
    if (!target) return shown
    const localDate = now().toZonedDateTimeISO(target.timezone).toPlainDate()
    const context = { householdId, localDate: localDate.toString() }

    const dashboard = await options.financeServiceForHousehold(householdId).generateDashboard()
    if (!dashboard) return shown
    const digest = buildOverdueDigest(dashboard, localDate)
    if (digest.parts.length === 0) {
      // Everyone has paid: the list has nothing left to say.
      await clearDigest(live, context)
      return shown
    }

    const message = buildOverdueDigestMessage(digest, target.locale)
    const image = await options.renderImage(message.imageView).catch((error: unknown) => {
      options.logger?.error(
        { event: 'overdue_digest.render_failed', ...context, error },
        'Overdue digest image failed; redrawing the words only'
      )
      return null
    })
    const destination = { chatId: shown.telegramChatId, messageId: shown.telegramMessageId }
    try {
      if (image) {
        await options.transport
          .editPhoto({
            ...destination,
            photo: image,
            caption: message.photoCaption,
            replyMarkup: message.replyMarkup
          })
          // Sent as text when its picture failed: it can only take words. A message
          // that is gone, or a rate limit, is not that.
          .catch((error: unknown) => {
            if (
              !rejectedByTelegram(error) ||
              notModified(error) ||
              /too many requests|message to edit not found/i.test(
                error instanceof Error ? error.message : String(error)
              )
            ) {
              throw error
            }
            options.logger?.warn(
              { event: 'overdue_digest.redraw_photo_failed', ...context, error },
              'Could not swap the digest picture; redrawing it as words'
            )
            return options.transport.editText({
              ...destination,
              text: message.caption,
              replyMarkup: message.replyMarkup
            })
          })
      } else {
        await options.transport.editText({
          ...destination,
          text: message.caption,
          replyMarkup: message.replyMarkup
        })
      }
    } catch (error) {
      if (!notModified(error)) {
        options.logger?.warn(
          { event: 'overdue_digest.redraw_failed', ...context, error },
          'Could not redraw the overdue digest'
        )
      }
    }
    return shown
  }

  function redraw(householdId: string): Promise<LiveOverdueDigest | null> {
    redrawRequests.set(householdId, (redrawRequests.get(householdId) ?? 0) + 1)
    const queued = queuedRedraws.get(householdId)
    if (queued) return queued
    const previous = redrawChains.get(householdId) ?? Promise.resolve()
    const next = previous.then(noop, noop).then(() => {
      // From here on, a new call has to queue another run: this one may read too early.
      queuedRedraws.delete(householdId)
      return redrawOnce(householdId).catch((error: unknown) => {
        // A payment is already recorded by now; the digest just stays as it was.
        options.logger?.error(
          { event: 'overdue_digest.redraw_failed', householdId, error },
          'Could not redraw the overdue digest'
        )
        return null
      })
    })
    queuedRedraws.set(householdId, next)
    redrawChains.set(householdId, next)
    void next
      .finally(() => {
        if (redrawChains.get(householdId) === next) redrawChains.delete(householdId)
      })
      .catch(noop)
    return next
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

    const requestsBefore = redrawRequests.get(target.householdId) ?? 0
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

    // A payment while it was drawn or sent could not reach this message yet.
    if ((redrawRequests.get(target.householdId) ?? 0) !== requestsBefore) {
      await redraw(target.householdId)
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
    redraw,
    async find(householdId) {
      return (await findLive(householdId))?.shown ?? null
    },
    // Two triggers can overlap in one process (poller and the scheduler endpoint): share the run.
    tick() {
      running ??= tickOnce().finally(() => {
        running = null
      })
      return running
    }
  }
}

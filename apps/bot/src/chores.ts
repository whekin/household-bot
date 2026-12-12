import {
  ChoreError,
  createChoreService,
  type HouseholdOnboardingService
} from '@household/application'
import { choreState, formatDayDisplay, Temporal, type Instant } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  ChoreCompletionTarget,
  ChorePostedMessage,
  ChoreRepository,
  HouseholdChore,
  HouseholdConfigurationRepository
} from '@household/ports'
import { GrammyError, type Bot, type CallbackQueryContext, type Context } from 'grammy'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { topicThreadFor } from './household-topics'
import { escapeHtml } from './html'
import type { BotLocale } from './i18n'
import { choreCopy } from './i18n/chores'
import {
  allowedMiniAppOrigin,
  createMiniAppSessionService,
  miniAppJsonResponse,
  readMiniAppRequestPayload
} from './miniapp-auth'

// Posted in daytime only, like the overdue digest: a chore can wait for the morning.
const SEND_FROM_HOUR = 10
const SEND_UNTIL_HOUR = 21
const RETRY_AFTER_REJECTION_MS = 15 * 60_000
// Asked again, once, under the card: when nobody took it this many days after it came
// due, and when whoever took it has not finished this many days later.
const OPEN_NUDGE_AFTER_DAYS = 2
const TAKER_NUDGE_AFTER_DAYS = 3
// Telegram's 64-byte limit leaves the action at most four letters next to the IDs.
const CHORE_CALLBACK = /^chore:(done|take|back):([0-9a-f-]{36}):([0-9a-f]{16})$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Households = Pick<
  HouseholdConfigurationRepository,
  | 'listHouseholdTargets'
  | 'getHouseholdTopicBinding'
  | 'getTelegramHouseholdChat'
  | 'getHouseholdMember'
  | 'listHouseholdMembers'
  | 'getHouseholdBillingSettings'
>

export interface ChoreTransport {
  send(input: {
    chatId: string
    threadId: string | null
    text: string
    replyMarkup?: InlineKeyboardMarkup
    /** A nudge answers the chore's card. */
    replyToMessageId?: string
  }): Promise<{ messageId: string }>
  /** Without `replyMarkup` the message loses its buttons. */
  edit(input: {
    chatId: string
    messageId: string
    text: string
    replyMarkup?: InlineKeyboardMarkup
  }): Promise<void>
  clearButtons(input: { chatId: string; messageId: string }): Promise<void>
  remove(input: { chatId: string; messageId: string }): Promise<void>
  /** Pins a card silently while it waits; unpins it once it no longer does. */
  pin(input: { chatId: string; messageId: string }): Promise<void>
  unpin(input: { chatId: string; messageId: string }): Promise<void>
}

function localDate(at: Instant, timezone: string): string {
  return at.toZonedDateTimeISO(timezone).toPlainDate().toString()
}

/**
 * The card for a due chore, drawn from its row: waiting for someone (take or do it), or
 * taken (do it or give it back). Its buttons name the post claim they belong to.
 */
export function choreCardMessage(
  chore: HouseholdChore,
  claimId: string,
  locale: BotLocale,
  timezone: string
): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const copy = choreCopy[locale]
  const title = escapeHtml(chore.title)
  // «Пора: X · до 12 декабря»: the last day follows the name, outside its bold.
  const until = chore.deadline ? ` · ${copy.until(formatDayDisplay(chore.deadline, locale))}` : ''
  const button = (text: string, action: 'done' | 'take' | 'back') => ({
    text,
    callback_data: `chore:${action}:${chore.id}:${claimId}`
  })
  if (chore.taken) {
    const since = localDate(Temporal.Instant.from(chore.taken.at), timezone)
    return {
      text: [
        copy.taken(title) + until,
        copy.takenBy(escapeHtml(chore.taken.name ?? '—'), formatDayDisplay(since, locale))
      ].join('\n'),
      replyMarkup: {
        inline_keyboard: [[button(copy.doneButton, 'done'), button(copy.releaseButton, 'back')]]
      }
    }
  }
  const lines = [copy.due(title) + until]
  if (chore.lastDoneAt && chore.lastDoneByName) {
    const day = localDate(Temporal.Instant.from(chore.lastDoneAt), timezone)
    lines.push(copy.lastDone(escapeHtml(chore.lastDoneByName), formatDayDisplay(day, locale)))
  }
  return {
    text: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: [[button(copy.takeButton, 'take'), button(copy.doneButton, 'done')]]
    }
  }
}

export function choreDoneMessage(
  chore: HouseholdChore,
  nextDueDate: string | null,
  locale: BotLocale
): string {
  const copy = choreCopy[locale]
  const lines = [copy.done(escapeHtml(chore.title), escapeHtml(chore.lastDoneByName ?? '—'))]
  if (nextDueDate) lines.push(copy.next(formatDayDisplay(nextDueDate, locale)))
  return lines.join('\n')
}

export interface ChoreView {
  id: string
  title: string
  intervalDays: number | null
  dueDate: string
  /** The last day a one-off chore may be done on; null without one. */
  deadline: string | null
  version: number
  /** The household's local date of the last completion. */
  lastDoneDate: string | null
  lastDoneByName: string | null
  /** Who took it on, and whether that is the member asking. */
  takenByName: string | null
  takenByMe: boolean
}

function choreView(chore: HouseholdChore, timezone: string, memberId: string): ChoreView {
  return {
    id: chore.id,
    title: chore.title,
    intervalDays: chore.intervalDays,
    dueDate: chore.dueDate,
    deadline: chore.deadline,
    version: chore.version,
    lastDoneDate: chore.lastDoneAt
      ? localDate(Temporal.Instant.from(chore.lastDoneAt), timezone)
      : null,
    lastDoneByName: chore.lastDoneByName,
    takenByName: chore.taken ? (chore.taken.name ?? '—') : null,
    takenByMe: chore.taken?.memberId === memberId
  }
}

/**
 * Household chores: posts each chore once when it comes due, records «Готово» from the
 * group or the mini app, and settles the posted message into a done line.
 */
export function createChoreRuntime(options: {
  repository: ChoreRepository
  households: Households
  transport: ChoreTransport
  now?: () => Instant
  logger?: Logger
}) {
  const { repository, households, transport, logger } = options
  const now = options.now ?? (() => Temporal.Now.instant())
  const service = createChoreService({ repository })
  // Per process: after Telegram refuses a household's post, wait before trying again.
  const retryAt = new Map<string, number>()
  // Claims whose own button was pressed before the send was recorded: that message shows
  // the done line and must stay. The bot is one process, so the tick and the callback
  // share this. A send returning in the instant before the mark only deletes the message.
  const pressedClaims = new Set<string>()
  // One chore's changes and the card edits that follow them run one after another, so a
  // slow «Беру» redraw cannot land over the done line of a «Готово» pressed just after.
  const queues = new Map<string, Promise<unknown>>()
  function serial<T>(choreId: string, run: () => Promise<T>): Promise<T> {
    const previous = queues.get(choreId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(run)
    queues.set(choreId, next)
    void next
      .catch(() => {})
      .finally(() => {
        if (queues.get(choreId) === next) queues.delete(choreId)
      })
    return next
  }

  async function timezoneOf(householdId: string) {
    return (await households.getHouseholdBillingSettings(householdId)).timezone
  }

  async function post(
    target: { householdId: string; telegramChatId: string; threadId: string | null },
    chore: HouseholdChore,
    locale: BotLocale,
    timezone: string
  ) {
    // Short enough for Telegram's 64-byte callback data next to the chore ID.
    const claim = { id: chore.id, claimId: crypto.randomUUID().replaceAll('-', '').slice(0, 16) }
    const claimed = await repository.claimPost({
      ...claim,
      dueDate: chore.dueDate,
      chatId: target.telegramChatId,
      threadId: target.threadId
    })
    if (!claimed) return
    const message = choreCardMessage(chore, claim.claimId, locale, timezone)
    const shownVersion = chore.version
    try {
      const sent = await transport.send({
        chatId: target.telegramChatId,
        threadId: target.threadId,
        ...message
      })
      const stored = await repository.setPostedMessage({ ...claim, messageId: sent.messageId })
      if (!stored) await withdraw(claim.claimId, target.telegramChatId, sent.messageId)
      else
        await catchUp(chore.id, shownVersion, target.householdId, locale, timezone, sent.messageId)
    } catch (error) {
      // Telegram answered no, so nothing was posted. Anything else may have posted it.
      if (error instanceof GrammyError) {
        await repository.releasePost(claim)
        retryAt.set(target.householdId, now().epochMilliseconds + RETRY_AFTER_REJECTION_MS)
      }
      throw error
    }
  }

  /** Pins the card while it waits. Without the right to pin, the card just stays unpinned. */
  async function pin(chatId: string, messageId: string) {
    try {
      await transport.pin({ chatId, messageId })
    } catch (error) {
      logger?.warn({ event: 'chore.pin_failed', chatId, messageId, error }, 'Could not pin a chore')
    }
  }

  /** Unpins a card that no longer waits; a card that was never pinned is no harm. */
  async function unpin(posted: { chatId: string; messageId: string | null } | null) {
    if (!posted?.messageId) return
    try {
      await transport.unpin({ chatId: posted.chatId, messageId: posted.messageId })
    } catch (error) {
      logger?.warn(
        { event: 'chore.unpin_failed', messageId: posted.messageId, error },
        'Could not unpin a chore'
      )
    }
  }

  /**
   * The chore was done, moved or deleted while its reminder was being sent, so the
   * reminder never stood for it: delete it. When its own button was pressed, it already
   * shows the done line and stays.
   */
  async function withdraw(claimId: string, chatId: string, messageId: string) {
    if (pressedClaims.delete(claimId)) return
    try {
      await transport.remove({ chatId, messageId })
    } catch {
      // Past Telegram's window for deleting: at least the button must go.
      await retire({ dueDate: '', chatId, messageId, threadId: null, claimId: null, at: null })
    }
  }

  /** Takes the «Готово» button off a message that no longer stands for the chore. */
  async function retire(posted: ChorePostedMessage | null) {
    if (!posted?.messageId) return
    await unpin(posted)
    try {
      await transport.clearButtons({ chatId: posted.chatId, messageId: posted.messageId })
    } catch (error) {
      logger?.warn(
        { event: 'chore.retire_failed', messageId: posted.messageId, error },
        'Could not remove the button of an outdated chore message'
      )
    }
  }

  async function settle(done: HouseholdChore, nextDueDate: string | null, locale: BotLocale) {
    if (!done.posted?.messageId) return
    await unpin(done.posted)
    try {
      await transport.edit({
        chatId: done.posted.chatId,
        messageId: done.posted.messageId,
        text: choreDoneMessage(done, nextDueDate, locale)
      })
    } catch (error) {
      logger?.warn(
        { event: 'chore.settle_failed', choreId: done.id, error },
        'Could not mark the chore message done'
      )
    }
  }

  /** Draws the posted card again from the chore's row, after it was taken or given back. */
  async function redraw(chore: HouseholdChore, locale: BotLocale, timezone: string) {
    const posted = chore.posted
    if (!posted?.messageId || !posted.claimId) return
    const card = choreCardMessage(chore, posted.claimId, locale, timezone)
    try {
      await transport.edit({ chatId: posted.chatId, messageId: posted.messageId, ...card })
    } catch (error) {
      if (/message is not modified/i.test(error instanceof Error ? error.message : String(error)))
        return
      logger?.warn(
        { event: 'chore.redraw_failed', choreId: chore.id, error },
        'Could not redraw the chore message'
      )
    }
  }

  /** Marks the posted card skipped: it no longer stands for the chore. */
  async function settleSkipped(
    posted: ChorePostedMessage | null,
    chore: HouseholdChore,
    nextDueDate: string,
    locale: BotLocale
  ) {
    if (!posted?.messageId) return
    await unpin(posted)
    const copy = choreCopy[locale]
    try {
      await transport.edit({
        chatId: posted.chatId,
        messageId: posted.messageId,
        text: [
          copy.skipped(escapeHtml(chore.title)),
          copy.next(formatDayDisplay(nextDueDate, locale))
        ].join('\n')
      })
    } catch (error) {
      logger?.warn(
        { event: 'chore.settle_failed', choreId: chore.id, error },
        'Could not mark the chore message skipped'
      )
    }
  }

  /**
   * Asks again under a card that has waited too long, once per kind: nobody took it, or
   * whoever took it has not finished. Claimed before sending, so it never goes twice.
   */
  async function nudge(
    chore: HouseholdChore,
    target: { householdId: string; threadId: string | null },
    locale: BotLocale,
    today: string,
    timezone: string
  ) {
    const posted = chore.posted
    if (!posted?.messageId || !posted.claimId) return
    const copy = choreCopy[locale]
    const title = escapeHtml(chore.title)
    let text: string | null = null
    let kind: 'open' | 'taker' = 'open'
    // Counted from when the card went up, so a late card is not asked about at once. A
    // card posted before that was recorded counts from its due date.
    const postedDay = posted.at
      ? localDate(Temporal.Instant.from(posted.at), timezone)
      : chore.dueDate
    const daysSince = (day: string) => -choreState(day > postedDay ? day : postedDay, today).days
    // Before a deadline nobody is asked; on its last day both are, once the card has been
    // up a day (a card that goes up that day already says so). Past it, or without one,
    // the usual rules ask, in the usual words.
    const deadline = chore.deadline
    const usual = deadline === null || today > deadline
    const lastDay = deadline !== null && today === deadline && today > postedDay
    if (!chore.taken) {
      if (!chore.nudged.open) {
        if (usual && daysSince(chore.dueDate) >= OPEN_NUDGE_AFTER_DAYS) text = copy.nudgeOpen(title)
        else if (lastDay) text = copy.nudgeOpenLastDay(title)
      }
    } else if (!chore.nudged.taker) {
      const takenDay = localDate(Temporal.Instant.from(chore.taken.at), timezone)
      const days = daysSince(takenDay)
      // Whoever takes it on the last day is not asked about it the same day.
      const due = usual ? days >= TAKER_NUDGE_AFTER_DAYS : lastDay && takenDay < today
      if (due) {
        const member = (await households.listHouseholdMembers(target.householdId)).find(
          (entry) => entry.id === chore.taken!.memberId
        )
        const name = escapeHtml(member?.displayName ?? chore.taken.name ?? '—')
        const mention = member
          ? `<a href="tg://user?id=${member.telegramUserId}">${name}</a>`
          : name
        text = usual ? copy.nudgeTaker(mention, title) : copy.nudgeTakerLastDay(mention, title)
        kind = 'taker'
      }
    }
    if (!text) return
    const claim =
      kind === 'open'
        ? { id: chore.id, claimId: posted.claimId, kind }
        : {
            id: chore.id,
            claimId: posted.claimId,
            kind,
            takenBy: chore.taken!.memberId,
            takenAt: chore.taken!.at
          }
    if (!(await repository.claimNudge({ ...claim, version: chore.version }))) return
    try {
      // Under the card, in the topic it went to, even if the chores topic moved since.
      await transport.send({
        chatId: posted.chatId,
        threadId: posted.threadId,
        text,
        replyToMessageId: posted.messageId
      })
    } catch (error) {
      // Claimed first: a lost nudge beats a doubled one.
      logger?.warn({ event: 'chore.nudge_failed', choreId: chore.id, kind, error }, 'Nudge failed')
    }
  }

  /**
   * A take or give-back that landed while the card was being sent found no message to
   * redraw: draw the card again from the row once it is stored, if the row changed.
   */
  async function catchUp(
    id: string,
    shownVersion: number,
    householdId: string,
    locale: BotLocale,
    timezone: string,
    /** The card just stored: pinned here, in the chore's queue, while it still stands. */
    pinMessageId?: string
  ) {
    await serial(id, async () => {
      const now = (await repository.list(householdId)).find((entry) => entry.id === id)
      if (!now?.posted?.messageId) return
      // Done, skipped or deleted since it was stored: it was never pinned, so never left so.
      if (pinMessageId && now.posted.messageId === pinMessageId) {
        await pin(now.posted.chatId, pinMessageId)
      }
      if (now.version === shownVersion) return
      await redraw(now, locale, timezone)
    })
  }

  async function localeOfChat(chatId: string): Promise<BotLocale> {
    return (await households.getTelegramHouseholdChat(chatId))?.defaultLocale ?? 'ru'
  }

  async function complete(input: {
    householdId: string
    id: string
    target: ChoreCompletionTarget
    memberId: string
  }) {
    const at = now()
    const today = localDate(at, await timezoneOf(input.householdId))
    return service.complete({ ...input, today, at })
  }

  type Target = Awaited<ReturnType<Households['listHouseholdTargets']>>[number]

  /** One household's round: post what came due, then ask about cards left waiting. */
  async function roundFor(target: Target) {
    const at = now()
    if ((retryAt.get(target.householdId) ?? 0) > at.epochMilliseconds) return
    const local = at.toZonedDateTimeISO(target.timezone)
    if (local.hour < SEND_FROM_HOUR || local.hour >= SEND_UNTIL_HOUR) return
    try {
      const due = await repository.listUnposted(target.householdId, local.toPlainDate().toString())
      const today = local.toPlainDate().toString()
      // The chores topic, or the main chat without one.
      const threadId = await topicThreadFor(households, target.householdId, 'chores')
      for (const listed of due) {
        // From the row as it is now, so a take that landed since the list is drawn.
        // Not in the chore's queue: a slow send must not hold its buttons up.
        const chore = (await repository.list(target.householdId)).find(
          (entry) => entry.id === listed.id
        )
        if (!chore || chore.posted || chore.dueDate > today) continue
        await post({ ...target, threadId }, chore, target.locale, target.timezone)
      }
      for (const chore of await repository.list(target.householdId)) {
        if (!chore.posted?.messageId) continue
        await serial(chore.id, () =>
          nudge(chore, { ...target, threadId }, target.locale, today, target.timezone)
        ).catch((error: unknown) => {
          logger?.warn(
            { event: 'chore.nudge_failed', choreId: chore.id, error },
            'Could not ask about a waiting chore'
          )
        })
      }
    } catch (error) {
      logger?.warn(
        { event: 'chore.post_failed', householdId: target.householdId, error },
        'Could not post a due chore'
      )
    }
  }

  // Posts started by a save, not awaited by it: the answer does not wait for Telegram.
  const inFlight = new Set<Promise<void>>()
  /**
   * Runs the household's round now, in the background. Its claim on each post keeps it
   * from doubling one the minute's round is sending at the same time.
   */
  function postSoon(householdId: string) {
    const run = (async () => {
      const target = (await households.listHouseholdTargets()).find(
        (entry) => entry.householdId === householdId
      )
      if (target) await roundFor(target)
    })().catch((error: unknown) => {
      logger?.warn({ event: 'chore.post_now_failed', householdId, error }, 'Could not post now')
    })
    inFlight.add(run)
    void run.finally(() => inFlight.delete(run))
  }

  /** What the mini app does, with the group's messages kept in step. */
  const actions = {
    async save(householdId: string, input: Parameters<typeof service.save>[1]) {
      // A deadline already past would only re-ask about a card the group was asked about.
      if (input.deadline) {
        const today = localDate(now(), await timezoneOf(householdId))
        const before = input.id
          ? (await service.list(householdId)).find((chore) => chore.id === input.id)
          : undefined
        if (input.deadline < today && input.deadline !== before?.deadline) {
          throw new ChoreError('invalid', 'The deadline is in the past')
        }
      }
      const saved = await service.save(householdId, input)
      await retire(saved.retired)
      // Still the same card: draw it again with the new name or deadline.
      if (saved.chore.posted?.messageId && !saved.retired) {
        await redraw(
          saved.chore,
          await localeOfChat(saved.chore.posted.chatId),
          await timezoneOf(householdId)
        )
      }
      // Due today or earlier: its card goes up now, not on the next minute's round.
      if (!saved.chore.posted) postSoon(householdId)
      return saved.chore
    },
    async remove(householdId: string, id: string, version: number) {
      await retire((await service.remove(householdId, id, version)).posted)
    },
    async done(input: { householdId: string; id: string; version: number; memberId: string }) {
      const done = await complete({
        householdId: input.householdId,
        id: input.id,
        target: { version: input.version },
        memberId: input.memberId
      })
      if (done.chore.posted) {
        await settle(done.chore, done.nextDueDate, await localeOfChat(done.chore.posted.chatId))
      }
      return done
    },
    async take(input: { householdId: string; id: string; version: number; memberId: string }) {
      const at = now()
      const timezone = await timezoneOf(input.householdId)
      const taken = await service.take({
        householdId: input.householdId,
        id: input.id,
        target: { version: input.version },
        memberId: input.memberId,
        today: localDate(at, timezone),
        at
      })
      if (taken.outcome === 'already_taken')
        throw new ChoreError('taken', 'Someone else took it meanwhile')
      if (taken.chore.posted)
        await redraw(taken.chore, await localeOfChat(taken.chore.posted.chatId), timezone)
    },
    async release(input: { householdId: string; id: string; version: number; memberId: string }) {
      const timezone = await timezoneOf(input.householdId)
      const released = await service.release({
        householdId: input.householdId,
        id: input.id,
        target: { version: input.version },
        memberId: input.memberId,
        at: now()
      })
      if (released.outcome === 'not_taker')
        throw new ChoreError('stale', 'Only who took it can give it back')
      if (released.chore.posted)
        await redraw(released.chore, await localeOfChat(released.chore.posted.chatId), timezone)
    },
    async skip(input: { householdId: string; id: string; version: number; memberId: string }) {
      const at = now()
      const skipped = await service.skip({
        ...input,
        today: localDate(at, await timezoneOf(input.householdId)),
        at
      })
      if (skipped.retired)
        await settleSkipped(
          skipped.retired,
          skipped.chore,
          skipped.nextDueDate,
          await localeOfChat(skipped.retired.chatId)
        )
    }
  }

  const app = {
    /** The household's chores as the member sees them, with its local today. */
    async list(householdId: string, memberId: string) {
      const [chores, timezone] = await Promise.all([
        service.list(householdId),
        timezoneOf(householdId)
      ])
      return {
        chores: chores.map((chore) => choreView(chore, timezone, memberId)),
        today: localDate(now(), timezone)
      }
    },
    save: (householdId: string, input: Parameters<typeof actions.save>[1]) =>
      input.id
        ? serial(input.id, () => actions.save(householdId, input))
        : actions.save(householdId, input),
    remove: (householdId: string, id: string, version: number) =>
      serial(id, () => actions.remove(householdId, id, version)),
    done: (input: Parameters<typeof actions.done>[0]) =>
      serial(input.id, () => actions.done(input)),
    take: (input: Parameters<typeof actions.take>[0]) =>
      serial(input.id, () => actions.take(input)),
    release: (input: Parameters<typeof actions.release>[0]) =>
      serial(input.id, () => actions.release(input)),
    skip: (input: Parameters<typeof actions.skip>[0]) => serial(input.id, () => actions.skip(input))
  }

  return {
    service,
    app,

    async tick(): Promise<void> {
      const targets = await households.listHouseholdTargets()
      const seen = new Set<string>()
      for (const target of targets) {
        if (seen.has(target.householdId)) continue
        seen.add(target.householdId)
        await roundFor(target)
      }
    },

    /** Resolves once the posts started by saves have finished; for tests. */
    async idle(): Promise<void> {
      while (inFlight.size > 0) await Promise.allSettled(inFlight)
    },

    /** «Готово» under a posted chore. */
    register(bot: Bot) {
      bot.callbackQuery(CHORE_CALLBACK, (ctx) =>
        serial((ctx.match as RegExpMatchArray)[2]!, () => press(ctx))
      )
      // Telegram notes every pin in the topic. When it is the bot pinning one of its own
      // chore cards, the note is noise: delete it. Matched by the pinned card, never guessed.
      bot.on('message:pinned_message', async (ctx, next) => {
        if (ctx.from?.id !== ctx.me.id) return next()
        const chatId = String(ctx.chat.id)
        const pinnedId = String(ctx.msg.pinned_message.message_id)
        logger?.info(
          { event: 'chore.pin_notice_seen', chatId, messageId: ctx.msg.message_id, pinnedId },
          'Saw the note of a pin by the bot'
        )
        const chat = await households.getTelegramHouseholdChat(chatId)
        const ours =
          chat !== null &&
          (await repository.list(chat.householdId)).some(
            (chore) => chore.posted?.chatId === chatId && chore.posted.messageId === pinnedId
          )
        if (!ours) return next()
        try {
          await transport.remove({ chatId, messageId: String(ctx.msg.message_id) })
        } catch (error) {
          logger?.warn(
            { event: 'chore.pin_notice_delete_failed', chatId, error },
            'Could not delete the pin note'
          )
        }
      })

      async function press(ctx: CallbackQueryContext<Context>) {
        const [, action, id, claimId] = ctx.match as RegExpMatchArray
        const message = ctx.callbackQuery.message
        const chat = ctx.chat
          ? await households.getTelegramHouseholdChat(String(ctx.chat.id))
          : null
        const member =
          chat && ctx.from
            ? await households.getHouseholdMember(chat.householdId, String(ctx.from.id))
            : null
        const locale: BotLocale =
          member?.preferredLocale ?? member?.householdDefaultLocale ?? chat?.defaultLocale ?? 'ru'
        const copy = choreCopy[locale]
        if (!chat || !member || member.status !== 'active' || !message) {
          await ctx.answerCallbackQuery({ text: copy.toastMembersOnly, show_alert: true })
          return
        }
        const pressed = { chatId: String(message.chat.id), messageId: String(message.message_id) }
        const target = { claimId: claimId! }
        try {
          if (action === 'take' || action === 'back') {
            const at = now()
            const timezone = await timezoneOf(chat.householdId)
            const input = {
              householdId: chat.householdId,
              id: id!,
              target,
              memberId: member.id,
              today: localDate(at, timezone),
              at
            }
            const result =
              action === 'take' ? await service.take(input) : await service.release(input)
            // The pressed message is the card, even before its send was recorded.
            await redraw(
              {
                ...result.chore,
                posted: {
                  dueDate: result.chore.dueDate,
                  ...pressed,
                  threadId: null,
                  claimId: claimId!,
                  at: null
                }
              },
              chat.defaultLocale,
              timezone
            )
            await ctx.answerCallbackQuery({
              text:
                result.outcome === 'taken'
                  ? copy.toastTaken
                  : result.outcome === 'already_taken'
                    ? copy.toastAlreadyTaken(result.chore.taken?.name ?? '—')
                    : result.outcome === 'released'
                      ? copy.toastReleased
                      : copy.toastNotTaker,
              ...(result.outcome === 'already_taken' || result.outcome === 'not_taker'
                ? { show_alert: true }
                : {})
            })
            return
          }
          const done = await complete({
            householdId: chat.householdId,
            id: id!,
            target,
            memberId: member.id
          })
          // Pressed before its send was recorded: when the send returns, keep this message.
          // Only a successful press marks it, so a stale tap can neither set nor clear it.
          if (!done.chore.posted?.messageId) pressedClaims.add(claimId!)
          // The pressed message is the one to settle, even before its send was recorded.
          await settle(
            {
              ...done.chore,
              posted: {
                dueDate: done.chore.dueDate,
                ...pressed,
                threadId: null,
                claimId: claimId!,
                at: null
              }
            },
            done.nextDueDate,
            chat.defaultLocale
          )
          await ctx.answerCallbackQuery({
            text: copy.toastDone(
              done.nextDueDate ? formatDayDisplay(done.nextDueDate, locale) : null
            )
          })
        } catch (error) {
          if (error instanceof ChoreError) {
            await ctx.answerCallbackQuery({ text: copy.toastStale })
            await ctx
              .editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } })
              .catch(() => {})
            return
          }
          logger?.error(
            { event: 'chore.action_failed', choreId: id, action, error },
            'Chore action failed'
          )
          await ctx.answerCallbackQuery({ text: copy.toastFailed, show_alert: true })
        }
      }
    },

    /** `POST /api/miniapp/chores`: every answer is the household's fresh list. */
    miniAppHandler(handlerOptions: {
      botToken: string
      onboardingService: HouseholdOnboardingService
      allowedOrigins: readonly string[]
    }) {
      const sessions = createMiniAppSessionService(handlerOptions)
      return {
        path: '/api/miniapp/chores',
        async handler(request: Request): Promise<Response> {
          const origin = allowedMiniAppOrigin(request, handlerOptions.allowedOrigins)
          if (request.method === 'OPTIONS') return miniAppJsonResponse({}, 200, origin)
          if (request.method !== 'POST')
            return miniAppJsonResponse({ error: 'Method not allowed' }, 405, origin)
          const invalid = () => miniAppJsonResponse({ error: 'invalid' }, 400, origin)
          try {
            // Malformed bodies stop here, before authentication reads them.
            const text = await request.text()
            let body: unknown
            try {
              body = JSON.parse(text)
            } catch {
              return invalid()
            }
            if (typeof body !== 'object' || body === null || Array.isArray(body)) return invalid()
            const fields = body as Record<string, unknown>
            const authFields = ['initData', 'joinToken', 'periodOverride', 'todayOverride']
            if (
              authFields.some((key) => fields[key] !== undefined && typeof fields[key] !== 'string')
            )
              return invalid()
            const session = await sessions.authenticate(
              await readMiniAppRequestPayload({ text: async () => text })
            )
            if (!session) {
              return miniAppJsonResponse({ error: 'Invalid Telegram init data' }, 401, origin)
            }
            // Someone who moved out or is away keeps a member row, not a say in the chores.
            if (!session.authorized || !session.member || session.member.status !== 'active') {
              return miniAppJsonResponse({ error: 'Access limited to active members' }, 403, origin)
            }
            const { householdId, id: memberId } = session.member
            const id = typeof fields.id === 'string' && UUID.test(fields.id) ? fields.id : null
            switch (fields.operation ?? 'list') {
              case 'list':
                break
              case 'save': {
                const intervalDays = fields.intervalDays
                const deadline = fields.deadline
                if (
                  (fields.id !== undefined && (!id || !Number.isInteger(fields.version))) ||
                  typeof fields.title !== 'string' ||
                  typeof fields.dueDate !== 'string' ||
                  (intervalDays !== null && !Number.isInteger(intervalDays)) ||
                  (deadline !== undefined && deadline !== null && typeof deadline !== 'string')
                )
                  return invalid()
                // An app opened before deadlines existed sends none: an edit keeps the one set.
                const kept =
                  deadline === undefined && id
                    ? ((await app.list(householdId, memberId)).chores.find(
                        (chore) => chore.id === id
                      )?.deadline ?? null)
                    : null
                const values = {
                  title: fields.title,
                  intervalDays: intervalDays as number | null,
                  dueDate: fields.dueDate,
                  deadline:
                    deadline === undefined ? (intervalDays === null ? kept : null) : deadline
                }
                await app.save(
                  householdId,
                  id ? { ...values, id, version: fields.version as number } : values
                )
                break
              }
              case 'delete':
                if (!id || !Number.isInteger(fields.version)) return invalid()
                await app.remove(householdId, id, fields.version as number)
                break
              case 'done':
              case 'take':
              case 'release':
              case 'skip': {
                if (!id || !Number.isInteger(fields.version)) return invalid()
                await app[fields.operation as 'done' | 'take' | 'release' | 'skip']({
                  householdId,
                  id,
                  version: fields.version as number,
                  memberId
                })
                break
              }
              default:
                return miniAppJsonResponse({ error: 'Unknown operation' }, 400, origin)
            }
            return miniAppJsonResponse(await app.list(householdId, memberId), 200, origin)
          } catch (error) {
            if (error instanceof ChoreError) {
              const status =
                error.code === 'not_found'
                  ? 404
                  : error.code === 'stale' || error.code === 'taken'
                    ? 409
                    : 400
              return miniAppJsonResponse({ error: error.code }, status, origin)
            }
            logger?.error({ event: 'chore.api_failed', error }, 'Chore request failed')
            return miniAppJsonResponse({ error: 'Could not save the chore' }, 500, origin)
          }
        }
      }
    }
  }
}

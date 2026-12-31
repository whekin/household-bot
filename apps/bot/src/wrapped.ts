import { Temporal } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  HouseholdTarget,
  WrappedQuoteApproval,
  YearWrappedRepository
} from '@household/ports'
import { GrammyError, type Bot } from 'grammy'
import type { InlineKeyboardMarkup } from 'grammy/types'

import type { BotLocale } from './i18n'
import { wrappedCopy } from './i18n/wrapped'
import { ackCallbackQuery } from './telegram-callback-guards'
import { mentionsBotName } from './wake-gate'
import { WRAPPED_GIT_STATS } from './wrapped-git-stats'
import { summarizeYear, type WrappedSummary } from './wrapped-summary'

// Version the catalog on the button so old greetings keep their original texts and slots.
const predictionCallback = /^wrapped:prediction:v1:([0-9]{4})$/

const SEND_WINDOW_HOURS = 6
const RENDER_INTERVAL_MS = 5 * 60_000
type Part = 'album' | 'greeting'

/**
 * Telegram said no, so nothing was posted. A timeout, a dropped connection or a server
 * error on its side may have posted it anyway.
 */
function rejectedByTelegram(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500
}

export function buildWrappedGreeting(locale: BotLocale): {
  text: string
  replyMarkup: InlineKeyboardMarkup
} {
  const copy = wrappedCopy[locale]
  return {
    text: copy.greeting,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: copy.predictionButton,
            callback_data: `wrapped:prediction:v1:${WRAPPED_GIT_STATS.year}`
          }
        ]
      ]
    }
  }
}

// Both parts belong to the reporting year, including the next January's button.
export function createWrappedService(options: {
  albumAt: Temporal.Instant
  greetingAt: Temporal.Instant
  quoteApprovals: readonly WrappedQuoteApproval[]
  householdConfigurationRepository: Pick<HouseholdConfigurationRepository, 'listHouseholdTargets'>
  repository: Pick<YearWrappedRepository, 'loadFacts' | 'claimDelivery' | 'finishDelivery'>
  renderCards: (
    summary: WrappedSummary,
    locale: BotLocale
  ) => Promise<readonly { name: string; png: Uint8Array }[]>
  transport: {
    sendAlbum(input: {
      chatId: string
      cards: readonly { name: string; png: Uint8Array }[]
    }): Promise<void>
    sendGreeting(input: {
      chatId: string
      text: string
      replyMarkup: InlineKeyboardMarkup
    }): Promise<void>
  }
  botUsername?: string
  now?: () => Temporal.Instant
  logger?: Logger
}) {
  const now = options.now ?? (() => Temporal.Now.instant())
  const { year } = WRAPPED_GIT_STATS
  const albumAt = options.albumAt.epochMilliseconds
  const greetingAt = options.greetingAt.epochMilliseconds
  const windowMs = SEND_WINDOW_HOURS * 60 * 60_000
  const done = { album: new Set<string>(), greeting: new Set<string>() }
  const nextRenderAt = new Map<string, number>()
  const running = new Set<Part>()

  function duePart(): Part | undefined {
    const at = now().epochMilliseconds
    // The config keeps the two windows apart, whichever comes first.
    if (at >= greetingAt && at < greetingAt + windowMs) return 'greeting'
    return at >= albumAt && at < albumAt + windowMs ? 'album' : undefined
  }

  async function deliver(
    householdId: string,
    part: Part,
    send: () => Promise<void>
  ): Promise<boolean> {
    const key = { householdId, year, part }
    const claim = await options.repository.claimDelivery(key)
    if (claim !== 'claimed') return claim === 'confirmed'
    if (duePart() !== part) return false
    try {
      await send()
    } catch (error) {
      const rejected = rejectedByTelegram(error)
      options.logger?.error(
        { event: rejected ? 'wrapped.rejected' : 'wrapped.uncertain', householdId, part, error },
        rejected
          ? 'Telegram rejected the New Year post; retrying later'
          : 'The New Year post may not have been sent; not retrying'
      )
      if (rejected) await options.repository.finishDelivery(key, 'refused')
      return false
    }
    await options.repository.finishDelivery(key, 'confirmed')
    return true
  }

  async function runFor(target: HouseholdTarget, part: Part): Promise<void> {
    const { householdId, telegramChatId: chatId, locale } = target
    if (done[part].has(householdId)) return
    if (part === 'greeting') {
      const settled = await deliver(householdId, part, () =>
        options.transport.sendGreeting({ chatId, ...buildWrappedGreeting(locale) })
      )
      if (settled) done[part].add(householdId)
      return
    }

    const at = now().epochMilliseconds
    if ((nextRenderAt.get(householdId) ?? 0) > at) return
    nextRenderAt.set(householdId, at + RENDER_INTERVAL_MS)
    let cards: readonly { name: string; png: Uint8Array }[] = []
    try {
      const summary = summarizeYear(
        await options.repository.loadFacts({
          householdId,
          year,
          timezone: target.timezone,
          quoteApprovals: options.quoteApprovals,
          namesBot: (text) => mentionsBotName(text, options.botUsername)
        })
      )
      if (duePart() !== part) return
      cards = await options.renderCards(summary, locale)
    } catch (error) {
      options.logger?.error(
        { event: 'wrapped.cards_failed', householdId, error },
        'Could not draw the New Year cards'
      )
    }

    if (!cards.length || duePart() !== part) return
    const settled = await deliver(householdId, part, () =>
      options.transport.sendAlbum({ chatId, cards })
    )
    if (settled) done[part].add(householdId)
  }

  async function tick() {
    const part = duePart()
    if (!part || running.has(part)) return
    running.add(part)
    try {
      for (const target of await options.householdConfigurationRepository.listHouseholdTargets()) {
        if (duePart() !== part) return
        try {
          await runFor(target, part)
        } catch (error) {
          options.logger?.error(
            { event: 'wrapped.household_failed', householdId: target.householdId, part, error },
            'The New Year post failed for a household'
          )
        }
      }
    } finally {
      running.delete(part)
    }
  }

  // Wake at each boundary without changing reminder cadence. Polls cover retries.
  function scheduleStarts(runIsolatedTick: () => Promise<void>) {
    let timer: ReturnType<typeof setTimeout>
    function arm() {
      const at = now().epochMilliseconds
      const next = [albumAt, greetingAt].filter((start) => start > at).sort((a, b) => a - b)[0]
      if (next !== undefined) {
        // Long delays overflow the runtime's signed 32-bit timeout.
        timer = setTimeout(arm, Math.min(next - at, 2_147_483_647))
      }
      if (duePart()) void runIsolatedTick()
    }
    arm()
    return () => clearTimeout(timer)
  }

  return { tick, scheduleStarts }
}

export function withWrapped(
  runJobs: () => Promise<void>,
  runIsolatedUpload: () => Promise<void>
): () => Promise<void> {
  return async () => {
    await runJobs()
    void runIsolatedUpload()
  }
}

/** «Вытянуть предсказание». Registered always: it outlives the posting window. */
export function registerWrappedPredictions(options: {
  bot: Bot
  repository: Pick<YearWrappedRepository, 'assignPrediction'>
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'getTelegramHouseholdChat' | 'listHouseholdMembers'
  >
  logger?: Logger
}): void {
  options.bot.callbackQuery(predictionCallback, async (ctx) => {
    let locale: BotLocale = 'ru'
    try {
      const chat = ctx.chat
        ? await options.householdConfigurationRepository.getTelegramHouseholdChat(
            String(ctx.chat.id)
          )
        : null
      const members = chat
        ? await options.householdConfigurationRepository.listHouseholdMembers(chat.householdId)
        : []
      const member = members.find(
        (candidate) =>
          candidate.telegramUserId === String(ctx.from.id) && candidate.status !== 'left'
      )
      locale = member?.preferredLocale ?? chat?.defaultLocale ?? locale
      const copy = wrappedCopy[locale]
      if (!member) {
        await ackCallbackQuery(ctx, { text: copy.toastMembersOnly }, options.logger)
        return
      }
      const index = await options.repository.assignPrediction({
        householdId: member.householdId,
        year: Number(ctx.match[1]),
        memberId: member.id,
        predictionCount: copy.predictionsV1.length
      })
      await ackCallbackQuery(
        ctx,
        { text: copy.predictionsV1[index]!, show_alert: true },
        options.logger
      )
    } catch (error) {
      options.logger?.error({ event: 'wrapped.prediction_failed', error }, 'No prediction shown')
      await ackCallbackQuery(ctx, { text: wrappedCopy[locale].toastFailed }, options.logger)
    }
  })
}

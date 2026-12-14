import type { FinanceCommandService, PurchaseReviewSummary } from '@household/application'
import { Temporal } from '@household/domain'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  HouseholdMemberRecord,
  ProcessedBotMessageRepository,
  PurchaseReviewBillRow,
  PurchaseReviewRepository
} from '@household/ports'
import { GrammyError } from 'grammy'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { topicThreadFor } from './household-topics'
import type { BotLocale } from './i18n'
import {
  buildFinishedReviewCard,
  buildObjectionNotice,
  buildReviewCard,
  buildReviewNudge,
  buildStuckNotice,
  buildUnreachableNotice,
  reviewDone,
  type PurchaseReviewMessage
} from './purchase-review-content'

// New messages go out in daytime only; a card already in the chat is redrawn any time.
const CARD_FROM_HOUR = 9
const NUDGE_FROM_HOUR = 10
const QUIET_FROM_HOUR = 21
/** Days after the close day when the admins hear that they do not have to wait. */
const STUCK_AFTER_DAYS = 3

/** Daily at first, then every third day: a reminder, not a siege. */
const isNudgeDay = (days: number) => days >= 1 && (days <= 3 || days % 3 === 0)

/** How long to leave a chat alone after it refused the bot itself, not the one message. */
const CHAT_RETRY = { minutes: 30 }

const SOURCE = 'purchase-review'

type Desk = Pick<FinanceCommandService['purchaseReviews'], 'overview' | 'view'>
type Reviews = Pick<PurchaseReviewRepository, 'getBill' | 'listBillsWithCard' | 'setCard'>
type Card = NonNullable<PurchaseReviewBillRow['card']>
type Household = {
  householdId: string
  telegramChatId: string
  locale: BotLocale
  timezone: string
}

export interface PurchaseReviewTransport {
  sendMessage(input: {
    chatId: string
    /** Null for the main chat and for private ones. */
    threadId: string | null
    text: string
    replyMarkup?: InlineKeyboardMarkup
    /** Delivered without a sound: it came up at night. */
    silent?: boolean
  }): Promise<{ telegramMessageId: string }>
  editMessage(input: {
    chatId: string
    messageId: string
    text: string
    replyMarkup?: InlineKeyboardMarkup
  }): Promise<void>
  deleteMessage(input: { chatId: string; messageId: string }): Promise<void>
}

export interface PurchaseReviewNotifier {
  /** Every household: cards, reminders, and the word to the admins. */
  tick(): Promise<void>
  /** Redraws one household's cards after something changed. Never throws. */
  sync(householdId: string): Promise<void>
  /** Tells whoever paid that someone objects to the purchase, in private. Never throws. */
  objected(input: {
    householdId: string
    billingPeriod: string
    purchaseId: string
    memberId: string
  }): Promise<void>
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Telegram will not take this message to this person: no chat with the bot, or blocked. */
const unreachable = (error: unknown) =>
  error instanceof GrammyError &&
  (error.error_code === 403 || /chat not found|user is deactivated/i.test(error.description))

/** The group will not take messages at all: the bot was removed, or the topic is gone. */
const chatRefused = (error: unknown) =>
  error instanceof GrammyError &&
  (error.error_code === 403 || /chat not found|thread not found/i.test(error.description))

/**
 * The review in the chat: one card per waiting bill, redrawn as people finish, and
 * private reminders to those the bill still waits for. Cards and claims are stored, so a
 * restart neither repeats a message nor loses one; what Telegram refused is tried again
 * on the next tick.
 */
export function createPurchaseReviewNotifier(options: {
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'listHouseholdTargets' | 'getHouseholdTopicBinding' | 'listHouseholdMembers'
  >
  financeServiceForHousehold: (householdId: string) => { purchaseReviews: Desk }
  reviewsForHousehold: (householdId: string) => Reviews | undefined
  processedBotMessageRepository: Pick<ProcessedBotMessageRepository, 'deliverOnce'>
  transport: PurchaseReviewTransport
  botUsername?: string
  now?: () => Temporal.Instant
  logger?: Logger
}): PurchaseReviewNotifier {
  const now = options.now ?? (() => Temporal.Now.instant())
  const { transport } = options
  const username = options.botUsername ? { botUsername: options.botUsername } : {}
  /**
   * What each card shows, so a tick with no news does not call Telegram. A card someone
   * deleted is therefore replaced with the next news, or after a restart.
   */
  const shown = new Map<string, string>()
  /** Cards found deleted at night: replaced in the morning, not asked about every minute. */
  const lost = new Set<string>()
  const chatRetryAt = new Map<string, Temporal.Instant>()
  /** Nudges already settled today, so a tick does not read the bill again for them. */
  const nudged = new Map<string, { day: string; keys: Set<string> }>()
  const chains = new Map<string, Promise<void>>()

  const warn = (event: string, context: object, error: unknown) =>
    options.logger?.warn(
      { event: `purchase_review.${event}`, ...context, error: errorText(error) },
      'A purchase review message failed; it is tried again on the next tick'
    )

  const localeOf = (member: HouseholdMemberRecord): BotLocale =>
    member.preferredLocale ?? member.householdDefaultLocale

  /** Redraws a card; `lost` when the message is no longer there to redraw. */
  async function redraw(card: Card, message: PurchaseReviewMessage): Promise<'shown' | 'lost'> {
    const key = `${card.chatId}:${card.messageId}`
    const content = JSON.stringify(message)
    if (lost.has(key)) return 'lost'
    if (shown.get(key) === content) return 'shown'
    try {
      await transport.editMessage({ chatId: card.chatId, messageId: card.messageId, ...message })
    } catch (error) {
      const text = errorText(error)
      if (/message to edit not found|message can't be edited|chat not found/i.test(text)) {
        shown.delete(key)
        lost.add(key)
        return 'lost'
      }
      if (!/message is not modified/i.test(text)) throw error
    }
    shown.set(key, content)
    return 'shown'
  }

  async function postCard(
    household: Household,
    reviews: Reviews,
    period: string,
    message: PurchaseReviewMessage,
    replaces: Card | null
  ) {
    const threadId = await topicThreadFor(
      options.householdConfigurationRepository,
      household.householdId,
      'payments'
    )
    // One claim per card: a card that was deleted names the one that replaces it.
    const sourceMessageKey = `card:${period}${replaces ? `:after:${replaces.messageId}` : ''}`
    await options.processedBotMessageRepository.deliverOnce(
      { householdId: household.householdId, source: SOURCE, sourceMessageKey },
      async () => {
        const sent = await transport.sendMessage({
          chatId: household.telegramChatId,
          threadId,
          ...message
        })
        const card = {
          chatId: household.telegramChatId,
          threadId,
          messageId: sent.telegramMessageId
        }
        try {
          await reviews.setCard({ billingPeriod: period, card })
        } catch (error) {
          // A card nobody can redraw is worse than none: take it back and try again.
          await transport
            .deleteMessage({ chatId: card.chatId, messageId: card.messageId })
            .catch(() => {})
          throw error
        }
        shown.set(`${card.chatId}:${card.messageId}`, JSON.stringify(message))
        if (replaces) lost.delete(`${replaces.chatId}:${replaces.messageId}`)
      }
    )
  }

  async function readHousehold(household: Household) {
    const members = await options.householdConfigurationRepository.listHouseholdMembers(
      household.householdId
    )
    const names = new Map(members.map((member) => [member.id, member.displayName]))
    const active = members.filter((member) => member.status === 'active')
    const desk = options.financeServiceForHousehold(household.householdId).purchaseReviews
    // Any member's view carries everyone's progress.
    const waiting = active[0]
      ? (await desk.overview(active[0].id)).filter((summary) => summary.closedForPurchases)
      : []
    return { active, desk, waiting, nameOf: (id: string) => names.get(id) ?? '—' }
  }

  const localTime = (household: Household) => now().toZonedDateTimeISO(household.timezone)

  const isDaytime = (household: Household) => {
    const { hour } = localTime(household)
    return hour >= CARD_FROM_HOUR && hour < QUIET_FROM_HOUR
  }

  async function syncCards(
    household: Household,
    waiting: readonly PurchaseReviewSummary[],
    nameOf: (memberId: string) => string
  ) {
    const { householdId, locale } = household
    const reviews = options.reviewsForHousehold(householdId)
    if (!reviews) return
    const retryAt = chatRetryAt.get(householdId)
    if (retryAt && Temporal.Instant.compare(now(), retryAt) < 0) return
    chatRetryAt.delete(householdId)
    const bills = new Map((await reviews.listBillsWithCard()).map((b) => [b.billingPeriod, b]))

    for (const summary of waiting) {
      const period = summary.billingPeriod
      const card = bills.get(period)?.card ?? null
      bills.delete(period)
      const message = buildReviewCard({ locale, summary, nameOf, ...username })
      try {
        if (card && (await redraw(card, message)) === 'shown') continue
        if (!isDaytime(household)) continue
        await postCard(household, reviews, period, message, card)
      } catch (error) {
        warn('card_failed', { householdId, period }, error)
        if (chatRefused(error)) chatRetryAt.set(householdId, now().add(CHAT_RETRY))
      }
    }

    // Cards of bills that no longer wait say so, and are then left alone.
    for (const bill of bills.values()) {
      if (bill.status !== 'released' || !bill.card) continue
      const period = bill.billingPeriod
      try {
        await redraw(
          bill.card,
          buildFinishedReviewCard({ locale, period, billComing: bill.publishPending })
        )
        if (bill.publishPending) continue
        await reviews.setCard({ billingPeriod: period, card: null })
        shown.delete(`${bill.card.chatId}:${bill.card.messageId}`)
      } catch (error) {
        warn('card_finish_failed', { householdId, period }, error)
      }
    }
  }

  /** A private message at most once per key; says whether Telegram can reach the member. */
  async function sendPrivately(
    member: HouseholdMemberRecord,
    sourceMessageKey: string,
    message: PurchaseReviewMessage & { silent?: boolean }
  ): Promise<'sent' | 'repeat' | 'unreachable'> {
    const delivery = await options.processedBotMessageRepository.deliverOnce(
      { householdId: member.householdId, source: SOURCE, sourceMessageKey },
      async () => {
        try {
          await transport.sendMessage({
            chatId: member.telegramUserId,
            threadId: null,
            ...message
          })
          return 'sent' as const
        } catch (error) {
          // Keep the claim: asking again within the day changes nothing.
          if (unreachable(error)) return 'unreachable' as const
          throw error
        }
      }
    )
    return delivery.sent ? delivery.result : 'repeat'
  }

  async function remind(
    household: Household,
    { active, desk, waiting, nameOf }: Awaited<ReturnType<typeof readHousehold>>
  ) {
    const local = localTime(household)
    if (local.hour < NUDGE_FROM_HOUR || local.hour >= QUIET_FROM_HOUR) return
    const today = local.toPlainDate()
    const { householdId } = household
    if (nudged.get(householdId)?.day !== today.toString())
      nudged.set(householdId, { day: today.toString(), keys: new Set() })
    const settled = nudged.get(householdId)!.keys

    for (const bill of waiting) {
      const period = bill.billingPeriod
      const days = Temporal.PlainDate.from(bill.closesOn).until(today, { largestUnit: 'days' }).days
      const unfinished = bill.members.filter((member) => !reviewDone(member))

      if (isNudgeDay(days)) {
        // Someone who is done can still be needed: to answer an objection or fix a purchase.
        const askEveryone = bill.broken || bill.members.some((member) => member.objections > 0)
        for (const member of active) {
          const key = `nudge:${period}:${today.toString()}:${member.id}`
          if (settled.has(key)) continue
          if (!askEveryone && !unfinished.some((entry) => entry.memberId === member.id)) continue
          try {
            const own = (await desk.overview(member.id)).find((s) => s.billingPeriod === period)
            const locale = localeOf(member)
            const nudge = own && buildReviewNudge({ locale, summary: own, ...username })
            if (!nudge) {
              settled.add(key)
              continue
            }
            const result = await sendPrivately(member, key, nudge)
            settled.add(key)
            if (result !== 'unreachable') continue
            await options.processedBotMessageRepository.deliverOnce(
              { householdId, source: SOURCE, sourceMessageKey: `mention:${period}:${member.id}` },
              async () =>
                transport.sendMessage({
                  chatId: household.telegramChatId,
                  threadId: await topicThreadFor(
                    options.householdConfigurationRepository,
                    householdId,
                    'payments'
                  ),
                  ...buildUnreachableNotice({
                    locale: household.locale,
                    period,
                    member,
                    ...username
                  })
                })
            )
          } catch (error) {
            warn('nudge_failed', { householdId, period, memberId: member.id }, error)
          }
        }
      }

      // A broken purchase has to be fixed; not waiting is no way around it.
      if (days >= STUCK_AFTER_DAYS && unfinished.length > 0 && !bill.broken) {
        for (const admin of active.filter((member) => member.isAdmin)) {
          const others = unfinished.filter((member) => member.memberId !== admin.id)
          if (others.length === 0) continue
          try {
            await sendPrivately(
              admin,
              `stuck:${period}:${admin.id}`,
              buildStuckNotice({
                locale: localeOf(admin),
                period,
                names: others.map((member) => nameOf(member.memberId)),
                ...username
              })
            )
          } catch (error) {
            warn('stuck_failed', { householdId, period, memberId: admin.id }, error)
          }
        }
      }
    }
  }

  /** One run at a time per household, so a card is never drawn from an older reading. */
  function serialized(householdId: string, work: () => Promise<void>): Promise<void> {
    const next = (chains.get(householdId) ?? Promise.resolve()).then(work).catch((error) => {
      options.logger?.error(
        { event: 'purchase_review.household_failed', householdId, error },
        'Purchase review messages failed for a household'
      )
    })
    chains.set(householdId, next)
    void next.then(() => {
      if (chains.get(householdId) === next) chains.delete(householdId)
    })
    return next
  }

  async function targets(): Promise<readonly Household[]> {
    const seen = new Set<string>()
    return (await options.householdConfigurationRepository.listHouseholdTargets()).filter(
      ({ householdId }) => !seen.has(householdId) && Boolean(seen.add(householdId))
    )
  }

  const findTarget = async (householdId: string) =>
    (await targets()).find((target) => target.householdId === householdId)

  return {
    async tick() {
      for (const household of await targets())
        await serialized(household.householdId, async () => {
          const state = await readHousehold(household)
          await syncCards(household, state.waiting, state.nameOf)
          await remind(household, state)
        })
    },

    sync(householdId) {
      return serialized(householdId, async () => {
        const household = await findTarget(householdId)
        if (!household) return
        const state = await readHousehold(household)
        await syncCards(household, state.waiting, state.nameOf)
      })
    },

    objected({ householdId, billingPeriod, purchaseId, memberId }) {
      return serialized(householdId, async () => {
        const household = await findTarget(householdId)
        if (!household) return
        const { active, desk, nameOf } = await readHousehold(household)
        const list = await desk.view({ billingPeriod, memberId })
        if (list.status !== 'pending') return
        const item = list.items.find((entry) => entry.purchaseId === purchaseId)
        const objection = item?.objections.find((entry) => entry.memberId === memberId)
        const payer = active.find((member) => member.id === item?.payerMemberId)
        if (!item || !objection || !payer || payer.id === memberId) return
        await sendPrivately(payer, `objection:${purchaseId}:${item.coreVersion}:${memberId}`, {
          ...buildObjectionNotice({
            locale: localeOf(payer),
            period: billingPeriod,
            name: nameOf(memberId),
            title: item.description,
            note: objection.note,
            ...username
          }),
          silent: !isDaytime(household)
        })
      })
    }
  }
}

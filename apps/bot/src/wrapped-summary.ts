import type { YearWrappedCharge, YearWrappedFacts, YearWrappedMoney } from '@household/ports'

// What the New Year cards tell, picked from the year's facts (HOUSEBOT-093). Pure:
// everything here is null or empty when there is nothing worth showing.

const NIGHT_ENDS_AT_HOUR = 6
const FAVOURITE_MIN_COUNT = 3
const ANONYMOUS_MIN_COUNT = 5
/** Talk this close together is one conversation; the wake gate uses the same five minutes. */
const CONVERSATION_SECONDS = 5 * 60

const word = (pattern: string) => new RegExp(`(?:^|\\P{L})(?:${pattern})(?=$|\\P{L})`, 'iu')

/** Kinds of award in the order they are given out; each goes to one member at most. */
const SPECIALTIES = {
  pets: word(
    'корм[ауы]?|наполнитель|наполнителя|кошачий|кошачья|собачий|собачья|cat food|dog food|pet food|litter'
  ),
  coffee: word('кофе|coffee|ყავა'),
  cleaning: word(
    'моющее|моющие|чистящее|чистящие|порош(?:ок|ка)|губк[аиу]|мыл[оа]|салфет(?:ки|ок)|туалетн(?:ая|ую)|отбеливатель|мусорные|тряпк[аиу]|швабр[ау]|cleaning|detergent|soap|sponges?|toilet paper|საპონი'
  ),
  sweets: word(
    'торт[аы]?|конфет[аы]?|шоколад(?:а|к[аиу])?|печень[ея]|мороженое|пирожные|пирожное|cakes?|chocolate|cookies?|ice cream|candy'
  ),
  bread: word('хлеб[а]?|лаваш[аи]?|батон[аы]?|багет[аы]?|bread|პური'),
  water: word('вод[аыу]|water|წყალი')
}
const AWARDS = [
  'purchases',
  'chores',
  'night',
  ...(Object.keys(SPECIALTIES) as (keyof typeof SPECIALTIES)[]),
  'chat'
] as const
export type WrappedAward = (typeof AWARDS)[number]
const AWARD_MIN_COUNT: Partial<Record<WrappedAward, number>> = { purchases: 5, chat: 5 }

export interface WrappedTotal {
  /** One amount per currency; just one when everything converts into the same currency. */
  totals: YearWrappedMoney[]
  /** The first month with data, YYYY-MM. */
  since: string
}

export interface WrappedNomination {
  name: string
  /** A warm title without a figure when the numbers single out nothing; `count` tells them apart. */
  award: WrappedAward | 'warm'
  count: number
}

export interface WrappedSummary {
  home: {
    since: string
    rent: WrappedTotal | null
    utilities: WrappedTotal | null
    purchases: (WrappedTotal & { count: number }) | null
    /** The agreed rent and each month it changed, first to last; null for a single month. */
    rentSteps: { period: string; money: YearWrappedMoney }[] | null
    dearestMonth: { period: string; money: YearWrappedMoney } | null
    /** The largest purchase in each currency that `purchases` is shown in. */
    biggestPurchases: { description: string | null; money: YearWrappedMoney }[]
    favourite: { description: string; count: number } | null
  } | null
  bot: {
    since: string | null
    uninvited: number
    replies: number
    named: number
    anonymous: number | null
    busiestMonth: { period: string; count: number } | null
    quotes: string[]
  } | null
  nominations: WrappedNomination[]
}

/** The cards have no emoji font, so pictographs are dropped from people's text. */
export function drawableText(value: string, maxLength: number): string {
  const text = value
    .replace(
      /\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200d|\ufe0f/gu,
      ''
    )
    .replace(/\s+/gu, ' ')
    .trim()
  const letters = [...text]
  if (letters.length <= maxLength) return text
  const cut = letters.slice(0, maxLength - 1).join('')
  // Between words when there is a space near the end, else mid-word.
  const space = cut.lastIndexOf(' ')
  return `${(space > cut.length * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/u, '')}…`
}

/** Settled amounts when all of them are in one currency, else the amounts as entered. */
function comparable(charges: readonly YearWrappedCharge[]): YearWrappedMoney[] {
  const settled = charges.flatMap((charge) => charge.settled ?? [])
  const oneCurrency = new Set(settled.map((money) => money.currency)).size === 1
  return settled.length === charges.length && oneCurrency
    ? settled
    : charges.map((charge) => charge.entered)
}

function sumByCurrency(amounts: readonly YearWrappedMoney[]): YearWrappedMoney[] {
  return [...Map.groupBy(amounts, (money) => money.currency)]
    .map(([currency, group]) => ({
      currency,
      amountMinor: group.reduce((sum, money) => sum + money.amountMinor, 0n)
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency))
}

type Dated = YearWrappedCharge & { period: string }

function totalOf(charges: readonly Dated[]): WrappedTotal | null {
  return charges.length === 0
    ? null
    : {
        totals: sumByCurrency(comparable(charges)),
        since: charges.map((charge) => charge.period).sort()[0]!
      }
}

function summarizeHome(facts: YearWrappedFacts): WrappedSummary['home'] {
  const counts = (charge: YearWrappedCharge) => charge.entered.amountMinor > 0n
  const rent = facts.months.flatMap(({ period, rent: charge }) =>
    charge ? [{ ...charge, period }] : []
  )

  const utilities = facts.months.flatMap(({ period, utilities: bills }) =>
    bills.map((bill) => ({ ...bill, period }))
  )

  const purchases = facts.purchases.filter(counts)
  const all: Dated[] = [...rent, ...utilities, ...purchases]
  const everything = totalOf(all)
  if (!everything) return null

  // As agreed, not as settled: the exchange rate moves the settled rent every month.
  const rentSteps = rent
    .map(({ period, entered }) => ({ period, money: entered }))
    .filter(
      ({ money }, index) =>
        money.amountMinor !== rent[index - 1]?.entered.amountMinor ||
        money.currency !== rent[index - 1]?.entered.currency
    )
  const months = [
    ...Map.groupBy(
      comparable(all).map((money, index) => ({ money, period: all[index]!.period })),
      (item) => item.period
    )
  ]
    .map(([period, items]) => ({
      period,
      money: sumByCurrency(items.map((item) => item.money))[0]!
    }))
    .sort((a, b) => a.period.localeCompare(b.period))

  const purchaseMoney = comparable(purchases)
  const purchaseTotal = totalOf(purchases)
  return {
    since: everything.since,
    rent: totalOf(rent),
    utilities: totalOf(utilities),
    purchases: purchaseTotal ? { ...purchaseTotal, count: purchases.length } : null,
    rentSteps: rent.length > 1 ? rentSteps : null,
    dearestMonth:
      all.every((charge) => charge.settled !== null) &&
      new Set(all.map((charge) => charge.settled?.currency)).size === 1 &&
      months.length > 1
        ? months.reduce((top, month) =>
            month.money.amountMinor > top.money.amountMinor ? month : top
          )
        : null,
    biggestPurchases: (purchaseTotal?.totals ?? []).map(({ currency }) =>
      purchases
        .map(({ description }, index) => ({ description, money: purchaseMoney[index]! }))
        .filter(({ money }) => money.currency === currency)
        .reduce((top, item) => (item.money.amountMinor > top.money.amountMinor ? item : top))
    ),
    favourite: favouritePurchase(purchases.flatMap((purchase) => purchase.description ?? []))
  }
}

/**
 * Purchases with the same first word count as one thing: «корм», «корм для кота». Case,
 * «ё», punctuation and amounts do not matter. Named as it was written most often.
 */
export function favouritePurchase(
  descriptions: readonly string[]
): { description: string; count: number } | null {
  const names = descriptions
    .map((description) =>
      description
        .toLowerCase()
        .replaceAll('ё', 'е')
        .replace(/\d+(?:[.,]\d+)?\s*(?:шт|кг|г|гр|л|мл|x|х|pcs|kg|g|l|ml)?(?=$|[^\p{L}\d])/gu, ' ')
        .replace(/[^\p{L}]+/gu, ' ')
        .trim()
    )
    .filter(Boolean)
  const mostCommon = (groups: Map<string, string[]>) =>
    [...groups].sort(
      ([nameA, a], [nameB, b]) =>
        b.length - a.length || nameA.length - nameB.length || nameA.localeCompare(nameB)
    )[0]
  const top = mostCommon(Map.groupBy(names, (name) => name.split(' ')[0]!))?.[1]
  return top && top.length >= FAVOURITE_MIN_COUNT
    ? { description: mostCommon(Map.groupBy(top, (name) => name))![0], count: top.length }
    : null
}

/**
 * How often the bot spoke up uninvited. Why it replied is not stored, so this is an
 * estimate: a reply right after a member's message, where for five minutes nobody had
 * named the bot and the bot itself had been silent. An @mention cannot be seen: it is
 * cut from the text before the message is stored.
 */
export function countUninvited(messages: YearWrappedFacts['messages']): number {
  let uninvited = 0
  const threads = Map.groupBy(
    messages.filter((message) => !message.jobTopic),
    (message) => message.threadId
  )
  for (const thread of threads.values()) {
    thread.forEach((reply, index) => {
      const trigger = thread[index - 1]
      if (!reply.isBot || !trigger || trigger.isBot || trigger.memberId === null) return
      if (reply.sentAtEpochSeconds - trigger.sentAtEpochSeconds > CONVERSATION_SECONDS) return
      const invited = thread
        .slice(0, index)
        .some(
          (message) =>
            trigger.sentAtEpochSeconds - message.sentAtEpochSeconds <= CONVERSATION_SECONDS &&
            (message.isBot || message.namesBot)
        )
      if (!invited) uninvited += 1
    })
  }
  return uninvited
}

function summarizeBot(facts: YearWrappedFacts): WrappedSummary['bot'] {
  const uninvited = countUninvited(facts.messages)
  const replies = facts.messages.filter((message) => message.isBot)
  const quotes = facts.quotes.map((quote) => drawableText(quote, 160)).filter(Boolean)
  if (!replies.length && !quotes.length) return null
  const months = [...Map.groupBy(replies, (message) => message.period)].map(([period, group]) => ({
    period,
    count: group.length
  }))
  return {
    since: replies.length ? facts.messages[0]!.period : null,
    uninvited,
    replies: replies.length,
    named: replies.length
      ? facts.messages.filter((message) => message.namesBot && message.memberId).length
      : 0,
    anonymous:
      replies.length && facts.anonymousMessages >= ANONYMOUS_MIN_COUNT
        ? facts.anonymousMessages
        : null,
    busiestMonth:
      months.length > 1
        ? months.reduce((top, month) => (month.count > top.count ? month : top))
        : null,
    quotes
  }
}

/**
 * One title per active member. The strongest in a category gets it; whoever is left
 * takes a free category they still did enough in, then a warm title with no figure, so
 * a small number is never held up against anyone.
 */
export function nominate(facts: YearWrappedFacts): WrappedNomination[] {
  const tally = (memberIds: readonly (string | null)[]) => {
    const counts = new Map<string, number>()
    for (const id of memberIds) if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
    return counts
  }
  const countsFor = (award: WrappedAward): Map<string, number> => {
    switch (award) {
      case 'purchases':
        return tally(facts.purchases.map((purchase) => purchase.recordedByMemberId))
      case 'chores':
        return new Map(facts.choresDone.map((done) => [done.memberId, done.count]))
      case 'night':
        return tally(
          facts.purchases
            .filter((purchase) => purchase.recordedHour < NIGHT_ENDS_AT_HOUR)
            .map((purchase) => purchase.recordedByMemberId)
        )
      case 'chat':
        return tally(facts.messages.filter((m) => m.namesBot).map((message) => message.memberId))
      default:
        return tally(
          facts.purchases
            .filter((purchase) => SPECIALTIES[award].test(purchase.description ?? ''))
            .map((purchase) => purchase.payerMemberId)
        )
    }
  }
  const rankings = AWARDS.map((award) => {
    const counts = countsFor(award)
    return {
      award,
      ranked: facts.members
        .map((member) => ({ id: member.id, count: counts.get(member.id) ?? 0 }))
        .filter(({ count }) => count >= (AWARD_MIN_COUNT[award] ?? 3))
        // A stable sort: equal counts stay in the members' own order.
        .sort((a, b) => b.count - a.count)
    }
  })

  const won = new Map<string, { award: WrappedAward; count: number }>()
  const given = new Set<WrappedAward>()
  for (let rank = 0; rank < facts.members.length; rank += 1) {
    for (const { award, ranked } of rankings) {
      const candidate = ranked[rank]
      if (!candidate || given.has(award) || won.has(candidate.id)) continue
      won.set(candidate.id, { award, count: candidate.count })
      given.add(award)
    }
  }
  let warm = 0
  return facts.members.map((member) => ({
    name: drawableText(member.displayName, 40) || '—',
    ...(won.get(member.id) ?? { award: 'warm' as const, count: warm++ })
  }))
}

export function summarizeYear(facts: YearWrappedFacts): WrappedSummary {
  return { home: summarizeHome(facts), bot: summarizeBot(facts), nominations: nominate(facts) }
}

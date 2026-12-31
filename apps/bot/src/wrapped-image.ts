import {
  formatAmountDisplay,
  formatDayDisplay,
  formatMoneyDisplay,
  formatMonthDisplay
} from '@household/domain'
import type { YearWrappedMoney } from '@household/ports'

import { wrappedCopy } from './i18n/wrapped'
import type { BotLocale } from './i18n'
import { card, icon, note, renderPicture, section, text, type, type IconName } from './image-kit'
import { DISPLAY_FONT, div, FONT, img, palette, type SatoriNode, type Style } from './image-render'
import { WRAPPED_GIT_STATS } from './wrapped-git-stats'
import { drawableText, type WrappedNomination, type WrappedSummary } from './wrapped-summary'

// The four New Year cards (HOUSEBOT-093): big figures in tiles, details in rows, snow
// in the corner. A card, tile or row with nothing to say is left out.

function snowflake(size: number, opacity: number, top: number, left: number): SatoriNode {
  const arm = '<path d="M12 12V2M12 5l-2.2-2M12 5l2.2-2M12 8.2 9.6 6.2M12 8.2l2.4-2"/>'
  const arms = [0, 60, 120, 180, 240, 300]
    .map((angle) => `<g transform="rotate(${angle} 12 12)">${arm}</g>`)
    .join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${palette.rent}" stroke-opacity="${opacity}" stroke-width="1" stroke-linecap="round">${arms}</svg>`
  return div({ position: 'absolute', top, left }, [
    img(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, size)
  ])
}

function shell(
  input: { kicker: string; title: readonly string[]; since?: string | null },
  children: readonly (SatoriNode | null)[]
): SatoriNode {
  return div(
    {
      width: '100%',
      flexDirection: 'column',
      gap: 12,
      padding: 16,
      backgroundColor: palette.canvas,
      fontFamily: FONT,
      color: palette.text,
      position: 'relative'
    },
    [
      snowflake(84, 0.55, 14, 372),
      snowflake(38, 0.35, 84, 322),
      snowflake(24, 0.3, 8, 306),
      snowflake(26, 0.4, 112, 440),
      div({ flexDirection: 'column', paddingLeft: 4, paddingTop: 10, paddingBottom: 14 }, [
        text(input.kicker, type.detail, { color: palette.rentInk, marginBottom: 6 }),
        ...input.title.map((line) =>
          text(line, 30, {
            fontFamily: DISPLAY_FONT,
            fontWeight: 600,
            letterSpacing: -0.6,
            lineHeight: 1.2,
            whiteSpace: 'nowrap'
          })
        ),
        ...(input.since
          ? [text(input.since, type.detail, { color: palette.muted, marginTop: 6 })]
          : [])
      ]),
      ...children.filter((child): child is SatoriNode => child !== null)
    ]
  )
}

/** Shrinks a figure to stay on one line of a half-width tile. */
function figureSize(value: string): number {
  return value.length <= 6 ? 34 : value.length <= 8 ? 28 : value.length <= 10 ? 23 : 18
}

function tile(values: string | readonly string[], label: string, color: string): SatoriNode {
  const lines = typeof values === 'string' ? [values] : values
  const size = Math.min(...lines.map(figureSize), lines.length > 1 ? 24 : 34)
  return div(
    {
      flexDirection: 'column',
      flexGrow: 1,
      flexBasis: 0,
      backgroundColor: palette.card,
      borderRadius: 20,
      padding: 16
    },
    [
      ...lines.map((value) =>
        text(value, size, {
          fontFamily: DISPLAY_FONT,
          fontWeight: 600,
          letterSpacing: -0.8,
          // One height for every size, so the labels of a pair line up.
          height: lines.length > 1 ? 32 : 42,
          alignItems: 'center',
          whiteSpace: 'nowrap',
          color
        })
      ),
      text(label, type.detail, { color: palette.muted, marginTop: 2, lineHeight: 1.25 })
    ]
  )
}

/** Tiles two in a row; an odd last one takes the whole width. */
function tiles(items: readonly (SatoriNode | null)[]): SatoriNode[] {
  const shown = items.filter((item): item is SatoriNode => item !== null)
  return Array.from({ length: Math.ceil(shown.length / 2) }, (_, index) =>
    div({ gap: 12 }, shown.slice(index * 2, index * 2 + 2))
  )
}

interface Row {
  title: string
  value: string
  detail?: string | null
}

const rule = (first: boolean): Style => (first ? {} : { borderTop: `1px solid ${palette.rule}` })

function rows(items: readonly (Row | null)[], footnote?: string): SatoriNode | null {
  const shown = items.filter((item): item is Row => item !== null)
  if (shown.length === 0) return null
  return card([
    ...shown.map((item, index) =>
      div({ flexDirection: 'column', paddingTop: 7, paddingBottom: 7, ...rule(index === 0) }, [
        div({ alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }, [
          text(item.title, type.body - 1, { flexShrink: 1, minWidth: 0 }),
          text(item.value, type.body - 1, { fontWeight: 600, flexShrink: 0 })
        ]),
        ...(item.detail
          ? [
              text(item.detail, type.detail, {
                color: palette.muted,
                marginTop: 2,
                lineHeight: 1.3,
                wordBreak: 'break-word'
              })
            ]
          : [])
      ])
    ),
    ...(footnote ? [note(footnote)] : [])
  ])
}

const count = (value: number, locale: BotLocale) =>
  formatAmountDisplay(BigInt(value) * 100n, locale)

/** Cards round to whole units: nobody needs the kopecks of a whole year. */
const money = (value: YearWrappedMoney, locale: BotLocale) =>
  formatMoneyDisplay(
    ((value.amountMinor + (value.amountMinor < 0n ? -50n : 50n)) / 100n) * 100n,
    value.currency,
    locale
  )

/** The first month as «марта», or null when the year is covered from January. */
export function partialSince(period: string, locale: BotLocale): string | null {
  return period.endsWith('-01') ? null : formatMonthDisplay(period, locale, 'genitive')
}

function homeCard(
  home: NonNullable<WrappedSummary['home']>,
  year: number,
  locale: BotLocale
): SatoriNode {
  const copy = wrappedCopy[locale]
  const amounts = (totals: readonly YearWrappedMoney[]) => totals.map((item) => money(item, locale))
  const month = (period: string) => formatMonthDisplay(period, locale)
  const since = partialSince(home.since, locale)
  const { rent, utilities, purchases, rentSteps, dearestMonth, favourite } = home
  return shell(
    {
      kicker: copy.home.kicker,
      title: copy.home.title(year),
      since: since ? copy.since(since) : null
    },
    [
      ...tiles([
        rent
          ? tile(
              amounts(rent.totals),
              copy.home.rent(partialSince(rent.since, locale)),
              palette.rent
            )
          : null,
        utilities
          ? tile(
              amounts(utilities.totals),
              copy.home.utilities(partialSince(utilities.since, locale)),
              palette.util
            )
          : null,
        purchases
          ? tile(
              count(purchases.count, locale),
              copy.home.purchases(purchases.count, partialSince(purchases.since, locale)),
              palette.buys
            )
          : null,
        purchases ? tile(amounts(purchases.totals), copy.home.spent, palette.buys) : null
      ]),
      rows([
        rentSteps
          ? {
              title: copy.home.rentAgreed,
              // Long histories use the wrapping detail line for each dated change.
              value: (rentSteps.length > 3 ? rentSteps.slice(0, 1) : rentSteps)
                .map((step) => money(step.money, locale))
                .join(' → '),
              detail:
                rentSteps.length === 1
                  ? copy.home.rentSame
                  : rentSteps.length > 3
                    ? rentSteps
                        .slice(1)
                        .map((step) => `${month(step.period)} · ${money(step.money, locale)}`)
                        .join(', ')
                    : rentSteps
                        .slice(1)
                        .map((step, index) =>
                          copy.home.rentStep(
                            step.money.currency === rentSteps[index]!.money.currency
                              ? step.money.amountMinor > rentSteps[index]!.money.amountMinor
                              : null,
                            formatMonthDisplay(step.period, locale, 'genitive')
                          )
                        )
                        .join(', ')
            }
          : null,
        dearestMonth
          ? {
              title: copy.home.dearestMonth,
              value: `${month(dearestMonth.period)} · ${money(dearestMonth.money, locale)}`
            }
          : null,
        ...home.biggestPurchases.map((purchase) => ({
          title: copy.home.biggestPurchase,
          value: money(purchase.money, locale),
          detail: drawableText(purchase.description ?? '', 70)
        })),
        favourite
          ? {
              title: copy.home.favourite,
              value: copy.home.timesBought(favourite.count),
              detail: drawableText(favourite.description, 70)
            }
          : null
      ])
    ]
  )
}

function botCard(bot: NonNullable<WrappedSummary['bot']>, locale: BotLocale): SatoriNode {
  const copy = wrappedCopy[locale]
  const since = bot.since && partialSince(bot.since, locale)
  return shell(
    {
      kicker: copy.bot.kicker,
      title: bot.uninvited ? copy.bot.title : copy.bot.invitedTitle,
      since: since ? copy.since(since) : null
    },
    [
      ...tiles([
        bot.uninvited
          ? tile(
              `≈ ${count(bot.uninvited, locale)}`,
              copy.bot.uninvited(bot.uninvited),
              palette.danger
            )
          : null,
        bot.replies
          ? tile(count(bot.replies, locale), copy.bot.replies(bot.replies), palette.rent)
          : null,
        bot.named > 0
          ? tile(count(bot.named, locale), copy.bot.named(bot.named), palette.buys)
          : null,
        bot.anonymous
          ? tile(count(bot.anonymous, locale), copy.bot.anonymous(bot.anonymous), palette.util)
          : null
      ]),
      bot.quotes.length > 0
        ? card([
            section({ title: copy.bot.quotes, tone: 'rent' }, true),
            ...bot.quotes.map((quote) =>
              div({ gap: 12, paddingTop: 6, paddingBottom: 8 }, [
                div({ width: 3, borderRadius: 2, backgroundColor: palette.rent, flexShrink: 0 }),
                text(quote, type.body - 1, {
                  flexGrow: 1,
                  flexBasis: 0,
                  minWidth: 0,
                  lineHeight: 1.35,
                  wordBreak: 'break-word'
                })
              ])
            )
          ])
        : null,
      bot.busiestMonth || bot.uninvited
        ? card([
            ...(bot.busiestMonth
              ? [
                  div({ justifyContent: 'space-between', paddingTop: 7, paddingBottom: 5 }, [
                    text(copy.bot.busiestMonth, type.body - 1),
                    text(formatMonthDisplay(bot.busiestMonth.period, locale), type.body - 1, {
                      fontWeight: 600
                    })
                  ])
                ]
              : []),
            ...(bot.uninvited ? [note(copy.bot.note)] : [])
          ])
        : null
    ]
  )
}

const awardLook: Record<WrappedNomination['award'], [IconName, string, string]> = {
  purchases: ['archive', palette.buysInk, palette.buysSoft],
  chores: ['chores', palette.utilInk, palette.utilSoft],
  night: ['night', palette.rentInk, palette.rentSoft],
  pets: ['pets', palette.utilInk, palette.utilSoft],
  coffee: ['coffee', palette.utilInk, palette.utilSoft],
  cleaning: ['cleaning', palette.rentInk, palette.rentSoft],
  sweets: ['sweets', palette.dangerInk, palette.dangerSoft],
  bread: ['bread', palette.utilInk, palette.utilSoft],
  water: ['water', palette.rentInk, palette.rentSoft],
  chat: ['chat', palette.buysInk, palette.buysSoft],
  warm: ['heart', palette.dangerInk, palette.dangerSoft]
}

function nominationsCard(nominations: readonly WrappedNomination[], locale: BotLocale): SatoriNode {
  const copy = wrappedCopy[locale]
  return shell(
    {
      kicker: copy.nominations.kicker,
      title: copy.nominations.title,
      since: String(WRAPPED_GIT_STATS.year)
    },
    [
      card([
        ...nominations.map(({ name, award, count: figure }, index) => {
          const [title, detail] =
            award === 'warm'
              ? copy.nominations.warm[figure % copy.nominations.warm.length]!
              : [copy.nominations.awards[award][0], copy.nominations.awards[award][1](figure)]
          const [look, ink, soft] = awardLook[award]
          return div(
            {
              gap: 14,
              alignItems: 'center',
              paddingTop: 12,
              paddingBottom: 12,
              ...rule(index === 0)
            },
            [
              div(
                {
                  width: 46,
                  height: 46,
                  borderRadius: 23,
                  flexShrink: 0,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: soft
                },
                [icon(look, ink, 24)]
              ),
              div({ flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0, gap: 2 }, [
                text(name, type.amount - 1, { fontWeight: 600, wordBreak: 'break-word' }),
                text(title, type.body - 1, { color: ink }),
                text(detail, type.detail, { color: palette.muted, lineHeight: 1.3 })
              ])
            ]
          )
        }),
        note(copy.nominations.note)
      ])
    ]
  )
}

function repairsCard(locale: BotLocale): SatoriNode {
  const copy = wrappedCopy[locale].repairs
  const git = WRAPPED_GIT_STATS
  return shell(
    {
      kicker: copy.kicker,
      title: copy.title
    },
    [
      div(
        { flexDirection: 'column', gap: 4, paddingLeft: 4 },
        copy.intro(git.commits, git.days).map((line) => text(line, type.detail))
      ),
      ...tiles([
        tile(count(git.fixes, locale), copy.fixes(git.fixes), palette.danger),
        tile(count(git.features, locale), copy.features(git.features), palette.buys),
        tile(count(git.commits, locale), copy.commits(git.commits), palette.rent),
        tile(count(git.nightCommits, locale), copy.night, palette.util)
      ]),
      rows(
        [
          { title: copy.linesAdded, value: count(git.linesAdded, locale) },
          { title: copy.linesDeleted, value: count(git.linesDeleted, locale) },
          {
            title: copy.record(formatDayDisplay(git.recordDay, locale)),
            value: copy.recordCommits(git.recordCommits)
          },
          { title: copy.botFixes, value: copy.timesFixed(git.botFixes) },
          { title: copy.appFixes, value: copy.timesFixed(git.appFixes) }
        ],
        copy.note
      )
    ]
  )
}

export function wrappedCardTrees(
  summary: WrappedSummary,
  locale: BotLocale
): [string, SatoriNode | null][] {
  return [
    ['1-home', summary.home ? homeCard(summary.home, WRAPPED_GIT_STATS.year, locale) : null],
    ['2-bot', summary.bot ? botCard(summary.bot, locale) : null],
    [
      '3-nominations',
      summary.nominations.length > 0 ? nominationsCard(summary.nominations, locale) : null
    ],
    ['4-repairs', repairsCard(locale)]
  ]
}

export async function renderWrappedCards(
  summary: WrappedSummary,
  locale: BotLocale,
  options: { onMissingGlyphs?: ((segments: string[]) => void) | undefined } = {}
): Promise<{ name: string; png: Uint8Array }[]> {
  const rendered: { name: string; png: Uint8Array }[] = []
  for (const [name, tree] of wrappedCardTrees(summary, locale)) {
    if (tree)
      rendered.push({
        name,
        png: await renderPicture(tree, { ...options, background: palette.canvas })
      })
  }
  return rendered
}

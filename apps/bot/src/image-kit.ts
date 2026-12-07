import {
  DISPLAY_FONT,
  div,
  FONT,
  img,
  palette,
  renderPng,
  tabular,
  type SatoriNode,
  type Style
} from './image-render'

// The bot's picture components: every image it sends is built from these, so they all
// share the mini app's dark look, type scale and spacing. Pictures are laid out narrow
// on purpose: Telegram shrinks them into a chat bubble, and a narrow layout keeps the
// text readable there without opening the picture.

/** Layout width in CSS pixels; the PNG is always 1440 pixels wide. */
export const LAYOUT_WIDTH = 480

/**
 * One scale for every picture, in CSS pixels at LAYOUT_WIDTH. Onest's tabular figures
 * are spaced wide, so only number columns use them; standalone amounts do not.
 */
export const type = {
  title: 24,
  heading: 19,
  body: 18,
  detail: 15.5,
  figure: 18,
  amount: 22,
  total: 26
}

export type Tone = 'util' | 'rent' | 'buys' | 'danger' | 'neutral'

const toneColors: Record<Tone, { solid: string; soft: string; ink: string }> = {
  util: { solid: palette.util, soft: palette.utilSoft, ink: palette.utilInk },
  rent: { solid: palette.rent, soft: palette.rentSoft, ink: palette.rentInk },
  buys: { solid: palette.buys, soft: palette.buysSoft, ink: palette.buysInk },
  danger: { solid: palette.danger, soft: palette.dangerSoft, ink: palette.dangerInk },
  neutral: { solid: palette.muted, soft: palette.elevated, ink: palette.muted }
}

// Icons from lucide (lucide.dev, ISC), the set the mini app uses: drawn as SVG, since
// the pictures have no emoji font.
const ICON_PATHS = {
  share:
    '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  purchases:
    '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
  carry:
    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  treat:
    '<path d="M5.8 11.3 2 22l10.7-3.79"/><path d="M4 3h.01"/><path d="M22 8h.01"/><path d="M15 2h.01"/><path d="M22 20h.01"/><path d="m22 2-2.24.75a2.9 2.9 0 0 0-1.96 3.12c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10"/><path d="M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2Z"/>'
} as const

export type IconName = keyof typeof ICON_PATHS

export function icon(name: IconName, color: string, size: number): SatoriNode {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name]}</svg>`
  return img(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, size)
}

const ellipsis: Style = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }

export function text(value: string, size: number, style: Style = {}): SatoriNode {
  return div({ fontSize: size, color: palette.text, ...style }, value)
}

/** Takes the free width of a row and cuts its text with an ellipsis. */
function grow(value: string, size: number, style: Style = {}): SatoriNode {
  return text(value, size, { flexGrow: 1, flexBasis: 0, minWidth: 0, ...ellipsis, ...style })
}

/** A right-aligned number in a fixed-width column. */
export function figure(
  value: string,
  size: number,
  columnWidth: number,
  style: Style = {}
): SatoriNode {
  return text(value, size, {
    width: columnWidth,
    flexShrink: 0,
    justifyContent: 'flex-end',
    ...tabular,
    ...style
  })
}

/** The whole picture: a heading, then its cards. */
export function page(
  input: { title: string; subtitle?: string | null; tone?: Tone },
  children: readonly (SatoriNode | null)[]
): SatoriNode {
  const tone = toneColors[input.tone ?? 'neutral']
  return div(
    {
      width: '100%',
      flexDirection: 'column',
      gap: 12,
      padding: 16,
      backgroundColor: palette.canvas,
      fontFamily: FONT,
      color: palette.text
    },
    [
      div({ flexDirection: 'column', paddingLeft: 4, paddingRight: 4, paddingBottom: 2 }, [
        div({ alignItems: 'center', gap: 10 }, [
          ...(input.tone
            ? [div({ width: 10, height: 10, borderRadius: 5, backgroundColor: tone.solid })]
            : []),
          text(input.title, type.title, {
            fontFamily: DISPLAY_FONT,
            fontWeight: 600,
            letterSpacing: -0.4
          })
        ]),
        ...(input.subtitle
          ? [text(input.subtitle, type.detail, { color: palette.muted, marginTop: 4 })]
          : [])
      ]),
      ...children.filter((child): child is SatoriNode => child !== null)
    ]
  )
}

export function card(children: readonly (SatoriNode | null)[]): SatoriNode {
  return div(
    {
      flexDirection: 'column',
      backgroundColor: palette.card,
      borderRadius: 20,
      paddingTop: 6,
      paddingBottom: 8,
      paddingLeft: 16,
      paddingRight: 16
    },
    children.filter((child): child is SatoriNode => child !== null)
  )
}

/** A one-off event set apart from the cards: a tinted block with a line or two. */
export function banner(input: {
  tone: Tone
  icon?: IconName
  lines: readonly { title: string; detail?: string }[]
}) {
  const tone = toneColors[input.tone]
  return div(
    {
      flexDirection: 'column',
      gap: 8,
      backgroundColor: tone.soft,
      borderRadius: 20,
      paddingTop: 12,
      paddingBottom: 12,
      paddingLeft: 16,
      paddingRight: 16
    },
    input.lines.map((line) =>
      div({ alignItems: 'center', gap: 12 }, [
        ...(input.icon ? [icon(input.icon, tone.ink, 26)] : []),
        div({ flexDirection: 'column', gap: 2, flexGrow: 1, flexBasis: 0, minWidth: 0 }, [
          text(line.title, type.body, { fontWeight: 600, color: tone.ink }),
          ...(line.detail ? [text(line.detail, type.detail, { color: palette.muted })] : [])
        ])
      ])
    )
  )
}

/** A figure with an icon for what it is, in a pill: the icon says it, not a word. */
export function iconFigure(input: {
  icon: IconName | null
  /** Text in place of an icon, such as «≈». */
  mark?: string
  value: string
  color: string
  plain?: boolean
}): SatoriNode {
  return div(
    {
      height: 28,
      borderRadius: 14,
      paddingLeft: input.plain ? 2 : 8,
      paddingRight: input.plain ? 2 : 10,
      gap: 5,
      alignItems: 'center',
      ...(input.plain ? {} : { backgroundColor: palette.elevated })
    },
    [
      ...(input.icon ? [icon(input.icon, input.color, 17)] : []),
      ...(input.mark ? [text(input.mark, type.detail, { color: input.color })] : []),
      text(input.value, type.detail, { color: input.plain ? palette.faint : palette.text })
    ]
  )
}

/** What the icons of a card stand for, said once under its rows. */
export function legend(
  items: readonly { icon: IconName | null; mark?: string; color: string; label: string }[]
): SatoriNode {
  return div(
    {
      flexWrap: 'wrap',
      gap: 14,
      rowGap: 6,
      marginTop: 4,
      paddingTop: 10,
      paddingBottom: 4,
      borderTop: `1px solid ${palette.rule}`
    },
    items.map((item) =>
      div({ alignItems: 'center', gap: 5 }, [
        ...(item.icon ? [icon(item.icon, item.color, 15)] : []),
        ...(item.mark ? [text(item.mark, type.detail - 1, { color: item.color })] : []),
        text(item.label, type.detail - 1, { color: palette.muted })
      ])
    )
  )
}

/** A card's own heading, with optional column labels on the right. */
export function section(
  input: { title: string; tone?: Tone; columns?: readonly { label: string; width: number }[] },
  first = false
): SatoriNode {
  return div({ alignItems: 'flex-end', paddingTop: first ? 8 : 14, paddingBottom: 6 }, [
    grow(input.title, type.heading, {
      fontWeight: 600,
      color: input.tone ? toneColors[input.tone].ink : palette.text
    }),
    ...(input.columns ?? []).map((column) =>
      figure(column.label, type.detail - 1.5, column.width, {
        color: palette.faint,
        whiteSpace: 'nowrap'
      })
    )
  ])
}

export function chip(input: { tone: Tone; label: string; amount?: string }): SatoriNode {
  const tone = toneColors[input.tone]
  return div(
    {
      height: 28,
      borderRadius: 14,
      paddingLeft: 10,
      paddingRight: 10,
      gap: 6,
      alignItems: 'center',
      backgroundColor: tone.soft
    },
    [
      div({ fontSize: type.detail - 1, color: tone.ink }, input.label),
      ...(input.amount
        ? [div({ fontSize: type.detail - 1, fontWeight: 600, color: palette.text }, input.amount)]
        : [])
    ]
  )
}

export type MemberStatus = { label: string; tone: Tone } | null

/**
 * A person and what they owe: name and amount on top, then chips, a muted line that
 * explains the amount, and a note.
 */
export function memberRow(
  input: {
    name: string
    amount: string
    status?: MemberStatus
    chips?: readonly SatoriNode[]
    detail?: string | null
    note?: string | null
    /** Greyed out: a figure kept for reference, no longer current. */
    muted?: boolean
  },
  first = false
): SatoriNode {
  const ink = input.muted ? palette.muted : palette.text
  const statusColor = input.status ? toneColors[input.status.tone].solid : ink
  return div(
    {
      flexDirection: 'column',
      gap: 4,
      paddingTop: 10,
      paddingBottom: 10,
      ...(first ? {} : { borderTop: `1px solid ${palette.rule}` })
    },
    [
      div({ alignItems: 'baseline' }, [
        grow(input.name, type.amount - 1, { fontWeight: 600, paddingRight: 8, color: ink }),
        ...(input.status
          ? [
              text(input.status.label, type.detail, {
                color: statusColor,
                marginRight: 10,
                flexShrink: 0
              })
            ]
          : []),
        text(input.amount, type.amount, {
          fontWeight: 600,
          flexShrink: 0,
          color: input.status?.tone === 'buys' ? statusColor : ink
        })
      ]),
      ...(input.chips && input.chips.length > 0
        ? [div({ flexWrap: 'wrap', gap: 6, marginTop: 2 }, [...input.chips])]
        : []),
      ...(input.detail ? [text(input.detail, type.detail, { color: palette.muted })] : []),
      ...(input.note
        ? [text(input.note, type.detail, { color: palette.faint, lineHeight: 1.3 })]
        : [])
    ]
  )
}

/** One line of a list: a title with a muted aside, then right-aligned figures. */
export function listRow(input: {
  title: string
  aside?: string | null
  figures: readonly { value: string; width: number; strong?: boolean }[]
  detail?: string | null
}): SatoriNode {
  return div(
    {
      flexDirection: 'column',
      borderTop: `1px solid ${palette.rule}`,
      paddingTop: 6,
      paddingBottom: 6
    },
    [
      div({ alignItems: 'baseline' }, [
        div({ flexGrow: 1, flexBasis: 0, minWidth: 0, alignItems: 'baseline', gap: 8 }, [
          text(input.title, type.body - 1, { flexShrink: 1, minWidth: 0, ...ellipsis }),
          ...(input.aside
            ? [text(input.aside, type.detail - 1, { color: palette.faint, flexShrink: 0 })]
            : [])
        ]),
        ...input.figures.map((item) =>
          figure(
            item.value,
            type.figure - 1,
            item.width,
            item.strong ? { fontWeight: 600 } : { color: palette.muted }
          )
        )
      ]),
      ...(input.detail
        ? [text(input.detail, type.detail - 1, { color: palette.faint, marginTop: 2 })]
        : [])
    ]
  )
}

/** A muted remark under a card's rows. */
export function note(value: string): SatoriNode {
  return text(value, type.detail - 1, {
    color: palette.faint,
    lineHeight: 1.35,
    paddingTop: 4,
    paddingBottom: 4
  })
}

/** The grand total at the bottom of a picture. */
export function total(label: string, value: string): SatoriNode {
  return div(
    {
      justifyContent: 'space-between',
      alignItems: 'baseline',
      paddingTop: 4,
      paddingLeft: 6,
      paddingRight: 6
    },
    [text(label, type.body, { color: palette.muted }), text(value, type.total, { fontWeight: 600 })]
  )
}

export async function renderPicture(
  tree: SatoriNode,
  options: { onMissingGlyphs?: ((segments: string[]) => void) | undefined } = {}
): Promise<Uint8Array> {
  return renderPng(tree, { width: LAYOUT_WIDTH, onMissingGlyphs: options.onMissingGlyphs })
}

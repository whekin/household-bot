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
    '<path d="M5.8 11.3 2 22l10.7-3.79"/><path d="M4 3h.01"/><path d="M22 8h.01"/><path d="M15 2h.01"/><path d="M22 20h.01"/><path d="m22 2-2.24.75a2.9 2.9 0 0 0-1.96 3.12c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10"/><path d="M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2Z"/>',
  archive:
    '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  chores:
    '<path d="m16 22-1-4"/><path d="M19 14a1 1 0 0 0 1-1v-1a2 2 0 0 0-2-2h-3a1 1 0 0 1-1-1V4a2 2 0 0 0-4 0v5a1 1 0 0 1-1 1H6a2 2 0 0 0-2 2v1a1 1 0 0 0 1 1"/><path d="M19 14H5l-1.973 6.767A1 1 0 0 0 4 22h16a1 1 0 0 0 .973-1.233z"/><path d="m8 22 1-4"/>',
  night:
    '<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/>',
  pets: '<circle cx="11" cy="4" r="2"/><circle cx="18" cy="8" r="2"/><circle cx="20" cy="16" r="2"/><path d="M9 10a5 5 0 0 1 5 5v3.5a3.5 3.5 0 0 1-6.84 1.045Q6.52 17.48 4.46 16.84A3.5 3.5 0 0 1 5.5 10Z"/>',
  coffee:
    '<path d="M10 2v2"/><path d="M14 2v2"/><path d="M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1"/><path d="M6 2v2"/>',
  cleaning:
    '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/>',
  sweets:
    '<path d="M16 13H3"/><path d="M16 17H3"/><path d="m7.2 7.9-3.388 2.5A2 2 0 0 0 3 12.01V20a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-8.654c0-2-2.44-6.026-6.44-8.026a1 1 0 0 0-1.082.057L10.4 5.6"/><circle cx="9" cy="7" r="2"/>',
  bread:
    '<path d="M10.2 18H4.774a1.5 1.5 0 0 1-1.352-.97 11 11 0 0 1 .132-6.487"/><path d="M18 10.2V4.774a1.5 1.5 0 0 0-.97-1.352 11 11 0 0 0-6.486.132"/><path d="M18 5a4 3 0 0 1 4 3 2 2 0 0 1-2 2 10 10 0 0 0-5.139 1.42"/><path d="M5 18a3 4 0 0 0 3 4 2 2 0 0 0 2-2 10 10 0 0 1 1.42-5.14"/><path d="M8.709 2.554a10 10 0 0 0-6.155 6.155 1.5 1.5 0 0 0 .676 1.626l9.807 5.42a2 2 0 0 0 2.718-2.718l-5.42-9.807a1.5 1.5 0 0 0-1.626-.676"/>',
  water:
    '<path d="M7 16.3c2.2 0 4-1.83 4-4.05 0-1.16-.57-2.26-1.71-3.19S7.29 6.75 7 5.3c-.29 1.45-1.14 2.84-2.29 3.76S3 11.1 3 12.25c0 2.22 1.8 4.05 4 4.05z"/><path d="M12.56 6.6A10.97 10.97 0 0 0 14 3.02c.5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a6.98 6.98 0 0 1-11.91 4.97"/>',
  chat: '<path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719"/>',
  heart:
    '<path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5"/>'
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
  options: {
    background?: string
    onMissingGlyphs?: ((segments: string[]) => void) | undefined
  } = {}
): Promise<Uint8Array> {
  return renderPng(tree, { ...options, width: LAYOUT_WIDTH })
}

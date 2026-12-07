import type { OverdueDigestImageView } from './overdue-digest-content'
import { div, FONT, renderPng, tabular, type SatoriNode } from './image-render'

const WIDTH = 720

const color = {
  canvas: '#F4F5F7',
  card: '#FFFFFF',
  border: '#E5E7EB',
  text: '#111827',
  muted: '#6B7280',
  rentBg: '#EEF2FF',
  rentText: '#4338CA',
  utilitiesBg: '#FFF7ED',
  utilitiesText: '#C2410C',
  moreBg: '#F3F4F6'
}

function chip(input: { kind: 'rent' | 'utilities' | 'more'; label: string; amount?: string }) {
  const palette =
    input.kind === 'rent'
      ? { bg: color.rentBg, text: color.rentText }
      : input.kind === 'utilities'
        ? { bg: color.utilitiesBg, text: color.utilitiesText }
        : { bg: color.moreBg, text: color.muted }
  return div(
    {
      height: 34,
      borderRadius: 17,
      paddingLeft: 12,
      paddingRight: 12,
      gap: 8,
      alignItems: 'center',
      backgroundColor: palette.bg
    },
    [
      div({ fontSize: 15, color: palette.text }, input.label),
      ...(input.amount
        ? [div({ fontSize: 15, fontWeight: 600, color: color.text, ...tabular }, input.amount)]
        : [])
    ]
  )
}

function tree(view: OverdueDigestImageView): SatoriNode {
  const memberCards = view.members.map((member) =>
    div(
      {
        flexDirection: 'column',
        gap: 12,
        backgroundColor: color.card,
        border: `1px solid ${color.border}`,
        borderRadius: 18,
        paddingTop: 18,
        paddingBottom: 18,
        paddingLeft: 20,
        paddingRight: 20
      },
      [
        div({ justifyContent: 'space-between', alignItems: 'center' }, [
          div(
            {
              fontSize: 20,
              fontWeight: 600,
              color: color.text,
              maxWidth: 440,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            },
            member.name
          ),
          div({ fontSize: 20, fontWeight: 600, color: color.text, ...tabular }, member.total)
        ]),
        div({ flexWrap: 'wrap', gap: 8 }, [
          ...member.chips.map((item) => chip(item)),
          ...(member.moreChips > 0 ? [chip({ kind: 'more', label: `+${member.moreChips}` })] : [])
        ])
      ]
    )
  )

  return div(
    {
      width: '100%',
      flexDirection: 'column',
      gap: 14,
      padding: 28,
      backgroundColor: color.canvas,
      fontFamily: FONT
    },
    [
      div({ flexDirection: 'column' }, [
        div({ fontSize: 30, fontWeight: 600, color: color.text, letterSpacing: -0.3 }, view.title),
        div({ fontSize: 17, color: color.muted, marginTop: 2 }, view.dateLabel)
      ]),
      ...memberCards,
      ...(view.moreMembers > 0
        ? [div({ fontSize: 15, color: color.muted, paddingLeft: 4 }, `+${view.moreMembers}`)]
        : []),
      div(
        {
          justifyContent: 'space-between',
          alignItems: 'center',
          borderTop: `1px solid ${color.border}`,
          paddingTop: 14,
          paddingLeft: 4,
          paddingRight: 4
        },
        [
          div({ fontSize: 17, color: color.muted }, view.totalLabel),
          div({ fontSize: 26, fontWeight: 600, color: color.text, ...tabular }, view.total)
        ]
      )
    ]
  )
}

export async function renderOverdueDigestImage(
  view: OverdueDigestImageView,
  options: { onMissingGlyphs?: (segments: string[]) => void } = {}
): Promise<Uint8Array> {
  return renderPng(tree(view), { width: WIDTH, onMissingGlyphs: options.onMissingGlyphs })
}

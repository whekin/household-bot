import resvgWasmPath from '@resvg/resvg-wasm/index_bg.wasm' with { type: 'file' }

import regularFontPath from '../assets/fonts/NotoSans-Regular.ttf' with { type: 'file' }
import semiBoldFontPath from '../assets/fonts/NotoSans-SemiBold.ttf' with { type: 'file' }
import type { OverdueDigestImageView } from './overdue-digest-content'

// The image is drawn by code from the same numbers as the caption, never generated:
// money figures must be exact. satori lays out a node tree into SVG (text becomes
// paths, so no fonts are needed after it) and resvg turns that SVG into a PNG.

const WIDTH = 720
const SCALE = 2
const FONT = 'Noto Sans'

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

type Style = Record<string, string | number>
interface SatoriNode {
  type: 'div'
  props: { style: Style; children?: string | SatoriNode | (string | SatoriNode)[] }
}

function div(style: Style, children?: SatoriNode['props']['children']): SatoriNode {
  return {
    type: 'div',
    // border-box: satori otherwise adds padding outside the declared width.
    props: {
      style: { display: 'flex', boxSizing: 'border-box', ...style },
      ...(children === undefined ? {} : { children })
    }
  }
}

const tabular = { fontFeatureSettings: '"tnum" 1' }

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

async function readAsset(path: string): Promise<ArrayBuffer> {
  // Bundled, the import is a path relative to the bundle; from source, an absolute one.
  return Bun.file(new URL(path, import.meta.url)).arrayBuffer()
}

let ready: Promise<{
  satori: typeof import('satori').default
  Resvg: typeof import('@resvg/resvg-wasm').Resvg
  fonts: { name: string; data: ArrayBuffer; weight: 400 | 600; style: 'normal' }[]
}> | null = null

function load() {
  ready ??= (async () => {
    const [satori, resvg, regular, semiBold, wasm] = await Promise.all([
      import('satori'),
      import('@resvg/resvg-wasm'),
      readAsset(regularFontPath),
      readAsset(semiBoldFontPath),
      readAsset(resvgWasmPath)
    ])
    await resvg.initWasm(wasm)
    return {
      satori: satori.default,
      Resvg: resvg.Resvg,
      fonts: [
        { name: FONT, data: regular, weight: 400 as const, style: 'normal' as const },
        { name: FONT, data: semiBold, weight: 600 as const, style: 'normal' as const }
      ]
    }
  })().catch((error: unknown) => {
    ready = null
    throw error
  })
  return ready
}

export async function renderOverdueDigestImage(
  view: OverdueDigestImageView,
  options: { onMissingGlyphs?: (segments: string[]) => void } = {}
): Promise<Uint8Array> {
  const { satori, Resvg, fonts } = await load()
  const missing: string[] = []
  const svg = await satori(tree(view) as never, {
    width: WIDTH,
    fonts,
    loadAdditionalAsset: async (_code: string, segment: string) => {
      missing.push(segment)
      return []
    }
  })
  if (missing.length > 0) options.onMissingGlyphs?.(missing)
  return new Resvg(svg, { fitTo: { mode: 'zoom', value: SCALE } }).render().asPng()
}

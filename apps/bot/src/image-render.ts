import resvgWasmPath from '@resvg/resvg-wasm/index_bg.wasm' with { type: 'file' }

import georgianRegularFontPath from '../assets/fonts/NotoSansGeorgian-Regular.ttf' with { type: 'file' }
import georgianSemiBoldFontPath from '../assets/fonts/NotoSansGeorgian-SemiBold.ttf' with { type: 'file' }
import regularFontPath from '../assets/fonts/NotoSans-Regular.ttf' with { type: 'file' }
import semiBoldFontPath from '../assets/fonts/NotoSans-SemiBold.ttf' with { type: 'file' }
import onestRegularFontPath from '../assets/fonts/Onest-Regular.ttf' with { type: 'file' }
import onestSemiBoldFontPath from '../assets/fonts/Onest-SemiBold.ttf' with { type: 'file' }
import unboundedSemiBoldFontPath from '../assets/fonts/Unbounded-SemiBold.ttf' with { type: 'file' }

// Images the bot sends are drawn by code from the same numbers as their captions,
// never generated: money figures must be exact. satori lays out a node tree into SVG
// (text becomes paths, so no fonts are needed after it) and resvg turns that SVG into
// a PNG.

// The mini app's type: Onest for text, Unbounded for headings. Noto fills in what they
// lack, such as the lari sign; purchase titles come from chat messages, and the
// household writes some in Georgian.
export const FONT = 'Onest'
export const DISPLAY_FONT = 'Unbounded'
const FALLBACK_FONT = 'Noto Sans'
const GEORGIAN_FONT = 'Noto Sans Georgian'
/** Every picture comes out this many pixels wide, whatever its layout width. */
const OUTPUT_WIDTH = 1440

/**
 * The mini app's dark theme. Telegram shows a picture as is, so it cannot follow the
 * viewer's theme; dark reads well in both.
 */
export const palette = {
  canvas: '#0F0F12',
  card: '#1A1A1F',
  elevated: '#24242B',
  rule: '#2A2A31',
  text: '#F4F2EC',
  muted: '#B8B5AD',
  faint: '#807D76',
  util: '#FFB547',
  utilSoft: '#3A2C12',
  utilInk: '#FFD38A',
  rent: '#8EA4FF',
  rentSoft: '#1E2647',
  rentInk: '#C3CFFF',
  buys: '#4FD187',
  buysSoft: '#15331F',
  buysInk: '#A5E8BD',
  danger: '#FF6B6B',
  dangerSoft: '#3B1517',
  dangerInk: '#FFB4B0'
}

export type Style = Record<string, string | number>
export type SatoriNode =
  | {
      type: 'div'
      props: { style: Style; children?: string | SatoriNode | (string | SatoriNode)[] }
    }
  | { type: 'img'; props: { src: string; width: number; height: number; style: Style } }

/** A picture inside a picture: an icon drawn from a data URI. */
export function img(src: string, size: number, style: Style = {}): SatoriNode {
  return {
    type: 'img',
    props: { src, width: size, height: size, style: { flexShrink: 0, ...style } }
  }
}

export function div(
  style: Style,
  children?: string | SatoriNode | (string | SatoriNode)[]
): SatoriNode {
  return {
    type: 'div',
    // border-box: satori otherwise adds padding outside the declared width.
    props: {
      style: { display: 'flex', boxSizing: 'border-box', ...style },
      ...(children === undefined ? {} : { children })
    }
  }
}

export const tabular = { fontFeatureSettings: '"tnum" 1' }

async function readAsset(path: string): Promise<ArrayBuffer> {
  // Bundled, the import is a path relative to the bundle; from source, an absolute one.
  return Bun.file(new URL(path, import.meta.url)).arrayBuffer()
}

type FontEntry = { name: string; data: ArrayBuffer; weight: 400 | 600; style: 'normal' }

let ready: Promise<{
  satori: typeof import('satori').default
  Resvg: typeof import('@resvg/resvg-wasm').Resvg
  fonts: FontEntry[]
}> | null = null

function load() {
  ready ??= (async () => {
    const [
      satori,
      resvg,
      onestRegular,
      onestSemiBold,
      unboundedSemiBold,
      regular,
      semiBold,
      georgianRegular,
      georgianSemiBold,
      wasm
    ] = await Promise.all([
      import('satori'),
      import('@resvg/resvg-wasm'),
      readAsset(onestRegularFontPath),
      readAsset(onestSemiBoldFontPath),
      readAsset(unboundedSemiBoldFontPath),
      readAsset(regularFontPath),
      readAsset(semiBoldFontPath),
      readAsset(georgianRegularFontPath),
      readAsset(georgianSemiBoldFontPath),
      readAsset(resvgWasmPath)
    ])
    await resvg.initWasm(wasm)
    const font = (name: string, data: ArrayBuffer, weight: 400 | 600): FontEntry => ({
      name,
      data,
      weight,
      style: 'normal'
    })
    return {
      satori: satori.default,
      Resvg: resvg.Resvg,
      fonts: [
        font(FONT, onestRegular, 400),
        font(FONT, onestSemiBold, 600),
        font(DISPLAY_FONT, unboundedSemiBold, 600),
        font(FALLBACK_FONT, regular, 400),
        font(FALLBACK_FONT, semiBold, 600),
        font(GEORGIAN_FONT, georgianRegular, 400),
        font(GEORGIAN_FONT, georgianSemiBold, 600)
      ]
    }
  })().catch((error: unknown) => {
    ready = null
    throw error
  })
  return ready
}

/**
 * Lays out `tree` at `width` CSS pixels and returns a PNG 1440 pixels wide. A narrow
 * layout width makes text larger in the chat, where Telegram scales the picture down.
 */
export async function renderPng(
  tree: SatoriNode,
  options: {
    width: number
    background?: string
    onMissingGlyphs?: ((segments: string[]) => void) | undefined
  }
): Promise<Uint8Array> {
  const { satori, Resvg, fonts } = await load()
  const missing: string[] = []
  const svg = await satori(tree as never, {
    width: options.width,
    fonts,
    loadAdditionalAsset: async (_code: string, segment: string) => {
      missing.push(segment)
      return []
    }
  })
  if (missing.length > 0) options.onMissingGlyphs?.(missing)
  return (
    // A fractional height leaves the last pixel row see-through, a pale line in the chat.
    new Resvg(svg, {
      fitTo: { mode: 'width', value: OUTPUT_WIDTH },
      ...(options.background ? { background: options.background } : {})
    })
      .render()
      .asPng()
  )
}

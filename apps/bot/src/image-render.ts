import resvgWasmPath from '@resvg/resvg-wasm/index_bg.wasm' with { type: 'file' }

import georgianRegularFontPath from '../assets/fonts/NotoSansGeorgian-Regular.ttf' with { type: 'file' }
import georgianSemiBoldFontPath from '../assets/fonts/NotoSansGeorgian-SemiBold.ttf' with { type: 'file' }
import regularFontPath from '../assets/fonts/NotoSans-Regular.ttf' with { type: 'file' }
import semiBoldFontPath from '../assets/fonts/NotoSans-SemiBold.ttf' with { type: 'file' }

// Images the bot sends are drawn by code from the same numbers as their captions,
// never generated: money figures must be exact. satori lays out a node tree into SVG
// (text becomes paths, so no fonts are needed after it) and resvg turns that SVG into
// a PNG.

export const FONT = 'Noto Sans'
// Purchase titles come from chat messages, and the household writes some in Georgian.
const GEORGIAN_FONT = 'Noto Sans Georgian'
const SCALE = 2

export type Style = Record<string, string | number>
export interface SatoriNode {
  type: 'div'
  props: { style: Style; children?: string | SatoriNode | (string | SatoriNode)[] }
}

export function div(style: Style, children?: SatoriNode['props']['children']): SatoriNode {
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
    const [satori, resvg, regular, semiBold, georgianRegular, georgianSemiBold, wasm] =
      await Promise.all([
        import('satori'),
        import('@resvg/resvg-wasm'),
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
        font(FONT, regular, 400),
        font(FONT, semiBold, 600),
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

/** Lays out `tree` at `width` CSS pixels and returns a PNG at twice that width. */
export async function renderPng(
  tree: SatoriNode,
  options: { width: number; onMissingGlyphs?: ((segments: string[]) => void) | undefined }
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
  return new Resvg(svg, { fitTo: { mode: 'zoom', value: SCALE } }).render().asPng()
}

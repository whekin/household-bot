// Renders a sample digest image: `bun apps/bot/src/overdue-digest-preview.ts out.png`.
// Used to iterate on the design, and in the container to prove fonts and WASM load
// from the bundle.
import { renderOverdueDigestImage } from './overdue-digest-image'

const sample = {
  title: 'Не оплачено',
  dateLabel: 'на 6 декабря',
  totalLabel: 'Всего',
  total: '806.42 ₾',
  members: [
    {
      name: 'Алиса',
      total: '236.21 ₾',
      chips: [
        { kind: 'utilities' as const, label: 'коммуналка · ноябрь', amount: '116.21 ₾' },
        { kind: 'utilities' as const, label: 'коммуналка · декабрь', amount: '120 ₾' }
      ],
      moreChips: 0,
      detail: 'Коммуналка: доля 100.91 ₾ + покупки 54.25 ₾ − перенос 35.16 ₾'
    },
    {
      name: 'Дима',
      total: '570.21 ₾',
      chips: [
        { kind: 'rent' as const, label: 'аренда · ноябрь', amount: '454 ₾' },
        { kind: 'utilities' as const, label: 'коммуналка · декабрь', amount: '116.21 ₾' }
      ],
      moreChips: 0,
      detail: null
    }
  ],
  moreMembers: 0
}

const missing: string[] = []
const png = await renderOverdueDigestImage(sample, { onMissingGlyphs: (s) => missing.push(...s) })
const view = new DataView(png.buffer, png.byteOffset)
console.log(
  `PNG ${view.getUint32(16)}x${view.getUint32(20)} ${png.byteLength} bytes${missing.length ? ` missing glyphs: ${missing.join('')}` : ''}`
)
if (process.argv[2]) await Bun.write(process.argv[2], png)

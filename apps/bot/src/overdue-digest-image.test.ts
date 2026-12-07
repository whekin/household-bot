import { expect, test } from 'bun:test'

import { renderOverdueDigestImage } from './overdue-digest-image'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function dimensions(png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

const member = (name: string) => ({
  name,
  total: '236.21 ₾',
  chips: [
    { kind: 'utilities' as const, label: 'коммуналка · ноябрь', amount: '116.21 ₾' },
    { kind: 'rent' as const, label: 'аренда · декабрь', amount: '454 ₾' }
  ],
  moreChips: 0,
  detail: 'Коммуналка: доля 100.91 ₾ + покупки 54.25 ₾ − перенос 21.22 ₾'
})

test('renders Cyrillic, the lari sign and middle dots without missing glyphs', async () => {
  const missing: string[] = []
  const png = await renderOverdueDigestImage(
    {
      title: 'Не оплачено',
      dateLabel: 'на 6 декабря',
      totalLabel: 'Всего',
      total: '690.21 ₾',
      members: [member('Алиса'), member('Дима')],
      moreMembers: 0
    },
    { onMissingGlyphs: (segments) => missing.push(...segments) }
  )

  expect(Array.from(png.subarray(0, 8))).toEqual(PNG_SIGNATURE)
  expect(dimensions(png).width).toBe(1440)
  expect(missing).toEqual([])
}, 30_000)

test('a long name and many members still render to a sane size', async () => {
  const png = await renderOverdueDigestImage({
    title: 'Unpaid',
    dateLabel: 'as of December 6',
    totalLabel: 'Total',
    total: '9999.99 ₾',
    members: Array.from({ length: 8 }, (_, index) =>
      member(`${'Очень длинное имя участника '.repeat(3)}${index}`)
    ),
    moreMembers: 12
  })

  const { width, height } = dimensions(png)
  expect(width).toBe(1440)
  // Telegram photos need width + height <= 10000 and a ratio within 20.
  expect(width + height).toBeLessThan(10_000)
  expect(height / width).toBeLessThan(20)
}, 30_000)

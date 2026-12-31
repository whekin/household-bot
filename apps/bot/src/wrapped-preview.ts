// Draws the New Year cards and prints the greeting, without Telegram or a database:
//
//   bun apps/bot/src/wrapped-preview.ts [--stats facts.json] [--out dir] [--locale ru|en]
//
// The JSON is YearWrappedFacts with `amountMinor` as strings; without it, a made-up house.
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { parseArgs } from 'node:util'

import type { YearWrappedFacts } from '@household/ports'

import { buildWrappedGreeting } from './wrapped'
import { renderWrappedCards } from './wrapped-image'
import { sampleFacts } from './wrapped.test-fixture'
import { summarizeYear } from './wrapped-summary'

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    stats: { type: 'string' },
    // Real numbers must not land in the repository, which is public.
    out: { type: 'string', default: `${tmpdir()}/wrapped-preview` },
    locale: { type: 'string', default: 'ru' }
  }
})
const facts = values.stats
  ? (JSON.parse(await Bun.file(values.stats).text(), (key, value) =>
      key === 'amountMinor' ? BigInt(value) : value
    ) as YearWrappedFacts)
  : sampleFacts()
const locale = values.locale === 'en' ? 'en' : 'ru'

const summary = summarizeYear(facts)
const missing: string[] = []
await mkdir(values.out, { recursive: true })
for (const { name, png } of await renderWrappedCards(summary, locale, {
  onMissingGlyphs: (segments) => missing.push(...segments)
})) {
  await Bun.write(`${values.out}/${name}.png`, png)
  console.log(`${values.out}/${name}.png`)
}
if (missing.length > 0) console.log(`Missing glyphs: ${missing.join(' ')}`)
console.log(`\n${buildWrappedGreeting(locale).text}`)

import assert from 'node:assert/strict'
import { matchUtilityImageBills, previewUtilityBillImport } from '@household/application'
import {
  AI_DEFAULT_MODEL,
  AI_MAX_MONTHLY_LIMIT_MICRO_USD,
  AI_MODELS,
  isAiModel,
  type AiBudgetState
} from '@household/domain'
import { createOpenAiClient } from '../../apps/bot/src/openai-client'
import { createOpenAiUtilityImageRecognizer } from '../../apps/bot/src/openai-utility-image-recognizer'

// Opt-in image replay only: no Telegram calls, database connection or finance writes.
const paths = process.argv.slice(2)
if (!paths.length || !process.env.OPENAI_API_KEY)
  throw new Error('Usage: OPENAI_API_KEY=... bun run scripts/e2e/utility-screenshot.ts IMAGE...')
const mainModel = process.env.AI_MODEL?.trim() || AI_DEFAULT_MODEL
assert(isAiModel(mainModel), `AI_MODEL must be one of ${AI_MODELS.join(', ')}`)
// This run has no database, so its spend is not part of the bot's budget.
const state: AiBudgetState = {
  mainModel,
  monthlyLimitMicroUsd: AI_MAX_MONTHLY_LIMIT_MICRO_USD,
  revision: 0,
  monthSpentMicroUsd: 0n,
  daySpentMicroUsd: 0n
}
const recognize = createOpenAiUtilityImageRecognizer({
  client: createOpenAiClient({
    apiKey: process.env.OPENAI_API_KEY,
    budget: {
      getState: async () => state,
      reserve: async (today, decide) => ({ decision: decide(state), revision: 0, day: today() }),
      settle: async () => {},
      updateSettings: async () => {},
      reportOnce: async () => false
    }
  }),
  timeoutMs: 60000
})
const categories = [
  ['electricity', 'Electricity'],
  ['cleaning', 'Cleaning'],
  ['gas_water', 'Gas (Water)'],
  ['internet', 'Internet']
].map(([slug, name], i) => ({
  id: `sample-${i}`,
  householdId: 'sample',
  slug: slug!,
  name: name!,
  sortOrder: i,
  isActive: true
}))
for (const path of paths) {
  const file = Bun.file(path)
  assert(file.size <= 10 * 1024 * 1024, 'Image exceeds 10 MiB')
  const recognition = await recognize({
    data: new Uint8Array(await file.arrayBuffer()),
    mimeType: path.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg'
  })
  assert.equal(recognition.kind, 'utility_balances')
  const matched = matchUtilityImageBills(recognition, categories)
  assert.deepEqual(matched.issues, [])
  const preview = previewUtilityBillImport('2026-10', matched.entries, {
    revision: 'sample',
    closed: false,
    hasPayments: false,
    paidByBillId: {},
    categories,
    bills: []
  })
  console.log(
    JSON.stringify({
      image: path.split('/').at(-1),
      entries: preview.entries,
      totalMajor: preview.totalMajor
    })
  )
}

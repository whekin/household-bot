import { describe, expect, test } from 'bun:test'

import { getBotRuntimeConfig } from './config'

const read = (env: Record<string, string>) =>
  getBotRuntimeConfig({
    TELEGRAM_BOT_TOKEN: 'token',
    TELEGRAM_WEBHOOK_SECRET: 'secret',
    ...env
  } as unknown as NodeJS.ProcessEnv)

describe('New Year post settings', () => {
  test('are off when unset or blank, as the compose file passes them', () => {
    for (const env of [
      {},
      { NEW_YEAR_WRAPPED_AT: '', NEW_YEAR_GREETING_AT: ' ', NEW_YEAR_WRAPPED_QUOTE_APPROVALS: ' ' }
    ]) {
      const runtime = read(env)
      expect(runtime.newYearWrappedAt).toBeUndefined()
      expect(runtime.newYearGreetingAt).toBeUndefined()
      expect(runtime.newYearWrappedQuoteApprovals).toEqual([])
    }
  })

  test('read the moment and the quotes', () => {
    const approvals = [crypto.randomUUID(), crypto.randomUUID()].map((id) => ({
      id,
      sha256: new Bun.CryptoHasher('sha256').update(id).digest('hex')
    }))
    const runtime = read({
      NEW_YEAR_WRAPPED_AT: '2026-12-31T18:00:00+04:00',
      NEW_YEAR_GREETING_AT: '2027-01-01T00:00:00+04:00',
      NEW_YEAR_WRAPPED_QUOTE_APPROVALS: approvals
        .map(({ id, sha256 }) => [id, sha256].join(':'))
        .join(', ')
    })
    expect(runtime.newYearWrappedAt?.toString()).toBe('2026-12-31T14:00:00Z')
    expect(runtime.newYearGreetingAt?.toString()).toBe('2026-12-31T20:00:00Z')
    expect(runtime.newYearWrappedQuoteApprovals).toEqual(approvals)
  })

  test('requires both instants and checks the Tbilisi year boundary even in UTC', () => {
    const album = { NEW_YEAR_WRAPPED_AT: '2026-12-31T14:00:00Z' }
    const greeting = { NEW_YEAR_GREETING_AT: '2026-12-31T20:00:00Z' }
    expect(() => read({ ...album, ...greeting })).not.toThrow()
    expect(() => read(album)).toThrow('NEW_YEAR_GREETING_AT')
    for (const [value, valid] of [
      ['2027-01-01T05:59:59+04:00', false],
      ['2027-01-01T06:00:00+04:00', true],
      ['2027-01-01T13:00:00+04:00', true],
      ['2027-01-01T18:00:00+04:00', true],
      ['2027-01-01T18:00:01+04:00', false]
    ] as const) {
      const late = expect(() => read({ ...greeting, NEW_YEAR_WRAPPED_AT: value }))
      if (valid) late.not.toThrow()
      else late.toThrow('NEW_YEAR_WRAPPED_AT')
    }
    expect(() => read(greeting)).toThrow('NEW_YEAR_WRAPPED_AT')
    for (const value of ['2027-01-01T00:00:00', '2026-12-31T19:59:59Z', '2027-01-01T00:00:00Z']) {
      expect(() => read({ ...album, NEW_YEAR_GREETING_AT: value })).toThrow('NEW_YEAR_GREETING_AT')
    }
    expect(() => read({ ...greeting, NEW_YEAR_WRAPPED_AT: greeting.NEW_YEAR_GREETING_AT })).toThrow(
      'NEW_YEAR_WRAPPED_AT'
    )
  })

  test('refuse a moment without an offset, a bad ID and a fourth quote', () => {
    for (const value of ['2026-12-31T18:00:00', '2026-12-31', 'soon']) {
      expect(() => read({ NEW_YEAR_WRAPPED_AT: value })).toThrow('Invalid NEW_YEAR_WRAPPED_AT')
    }
    const id = crypto.randomUUID()
    expect(read({ NEW_YEAR_WRAPPED_QUOTE_IDS: id }).newYearWrappedQuoteApprovals).toEqual([])
    for (const value of [id, id + ':bad', '42']) {
      expect(() => read({ NEW_YEAR_WRAPPED_QUOTE_APPROVALS: value })).toThrow('UUID:SHA256')
    }
    expect(() =>
      read({
        NEW_YEAR_WRAPPED_QUOTE_APPROVALS: Array.from({ length: 4 }, () => crypto.randomUUID()).join(
          ','
        )
      })
    ).toThrow('at most 3')
  })
})

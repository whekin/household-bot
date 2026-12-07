import { describe, expect, test } from 'bun:test'

import { parseStatementRoute, statementHash } from './statement-route'

const id = '4f6c1a2e-9b7d-4c3e-8a1f-2b3c4d5e6f70'

describe('parseStatementRoute', () => {
  test('reads bot start params', () => {
    expect(parseStatementRoute('statement')).toEqual({ memberId: null, period: null })
    expect(parseStatementRoute(`statement_${id}`)).toEqual({ memberId: id, period: null })
    expect(parseStatementRoute(`statement_${id}_2026-11`)).toEqual({
      memberId: id,
      period: '2026-11'
    })
  })

  test('reads its own hash', () => {
    expect(parseStatementRoute(`#statement/${id}/2026-11`)).toEqual({
      memberId: id,
      period: '2026-11'
    })
  })

  test('ignores anything else', () => {
    expect(parseStatementRoute(null)).toBeNull()
    expect(parseStatementRoute('')).toBeNull()
    expect(parseStatementRoute('join_abc')).toBeNull()
    expect(parseStatementRoute('#month')).toBeNull()
    expect(parseStatementRoute('statements')).toBeNull()
    expect(parseStatementRoute(`statement_${id}_2026-13`)).toBeNull()
    expect(parseStatementRoute(`statement_${id}_2026-11_extra`)).toBeNull()
  })
})

describe('statementHash', () => {
  test('round-trips through the parser', () => {
    for (const route of [
      { memberId: null, period: null },
      { memberId: id, period: null },
      { memberId: id, period: '2026-11' }
    ]) {
      expect(parseStatementRoute(statementHash(route))).toEqual(route)
    }
  })

  test('drops a month without a member', () => {
    expect(statementHash({ memberId: null, period: '2026-11' })).toBe('#statement')
  })
})

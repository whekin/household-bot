import { describe, expect, test } from 'bun:test'

import { parseReviewRoute, reviewHash } from './review-route'

describe('review links', () => {
  test('reads the bot button and the app hash', () => {
    expect(parseReviewRoute('review_2026-12')).toBe('2026-12')
    expect(parseReviewRoute('#review/2027-01')).toBe('2027-01')
    expect(parseReviewRoute(reviewHash('2026-12'))).toBe('2026-12')
  })

  test('ignores everything else', () => {
    for (const value of [
      null,
      undefined,
      '',
      'review',
      'review_2026-13',
      'review_2026-1',
      'chores'
    ])
      expect(parseReviewRoute(value)).toBeNull()
    expect(parseReviewRoute('review_2026-12_x')).toBeNull()
  })
})

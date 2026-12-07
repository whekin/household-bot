import { describe, expect, test } from 'bun:test'

import { DOMAIN_ERROR_CODE, DomainError } from './errors'
import { BillingPeriod, purchaseBillingPeriod } from './billing-period'
import { Temporal } from './time'

describe('BillingPeriod', () => {
  test('parses canonical YYYY-MM format', () => {
    const period = BillingPeriod.fromString('2026-03')

    expect(period.year).toBe(2026)
    expect(period.month).toBe(3)
    expect(period.toString()).toBe('2026-03')
  })

  test('rejects malformed format', () => {
    expect(() => BillingPeriod.fromString('2026/03')).toThrow(
      new DomainError(
        DOMAIN_ERROR_CODE.INVALID_BILLING_PERIOD,
        'Billing period must match YYYY-MM: 2026/03'
      )
    )
  })

  test('navigates next and previous correctly', () => {
    const december = BillingPeriod.from(2026, 12)

    expect(december.next().toString()).toBe('2027-01')
    expect(december.previous().toString()).toBe('2026-11')
  })

  test('compares periods', () => {
    const left = BillingPeriod.from(2026, 3)
    const right = BillingPeriod.from(2026, 4)

    expect(left.compare(right)).toBe(-1)
    expect(right.compare(left)).toBe(1)
    expect(left.compare(BillingPeriod.from(2026, 3))).toBe(0)
  })

  test('a purchase goes into the bill that is still open when it is recorded', () => {
    const at = (iso: string, closeDay: number) =>
      purchaseBillingPeriod({
        recordedAt: Temporal.Instant.from(iso),
        timezone: 'Asia/Tbilisi',
        closeDay
      }).toString()

    // Bills close on the 1st: everything recorded in November waits for December's bill.
    expect(at('2026-11-27T08:00:00Z', 1)).toBe('2026-12')
    expect(at('2026-12-07T08:00:00Z', 1)).toBe('2027-01')
    // Closing on the 5th: before it, this month's bill; from it, the next one.
    expect(at('2026-12-04T19:59:59Z', 5)).toBe('2026-12') // 23:59 in Tbilisi
    expect(at('2026-12-04T20:00:00Z', 5)).toBe('2027-01') // midnight on the 5th there
    // A close day past the month's end means its last day.
    expect(at('2027-02-27T12:00:00Z', 31)).toBe('2027-02')
    expect(at('2027-02-28T12:00:00Z', 31)).toBe('2027-03')
  })
})

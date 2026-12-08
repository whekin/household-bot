/// <reference types="bun" />

import { describe, expect, test } from 'bun:test'

import {
  computePaymentPrefill,
  canEditLedgerEntry,
  percentageStringToBasisPoints,
  purchaseDraftForEntry,
  rebalancePurchaseSplit,
  validatePurchaseDraft,
  type PurchaseDraft
} from './ledger-helpers'
import type { MiniAppDashboard } from '../api'
import { dashboard, period } from '../test/dashboard-fixtures'

function purchaseLedgerEntry(
  input: Partial<MiniAppDashboard['ledger'][number]> = {}
): MiniAppDashboard['ledger'][number] {
  return {
    id: 'purchase-1',
    kind: 'purchase',
    title: 'Kettle',
    memberId: 'member-a',
    paymentKind: null,
    amountMajor: '30.00',
    currency: 'GEL',
    displayAmountMajor: '30.00',
    displayCurrency: 'GEL',
    fxRateMicros: null,
    fxEffectiveDate: null,
    actorDisplayName: 'Alice',
    occurredAt: '2026-07-10T12:00:00Z',
    createdByMemberId: 'member-a',
    billingPeriod: '2026-07',
    hasRecordedAllocations: false,
    ...input
  }
}

describe('purchaseDraftForEntry', () => {
  test('lists active members missing from the purchase, unticked, so an admin can add them', () => {
    const draft = purchaseDraftForEntry(
      purchaseLedgerEntry({
        purchaseParticipants: [
          {
            memberId: 'member-a',
            included: true,
            shareAmountMajor: null,
            displayShareAmountMajor: null
          },
          {
            memberId: 'member-b',
            included: false,
            shareAmountMajor: null,
            displayShareAmountMajor: null
          }
        ]
      }),
      [
        { memberId: 'member-a', status: 'active' },
        { memberId: 'member-b', status: 'active' },
        { memberId: 'member-c', status: 'active' },
        { memberId: 'member-d', status: 'left' }
      ]
    )

    expect(draft.participants.map((item) => [item.memberId, item.included])).toEqual([
      ['member-a', true],
      ['member-b', false],
      ['member-c', false]
    ])
  })
})

describe('canEditLedgerEntry', () => {
  test('allows an administrator to edit any ledger entry', () => {
    expect(
      canEditLedgerEntry({
        entry: purchaseLedgerEntry({
          createdByMemberId: 'member-other',
          billingPeriod: '2026-06',
          hasRecordedAllocations: true
        }),
        currentMemberId: 'member-a',
        isAdmin: true,
        openPeriod: '2026-07'
      })
    ).toBe(true)
  })

  test('allows a member to edit their current unallocated purchase', () => {
    expect(
      canEditLedgerEntry({
        entry: purchaseLedgerEntry(),
        currentMemberId: 'member-a',
        isAdmin: false,
        openPeriod: '2026-07'
      })
    ).toBe(true)
  })

  test('lets a member edit a purchase that waits for the next bill', () => {
    expect(
      canEditLedgerEntry({
        entry: purchaseLedgerEntry({ billingPeriod: '2026-08' }),
        currentMemberId: 'member-a',
        isAdmin: false,
        openPeriod: '2026-07'
      })
    ).toBe(true)
  })

  test('rejects non-owner, historical, and allocated member edits', () => {
    const variants = [
      purchaseLedgerEntry({ createdByMemberId: 'member-other' }),
      purchaseLedgerEntry({ billingPeriod: '2026-06' }),
      purchaseLedgerEntry({ hasRecordedAllocations: true })
    ]

    expect(
      variants.map((entry) =>
        canEditLedgerEntry({
          entry,
          currentMemberId: 'member-a',
          isAdmin: false,
          openPeriod: '2026-07'
        })
      )
    ).toEqual([false, false, false])
  })
})

describe('percentageStringToBasisPoints', () => {
  test('parses decimal percentages without floating-point math', () => {
    expect(percentageStringToBasisPoints('12.34')).toBe(1234n)
    expect(percentageStringToBasisPoints('12,3')).toBe(1230n)
    expect(percentageStringToBasisPoints('.5')).toBe(50n)
    expect(percentageStringToBasisPoints('33.333')).toBe(3333n)
    expect(percentageStringToBasisPoints('33.335')).toBe(3334n)
    expect(percentageStringToBasisPoints('100')).toBe(10000n)
  })

  test('fails closed for invalid or negative percentages', () => {
    expect(percentageStringToBasisPoints('-1')).toBe(0n)
    expect(percentageStringToBasisPoints('abc')).toBe(0n)
  })
})

function customPurchaseDraft(
  participants: PurchaseDraft['participants'],
  amountMajor = '30.00'
): PurchaseDraft {
  return {
    description: 'groceries',
    amountMajor,
    currency: 'GEL',
    occurredOn: '2026-05-31',
    payerMemberId: 'member-a',
    splitMode: 'custom_amounts',
    splitInputMode: 'exact',
    participants
  }
}

describe('custom purchase draft split validation', () => {
  test('auto-excludes zero-share participants created by rebalance', () => {
    const draft = customPurchaseDraft([
      {
        memberId: 'member-a',
        included: true,
        shareAmountMajor: '15.00',
        sharePercentage: ''
      },
      {
        memberId: 'member-b',
        included: true,
        shareAmountMajor: '15.00',
        sharePercentage: '',
        isAutoCalculated: true
      }
    ])

    const rebalanced = rebalancePurchaseSplit(draft, 'member-a', '30.00')

    expect(rebalanced.participants).toEqual([
      {
        memberId: 'member-a',
        included: true,
        shareAmountMajor: '30.00',
        sharePercentage: '100.00',
        lastUpdatedAt: expect.any(Number),
        isAutoCalculated: false
      },
      {
        memberId: 'member-b',
        included: false,
        shareAmountMajor: '0.00',
        sharePercentage: '',
        isAutoCalculated: true
      }
    ])
    expect(validatePurchaseDraft(rebalanced)).toEqual({
      valid: true,
      remainingMinor: 0n
    })
  })

  test('rejects included zero shares before sending a custom split', () => {
    const draft = customPurchaseDraft([
      {
        memberId: 'member-a',
        included: true,
        shareAmountMajor: '30.00',
        sharePercentage: '100.00'
      },
      {
        memberId: 'member-b',
        included: true,
        shareAmountMajor: '0.00',
        sharePercentage: ''
      }
    ])

    expect(validatePurchaseDraft(draft)).toEqual({
      valid: false,
      error: 'Included shares must be positive',
      remainingMinor: 0n
    })
  })
})

describe('computePaymentPrefill', () => {
  test('suggests what is left, rent ahead included, and never a 0.00 to erase', () => {
    const due = dashboard({ paymentPeriods: [period('2026-10', { utilities: '55.33' })] })
    expect(computePaymentPrefill(due, 'me', 'utilities', '2026-10')).toBe('55.33')
    expect(computePaymentPrefill(due, 'me', 'rent', '2026-10')).toBe('800.00')
    expect(computePaymentPrefill(due, 'me', 'rent', '2026-09')).toBe('')

    due.rentBillingState.memberSummaries[0]!.remainingMajor = '0.00'
    expect(computePaymentPrefill(due, 'me', 'rent', '2026-10')).toBe('')
  })
})

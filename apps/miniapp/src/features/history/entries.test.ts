import { describe, expect, test } from 'bun:test'

import type { MiniAppDashboard } from '../../api'
import { purchaseDraftForEntry } from '../../lib/ledger-helpers'
import { dictionary } from '../../i18n'
import { entryTitle, purchaseShareForMember } from './entries'

// $10.01 bought in dollars, counted as ₾27.03 in the bill; Bob chipped in $5.00.
const dollarPurchase: MiniAppDashboard['ledger'][number] = {
  id: 'purchase-usd',
  kind: 'purchase',
  title: 'Charger',
  memberId: 'alice',
  paymentKind: null,
  amountMajor: '10.01',
  currency: 'USD',
  displayAmountMajor: '27.03',
  displayCurrency: 'GEL',
  fxRateMicros: '2700000',
  fxEffectiveDate: '2026-03-10',
  actorDisplayName: 'Alice',
  occurredAt: '2026-03-10T12:00:00Z',
  createdByMemberId: 'alice',
  billingPeriod: '2026-03',
  hasRecordedAllocations: false,
  payerMemberId: 'alice',
  purchaseSplitMode: 'custom_amounts',
  purchaseParticipants: [
    {
      memberId: 'alice',
      included: true,
      shareAmountMajor: '5.01',
      displayShareAmountMajor: '13.53'
    },
    { memberId: 'bob', included: true, shareAmountMajor: '5.00', displayShareAmountMajor: '13.50' }
  ]
}

describe('a purchase in another currency', () => {
  test('shows each share as the bill counts it', () => {
    expect(purchaseShareForMember(dollarPurchase, 'bob')).toBe('13.50')
    expect(purchaseShareForMember(dollarPurchase, 'alice')).toBe('13.53')
  })

  test('edits each share as it was entered', () => {
    const draft = purchaseDraftForEntry(dollarPurchase)
    expect(draft.currency).toBe('USD')
    expect(draft.participants.map((participant) => participant.shareAmountMajor)).toEqual([
      '5.01',
      '5.00'
    ])
  })
})

test('utility names survive the merged dictionary alongside the purchase month label', () => {
  const bill = { ...dollarPurchase, kind: 'utility' as const, title: 'GWP' }
  expect(entryTitle(bill, dictionary.en)).toBe('GWP bill')
  expect(entryTitle(bill, dictionary.ru)).toBe('Счёт: GWP')
  expect(dictionary.ru.purchaseBillMonthLabel).toBe('В счёте за')
})

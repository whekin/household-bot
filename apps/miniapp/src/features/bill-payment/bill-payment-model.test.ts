import { describe, expect, test } from 'bun:test'

import { billPaymentSplit } from './bill-payment-model'

describe('billPaymentSplit', () => {
  test('gas paid well beyond a small share: the share closes, the rest needs an answer', () => {
    expect(billPaymentSplit({ paidMinor: 8066n, owedMinor: 236n, billLeftMinor: 28066n })).toEqual({
      towardShareMinor: 236n,
      owedAfterMinor: 0n,
      beyondMinor: 7830n,
      billLeftAfterMinor: 20000n,
      overBill: false
    })
  })

  test('less than one owes leaves the rest of the month, with nothing beyond', () => {
    expect(billPaymentSplit({ paidMinor: 3000n, owedMinor: 5000n, billLeftMinor: 9000n })).toEqual({
      towardShareMinor: 3000n,
      owedAfterMinor: 2000n,
      beyondMinor: 0n,
      billLeftAfterMinor: 6000n,
      overBill: false
    })
  })

  test('nothing owed: all of it is beyond; past the bill it cannot be saved', () => {
    expect(billPaymentSplit({ paidMinor: 5000n, owedMinor: 0n, billLeftMinor: 4000n })).toEqual({
      towardShareMinor: 0n,
      owedAfterMinor: 0n,
      beyondMinor: 5000n,
      billLeftAfterMinor: 0n,
      overBill: true
    })
  })
})

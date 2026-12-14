import { createPurchaseReviewDesk, type PurchaseReviewDesk } from '@household/application'

/** A household that does not review purchases, for tests of everything else. */
export function purchaseReviewsOff(): PurchaseReviewDesk {
  const unused = async () => {
    throw new Error('Purchase review is off in this test')
  }
  return createPurchaseReviewDesk({
    reviews: undefined,
    context: async () => ({
      enabled: false,
      openPeriod: null,
      acceptingPeriod: '2026-01',
      members: []
    }),
    refreshBill: unused,
    positionOptions: unused,
    previewPosition: unused,
    changePosition: unused,
    settledPurchaseIds: unused,
    postpone: unused
  })
}

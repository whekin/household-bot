import { billingPeriodLockDate, type FinanceCommandService } from '@household/application'
import { BillingPeriod, nowInstant, type Instant } from '@household/domain'
import type { PurchaseReviewRepository } from '@household/ports'
import type { PaymentInstructionPublisher } from './payment-instruction-publisher'
import type { LivePaymentCardService } from './live-payment-cards'

/** Revisit held bills even if nobody opens the app. Publication uses the same
 * durable key as bill entry and retries until an instruction exists. */
export async function deliverReviewedBills(input: {
  householdId: string
  reviews: Pick<PurchaseReviewRepository, 'listOutstandingBills' | 'getBill' | 'setPublishPending'>
  finance: Pick<FinanceCommandService, 'generateDashboard'>
  publisher: PaymentInstructionPublisher
  cards?: Pick<LivePaymentCardService, 'refresh'>
  at?: Instant
}) {
  for (const bill of await input.reviews.listOutstandingBills()) {
    const period = bill.billingPeriod
    const dashboard = await input.finance.generateDashboard(period)
    if (!dashboard || dashboard.purchaseReview) continue
    const released = await input.reviews.getBill(period)
    if (!released?.publishPending || released.status !== 'released') continue
    const kind = dashboard.paymentBalanceAdjustmentPolicy === 'rent' ? 'rent' : 'utilities'
    const today = (input.at ?? nowInstant()).toZonedDateTimeISO(dashboard.timezone).toPlainDate()
    const day = kind === 'rent' ? dashboard.rentWarningDay : dashboard.utilitiesReminderDay
    if (today.toString() < billingPeriodLockDate(BillingPeriod.fromString(period), day).toString())
      continue
    // Keep waiting for entries this month. A finished month with no charges
    // has no instruction to post and must be allowed to archive.
    const summary = dashboard.paymentPeriods?.find((row) => row.period === period)
    const empty =
      kind === 'utilities'
        ? summary?.utilityTotal.amountMinor === 0n
        : dashboard.rentDisplayAmount.amountMinor === 0n
    if (empty) {
      if (period < today.toString().slice(0, 7))
        await input.reviews.setPublishPending({ billingPeriod: period, publishPending: false })
      continue
    }
    if (kind === 'utilities' && !dashboard.utilityBillingPlan?.categories.length) continue
    const target = { householdId: input.householdId, period, kind } as const
    await input.cards?.refresh({ ...target, dashboard })
    const sent = await input.publisher.sendPaymentInstruction(target)
    if (sent.status === 'sent' || sent.status === 'skipped_duplicate')
      await input.reviews.setPublishPending({ billingPeriod: period, publishPending: false })
  }
}

import { expect, test } from 'bun:test'
import { instantFromIso } from '@household/domain'
import { deliverReviewedBills } from './purchase-review-delivery'
import { utilitiesDashboard } from './utilities-dashboard.test-fixture'

test('failed release stays queued until delivery succeeds, even across worker restarts', async () => {
  const at = instantFromIso('2026-12-09T08:00:00Z')
  const bill = {
    billingPeriod: '2026-12',
    status: 'released' as const,
    releasedAt: at,
    publishPending: true,
    card: null
  }
  let attempts = 0
  const tick = () =>
    deliverReviewedBills({
      householdId: 'a',
      at,
      reviews: {
        listOutstandingBills: async () => (bill.publishPending ? [bill] : []),
        getBill: async () => bill,
        setPublishPending: async (args) => {
          bill.publishPending = args.publishPending
        }
      },
      finance: {
        generateDashboard: async () => ({
          ...utilitiesDashboard(),
          timezone: 'Asia/Tbilisi',
          utilitiesReminderDay: 1,
          paymentBalanceAdjustmentPolicy: 'utilities'
        })
      },
      publisher: {
        sendPaymentInstruction: async () => {
          attempts++
          if (attempts === 1) throw new Error('Unavailable')
          return { status: 'sent' }
        }
      }
    })
  await expect(tick()).rejects.toThrow('Unavailable')
  expect(bill.publishPending).toBe(true)
  await tick()
  await tick()
  expect(attempts).toBe(2)
  expect(bill.publishPending).toBe(false)
})

test('an empty month can still receive bills until rollover and never posts a zero instruction', async () => {
  const bill = {
    billingPeriod: '2026-12',
    status: 'released' as const,
    releasedAt: instantFromIso('2026-12-01T10:00:00Z'),
    publishPending: true,
    card: null
  }
  const base = utilitiesDashboard()
  const tick = (date: string) =>
    deliverReviewedBills({
      at: instantFromIso(date),
      householdId: 'h',
      reviews: {
        listOutstandingBills: async () => [bill],
        getBill: async () => bill,
        setPublishPending: async ({ publishPending }) => {
          bill.publishPending = publishPending
        }
      },
      finance: {
        generateDashboard: async () => ({
          ...base,
          timezone: 'Asia/Tbilisi',
          utilitiesReminderDay: 1,
          paymentBalanceAdjustmentPolicy: 'utilities',
          utilityBillingPlan: null,
          paymentPeriods: base.paymentPeriods!.map((row) => ({
            ...row,
            utilityTotal: row.utilityTotal.subtract(row.utilityTotal)
          }))
        })
      },
      publisher: {
        sendPaymentInstruction: async () => {
          throw new Error('no charges to send')
        }
      }
    })
  await tick('2026-12-31T19:59:59Z')
  expect(bill.publishPending).toBe(true)
  await tick('2026-12-31T20:00:00Z')
  expect(bill.publishPending).toBe(false)
})

import { useMemo, useState } from 'react'

import { useAppNav } from '@/app/app-nav'
import { useDashboard } from '@/app/dashboard-context'
import { useReadySession } from '@/app/session-context'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n/context'
import { formatTodayParts } from '@/lib/dates'
import { HeroCard } from './hero-card'
import { buildHomeModel } from './home-model'
import { BuysTile, HouseTile } from './home-tiles'
import { BillPaymentSheet } from '@/features/bill-payment/bill-payment-sheet'
import { PaySheet } from './pay-sheet'
import { RecentCard } from './recent-card'
import { ChoresCard } from './chores-card'

/**
 * Home is about the reader: what they pay now (or that they are clear), where they
 * stand on shared buys, the chores due, and what just happened.
 */
export function HomeView({ initialBill = null }: { initialBill?: string | null } = {}) {
  const session = useReadySession()
  const { dashboard, loading, effectiveTodayOverride, refresh, refreshing } = useDashboard()
  const { navigate, openBuys } = useAppNav()
  const { copy } = useI18n()
  const [payOpen, setPayOpen] = useState<'due' | 'ahead' | 'linked' | null>(
    initialBill ? 'linked' : null
  )
  const [billPaying, setBillPaying] = useState(false)

  const model = useMemo(() => {
    if (!dashboard) return null
    const today = effectiveTodayOverride ?? formatTodayParts(dashboard.timezone)
    if (!today) return null
    return buildHomeModel({ dashboard, memberId: session.member.id, today })
  }, [dashboard, effectiveTodayOverride, session.member.id])

  if (loading || !dashboard || !model) {
    return (
      <div className="space-y-3" role="status">
        <Skeleton className="h-72 w-full rounded-[28px]" />
        <div className="grid grid-cols-2 gap-3">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
        <Skeleton className="h-48 w-full" />
      </div>
    )
  }

  const linked = model.obligations.find((row) => row.key === initialBill)
  return (
    <div className="space-y-3">
      {dashboard.purchaseReview ? (
        <p role="status" className="rounded-2xl bg-chore-soft p-4 font-medium text-chore-ink">
          {dashboard.purchaseReview.kind === 'rent' ? copy.reviewRent : copy.reviewUtilities}
        </p>
      ) : null}
      {payOpen === 'linked' && !linked && !dashboard.purchaseReview ? (
        <p role="status" className="rounded-2xl bg-card p-3 text-sm">
          {copy.payNoLongerDue}
        </p>
      ) : null}
      {dashboard.balanceUpdatePending ? (
        <p role="status" className="rounded-2xl bg-util-soft p-3 text-sm text-util-ink">
          {copy.payPending}{' '}
          <button
            className="font-semibold underline"
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            {copy.reload}
          </button>
        </p>
      ) : null}

      {dashboard.purchaseReview && model.status === 'clear' ? null : (
        <HeroCard
          model={model}
          currency={dashboard.currency}
          onPay={() => setPayOpen('due')}
          onPayAhead={() => setPayOpen('ahead')}
        />
      )}

      <div className="grid animate-rise grid-cols-2 gap-3 [animation-delay:60ms]">
        <BuysTile model={model} currency={dashboard.currency} onClick={() => openBuys()} />
        <HouseTile dashboard={dashboard} onClick={() => navigate('month')} />
      </div>

      <ChoresCard />

      <RecentCard ledger={dashboard.ledger} onSeeAll={() => navigate('history')} />

      <PaySheet
        open={
          payOpen === 'linked'
            ? Boolean(linked)
            : payOpen === 'ahead'
              ? Boolean(model.rentAhead)
              : payOpen === 'due' && model.obligations.length > 0
        }
        onOpenChange={(open) => {
          if (!open) setPayOpen(null)
        }}
        model={payOpen === 'linked' && linked ? { ...model, obligations: [linked] } : model}
        ahead={payOpen === 'ahead'}
        onRecordBillPayment={() => {
          setPayOpen(null)
          setBillPaying(true)
        }}
      />
      {billPaying ? (
        <BillPaymentSheet billId={null} onOpenChange={(open) => !open && setBillPaying(false)} />
      ) : null}
    </div>
  )
}

import { ArrowLeft, ChevronDown } from 'lucide-react'
import { useEffect, useState } from 'react'

import type { MiniAppBalanceStatement } from '@/api'
import { useReadySession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { Amount, formatMoney } from '@/components/money'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatCyclePeriod, formatFriendlyDate } from '@/lib/dates'
import { majorStringToMinor } from '@/lib/money'
import { haptics } from '@/telegram/webapp'
import { useBackButton } from '@/telegram/hooks'
import { formatSignedMoney, SignedMoney } from './signed-money'
import {
  orderedMembers,
  pickMember,
  signedParts,
  statementMonths,
  type StatementItemView,
  type StatementMonthView
} from './statement-model'
import type { StatementRoute } from './statement-route'
import { useBalanceStatement } from './use-balance-statement'

type Currency = MiniAppBalanceStatement['currency']

export function statementMonthId(period: string): string {
  return `statement-${period}`
}

/**
 * Where a purchase balance came from: pick anyone in the household and read their
 * months newest first — what each bill's purchases added, what paying took off.
 */
export function StatementView({
  route,
  onRouteChange,
  onBack
}: {
  route: StatementRoute
  onRouteChange: (route: StatementRoute) => void
  onBack: () => void
}) {
  const { copy } = useI18n()
  const session = useReadySession()
  const { statement, loading, error, refetching, retry } = useBalanceStatement()
  useBackButton(onBack)

  const meId = session.member.id
  const member = statement ? pickMember(statement, route.memberId, meId) : null
  const months = statement && member ? statementMonths(statement, member) : []
  const ready = months.length > 0

  // Runs after the shell's own scroll-to-top for the new screen.
  useEffect(() => {
    if (!ready || !route.period) return
    const frame = requestAnimationFrame(() =>
      document
        .getElementById(statementMonthId(route.period ?? ''))
        ?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    )
    return () => cancelAnimationFrame(frame)
  }, [ready, route.period, route.memberId])

  return (
    <div className="space-y-4">
      <Button variant="ghost" className="-ml-3 min-h-11" onClick={onBack}>
        <ArrowLeft className="size-4" />
        {copy.statementBack}
      </Button>
      <div>
        <h1 className="font-display text-[28px] font-bold tracking-tight">{copy.statementTitle}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{copy.statementSubtitle}</p>
      </div>

      {loading ? (
        <div role="status" aria-label={copy.loadingTitle} className="space-y-3">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : !statement || !member ? (
        <section role="alert" className="space-y-3 rounded-[24px] bg-card p-5 text-center">
          <p className="font-semibold">{copy.statementLoadError}</p>
          {error ? (
            <>
              <p className="text-sm text-muted-foreground">{copy.dashboardLoadErrorBody}</p>
              <Button variant="primary" loading={refetching} onClick={retry}>
                {copy.reload}
              </Button>
            </>
          ) : null}
        </section>
      ) : (
        <>
          <div
            role="group"
            aria-label={copy.statementWhose}
            className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none]"
          >
            {orderedMembers(statement, meId).map((option) => {
              const active = option.memberId === member.memberId
              return (
                <button
                  key={option.memberId}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (active) return
                    haptics.selection()
                    onRouteChange({ memberId: option.memberId, period: null })
                  }}
                  className={cn(
                    'flex h-10 shrink-0 items-center gap-2 rounded-full pl-1 pr-3.5 text-sm font-medium transition-colors',
                    active ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground'
                  )}
                >
                  <Avatar
                    name={option.displayName}
                    me={option.memberId === meId}
                    className="size-8 text-[11px]"
                  />
                  {option.displayName}
                  {option.memberId === meId ? (
                    <span className="opacity-60">· {copy.youSuffix}</span>
                  ) : null}
                </button>
              )
            })}
          </div>

          <BalanceCard balanceMajor={member.balanceMajor} currency={statement.currency} />

          {months.length === 0 ? (
            <p className="rounded-[24px] bg-card p-6 text-center text-sm text-muted-foreground">
              {copy.statementEmpty}
            </p>
          ) : (
            months.map((month) => (
              <MonthCard
                key={`${member.memberId}:${month.period}`}
                month={month}
                currency={statement.currency}
                showBillSplit={statement.policy === 'utilities'}
                focus={route.period === month.period}
              />
            ))
          )}
        </>
      )}
    </div>
  )
}

function BalanceCard({ balanceMajor, currency }: { balanceMajor: string; currency: Currency }) {
  const { copy } = useI18n()
  const parts = signedParts(balanceMajor)
  return (
    <section className="space-y-3">
      <div
        className={cn(
          'rounded-[24px] p-4',
          parts.tone === 'owe' ? 'bg-util-soft text-util-ink' : 'bg-buys-soft text-buys-ink'
        )}
      >
        <p className="text-[13px] font-semibold">{copy.statementNow}</p>
        <p className="mt-1 flex items-baseline text-[30px] font-bold leading-tight">
          {parts.sign ? <span className="mr-0.5 font-display">{parts.sign}</span> : null}
          <Amount value={parts.absoluteMajor} currency={currency} />
        </p>
      </div>
      <div className="space-y-1 rounded-[24px] bg-card p-4 text-[13px]">
        <p className="flex gap-2">
          <span className="w-3 shrink-0 text-center font-bold text-util-ink">+</span>
          <span>{copy.statementSignPlus}</span>
        </p>
        <p className="flex gap-2">
          <span className="w-3 shrink-0 text-center font-bold text-buys-ink">−</span>
          <span>{copy.statementSignMinus}</span>
        </p>
        <p className="pt-1 text-xs text-faint">{copy.statementSettledHint}</p>
      </div>
    </section>
  )
}

function Row({
  label,
  value,
  currency,
  muted = false,
  className
}: {
  label: string
  value: string
  currency: Currency
  muted?: boolean
  className?: string
}) {
  return (
    <div className={cn('flex items-baseline justify-between gap-3', className)}>
      <span className="text-muted-foreground">{label}</span>
      <SignedMoney value={value} currency={currency} muted={muted} />
    </div>
  )
}

function MonthCard({
  month,
  currency,
  showBillSplit,
  focus
}: {
  month: StatementMonthView
  currency: Currency
  showBillSplit: boolean
  focus: boolean
}) {
  const { copy, locale } = useI18n()
  const [open, setOpen] = useState(focus)
  const settled = month.settled
  const unpaidMinor = settled ? majorStringToMinor(settled.remainingMajor) : 0n

  return (
    <section
      id={statementMonthId(month.period)}
      className="animate-rise scroll-mt-4 rounded-[24px] bg-card p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="font-display text-[17px] font-semibold first-letter:uppercase">
          {formatCyclePeriod(month.period, locale)}
        </h2>
        {month.isCurrent ? <Badge tone="buys">{copy.statementCurrentBill}</Badge> : null}
      </div>

      <div className="space-y-2 text-sm">
        <Row label={copy.statementOpening} value={month.openingMajor} currency={currency} muted />

        {month.purchases.length > 0 ? (
          <div>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
              className="flex w-full items-baseline justify-between gap-3 text-left"
            >
              <span className="flex items-center gap-1 text-muted-foreground">
                {copy.statementPurchases}
                <span className="text-faint">· {month.purchases.length}</span>
                <ChevronDown
                  className={cn(
                    'size-4 self-center text-faint transition-transform',
                    open && 'rotate-180'
                  )}
                />
              </span>
              <SignedMoney value={month.purchasesMajor} currency={currency} />
            </button>
            {open ? <ItemList items={month.purchases} currency={currency} /> : null}
          </div>
        ) : (
          <Row label={copy.statementPurchases} value={month.purchasesMajor} currency={currency} />
        )}

        {month.transfersMajor ? (
          <div>
            <Row label={copy.statementTransfers} value={month.transfersMajor} currency={currency} />
            <ItemList items={month.transfers} currency={currency} />
          </div>
        ) : null}

        {month.settledOutsideMajor ? (
          <div>
            <Row
              label={copy.statementSettledOutside}
              value={month.settledOutsideMajor}
              currency={currency}
            />
            <ItemList items={month.settledOutside} currency={currency} />
          </div>
        ) : null}

        {settled ? (
          <div className="rounded-2xl bg-elevated px-3 py-2.5">
            <Row
              label={(settled.kind === 'rent'
                ? copy.statementSettledRent
                : copy.statementSettledUtilities
              )
                .replace('{share}', formatMoney(settled.shareMajor, currency))
                .replace('{paid}', formatMoney(settled.paidMajor, currency))}
              value={settled.amountMajor}
              currency={currency}
            />
            {unpaidMinor > 0n ? (
              <p className="mt-1 text-xs text-faint">
                {copy.statementSettledUnpaid.replace(
                  '{amount}',
                  formatMoney(settled.remainingMajor, currency)
                )}
              </p>
            ) : null}
          </div>
        ) : null}

        <Row
          label={month.isCurrent ? copy.statementClosingCurrent : copy.statementClosing}
          value={month.closingMajor}
          currency={currency}
          className="border-t border-border pt-2 font-semibold [&>span:first-child]:text-foreground"
        />

        {month.bill && showBillSplit ? (
          <p className="text-xs text-faint">
            {copy.statementBillSplit
              .replace('{purchases}', formatSignedMoney(month.bill.purchasesMajor, currency))
              .replace('{carry}', formatSignedMoney(month.bill.carryMajor, currency))}
          </p>
        ) : null}
      </div>
    </section>
  )
}

function ItemList({ items, currency }: { items: StatementItemView[]; currency: Currency }) {
  const { copy, locale } = useI18n()
  if (items.length === 0) return null

  return (
    <ul className="mt-2 divide-y divide-border rounded-2xl bg-elevated px-3">
      {items.map((item) => {
        const title =
          item.title ??
          (item.kind === 'purchase'
            ? copy.statementUntitled
            : item.kind === 'transfer'
              ? copy.statementTransferItem
              : copy.statementOutsideItem)
        const sub = [
          item.kind === 'purchase'
            ? item.own
              ? copy.statementOwnPurchase
              : item.payerDisplayName
            : item.kind === 'settled_outside' && item.title
              ? copy.statementOutsideItem
              : null,
          item.occurredAt ? formatFriendlyDate(item.occurredAt, locale) : null,
          item.purchaseAmountMajor
            ? copy.statementPrice.replace(
                '{amount}',
                formatMoney(item.purchaseAmountMajor, currency)
              )
            : null
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <li key={item.key} className="flex items-center justify-between gap-3 py-2">
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium">{title}</span>
              {sub ? <span className="block text-xs text-faint">{sub}</span> : null}
            </span>
            <span className="shrink-0 text-right">
              <SignedMoney
                value={item.amountMajor}
                currency={currency}
                className="block text-[13px] font-semibold"
              />
              {item.kind === 'purchase' ? (
                <span className="block text-xs text-faint">
                  {item.own ? copy.statementOthersShares : copy.statementShare}
                </span>
              ) : null}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

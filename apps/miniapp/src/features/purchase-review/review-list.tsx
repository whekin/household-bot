import { Check, ChevronRight, Hourglass, X } from 'lucide-react'
import { useState } from 'react'

import type { MiniAppPendingPurchaseReview, MiniAppPurchaseReviewItem } from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useReadySession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { Amount, formatMoney } from '@/components/money'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import type { Copy } from '@/i18n'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatCyclePeriod, formatFriendlyDate } from '@/lib/dates'
import { majorStringToMinor } from '@/lib/money'
import { confirmDialog, haptics } from '@/telegram/webapp'
import {
  balanceFlow,
  countPurchases,
  joinNames,
  needsDecision,
  nextStep,
  waitingMembers
} from './review-model'
import type { PurchaseReviewController } from './use-purchase-review'

type Item = MiniAppPurchaseReviewItem

/**
 * The whole bill on one page: what it comes to for the viewer, every purchase in it, who
 * is done, and one button for whatever is left to do.
 */
export function ReviewList({
  review,
  items,
  controller,
  onReview,
  onOpen,
  onClose
}: {
  review: MiniAppPendingPurchaseReview
  items: readonly Item[]
  controller: PurchaseReviewController
  onReview: () => void
  onOpen: (purchaseId: string) => void
  onClose: () => void
}) {
  const { copy, locale } = useI18n()
  const { effectiveIsAdmin } = useDashboard()
  const month = formatCyclePeriod(review.period, locale)
  const groups = [
    { title: copy.reviewGroupReview, items: items.filter(needsDecision) },
    {
      title: copy.reviewGroupDisputed,
      items: items.filter((item) => !needsDecision(item) && item.objections.length > 0)
    },
    {
      title: copy.reviewGroupDone,
      items: items.filter((item) => !needsDecision(item) && item.objections.length === 0)
    }
  ].filter((group) => group.items.length > 0)

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-lg px-4 pb-6 pt-[max(12px,env(safe-area-inset-top),var(--tg-content-safe-area-inset-top,0px))]">
          <header className="flex items-start justify-between gap-3 px-1 pb-3">
            <h2 className="pt-1.5 text-balance font-display text-[24px] font-bold leading-[1.15] tracking-tight">
              {copy.reviewListTitle.replace('{month}', month)}
            </h2>
            <button
              type="button"
              aria-label={copy.reviewClose}
              onClick={onClose}
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-elevated text-muted-foreground active:bg-field-hover"
            >
              <X className="size-5" />
            </button>
          </header>

          {items.length === 0 ? (
            <p className="rounded-[24px] bg-card p-5 text-sm text-muted-foreground">
              {copy.reviewEmptyBody}
            </p>
          ) : (
            <div className="space-y-3">
              <Total review={review} month={month} />
              {groups.map((group) => (
                <section key={group.title} className="rounded-[24px] bg-card px-4 py-3">
                  <h3 className="flex items-center justify-between text-[13px] font-semibold text-muted-foreground">
                    {group.title}
                    <span className="tabular-nums text-faint">{group.items.length}</span>
                  </h3>
                  <ul className="mt-1 divide-y divide-border">
                    {group.items.map((item) => (
                      <Row key={item.purchaseId} item={item} onOpen={() => onOpen(item.purchaseId)}>
                        {effectiveIsAdmin && review.closed && item.objections.length > 0 ? (
                          <Postpone review={review} item={item} controller={controller} />
                        ) : null}
                      </Row>
                    ))}
                  </ul>
                </section>
              ))}
              <House review={review} />
              {effectiveIsAdmin && review.closed && waitingMembers(review.members).length > 0 ? (
                <AdminRelease review={review} items={items} controller={controller} />
              ) : null}
            </div>
          )}
        </div>
      </div>
      {items.length > 0 ? (
        <Footer review={review} items={items} controller={controller} onReview={onReview} />
      ) : null}
    </>
  )
}

/** «Ваши доли − вы оплатили = итог», as the purchase line of the bill will say it. */
function Total({ review, month }: { review: MiniAppPendingPurchaseReview; month: string }) {
  const { copy, locale } = useI18n()
  const { balanceMajor, currency } = review
  if (balanceMajor === null || review.totalShareMajor === null || review.paidMajor === null)
    return (
      <section className="rounded-[28px] bg-hero p-5 text-sm text-hero-foreground">
        {copy.reviewTotalNoRate.replace('{date}', formatFriendlyDate(review.closesOn, locale))}
      </section>
    )
  const flow = balanceFlow(balanceMajor)
  return (
    <section className="animate-rise rounded-[28px] bg-hero p-5 text-hero-foreground">
      <p className="text-[13px] font-medium text-hero-muted">
        {(flow === 'adds'
          ? copy.reviewTotalAdds
          : flow === 'returns'
            ? copy.reviewTotalReturns
            : copy.reviewTotalEven
        ).replace('{month}', month)}
      </p>
      <p className="mt-1.5 text-[42px] font-bold leading-none tracking-tight">
        <Amount value={balanceMajor} currency={currency} />
      </p>
      <dl className="mt-4 grid grid-cols-2 gap-3 border-t border-hero-line pt-3 text-sm">
        <div>
          <dt className="text-xs text-hero-muted">{copy.reviewTotalShare}</dt>
          <dd className="font-semibold tabular-nums">
            {formatMoney(review.totalShareMajor, currency)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-hero-muted">{copy.reviewTotalPaid}</dt>
          <dd className="font-semibold tabular-nums">{formatMoney(review.paidMajor, currency)}</dd>
        </div>
      </dl>
    </section>
  )
}

function rowDetails(item: Item, copy: Copy, locale: 'en' | 'ru'): string {
  return [
    formatFriendlyDate(item.occurredAt, locale),
    item.paidByViewer
      ? copy.reviewRowPaid
      : copy.reviewPaidBy.replace('{name}', item.payerDisplayName)
  ].join(' · ')
}

function Row({
  item,
  onOpen,
  children
}: {
  item: Item
  onOpen: () => void
  children: React.ReactNode
}) {
  const { copy, locale } = useI18n()
  const meId = useReadySession().member.id
  const out = majorStringToMinor(item.shareMajor) === 0n
  return (
    <li className="py-1">
      <button
        type="button"
        onClick={() => {
          haptics.selection()
          onOpen()
        }}
        className="flex min-h-13 w-full items-center gap-3 py-1.5 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 break-words text-[15px] font-medium leading-snug">
            {item.title ?? copy.kindBuys}
          </span>
          <span className="mt-0.5 block truncate text-xs text-faint">
            {rowDetails(item, copy, locale)}
          </span>
        </span>
        <span className="shrink-0 text-right tabular-nums">
          <span
            className={cn(
              'block',
              out ? 'text-xs leading-5 text-faint' : 'text-[15px] font-semibold'
            )}
          >
            {out ? copy.reviewRowOut : formatMoney(item.shareMajor, item.currency)}
          </span>
          <span className="mt-0.5 block text-xs text-faint">
            {copy.reviewRowOf.replace('{amount}', formatMoney(item.amountMajor, item.currency))}
          </span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-faint" aria-hidden />
      </button>
      {item.objections.map((objection) => (
        <p
          key={objection.memberId}
          className="mb-2 break-words rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger-ink"
        >
          <span className="font-semibold">
            {objection.memberId === meId
              ? copy.reviewObjectionMine
              : copy.reviewObjectionBy.replace('{name}', objection.displayName)}
          </span>
          {objection.note ? ` — «${objection.note}»` : ''}
        </p>
      ))}
      {children}
    </li>
  )
}

function House({ review }: { review: MiniAppPendingPurchaseReview }) {
  const { copy } = useI18n()
  const meId = useReadySession().member.id
  return (
    <section className="rounded-[24px] bg-card px-4 py-3">
      <h3 className="text-[13px] font-semibold text-muted-foreground">{copy.reviewHouse}</h3>
      <ul className="mt-1">
        {review.members.map((member) => {
          const waiting = waitingMembers([member]).length > 0
          const status =
            member.objections > 0
              ? copy.reviewMemberObjects
              : member.toReview > 0
                ? copy.reviewMemberLeft.replace('{count}', String(member.toReview))
                : member.signOffOwed
                  ? copy.reviewMemberSignOff
                  : review.closed
                    ? copy.reviewMemberDone
                    : copy.reviewMemberChecked
          return (
            <li key={member.memberId} className="flex items-center gap-3 py-2">
              <Avatar name={member.displayName} me={member.memberId === meId} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-medium">{member.displayName}</span>
                <span className="block text-xs text-faint">{status}</span>
              </span>
              <span
                aria-hidden
                className={cn(
                  'flex size-7 shrink-0 items-center justify-center rounded-full',
                  waiting ? 'bg-elevated text-faint' : 'bg-buys text-[#0b2a16]'
                )}
              >
                {waiting ? (
                  <Hourglass className="size-3.5" />
                ) : (
                  <Check className="size-4" strokeWidth={3} />
                )}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** One button, or one sentence when there is nothing for the viewer to press. */
function Footer({
  review,
  items,
  controller,
  onReview
}: {
  review: MiniAppPendingPurchaseReview
  items: readonly Item[]
  controller: PurchaseReviewController
  onReview: () => void
}) {
  const { copy, locale } = useI18n()
  const meId = useReadySession().member.id
  const [approving, setApproving] = useState(false)
  const step = nextStep(review, items)
  const closeDate = formatFriendlyDate(review.closesOn, locale)

  async function approve() {
    if (approving || review.totalShareMajor === null) return
    setApproving(true)
    const outcome = await controller.run({
      action: 'approve',
      fingerprint: review.fingerprint,
      totalShareMajor: review.totalShareMajor,
      currency: review.currency
    })
    setApproving(false)
    if (outcome !== 'saved') return
    // The footer says the rest.
    haptics.success()
    controller.refreshIfChanged()
  }

  const others = waitingMembers(review.members).filter((member) => member.memberId !== meId)
  return (
    <div className="border-t border-border bg-background">
      <div className="mx-auto w-full max-w-lg px-4 pb-[max(16px,env(safe-area-inset-bottom),var(--tg-safe-area-inset-bottom,0px))] pt-3">
        {step.kind === 'review' ? (
          <Button variant="primary" size="lg" className="w-full" onClick={onReview}>
            {copy.reviewCtaReview.replace('{count}', countPurchases(step.count, locale, 'object'))}
          </Button>
        ) : step.kind === 'approve' ? (
          <>
            <p className="mb-2.5 text-center text-xs text-muted-foreground">
              {review.closed
                ? copy.reviewCtaApproveNote
                : copy.reviewCtaApproveEarly.replace('{date}', closeDate)}
            </p>
            <Button
              variant={review.closed ? 'primary' : 'secondary'}
              size="lg"
              className={cn('w-full', review.closed && 'bg-buys text-[#0b2a16] active:bg-buys')}
              loading={approving || controller.saving}
              onClick={() => void approve()}
            >
              {review.closed ? copy.reviewCtaApprove : copy.reviewCtaApproveEarlyAction}
            </Button>
          </>
        ) : step.kind === 'objections' ? (
          <Note>
            {copy.reviewCtaObjections.replace('{count}', countPurchases(step.count, locale))}
          </Note>
        ) : step.kind === 'rate' ? (
          <Note>{copy.reviewCtaRate.replace('{date}', closeDate)}</Note>
        ) : (
          <div
            role="status"
            className="flex items-center gap-3 rounded-2xl bg-buys-soft px-4 py-3 text-buys-ink"
          >
            <Check className="size-5 shrink-0" strokeWidth={3} aria-hidden />
            <span className="min-w-0 text-sm">
              <span className="block font-semibold">{copy.reviewApproved}</span>
              {review.closed && others.length > 0 ? (
                <span className="block opacity-80">
                  {copy.reviewApprovedWaiting.replace(
                    '{names}',
                    joinNames(others.map((member) => member.displayName))
                  )}
                </span>
              ) : !review.closed ? (
                <span className="block opacity-80">
                  {copy.reviewCtaApproveEarly.replace('{date}', closeDate)}
                </span>
              ) : null}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

function Note({ children }: { children: string }) {
  return (
    <p role="status" className="rounded-2xl bg-elevated px-4 py-3 text-sm text-muted-foreground">
      {children}
    </p>
  )
}

function Postpone({
  review,
  item,
  controller
}: {
  review: MiniAppPendingPurchaseReview
  item: Item
  controller: PurchaseReviewController
}) {
  const { copy, locale } = useI18n()
  const { showToast } = useToast()
  const [moving, setMoving] = useState(false)
  const month = formatCyclePeriod(review.nextPeriod, locale)

  async function move() {
    const question = copy.reviewPostponeConfirm
      .replace('{title}', item.title ?? copy.kindBuys)
      .replace('{month}', month)
    if (moving || !(await confirmDialog(question))) return
    setMoving(true)
    const outcome = await controller.run({
      action: 'postpone',
      purchaseId: item.purchaseId,
      version: item.version
    })
    setMoving(false)
    if (outcome === 'saved') showToast(copy.reviewPostponed.replace('{month}', month), 'success')
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      className="mb-2"
      loading={moving}
      onClick={() => void move()}
    >
      {copy.reviewPostpone.replace('{month}', month)}
    </Button>
  )
}

/** The way out when someone does not answer, with what it does spelled out first. */
function AdminRelease({
  review,
  items,
  controller
}: {
  review: MiniAppPendingPurchaseReview
  items: readonly Item[]
  controller: PurchaseReviewController
}) {
  const { copy, locale } = useI18n()
  const { showToast } = useToast()
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const month = formatCyclePeriod(review.nextPeriod, locale)
  const stays = items.filter((item) => item.agreed)
  const moves = items.filter((item) => !item.agreed)

  async function release() {
    setSending(true)
    const outcome = await controller.run({
      action: 'release',
      fingerprint: review.fingerprint,
      moves: moves.map((item) => item.purchaseId)
    })
    setSending(false)
    setOpen(false)
    if (outcome !== 'saved') return
    showToast(copy.reviewAdminDone, 'success')
    controller.refreshIfChanged()
  }

  return (
    <section className="rounded-[24px] bg-card p-4">
      <h3 className="text-[15px] font-semibold">{copy.reviewAdminTitle}</h3>
      <p className="mt-1 text-[13px] text-muted-foreground">
        {copy.reviewAdminBody.replace('{month}', month)}
      </p>
      <Button variant="secondary" className="mt-3 w-full" onClick={() => setOpen(true)}>
        {copy.reviewAdminAction}
      </Button>
      <Sheet open={open} onOpenChange={setOpen} title={copy.reviewAdminConfirmTitle}>
        <div className="space-y-3">
          <Titles heading={copy.reviewAdminStays} items={stays} empty="—" />
          <Titles
            heading={copy.reviewAdminMoves.replace('{month}', month)}
            items={moves}
            empty={copy.reviewAdminMovesNone}
          />
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            loading={sending}
            onClick={() => void release()}
          >
            {copy.reviewAdminConfirm}
          </Button>
        </div>
      </Sheet>
    </section>
  )
}

function Titles({
  heading,
  items,
  empty
}: {
  heading: string
  items: readonly Item[]
  empty: string
}) {
  const { copy } = useI18n()
  return (
    <section className="rounded-[20px] bg-card px-4 py-3">
      <h4 className="text-[13px] font-semibold text-muted-foreground">
        {heading}
        {items.length > 0 ? <span className="ml-1.5 text-faint">{items.length}</span> : null}
      </h4>
      {items.length === 0 ? (
        <p className="mt-1 text-sm text-faint">{empty}</p>
      ) : (
        <ul className="mt-1">
          {items.map((item) => (
            <li key={item.purchaseId} className="flex items-baseline gap-3 py-1 text-sm">
              <span className="min-w-0 flex-1 truncate">{item.title ?? copy.kindBuys}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatMoney(item.amountMajor, item.currency)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

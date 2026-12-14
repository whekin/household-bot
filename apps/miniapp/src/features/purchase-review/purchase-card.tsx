import { useEffect, useRef, type ReactNode } from 'react'
import { MessageCircleWarning, TrendingUp, Undo2 } from 'lucide-react'

import type { MiniAppPurchaseReviewItem } from '@/api'
import { useReadySession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { Amount, formatMoney } from '@/components/money'
import type { Copy } from '@/i18n'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatCyclePeriod, formatFriendlyDate } from '@/lib/dates'
import { majorStringToMinor, minorToMajorString } from '@/lib/money'
import { haptics } from '@/telegram/webapp'
import { prefersReducedMotion, useSwipe } from './use-swipe'

/** One sentence on what the share means for the viewer's money. */
function whyText(item: MiniAppPurchaseReviewItem, month: string, copy: Copy): string {
  const share = majorStringToMinor(item.shareMajor)
  if (item.paidByViewer) {
    const back = majorStringToMinor(item.amountMajor) - share
    if (back <= 0n) return copy.reviewWhyPaidAll
    return copy.reviewWhyPaid
      .replace('{total}', formatMoney(item.amountMajor, item.currency))
      .replace('{back}', formatMoney(minorToMajorString(back), item.currency))
  }
  if (share === 0n) return copy.reviewWhyFree
  return copy.reviewWhyOwe.replace('{name}', item.payerDisplayName).replace('{month}', month)
}

function splitText(item: MiniAppPurchaseReviewItem, copy: Copy): string {
  if (item.chipIn) return copy.reviewSplitChipIn
  if (item.shares.length <= 1) return copy.reviewSplitAlone
  return item.split === 'equal'
    ? copy.reviewSplitEqual.replace('{count}', String(item.shares.length))
    : copy.reviewSplitAmounts
}

/**
 * One purchase as a till receipt: what was bought, the viewer's share in the largest
 * type on it, and under that how the price is shared out. It leaves to the right when
 * confirmed, stamped; dragged left it opens the share.
 */
export function PurchaseCard({
  item,
  period,
  position,
  hint,
  leaving,
  onConfirm,
  onChange,
  onGone
}: {
  item: MiniAppPurchaseReviewItem
  period: string
  /** Read out when the card comes up: «2 из 7». */
  position: string
  /** Whether to show, once, that the card moves both ways. */
  hint: boolean
  /** Confirmed: the card is on its way out. */
  leaving: boolean
  onConfirm: () => void
  onChange: (() => void) | null
  onGone: () => void
}) {
  const { copy, locale } = useI18n()
  const meId = useReadySession().member.id
  const card = useRef<HTMLElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const swipe = useSwipe(card, { enabled: !leaving, onRight: onConfirm, onLeft: onChange })
  const month = formatCyclePeriod(period, locale)

  // The next card takes the focus, so a screen reader reads it without hunting.
  useEffect(() => title.current?.focus({ preventScroll: true }), [])

  const done = useRef(onGone)
  done.current = onGone
  useEffect(() => {
    if (!leaving) return
    haptics.success()
    const element = card.current
    const reduced = prefersReducedMotion()
    if (element) {
      element.style.setProperty('--swipe', '1')
      if (!reduced) {
        // A beat to see the stamp, then off the screen.
        element.style.transition = 'transform 260ms cubic-bezier(0.5, 0, 0.9, 0.5) 110ms'
        element.style.transform = 'translateX(115vw) rotate(14deg)'
      }
    }
    const timer = setTimeout(() => done.current(), reduced ? 160 : 340)
    return () => clearTimeout(timer)
  }, [leaving])

  const shares = [...item.shares].sort(
    (a, b) =>
      Number(b.memberId === meId) - Number(a.memberId === meId) ||
      Number(b.memberId === item.payerMemberId) - Number(a.memberId === item.payerMemberId)
  )
  const zeroShare = majorStringToMinor(item.shareMajor) === 0n

  return (
    <article
      ref={card}
      {...swipe}
      aria-labelledby="review-card-title"
      className={cn(
        'receipt-edge relative flex max-h-full min-h-0 w-full touch-pan-y select-none flex-col overflow-hidden rounded-t-[28px] bg-paper text-foreground will-change-transform',
        hint ? 'motion-safe:animate-wobble' : 'animate-deal'
      )}
    >
      <Stamp side="right">{copy.reviewStamp}</Stamp>
      {onChange ? <Stamp side="left">{copy.reviewStampChange}</Stamp> : null}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-7 pt-5">
        <p className="text-[13px] font-medium text-faint">
          {formatFriendlyDate(item.occurredAt, locale)}
          {' · '}
          {item.paidByViewer
            ? copy.reviewPaidByYou
            : copy.reviewPaidBy.replace('{name}', item.payerDisplayName)}
        </p>
        <h2
          ref={title}
          id="review-card-title"
          tabIndex={-1}
          className="mt-1.5 text-balance break-words font-display text-[22px] font-bold leading-[1.2] tracking-tight outline-none"
        >
          <span className="sr-only">{position}. </span>
          {item.title ?? copy.kindBuys}
        </h2>
        <Leader
          className="mt-3 text-[15px]"
          label={copy.reviewPrice}
          amount={formatMoney(item.amountMajor, item.currency)}
        />

        <Notes item={item} meId={meId} />

        <section
          aria-label={copy.reviewMyShare}
          className={cn(
            'mt-4 rounded-[22px] px-4 py-4',
            zeroShare ? 'bg-elevated text-foreground' : 'bg-buys-soft text-buys-ink'
          )}
        >
          <p className="text-[13px] font-semibold">{copy.reviewMyShare}</p>
          <p className="mt-0.5 text-[42px] font-bold leading-[1.1] tracking-tight">
            <Amount value={item.shareMajor} currency={item.currency} />
          </p>
          <p className="mt-1.5 text-[13px] leading-snug opacity-80">{whyText(item, month, copy)}</p>
        </section>

        <p className="mt-4 text-[13px] font-semibold text-muted-foreground">
          {splitText(item, copy)}
        </p>
        <ul className="mt-1.5">
          {shares.map((share) => {
            const me = share.memberId === meId
            return (
              <li key={share.memberId} className="flex items-center gap-2.5 py-1.5">
                <Avatar
                  name={share.displayName}
                  me={me}
                  className="size-7 text-[10px] ring-1 ring-paper-line"
                />
                <Leader
                  className={cn('flex-1 text-[15px]', me && 'font-semibold')}
                  label={me ? copy.reviewYou : share.displayName}
                  tag={share.memberId === item.payerMemberId ? copy.reviewPayerTag : null}
                  amount={formatMoney(share.shareMajor, item.currency)}
                />
              </li>
            )
          })}
        </ul>
      </div>
    </article>
  )
}

function Stamp({ side, children }: { side: 'left' | 'right'; children: string }) {
  return (
    <span
      aria-hidden
      style={{ opacity: side === 'right' ? 'var(--swipe, 0)' : 'calc(var(--swipe, 0) * -1)' }}
      className={cn(
        'pointer-events-none absolute top-16 z-10 rounded-xl border-[3px] bg-paper px-3 py-1 font-display text-xl font-bold uppercase tracking-wide',
        side === 'right'
          ? 'left-5 -rotate-12 border-status-credit text-status-credit'
          : 'right-5 rotate-12 border-status-due text-status-due'
      )}
    >
      {children}
    </span>
  )
}

/** «Имя ........ 12.50 ₾», the way a receipt prints a line. */
function Leader({
  label,
  amount,
  tag = null,
  className
}: {
  label: string
  amount: string
  tag?: string | null
  className?: string
}) {
  return (
    <span className={cn('flex min-w-0 items-baseline gap-2', className)}>
      <span className="min-w-0 truncate">{label}</span>
      {tag ? <span className="shrink-0 text-xs font-medium text-faint">{tag}</span> : null}
      <span aria-hidden className="receipt-leader h-2 min-w-4 flex-1 text-paper-line" />
      <span className="shrink-0 tabular-nums">{amount}</span>
    </span>
  )
}

/** Why the purchase is here again, where it came from, and who objects. */
function Notes({ item, meId }: { item: MiniAppPurchaseReviewItem; meId: string }) {
  const { copy, locale } = useI18n()
  const rose = item.state === 'share_rose' && item.agreedShareMajor !== null
  if (!rose && !item.changedSinceReview && !item.movedFrom && item.objections.length === 0)
    return null
  return (
    <ul className="mt-3 space-y-1.5 text-[13px]">
      {rose ? (
        <Note tone="warning" icon={TrendingUp}>
          {copy.reviewShareRose.replace(
            '{before}',
            formatMoney(item.agreedShareMajor ?? '0.00', item.currency)
          )}
        </Note>
      ) : item.changedSinceReview ? (
        <Note tone="warning" icon={TrendingUp}>
          {copy.reviewChanged}
        </Note>
      ) : null}
      {item.movedFrom ? (
        <Note tone="neutral" icon={Undo2}>
          {copy.reviewMovedFrom.replace('{month}', formatCyclePeriod(item.movedFrom, locale))}
        </Note>
      ) : null}
      {item.objections.map((objection) => (
        <Note key={objection.memberId} tone="danger" icon={MessageCircleWarning}>
          {objection.memberId === meId
            ? copy.reviewObjectionMine
            : copy.reviewObjectionBy.replace('{name}', objection.displayName)}
          {objection.note ? (
            <span className="block break-words font-normal">«{objection.note}»</span>
          ) : null}
        </Note>
      ))}
    </ul>
  )
}

const NOTE_TONES = {
  warning: 'bg-util-soft text-util-ink',
  neutral: 'bg-elevated text-muted-foreground',
  danger: 'bg-danger-soft text-danger-ink'
}

function Note({
  tone,
  icon: Icon,
  children
}: {
  tone: keyof typeof NOTE_TONES
  icon: typeof TrendingUp
  children: ReactNode
}) {
  return (
    <li className={cn('flex gap-2 rounded-xl px-3 py-2 font-medium', NOTE_TONES[tone])}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0">{children}</span>
    </li>
  )
}

import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Check, Undo2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import type { MiniAppPurchaseReviewItem } from '@/api'
import { useAppNav } from '@/app/app-nav'
import { useDashboard } from '@/app/dashboard-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { PurchaseEditor } from '@/features/forms/purchase-form'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatCyclePeriod } from '@/lib/dates'
import { useBackButton, useNoVerticalSwipes } from '@/telegram/hooks'
import { setStageChrome } from '@/telegram/theme'
import { haptics } from '@/telegram/webapp'
import { ObjectionSheet } from './objection-sheet'
import { PurchaseCard } from './purchase-card'
import { ReviewList } from './review-list'
import {
  advance,
  currentId,
  goBack,
  needsDecision,
  openOne,
  postpone,
  reconcile,
  startDeck,
  type Deck
} from './review-model'
import { ShareSheet } from './share-sheet'
import { usePurchaseReview } from './use-purchase-review'

const HINT_KEY = 'household:review-swipe-hint'

/** Storage can be closed to a web view; then the hint shows again, and nothing breaks. */
function takeHint(): boolean {
  try {
    if (localStorage.getItem(HINT_KEY)) return false
    localStorage.setItem(HINT_KEY, '1')
    return true
  } catch {
    return true
  }
}

const safeTop = 'pt-[max(12px,env(safe-area-inset-top),var(--tg-content-safe-area-inset-top,0px))]'
const safeBottom = 'pb-[max(16px,env(safe-area-inset-bottom),var(--tg-safe-area-inset-bottom,0px))]'

/**
 * Checking a bill's purchases: one receipt at a time, then the whole list and the final
 * approval. Everything decided is saved as it happens, so leaving at any point is fine.
 */
export function PurchaseReviewScreen({ period, onClose }: { period: string; onClose: () => void }) {
  const controller = usePurchaseReview(period)
  const { review, items } = controller
  const { copy, locale } = useI18n()
  const [deck, setDeck] = useState<Deck | null>(null)
  useNoVerticalSwipes()

  // The stack is laid out once, from the first list; later lists only adjust it.
  useEffect(() => {
    if (review?.status !== 'pending') return
    setDeck((current) => (current ? reconcile(current, items) : startDeck(items)))
  }, [review, items])

  const cards = review?.status === 'pending' && deck?.mode === 'cards'
  useEffect(() => {
    setStageChrome(cards)
    return () => setStageChrome(false)
  }, [cards])

  const back = () => {
    const previous = deck && review?.status === 'pending' ? goBack(deck) : null
    if (previous) setDeck(previous)
    else onClose()
  }
  useBackButton(back)

  const id = deck ? currentId(deck) : null
  const item = items.find((entry) => entry.purchaseId === id) ?? null

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          className={cn(
            'fixed inset-0 z-40 flex h-dvh animate-fade-in flex-col outline-none transition-colors duration-300',
            cards ? 'bg-stage text-stage-foreground' : 'bg-background text-foreground'
          )}
        >
          <DialogPrimitive.Title className="sr-only">
            {copy.reviewTitle}.{' '}
            {copy.reviewBillFor.replace('{month}', formatCyclePeriod(period, locale))}
          </DialogPrimitive.Title>
          {review?.status === 'pending' && deck ? (
            deck.mode === 'cards' && item ? (
              <CardStage
                key={deck.solo ? 'solo' : 'stack'}
                deck={deck}
                item={item}
                items={items}
                period={period}
                controller={controller}
                onDeck={setDeck}
                onBack={back}
                onClose={onClose}
              />
            ) : (
              <ReviewList
                review={review}
                items={items}
                controller={controller}
                onReview={() => setDeck(startDeck(items))}
                onOpen={(purchaseId) => setDeck((current) => openOne(current ?? deck, purchaseId))}
                onClose={onClose}
              />
            )
          ) : (
            <Other period={period} controller={controller} onClose={onClose} />
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** The stack itself: progress, the receipt, and everything that can be said about it. */
function CardStage({
  deck,
  item,
  items,
  period,
  controller,
  onDeck,
  onBack,
  onClose
}: {
  deck: Deck
  item: MiniAppPurchaseReviewItem
  items: readonly MiniAppPurchaseReviewItem[]
  period: string
  controller: ReturnType<typeof usePurchaseReview>
  onDeck: (next: Deck) => void
  onBack: () => void
  onClose: () => void
}) {
  const { copy, locale } = useI18n()
  const { dashboard } = useDashboard()
  const { showToast } = useToast()
  const [sheet, setSheet] = useState<'share' | 'object' | 'edit' | null>(null)
  // The version too: an edit that arrives mid-flight must not be confirmed unseen.
  const [leavingKey, setLeavingKey] = useState<string | null>(null)
  const itemKey = `${item.purchaseId}:${item.version}`
  const [hint] = useState(takeHint)
  const leaving = leavingKey === itemKey
  const decided = !needsDecision(item)

  const entry = useMemo(
    () => dashboard?.ledger.find((row) => row.id === item.purchaseId) ?? null,
    [dashboard, item.purchaseId]
  )
  // The payer edits the purchase; anyone else sets their own part of it, while there is
  // a payer living here to cover the difference.
  const change = item.paidByViewer
    ? entry
      ? () => setSheet('edit')
      : null
    : item.payerActive
      ? () => setSheet('share')
      : null

  const position = copy.reviewPosition
    .replace('{index}', String(deck.index + 1))
    .replace('{count}', String(deck.order.length))
  const canGoBack = goBack(deck) !== null

  return (
    <div
      className={cn(
        'mx-auto flex min-h-0 w-full max-w-lg flex-1 flex-col px-4',
        safeTop,
        safeBottom
      )}
    >
      <Progress deck={deck} items={items} label={position} />
      <div className="mt-2 flex h-11 items-center justify-between gap-2">
        <StageIcon label={copy.reviewBack} hidden={!canGoBack} onClick={onBack}>
          <Undo2 className="size-5" />
        </StageIcon>
        <p className="min-w-0 truncate text-center text-[13px] font-medium text-stage-muted">
          {copy.reviewBillFor.replace('{month}', formatCyclePeriod(period, locale))}
          {deck.solo ? null : (
            <span className="tabular-nums text-stage-foreground"> · {position}</span>
          )}
        </p>
        <StageIcon label={copy.reviewClose} onClick={onClose}>
          <X className="size-5" />
        </StageIcon>
      </div>

      <div className="flex min-h-0 flex-1 flex-col justify-center py-2">
        <PurchaseCard
          key={`${itemKey}:${deck.index}`}
          item={item}
          period={period}
          position={deck.solo ? copy.reviewTitle : position}
          hint={hint && deck.index === 0 && !deck.solo}
          leaving={leaving}
          onConfirm={() => setLeavingKey(itemKey)}
          onChange={change}
          onGone={() => {
            setLeavingKey(null)
            const next = items.map((row) =>
              row.purchaseId === item.purchaseId ? { ...row, state: 'confirmed' as const } : row
            )
            if (item.state !== 'confirmed') void controller.decide(item, 'confirmed')
            onDeck(advance(deck, next))
          }}
        />
      </div>

      <p
        aria-hidden={!hint}
        className={cn(
          'h-5 text-center text-xs font-medium text-stage-muted transition-opacity',
          hint && deck.index === 0 && !deck.solo ? 'opacity-100' : 'opacity-0'
        )}
      >
        {copy.reviewSwipeHint}
      </p>

      <div className="mt-1 grid grid-cols-[1fr_1.15fr] gap-2">
        <button
          type="button"
          disabled={!change || leaving}
          onClick={() => {
            haptics.impact('light')
            change?.()
          }}
          className="h-14 rounded-2xl bg-stage-line px-2 text-[15px] leading-tight font-semibold text-stage-foreground outline-none transition-transform focus-visible:ring-2 focus-visible:ring-stage-foreground active:scale-[0.98] disabled:opacity-35"
        >
          {item.paidByViewer ? copy.reviewEditPurchase : copy.reviewChangeShare}
        </button>
        <button
          type="button"
          disabled={leaving}
          onClick={() => setLeavingKey(itemKey)}
          className="flex h-14 items-center justify-center gap-2 rounded-2xl bg-buys px-2 text-base font-bold text-[#0b2a16] outline-none transition-transform focus-visible:ring-2 focus-visible:ring-stage-foreground active:scale-[0.98]"
        >
          <Check className="size-5 shrink-0" strokeWidth={3} aria-hidden />
          {item.state === 'confirmed' && !deck.solo ? copy.reviewNext : copy.reviewConfirm}
        </button>
      </div>
      <div className="mt-1 flex items-center justify-center gap-2">
        {/* Whoever paid can edit the purchase, so there is nobody to object to. */}
        {item.paidByViewer ? null : (
          <StageText disabled={leaving} onClick={() => setSheet('object')}>
            {copy.reviewObject}
          </StageText>
        )}
        {decided && !deck.solo ? null : (
          <StageText
            disabled={leaving}
            onClick={() => {
              haptics.selection()
              onDeck(postpone(deck, items))
            }}
          >
            {copy.reviewLater}
          </StageText>
        )}
      </div>

      {sheet === 'share' ? (
        <ShareSheet
          item={item}
          controller={controller}
          onClose={() => setSheet(null)}
          onSaved={() => {
            setSheet(null)
            showToast(copy.reviewShareSaved, 'success')
            onDeck(
              advance(
                deck,
                items.map((row) =>
                  row.purchaseId === item.purchaseId ? { ...row, state: 'confirmed' } : row
                )
              )
            )
          }}
        />
      ) : null}
      {sheet === 'object' ? (
        <ObjectionSheet
          item={item}
          onClose={() => setSheet(null)}
          onSend={async (note) => {
            const outcome = await controller.decide(item, 'disputed', note)
            if (outcome === 'failed') return
            setSheet(null)
            if (outcome !== 'saved') return
            showToast(copy.reviewObjected, 'success')
            onDeck(
              advance(
                deck,
                items.map((row) =>
                  row.purchaseId === item.purchaseId ? { ...row, state: 'disputed' } : row
                )
              )
            )
          }}
        />
      ) : null}
      {sheet === 'edit' ? (
        <PurchaseEditor
          open
          entry={entry}
          onOpenChange={(open) => {
            if (open) return
            setSheet(null)
            controller.retry()
          }}
        />
      ) : null}
    </div>
  )
}

/** One segment per purchase, like stories; past thirty they would be dust, so one bar. */
function Progress({
  deck,
  items,
  label
}: {
  deck: Deck
  items: readonly MiniAppPurchaseReviewItem[]
  label: string
}) {
  if (deck.solo) return <div className="h-1" />
  const states = new Map(items.map((item) => [item.purchaseId, item.state]))
  const done = (id: string) => {
    const state = states.get(id)
    return state === 'confirmed' || state === 'disputed'
  }
  const count = deck.order.filter(done).length
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={deck.order.length}
      aria-valuenow={count}
      className="flex h-1 gap-1"
    >
      {deck.order.length > 30 ? (
        <span className="relative flex-1 overflow-hidden rounded-full bg-stage-line">
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-buys transition-[width] duration-300"
            style={{ width: `${(count / deck.order.length) * 100}%` }}
          />
        </span>
      ) : (
        deck.order.map((id, index) => (
          <span
            key={id}
            className={cn(
              'flex-1 rounded-full transition-colors duration-300',
              done(id) ? 'bg-buys' : index === deck.index ? 'bg-stage-foreground' : 'bg-stage-line'
            )}
          />
        ))
      )}
    </div>
  )
}

function StageIcon({
  label,
  hidden = false,
  onClick,
  children
}: {
  label: string
  hidden?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'flex size-11 shrink-0 items-center justify-center rounded-full text-stage-foreground outline-none focus-visible:ring-2 focus-visible:ring-stage-foreground active:bg-stage-line',
        hidden && 'invisible'
      )}
    >
      {children}
    </button>
  )
}

function StageText({
  disabled,
  onClick,
  children
}: {
  disabled: boolean
  onClick: () => void
  children: string
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="h-11 rounded-xl px-5 text-sm font-semibold text-stage-muted outline-none focus-visible:ring-2 focus-visible:ring-stage-foreground active:text-stage-foreground"
    >
      {children}
    </button>
  )
}

/** Everything that is not a list to check: loading, finished, closed, or broken. */
function Other({
  period,
  controller,
  onClose
}: {
  period: string
  controller: ReturnType<typeof usePurchaseReview>
  onClose: () => void
}) {
  const { copy, locale } = useI18n()
  const { navigate } = useAppNav()
  const { dashboard, effectiveIsAdmin } = useDashboard()
  const { review, loading, loadFailed, retry } = controller
  const [fixing, setFixing] = useState(false)
  const month = formatCyclePeriod(period, locale)
  const broken = review?.status === 'invalid' ? (review.broken ?? null) : null
  const brokenEntry = dashboard?.ledger.find((row) => row.id === broken?.purchaseId) ?? null

  let title = copy.reviewTitle
  let body: string = copy.reviewNoneBody
  let action: { label: string; run: () => void } | null = null
  if (loadFailed) {
    title = copy.reviewLoadFailed
    body = copy.dashboardLoadErrorBody
    action = { label: copy.reload, run: retry }
  } else if (review?.status === 'released') {
    title = copy.reviewReleasedTitle
    body = copy.reviewReleasedBody.replace('{month}', month)
    action = {
      label: copy.reviewReleasedAction,
      run: () => {
        onClose()
        navigate('month')
      }
    }
  } else if (review?.status === 'closed') {
    body = copy.reviewClosedBody.replace('{month}', month)
  } else if (review?.status === 'disabled') {
    title = copy.reviewOffTitle
    body = copy.reviewOffBody
  } else if (review?.status === 'invalid' && !broken) {
    title = copy.reviewLoadFailed
    body = copy.dashboardLoadErrorBody
  } else if (broken) {
    title = copy.reviewBrokenTitle
    const canFix = brokenEntry !== null && (broken.paidByViewer || effectiveIsAdmin)
    body = (canFix ? copy.reviewBrokenBody : copy.reviewBannerBrokenWait).replace(
      '{title}',
      broken.title ?? copy.kindBuys
    )
    if (canFix) action = { label: copy.reviewBrokenAction, run: () => setFixing(true) }
  }

  return (
    <div
      className={cn('mx-auto flex w-full max-w-lg flex-1 flex-col px-5', safeTop, safeBottom)}
      role={loadFailed ? 'alert' : undefined}
    >
      <div className="flex justify-end">
        <button
          type="button"
          aria-label={copy.reviewClose}
          onClick={onClose}
          className="flex size-11 items-center justify-center rounded-full bg-elevated text-muted-foreground"
        >
          <X className="size-5" />
        </button>
      </div>
      {loading && !loadFailed ? (
        <div role="status" aria-label={copy.loadingTitle} className="mt-6 space-y-4">
          <Skeleton className="h-96 w-full rounded-[28px]" />
          <Skeleton className="h-14 w-full rounded-2xl" />
        </div>
      ) : (
        <div className="flex flex-1 animate-rise flex-col items-center justify-center pb-16 text-center">
          {review?.status === 'released' ? (
            <span className="mb-5 flex size-16 items-center justify-center rounded-full bg-buys text-[#0b2a16]">
              <Check className="size-8" strokeWidth={3} />
            </span>
          ) : null}
          <h2 className="text-balance font-display text-2xl font-bold leading-tight tracking-tight">
            {title}
          </h2>
          <p className="mt-2 max-w-xs text-sm text-muted-foreground">{body}</p>
          {action ? (
            <Button variant="primary" size="lg" className="mt-6 min-w-56" onClick={action.run}>
              {action.label}
            </Button>
          ) : null}
        </div>
      )}
      {fixing ? (
        <PurchaseEditor
          open
          entry={brokenEntry}
          onOpenChange={(open) => {
            if (open) return
            setFixing(false)
            retry()
          }}
        />
      ) : null}
    </div>
  )
}

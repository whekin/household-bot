import { ArrowRight, Check, ReceiptText } from 'lucide-react'

import type { MiniAppPurchaseReviewSummary } from '@/api'
import { useAppNav } from '@/app/app-nav'
import { useDashboard } from '@/app/dashboard-context'
import { useReadySession } from '@/app/session-context'
import type { Copy, Locale } from '@/i18n'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatCyclePeriod, formatFriendlyDate } from '@/lib/dates'
import { haptics } from '@/telegram/webapp'
import { countPurchases, joinNames, waitingMembers, waitsForViewer } from './review-model'

type Summary = MiniAppPurchaseReviewSummary

function bannerText(
  summary: Summary,
  meId: string,
  copy: Copy,
  locale: Locale
): { title: string; body: string } {
  const month = formatCyclePeriod(summary.period, locale)
  if (summary.broken)
    return {
      title: copy.reviewBannerBroken.replace('{month}', month),
      body: (summary.broken.canFix
        ? copy.reviewBannerBrokenFix
        : copy.reviewBannerBrokenWait
      ).replace('{title}', summary.broken.title ?? copy.kindBuys)
    }
  const check = copy.reviewBannerTitle.replace('{month}', month)
  if (summary.objectionsToMine > 0 && summary.toReview === 0)
    return { title: check, body: copy.reviewBannerObjection }
  if (summary.toReview > 0) {
    const count = countPurchases(summary.toReview, locale)
    if (summary.shareRose === summary.toReview) return { title: check, body: copy.reviewBannerRose }
    return {
      title: check,
      body: summary.closed
        ? copy.reviewBannerLeft.replace('{count}', count)
        : copy.reviewBannerOpen
            .replace('{count}', count)
            .replace('{date}', formatFriendlyDate(summary.closesOn, locale))
    }
  }
  if (summary.myObjections > 0)
    return {
      title: check,
      body: copy.reviewBannerMyObjection.replace(
        '{count}',
        countPurchases(summary.myObjections, locale)
      )
    }
  if (summary.canSignOff)
    return {
      title: copy.reviewBannerApprove.replace('{month}', month),
      body: copy.reviewBannerSignOff
    }
  return {
    title: copy.reviewBannerWaiting.replace('{month}', month),
    body: copy.reviewBannerWaitingBody.replace(
      '{names}',
      joinNames(
        waitingMembers(summary.members)
          .filter((member) => member.memberId !== meId)
          .map((member) => member.displayName)
      )
    )
  }
}

/**
 * The review on Home: loud while the bill waits for the reader, quiet while it waits for
 * someone else, and gone while there is nothing to do or know.
 */
export function ReviewBanners() {
  const { dashboard } = useDashboard()
  const { copy, locale } = useI18n()
  const { openReview } = useAppNav()
  const meId = useReadySession().member.id
  const shown = (dashboard?.purchaseReviews ?? []).filter(
    (summary) => summary.closed || waitsForViewer(summary)
  )

  return shown.map((summary) => {
    const mine = waitsForViewer(summary)
    const loud = mine && summary.closed
    const { title, body } = bannerText(summary, meId, copy, locale)
    const done = summary.members.length - waitingMembers(summary.members).length
    return (
      <button
        key={summary.period}
        type="button"
        onClick={() => {
          haptics.impact(loud ? 'medium' : 'light')
          openReview(summary.period)
        }}
        className={cn(
          'flex w-full animate-rise items-center gap-3 rounded-[24px] p-4 text-left transition-transform active:scale-[0.99]',
          loud ? 'bg-buys text-[#0b2a16]' : mine ? 'bg-buys-soft text-buys-ink' : 'bg-card'
        )}
      >
        <span
          aria-hidden
          className={cn(
            'flex size-11 shrink-0 items-center justify-center rounded-2xl',
            loud ? 'bg-[#0b2a16] text-buys' : mine ? 'bg-buys text-[#0b2a16]' : 'bg-elevated'
          )}
        >
          {mine || summary.broken ? (
            <ReceiptText className="size-5" />
          ) : (
            <Check className="size-5 text-status-credit" strokeWidth={3} />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold leading-snug">{title}</span>
          <span
            className={cn(
              'mt-0.5 block text-[13px] leading-snug',
              mine ? 'opacity-80' : 'text-faint'
            )}
          >
            {body}
          </span>
          {summary.closed ? (
            <span aria-hidden className="mt-2 flex gap-1">
              {summary.members.map((member, index) => (
                <span
                  key={member.memberId}
                  className={cn(
                    'h-1 flex-1 rounded-full',
                    index < done
                      ? loud
                        ? 'bg-[#0b2a16]'
                        : 'bg-buys'
                      : loud
                        ? 'bg-[#0b2a16]/20'
                        : 'bg-field'
                  )}
                />
              ))}
            </span>
          ) : null}
        </span>
        <ArrowRight className="size-5 shrink-0" strokeWidth={2.5} aria-hidden />
      </button>
    )
  })
}

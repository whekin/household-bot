import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  executePurchaseReview,
  fetchShareOptions,
  miniAppQueryKeys,
  previewShare,
  type MiniAppPurchaseReview,
  type MiniAppPurchaseReviewItem,
  type PurchaseReviewCommand,
  type PurchaseReviewOutcome,
  type SharePosition
} from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useSession } from '@/app/session-context'
import { useToast } from '@/components/toast'
import { miniAppDemo } from '@/demo/loader'
import type { Copy } from '@/i18n'
import { useI18n } from '@/i18n/context'
import { withPendingDecisions, type Decision } from './review-model'

/** Where the review's requests go: the bot, or the demo household's own rules. */
export function useReviewTransport(period: string) {
  const { initData, readySession } = useSession()
  const { isDemo, demoScenario } = useDashboard()
  const viewerId = readySession?.member.id ?? ''
  const demo = isDemo ? miniAppDemo : null
  const source = isDemo ? `demo:${demoScenario}` : (initData ?? '')

  return useMemo(
    () => ({
      source,
      enabled: demo !== null || source !== '',
      command: async (command: PurchaseReviewCommand) =>
        demo
          ? demo.demoPurchaseReviewCommand(demoScenario, period, command, viewerId)
          : executePurchaseReview(source, period, command),
      options: async (purchaseId: string) =>
        demo
          ? demo.demoShareOptions(demoScenario, purchaseId, viewerId)
          : fetchShareOptions(source, period, purchaseId),
      preview: async (input: {
        purchaseId: string
        position: SharePosition
        currency: 'USD' | 'GEL'
      }) =>
        demo
          ? demo.demoSharePreview(demoScenario, input.purchaseId, input.position, viewerId)
          : previewShare(source, period, input)
    }),
    [demo, demoScenario, period, source, viewerId]
  )
}

/** What to say about an answer other than "saved"; null when the new list says it all. */
function outcomeMessage(
  outcome: PurchaseReviewOutcome,
  action: PurchaseReviewCommand['action'],
  copy: Copy
): string | null {
  if (outcome === 'released') return copy.reviewReleasedToast
  if (outcome === 'rate_pending') return copy.reviewRatePending
  if (outcome === 'stale' || outcome === 'incomplete')
    return action === 'approve' || action === 'release' ? copy.reviewStaleList : copy.reviewStale
  if (outcome === 'out_of_range' || outcome === 'not_allowed') return copy.reviewFailed
  return null
}

/**
 * One bill's review. Commands go out one after another and each answers with the review
 * as it is now, so a fast thumb cannot overtake the server: decisions show at once and
 * the purchase comes back if the server saw a different one.
 */
export function usePurchaseReview(period: string) {
  const transport = useReviewTransport(period)
  const { handleMiniAppRequestError } = useSession()
  const { refresh } = useDashboard()
  const { copy } = useI18n()
  const { showToast } = useToast()
  const queryClient = useQueryClient()
  const key = useMemo(
    () => [...miniAppQueryKeys.purchaseReview(transport.source), period],
    [transport.source, period]
  )
  const [pending, setPending] = useState<ReadonlyMap<string, Decision>>(new Map())
  const latest = useRef(new Map<string, number>())
  const line = useRef<Promise<unknown>>(Promise.resolve())
  const waiting = useRef(0)
  const changed = useRef(false)

  const query = useQuery({
    queryKey: key,
    queryFn: async (): Promise<MiniAppPurchaseReview> =>
      (await transport.command({ action: 'get' })).review,
    enabled: transport.enabled,
    refetchOnWindowFocus: true
  })

  useEffect(() => {
    if (query.error) handleMiniAppRequestError(query.error)
  }, [query.error, handleMiniAppRequestError])

  const run = useCallback(
    (command: PurchaseReviewCommand): Promise<PurchaseReviewOutcome | 'failed'> => {
      waiting.current += 1
      const work = line.current.then(async () => {
        // A list read before this command would put the old state back.
        await queryClient.cancelQueries({ queryKey: key })
        try {
          const { outcome, review, blocked } = await transport.command(command)
          queryClient.setQueryData(key, review)
          // A release that stopped halfway has moved some purchases all the same.
          if (outcome === 'saved' || command.action === 'release') changed.current = true
          const message =
            outcome === 'saved'
              ? null
              : outcome === 'settled'
                ? copy.reviewSettled.replace('{title}', blocked ?? copy.kindBuys)
                : outcomeMessage(outcome, command.action, copy)
          if (message) showToast(message, 'error')
          return outcome
        } catch (error) {
          if (!handleMiniAppRequestError(error)) showToast(copy.reviewFailed, 'error')
          // It may have been saved all the same: the list decides, not the lost answer.
          void queryClient.invalidateQueries({ queryKey: key })
          return 'failed' as const
        } finally {
          waiting.current -= 1
        }
      })
      line.current = work
      return work
    },
    [copy, handleMiniAppRequestError, key, queryClient, showToast, transport]
  )

  /** A decision on a purchase as it is on the screen; shown at once, checked in turn. */
  const decide = useCallback(
    async (item: MiniAppPurchaseReviewItem, decision: Decision, note = '') => {
      const seen = {
        purchaseId: item.purchaseId,
        version: item.version,
        shareMajor: item.shareMajor,
        currency: item.currency
      }
      const turn = (latest.current.get(item.purchaseId) ?? 0) + 1
      latest.current.set(item.purchaseId, turn)
      setPending((current) => new Map(current).set(item.purchaseId, decision))
      const outcome = await run(
        decision === 'confirmed'
          ? { action: 'confirm', ...seen }
          : { action: 'object', note, ...seen }
      )
      // A newer decision on the same purchase is still on its way: leave it on screen.
      if (latest.current.get(item.purchaseId) !== turn) return outcome
      setPending((current) => {
        const next = new Map(current)
        next.delete(item.purchaseId)
        return next
      })
      return outcome
    },
    [run]
  )

  const review = query.data ?? null
  const items = useMemo(
    () => (review?.status === 'pending' ? withPendingDecisions(review.items, pending) : []),
    [review, pending]
  )

  // Home and Month count from the same purchases; rebuilding them is slow, so it waits
  // until the review is left or a bill comes out of it.
  const refreshIfChanged = useCallback(() => {
    void line.current.then(() => {
      if (!changed.current) return
      changed.current = false
      void refresh()
    })
  }, [refresh])
  useEffect(() => refreshIfChanged, [refreshIfChanged])

  return {
    review,
    items,
    saving: pending.size > 0,
    loading: query.isPending,
    loadFailed: query.isError && !review,
    retry: () => void query.refetch(),
    run,
    decide,
    refreshIfChanged,
    transport
  }
}

export type PurchaseReviewController = ReturnType<typeof usePurchaseReview>

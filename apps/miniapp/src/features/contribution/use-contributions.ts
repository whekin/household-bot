import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'

import {
  executeContribution,
  miniAppQueryKeys,
  type ContributionCommand,
  type MiniAppContributions
} from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useSession } from '@/app/session-context'
import { useToast } from '@/components/toast'
import { miniAppDemo } from '@/demo/loader'
import { useI18n } from '@/i18n/context'

/**
 * Utilities contributions, and the open bill they may go into. Every action answers with
 * the fresh list; saving one also reloads the dashboard and statement, whose amounts
 * the server recounts.
 */
export function useContributions(enabled: boolean) {
  const { initData, readySession, handleMiniAppRequestError } = useSession()
  const { isDemo, demoScenario, effectivePeriod, refresh } = useDashboard()
  const queryClient = useQueryClient()
  const { copy } = useI18n()
  const { showToast } = useToast()
  const key = isDemo
    ? (['miniapp', 'contributions', 'demo', demoScenario] as const)
    : miniAppQueryKeys.contributions(initData ?? '')

  async function send(command: ContributionCommand): Promise<MiniAppContributions> {
    if (isDemo && miniAppDemo) {
      return miniAppDemo.demoContributionCommand(demoScenario, command, {
        viewerId: readySession?.member.id ?? '',
        period: effectivePeriod
      })
    }
    return executeContribution(initData ?? '', command)
  }

  const query = useQuery({
    queryKey: key,
    queryFn: () => send({ action: 'list' }),
    enabled: enabled && (isDemo || Boolean(initData))
  })

  useEffect(() => {
    if (query.error) handleMiniAppRequestError(query.error)
  }, [query.error, handleMiniAppRequestError])

  // The server's refusals that a member can act on, in their words.
  function failure(error: unknown): string {
    const message = error instanceof Error ? error.message : ''
    if (message === 'That is more than the others pay in this bill') return copy.contributionTooBig
    if (message === 'This bill has no utilities to pay yet') return copy.contributionNoBillYet
    return copy.contributionFailed
  }

  /** Runs a change and says how it went; true once the server has it. */
  async function run(command: ContributionCommand, saved: string): Promise<boolean> {
    try {
      queryClient.setQueryData(key, await send(command))
    } catch (error) {
      if (!handleMiniAppRequestError(error)) showToast(failure(error), 'error')
      return false
    }
    showToast(saved, 'success')
    await refresh()
    return true
  }

  return {
    contributions: query.data?.contributions ?? [],
    periods: query.data?.periods ?? [],
    loading: query.isPending,
    loadFailed: query.isError,
    retry: () => void query.refetch(),
    run
  }
}

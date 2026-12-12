import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'

import { executeChipIn, type ChipInCommand, type MiniAppChipIn } from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useSession } from '@/app/session-context'
import { useToast } from '@/components/toast'
import { miniAppDemo } from '@/demo/loader'
import { useI18n } from '@/i18n/context'

/**
 * One purchase's chip-in. Every action answers with it as it is now; a change also
 * reloads the dashboard, whose balances follow the purchase's new split.
 */
export function useChipIn(purchaseId: string | null) {
  const { initData, readySession, handleMiniAppRequestError } = useSession()
  const { isDemo, demoScenario, refresh } = useDashboard()
  const queryClient = useQueryClient()
  const { copy } = useI18n()
  const { showToast } = useToast()
  const key = ['miniapp', 'chip-in', isDemo ? `demo:${demoScenario}` : initData, purchaseId]

  async function send(command: ChipInCommand): Promise<MiniAppChipIn | null> {
    if (isDemo && miniAppDemo) {
      return miniAppDemo.demoChipInCommand(demoScenario, command, {
        viewerId: readySession?.member.id ?? ''
      })
    }
    return executeChipIn(initData ?? '', command)
  }

  const query = useQuery({
    queryKey: key,
    queryFn: () => send({ action: 'get', purchaseId: purchaseId ?? '' }),
    enabled: purchaseId !== null && (isDemo || Boolean(initData))
  })

  useEffect(() => {
    if (query.error) handleMiniAppRequestError(query.error)
  }, [query.error, handleMiniAppRequestError])

  /** Runs a change and says how it went; true once the server has it. */
  async function run(command: ChipInCommand, saved: string): Promise<boolean> {
    try {
      queryClient.setQueryData(key, await send(command))
    } catch (error) {
      if (handleMiniAppRequestError(error)) return false
      const message = error instanceof Error ? error.message : ''
      if (message === 'chip_in_changed') {
        showToast(copy.chipInChanged, 'error')
        await Promise.all([query.refetch(), refresh()])
        return false
      }
      showToast(
        message === 'That is more than is left to cover' ? copy.chipInTooMuch : copy.chipInFailed,
        'error'
      )
      return false
    }
    showToast(saved, 'success')
    await refresh()
    return true
  }

  return {
    chipIn: query.data ?? null,
    loading: query.isPending && purchaseId !== null,
    loadFailed: query.isError,
    retry: () => void query.refetch(),
    run
  }
}

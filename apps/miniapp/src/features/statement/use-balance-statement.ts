import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'

import { fetchMiniAppBalanceStatement, miniAppQueryKeys, type MiniAppBalanceStatement } from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useSession } from '@/app/session-context'

/** The household's balance statement: fetched once a screen needs it, demo data in demo mode. */
export function useBalanceStatement(): {
  statement: MiniAppBalanceStatement | null
  loading: boolean
  error: Error | null
  refetching: boolean
  retry: () => void
} {
  const { initData, handleMiniAppRequestError } = useSession()
  const { isDemo, demoStatement } = useDashboard()
  const query = useQuery({
    queryKey: miniAppQueryKeys.balanceStatement(initData ?? ''),
    queryFn: () => fetchMiniAppBalanceStatement(initData ?? ''),
    enabled: !isDemo && Boolean(initData)
  })

  useEffect(() => {
    if (query.error) handleMiniAppRequestError(query.error)
  }, [query.error, handleMiniAppRequestError])

  if (isDemo) {
    return {
      statement: demoStatement,
      loading: false,
      error: null,
      refetching: false,
      retry: () => {}
    }
  }
  return {
    statement: query.data ?? null,
    loading: query.isPending,
    error: query.error,
    refetching: query.isFetching,
    retry: () => void query.refetch()
  }
}

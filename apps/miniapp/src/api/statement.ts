import { miniAppApiError, readMiniApp } from './client'
import type { MiniAppBalanceStatement } from './types'

export async function fetchMiniAppBalanceStatement(
  initData: string
): Promise<MiniAppBalanceStatement> {
  const { response, payload } = await readMiniApp<{
    ok: boolean
    authorized?: boolean
    statement?: MiniAppBalanceStatement
    error?: string
  }>('/api/miniapp/balance-statement', { initData })

  if (!response.ok || !payload.authorized || !payload.statement) {
    throw miniAppApiError(response, payload, 'Failed to load the statement')
  }

  return payload.statement
}

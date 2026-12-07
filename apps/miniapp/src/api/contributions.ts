import { minorToMajorString, parseMoneyInput } from '@/lib/money'
import { miniAppApiError, postMiniApp } from './client'
import type { MiniAppContribution, MiniAppContributions } from './types'

export type ContributionCommand =
  | { action: 'list' }
  | { action: 'add'; id: string; amountMajor: string; period: string; note: string | null }
  | { action: 'delete'; id: string }

/** The add command as the server expects it: a normalized amount and no blank note. */
export function contributionAddCommand(input: {
  id: string
  amount: string
  period: string
  note: string
}): Extract<ContributionCommand, { action: 'add' }> {
  const note = input.note.trim()
  return {
    action: 'add',
    id: input.id,
    amountMajor: minorToMajorString(parseMoneyInput(input.amount)),
    period: input.period,
    note: note === '' ? null : note
  }
}

/** Every action answers with the fresh list, so callers never read it back separately. */
export async function executeContribution(
  initData: string,
  command: ContributionCommand
): Promise<MiniAppContributions> {
  const { response, payload } = await postMiniApp<{
    authorized?: boolean
    contributions?: MiniAppContribution[]
    periods?: string[]
    error?: string
  }>('/api/miniapp/contributions', { initData, ...command })
  if (!response.ok || !payload.authorized || !payload.contributions || !payload.periods)
    throw miniAppApiError(response, payload, 'Unable to load contributions')
  return { contributions: payload.contributions, periods: payload.periods }
}

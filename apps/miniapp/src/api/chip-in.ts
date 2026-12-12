import { miniAppApiError, postMiniApp } from './client'
import type { MiniAppChipIn, MiniAppChipInAsk, MiniAppChipInChoice } from './types'

export type ChipInCommand =
  | { action: 'get'; purchaseId: string }
  | { action: 'start'; purchaseId: string }
  | { action: 'ask'; purchaseId: string; ask: MiniAppChipInAsk }
  | {
      action: 'choose'
      purchaseId: string
      choice: MiniAppChipInChoice
      expectedShareMajor: string
      currency: MiniAppChipIn['currency']
    }
  | { action: 'stop'; purchaseId: string }

/** Every action answers with the chip-in as it is now; null once the payer stopped it. */
export async function executeChipIn(
  initData: string,
  command: ChipInCommand
): Promise<MiniAppChipIn | null> {
  const { response, payload } = await postMiniApp<{
    authorized?: boolean
    chipIn?: MiniAppChipIn | null
    error?: string
  }>('/api/miniapp/chip-in', { initData, ...command })
  if (!response.ok || !payload.authorized || payload.chipIn === undefined)
    throw miniAppApiError(response, payload, 'Unable to load the chip-in')
  return payload.chipIn
}

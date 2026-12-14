import type { MiniAppDashboard } from '@/api'
import { majorStringToMinor } from '@/lib/money'

export type CycleHistoryEntry = NonNullable<MiniAppDashboard['cycleHistory']>[number]

export function cycleHistoryStatus(
  cycle: Pick<CycleHistoryEntry, 'totalRemainingMajor'>
): 'settled' | 'outstanding' | 'credit' {
  const remainingMinor = majorStringToMinor(cycle.totalRemainingMajor)
  if (remainingMinor === 0n) return 'settled'
  return remainingMinor > 0n ? 'outstanding' : 'credit'
}

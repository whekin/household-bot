import { createContext, useContext } from 'react'

import type { StatementRoute } from '@/features/statement/statement-route'

export type TabId = 'home' | 'month' | 'history' | 'house'

export const TAB_IDS: readonly TabId[] = ['home', 'month', 'history', 'house']

type AppNav = {
  tab: TabId
  navigate: (tab: TabId) => void
  openAdd: () => void
  openBuys: (options?: { transfer?: boolean }) => void
  openChores: () => void
  /** Checking the purchases of one bill, full screen. */
  openReview: (period: string) => void
  /** The balance statement; the viewer and their newest month unless told otherwise. */
  openStatement: (route?: Partial<StatementRoute>) => void
}

export const AppNavContext = createContext<AppNav | null>(null)

/** Cross-screen navigation: switch tabs and open the shell-level sheets. */
export function useAppNav(): AppNav {
  const value = useContext(AppNavContext)
  if (!value) throw new Error('useAppNav must be used within AppNavContext')
  return value
}

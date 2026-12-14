import { homeLaunch } from './launch-route'
import { QueryClientProvider } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'

import { AppHeader, TabBar } from '@/components/layout'
import { BlockedScreen, LoadingScreen, OnboardingScreen } from '@/components/session-states'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Sheet } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { ToastProvider } from '@/components/toast'
import { ViewErrorBoundary } from '@/components/view-error-boundary'
import { AddSheet, type AddChoice } from '@/features/add/add-sheet'
import { chipInHash, launchChipInRoute } from '@/features/chip-in/chip-in-route'
import { launchReviewRoute, reviewHash } from '@/features/purchase-review/review-route'
import { HomeView } from '@/features/home/home-view'
import {
  launchStatementRoute,
  statementHash,
  type StatementRoute
} from '@/features/statement/statement-route'
import { I18nProvider, useI18n } from '@/i18n/context'
import { AppNavContext, TAB_IDS, type TabId } from './app-nav'
import { DashboardProvider, useDashboard } from './dashboard-context'
import { miniAppQueryClient } from './query-client'
import { SessionProvider, useSession } from './session-context'
import { ThemeProvider } from './theme-context'

const MonthView = lazy(() =>
  import('@/features/month/month-view').then((module) => ({ default: module.MonthView }))
)
const HistoryView = lazy(() =>
  import('@/features/history/history-view').then((module) => ({ default: module.HistoryView }))
)
const HouseView = lazy(() =>
  import('@/features/house/house-view').then((module) => ({ default: module.HouseView }))
)
const PurchaseEditor = lazy(() =>
  import('@/features/forms/purchase-form').then((module) => ({
    default: module.PurchaseEditor
  }))
)
const UtilityEditor = lazy(() =>
  import('@/features/forms/bill-form').then((module) => ({
    default: module.UtilityEditor
  }))
)
const PaymentEditor = lazy(() =>
  import('@/features/forms/payment-form').then((module) => ({
    default: module.PaymentEditor
  }))
)
const BuysSheet = lazy(() =>
  import('@/features/home/buys-sheet').then((module) => ({ default: module.BuysSheet }))
)
const StatementView = lazy(() =>
  import('@/features/statement/statement-view').then((module) => ({
    default: module.StatementView
  }))
)
const ChipInSheet = lazy(() =>
  import('@/features/chip-in/chip-in-sheet').then((module) => ({ default: module.ChipInSheet }))
)
const PurchaseReviewScreen = lazy(() =>
  import('@/features/purchase-review/purchase-review-screen').then((module) => ({
    default: module.PurchaseReviewScreen
  }))
)
const ChoresView = lazy(() =>
  import('@/features/chores/chores-view').then((module) => ({ default: module.ChoresView }))
)

function tabFromHash(): TabId {
  const hash = window.location.hash.replace('#', '')
  return (TAB_IDS as readonly string[]).includes(hash) ? (hash as TabId) : 'home'
}

function ViewLoading() {
  const { copy } = useI18n()
  return (
    <div role="status" aria-label={copy.loadingTitle} className="space-y-3">
      <Skeleton className="h-44 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  )
}

function ViewLoadError({
  title,
  onRetry,
  loading = false
}: {
  title: string
  onRetry: () => void
  loading?: boolean
}) {
  const { copy } = useI18n()
  return (
    <Card>
      <div role="alert" className="space-y-3 py-2 text-center">
        <p className="font-semibold">{title}</p>
        <p className="text-sm text-muted-foreground">{copy.dashboardLoadErrorBody}</p>
        <Button variant="primary" loading={loading} onClick={onRetry}>
          {copy.reload}
        </Button>
      </div>
    </Card>
  )
}

function DashboardContent({
  tab,
  choresOpen,
  launch,
  onCloseChores,
  statement,
  onStatementChange
}: {
  tab: TabId
  choresOpen: boolean
  launch: string | null
  onCloseChores: () => void
  statement: StatementRoute | null
  onStatementChange: (route: StatementRoute | null) => void
}) {
  const { dashboard, error, adminError, refreshing, refresh } = useDashboard()
  const { copy } = useI18n()

  if (!choresOpen && ((error && !dashboard) || (!statement && tab !== 'home' && adminError))) {
    return (
      <ViewLoadError
        title={copy.dashboardLoadErrorTitle}
        loading={refreshing}
        onRetry={() => void refresh()}
      />
    )
  }

  const view = choresOpen ? 'chores' : statement ? 'statement' : tab
  return (
    <ViewErrorBoundary
      key={view}
      fallback={
        <ViewLoadError title={copy.viewLoadErrorTitle} onRetry={() => window.location.reload()} />
      }
    >
      <Suspense fallback={<ViewLoading />}>
        {view === 'chores' ? <ChoresView onBack={onCloseChores} /> : null}
        {statement && view === 'statement' ? (
          <StatementView
            route={statement}
            onRouteChange={onStatementChange}
            onBack={() => onStatementChange(null)}
          />
        ) : null}
        {view === 'home' ? <HomeView initialBill={launch} /> : null}
        {view === 'month' ? <MonthView /> : null}
        {view === 'history' ? <HistoryView /> : null}
        {view === 'house' ? <HouseView /> : null}
      </Suspense>
    </ViewErrorBoundary>
  )
}

/** Sheets any screen can open: the Add chooser, the editors it leads to, shared buys. */
function ShellSheets({
  addOpen,
  setAddOpen,
  buys,
  setBuys
}: {
  addOpen: boolean
  setAddOpen: (open: boolean) => void
  buys: { open: boolean; transfer: boolean }
  setBuys: (value: { open: boolean; transfer: boolean }) => void
}) {
  const [editor, setEditor] = useState<Exclude<AddChoice, 'transfer'> | null>(null)

  return (
    <>
      <AddSheet
        open={addOpen}
        onOpenChange={setAddOpen}
        onChoose={(choice) => {
          if (choice === 'transfer') setBuys({ open: true, transfer: true })
          else setEditor(choice)
        }}
      />
      {/* Editors load on first use; Home's first paint does not wait for them. A failed
          chunk or a crash inside one closes into a small error sheet, not a blank app. */}
      <ViewErrorBoundary
        key={`${editor ?? ''}:${buys.open}`}
        fallback={
          <SheetError
            onClose={() => {
              setEditor(null)
              setBuys({ open: false, transfer: false })
            }}
          />
        }
      >
        <Suspense fallback={null}>
          {editor === 'purchase' ? (
            <PurchaseEditor open entry={null} onOpenChange={(open) => !open && setEditor(null)} />
          ) : null}
          {editor === 'bill' ? (
            <UtilityEditor open entry={null} onOpenChange={(open) => !open && setEditor(null)} />
          ) : null}
          {editor === 'payment' ? (
            <PaymentEditor
              open
              entry={null}
              prefill={null}
              onOpenChange={(open) => !open && setEditor(null)}
            />
          ) : null}
          {buys.open ? (
            <BuysSheet
              open
              startWithTransfer={buys.transfer}
              onOpenChange={(open) => {
                if (!open) setBuys({ open: false, transfer: false })
              }}
            />
          ) : null}
        </Suspense>
      </ViewErrorBoundary>
    </>
  )
}

function SheetError({ onClose }: { onClose: () => void }) {
  const { copy } = useI18n()
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={copy.viewLoadErrorTitle}
      description={copy.dashboardLoadErrorBody}
    >
      <Button
        variant="primary"
        size="lg"
        className="w-full"
        onClick={() => window.location.reload()}
      >
        {copy.reload}
      </Button>
    </Sheet>
  )
}

function AuthenticatedApp() {
  const [launch, setLaunch] = useState(homeLaunch)
  const [choresOpen, setChoresOpen] = useState(
    window.location.hash === '#chores' || launch === 'chores'
  )
  // Opened on top of a tab, like chores; a bot link can open the app straight onto it.
  const [statement, setStatement] = useState<StatementRoute | null>(launchStatementRoute)
  const [tab, setTab] = useState<TabId>(tabFromHash)
  const [addOpen, setAddOpen] = useState(false)
  const [buys, setBuys] = useState({ open: false, transfer: false })
  // A purchase card's "chip in" button opens the app straight onto that purchase.
  const [chipIn, setChipIn] = useState<string | null>(launchChipInRoute)
  // The bill whose purchases are being checked; the group's card opens the app here too.
  const [review, setReview] = useState<string | null>(launchReviewRoute)

  const hash = review
    ? reviewHash(review)
    : chipIn
      ? chipInHash(chipIn)
      : choresOpen
        ? '#chores'
        : statement
          ? statementHash(statement)
          : tab === 'home'
            ? ''
            : `#${tab}`
  const screen = choresOpen ? 'chores' : statement ? 'statement' : tab
  useEffect(() => {
    if (window.location.hash !== hash) {
      history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`)
    }
  }, [hash])
  useEffect(() => {
    window.scrollTo({ top: 0 })
  }, [screen])

  const nav = useMemo(
    () => ({
      tab,
      navigate: (next: TabId) => {
        setLaunch(null)
        setChoresOpen(false)
        setStatement(null)
        setTab(next)
      },
      openAdd: () => setAddOpen(true),
      openBuys: (options?: { transfer?: boolean }) =>
        setBuys({ open: true, transfer: options?.transfer ?? false }),
      openChores: () => {
        setLaunch(null)
        setStatement(null)
        setChoresOpen(true)
      },
      openReview: (period: string) => setReview(period),
      openStatement: (route?: Partial<StatementRoute>) => {
        setLaunch(null)
        setBuys({ open: false, transfer: false })
        setChoresOpen(false)
        setStatement({ memberId: route?.memberId ?? null, period: route?.period ?? null })
      }
    }),
    [tab]
  )

  return (
    <AppNavContext.Provider value={nav}>
      <DashboardProvider
        loadAdminData={!choresOpen && !statement && (tab === 'month' || tab === 'house')}
      >
        <div className="pb-[calc(96px+env(safe-area-inset-bottom))]">
          <AppHeader />
          <main className="mx-auto max-w-lg px-4 pt-3">
            <DashboardContent
              tab={tab}
              choresOpen={choresOpen}
              launch={launch === 'chores' ? null : launch}
              onCloseChores={() => setChoresOpen(false)}
              statement={statement}
              onStatementChange={setStatement}
            />
          </main>
        </div>
        <TabBar tab={choresOpen ? 'house' : tab} onChange={nav.navigate} onAdd={nav.openAdd} />
        <ShellSheets addOpen={addOpen} setAddOpen={setAddOpen} buys={buys} setBuys={setBuys} />
        {review ? (
          <ViewErrorBoundary key={review} fallback={<SheetError onClose={() => setReview(null)} />}>
            <Suspense fallback={null}>
              <PurchaseReviewScreen period={review} onClose={() => setReview(null)} />
            </Suspense>
          </ViewErrorBoundary>
        ) : null}
        {chipIn ? (
          <ViewErrorBoundary key={chipIn} fallback={<SheetError onClose={() => setChipIn(null)} />}>
            <Suspense fallback={null}>
              <ChipInSheet purchaseId={chipIn} onClose={() => setChipIn(null)} />
            </Suspense>
          </ViewErrorBoundary>
        ) : null}
      </DashboardProvider>
    </AppNavContext.Provider>
  )
}

function AppContent() {
  const { session } = useSession()

  if (session.status === 'loading') {
    return <LoadingScreen />
  }
  if (session.status === 'blocked') {
    return <BlockedScreen reason={session.reason} />
  }
  if (session.status === 'onboarding') {
    return <OnboardingScreen mode={session.mode} householdName={session.householdName} />
  }
  return <AuthenticatedApp />
}

export function App() {
  return (
    <QueryClientProvider client={miniAppQueryClient}>
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <SessionProvider>
              <AppContent />
            </SessionProvider>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}

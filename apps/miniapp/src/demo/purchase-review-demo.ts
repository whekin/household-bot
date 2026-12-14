import {
  changeOwnPurchasePosition,
  DomainError,
  Money,
  percentOfMinor,
  purchaseReviewFingerprint,
  purchaseReviewGate,
  purchaseReviewState,
  purchaseSplitShares,
  type PurchasePosition,
  type PurchaseReviewRecord,
  type PurchaseSplitState
} from '@household/domain'

import type {
  MiniAppPurchaseReview,
  MiniAppPurchaseReviewSummary,
  MiniAppShareOptions,
  MiniAppSharePreview,
  PurchaseReviewCommand,
  PurchaseReviewOutcome,
  SharePosition
} from '../api'
import { majorStringToMinor, minorToMajorString } from '@/lib/money'

/**
 * The /api/miniapp/purchase-review endpoint for the demo household, worked out with the
 * same rules as the bot, so every state of the review can be walked through by hand.
 */
const STAS = 'demo-member'
const CHORB = 'member-chorb'
const EL = 'member-el'
const MEMBERS = [STAS, CHORB, EL]
const NAMES: Record<string, string> = { [STAS]: 'Stas', [CHORB]: 'Chorbanaut', [EL]: 'El' }

type Split = Record<string, bigint> | 'equal' | readonly string[]
type Review = PurchaseReviewRecord & { note: string | null }
type DemoPurchase = {
  id: string
  version: number
  title: string
  payer: string
  amount: bigint
  /** Days before the first of the bill's month. */
  daysAgo: number
  split: PurchaseSplitState
  chipIn: boolean
  moved: boolean
  reviews: Map<string, Review>
}
type DemoReview = {
  closed: boolean
  released: boolean
  purchases: DemoPurchase[]
  signOffs: Map<string, { fingerprint: string; totalShareMinor: bigint }>
}
export type DemoReviewScenario = 'review' | 'review-early' | 'review-waiting'

const total = (purchase: DemoPurchase) => Money.fromMinor(purchase.amount, 'GEL')
const sharesOf = (purchase: DemoPurchase) =>
  purchaseSplitShares({ total: total(purchase), split: purchase.split })

function buy(
  id: string,
  title: string,
  payer: string,
  amount: bigint,
  daysAgo: number,
  split: Split = 'equal',
  extra: Partial<Pick<DemoPurchase, 'chipIn' | 'moved' | 'version'>> = {}
): DemoPurchase {
  return {
    id,
    version: 1,
    title,
    payer,
    amount,
    daysAgo,
    split:
      split === 'equal'
        ? { mode: 'equal', includedIds: MEMBERS }
        : Array.isArray(split)
          ? { mode: 'equal', includedIds: split as readonly string[] }
          : {
              mode: 'custom_amounts',
              shares: new Map(Object.entries(split as Record<string, bigint>))
            },
    chipIn: false,
    moved: false,
    ...extra,
    reviews: new Map()
  }
}

function confirm(purchase: DemoPurchase, memberId: string) {
  purchase.reviews.set(memberId, {
    coreVersion: purchase.version,
    seenShareMinor: sharesOf(purchase).get(memberId) ?? 0n,
    status: 'confirmed',
    note: null
  })
}

function seed(scenario: DemoReviewScenario): DemoReview {
  const groceries = buy('groceries', 'Продукты на барбекю', CHORB, 12000n, 24)
  const wine = buy('wine', 'Вино к ужину', EL, 6400n, 21, [CHORB, EL])
  const soap = buy('soap', 'Средство для посуды и губки', STAS, 4505n, 17)
  const heater = buy(
    'heater',
    'Конвекторный обогреватель в гостиную, 2000 Вт, с доставкой из Тбилиси',
    CHORB,
    28990n,
    12,
    { [STAS]: 9000n, [CHORB]: 12990n, [EL]: 7000n },
    { chipIn: true }
  )
  const coffee = buy('coffee', 'Кофе в зёрнах, 1 кг', EL, 5400n, 10, 'equal', { version: 2 })
  const bulbs = buy('bulbs', 'Лампочки', CHORB, 2890n, 4, 'equal', { moved: true })
  const firewood = buy('firewood', 'Дрова', EL, 18000n, 2)
  const state: DemoReview = {
    closed: scenario !== 'review-early',
    released: false,
    purchases: [groceries, wine, soap, heater, coffee, bulbs, firewood],
    signOffs: new Map()
  }
  if (scenario === 'review-early') {
    state.purchases = [groceries, wine, soap, coffee]
    confirm(groceries, STAS)
    confirm(groceries, EL)
    confirm(soap, EL)
    return state
  }
  for (const purchase of state.purchases) confirm(purchase, EL)
  if (scenario === 'review') {
    // The firewood came to 45.00 when Stas agreed to it; El has dropped a share since.
    firewood.reviews.set(STAS, {
      coreVersion: 1,
      seenShareMinor: 4500n,
      status: 'confirmed',
      note: null
    })
    coffee.reviews.set(STAS, {
      coreVersion: 1,
      seenShareMinor: 1500n,
      status: 'confirmed',
      note: null
    })
    for (const purchase of [groceries, wine]) confirm(purchase, CHORB)
    soap.reviews.set(CHORB, {
      coreVersion: 1,
      seenShareMinor: 1501n,
      status: 'disputed',
      note: 'В чеке было 35, а не 45'
    })
    return state
  }
  for (const purchase of state.purchases) confirm(purchase, STAS)
  for (const purchase of [groceries, wine, soap]) confirm(purchase, CHORB)
  for (const memberId of [STAS, EL])
    state.signOffs.set(memberId, {
      fingerprint: fingerprintOf(state),
      totalShareMinor: totalShare(state, memberId)
    })
  return state
}

const fingerprintOf = (state: DemoReview) =>
  purchaseReviewFingerprint(
    state.purchases.map((purchase) => ({ purchaseId: purchase.id, coreVersion: purchase.version }))
  )
const totalShare = (state: DemoReview, memberId: string) =>
  state.purchases.reduce((sum, purchase) => sum + (sharesOf(purchase).get(memberId) ?? 0n), 0n)

const store = new Map<string, DemoReview>()
const isReviewScenario = (scenario: string): scenario is DemoReviewScenario =>
  scenario === 'review' || scenario === 'review-early' || scenario === 'review-waiting'

function stateOf(scenario: string): DemoReview | null {
  if (!isReviewScenario(scenario)) return null
  const state = store.get(scenario) ?? seed(scenario)
  store.set(scenario, state)
  return state
}

function gateOf(state: DemoReview) {
  const fingerprint = fingerprintOf(state)
  const signedOffIds = new Set(
    [...state.signOffs]
      .filter(
        ([memberId, signOff]) =>
          signOff.fingerprint === fingerprint &&
          totalShare(state, memberId) <= signOff.totalShareMinor
      )
      .map(([memberId]) => memberId)
  )
  const gate = purchaseReviewGate({
    reviewerIds: MEMBERS,
    signOffOpen: state.closed,
    signedOffIds,
    items: state.purchases.map((purchase) => ({
      purchaseId: purchase.id,
      states: statesOf(purchase)
    }))
  })
  const members = MEMBERS.map((memberId) => ({
    memberId,
    displayName: NAMES[memberId]!,
    toReview: gate.pending.get(memberId)?.toReview ?? 0,
    signOffOwed: gate.pending.get(memberId)?.signOffOwed ?? false,
    objections: gate.disputes.filter((dispute) => dispute.memberId === memberId).length
  }))
  return { fingerprint, gate, members, signedOffIds }
}

function statesOf(purchase: DemoPurchase) {
  const shares = sharesOf(purchase)
  return new Map(
    [...purchase.reviews].map(([memberId, review]) => [
      memberId,
      purchaseReviewState(review, {
        coreVersion: purchase.version,
        shareMinor: shares.get(memberId) ?? 0n
      })
    ])
  )
}

function shift(period: string, months: number): string {
  const [year = 2026, month = 1] = period.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1 + months, 1)).toISOString().slice(0, 7)
}

const signed = (minor: bigint) => minorToMajorString(minor)

function viewOf(state: DemoReview, period: string, viewer: string): MiniAppPurchaseReview {
  if (state.released) return { status: 'released', period }
  const { fingerprint, members, signedOffIds } = gateOf(state)
  const share = totalShare(state, viewer)
  const paid = state.purchases
    .filter((purchase) => purchase.payer === viewer)
    .reduce((sum, purchase) => sum + purchase.amount, 0n)
  return {
    status: 'pending',
    period,
    nextPeriod: shift(period, 1),
    kind: 'utilities',
    currency: 'GEL',
    fingerprint,
    closed: state.closed,
    closesOn: `${period}-01`,
    signedOff: signedOffIds.has(viewer),
    canSignOff: state.purchases.every((purchase) => statesOf(purchase).get(viewer) === 'confirmed'),
    totalShareMajor: signed(share),
    paidMajor: signed(paid),
    balanceMajor: signed(share - paid),
    members,
    items: state.purchases.map((purchase) => {
      const shares = sharesOf(purchase)
      const states = statesOf(purchase)
      const own = purchase.reviews.get(viewer)
      const shareMajor = signed(shares.get(viewer) ?? 0n)
      const date = new Date(`${period}-01T12:00:00Z`)
      date.setUTCDate(date.getUTCDate() - purchase.daysAgo)
      return {
        purchaseId: purchase.id,
        version: purchase.version,
        title: purchase.title,
        occurredAt: date.toISOString(),
        payerMemberId: purchase.payer,
        payerDisplayName: NAMES[purchase.payer]!,
        paidByViewer: purchase.payer === viewer,
        payerActive: true,
        amountMajor: signed(purchase.amount),
        currency: 'GEL' as const,
        state: states.get(viewer) ?? ('to_review' as const),
        changedSinceReview: own !== undefined && own.coreVersion !== purchase.version,
        agreedShareMajor:
          own?.coreVersion === purchase.version && own.status === 'confirmed'
            ? signed(own.seenShareMinor)
            : null,
        shareMajor,
        billShareMajor: shareMajor,
        split: purchase.split.mode === 'equal' ? ('equal' as const) : ('amounts' as const),
        chipIn: purchase.chipIn,
        movedFrom: purchase.moved ? shift(period, -1) : null,
        agreed:
          ![...states.values()].includes('disputed') &&
          MEMBERS.every((id) => (shares.get(id) ?? 0n) === 0n || states.get(id) === 'confirmed'),
        shares: [...shares].map(([memberId, minor]) => ({
          memberId,
          displayName: NAMES[memberId]!,
          shareMajor: signed(minor)
        })),
        objections: [...purchase.reviews]
          .filter(([memberId]) => states.get(memberId) === 'disputed')
          .map(([memberId, review]) => ({
            memberId,
            displayName: NAMES[memberId]!,
            note: review.note
          }))
      }
    })
  }
}

function resplit(
  purchase: DemoPurchase,
  viewer: string,
  position: SharePosition
): { split: PurchaseSplitState; preview: MiniAppSharePreview } {
  const before = sharesOf(purchase)
  let ask: PurchasePosition =
    position.kind === 'amount'
      ? { kind: 'amount', amountMinor: majorStringToMinor(position.amountMajor) }
      : position.kind === 'percent'
        ? { kind: 'amount', amountMinor: percentOfMinor(purchase.amount, position.basisPoints) }
        : position
  if (ask.kind === 'equal' && purchase.split.mode === 'custom_amounts') {
    const count = new Set([...before.keys(), purchase.payer, viewer]).size
    ask = { kind: 'amount', amountMinor: purchase.amount / BigInt(count) }
  }
  const split = changeOwnPurchasePosition({
    total: total(purchase),
    payerId: purchase.payer,
    split: purchase.split,
    memberId: viewer,
    position: ask
  })
  const after = purchaseSplitShares({ total: total(purchase), split })
  return {
    split,
    preview: {
      revision: JSON.stringify([...after].map(([id, minor]) => [id, String(minor)])),
      shareMajor: signed(after.get(viewer) ?? 0n),
      changes: MEMBERS.filter((id) => (after.get(id) ?? 0n) !== (before.get(id) ?? 0n)).map(
        (id) => ({
          memberId: id,
          displayName: NAMES[id]!,
          shareMajor: signed(after.get(id) ?? 0n),
          deltaMajor: signed((after.get(id) ?? 0n) - (before.get(id) ?? 0n))
        })
      )
    }
  }
}

export function demoReviewSummaries(
  scenario: string,
  period: string,
  viewer: string
): MiniAppPurchaseReviewSummary[] {
  const state = stateOf(scenario)
  if (!state || state.released) return []
  const reviewed = state.closed ? period : shift(period, 1)
  const view = viewOf(state, reviewed, viewer)
  if (view.status !== 'pending') return []
  const own = view.members.find((member) => member.memberId === viewer)!
  return [
    {
      period: reviewed,
      kind: 'utilities',
      closed: state.closed,
      closesOn: `${reviewed}-01`,
      purchases: view.items.length,
      toReview: own.toReview,
      shareRose: view.items.filter((item) => item.state === 'share_rose').length,
      signedOff: view.signedOff,
      canSignOff: view.canSignOff && !view.signedOff,
      myObjections: own.objections,
      objectionsToMine: view.items
        .filter((item) => item.paidByViewer)
        .reduce((count, item) => count + item.objections.length, 0),
      members: view.members,
      broken: null
    }
  ]
}

const NOTHING: MiniAppPurchaseReview = { status: 'not_found', period: '' }

export function demoPurchaseReviewCommand(
  scenario: string,
  period: string,
  command: PurchaseReviewCommand,
  viewer: string
): { outcome: PurchaseReviewOutcome; review: MiniAppPurchaseReview; blocked?: string | null } {
  const state = stateOf(scenario)
  if (!state) return { outcome: 'ready', review: { ...NOTHING, period } }
  const answer = (outcome: PurchaseReviewOutcome) => ({
    outcome,
    review: viewOf(state, period, viewer)
  })
  const find = (id: string) => state.purchases.find((purchase) => purchase.id === id)
  switch (command.action) {
    case 'get':
      return answer('ready')
    case 'confirm':
    case 'object': {
      const purchase = find(command.purchaseId)
      const share = purchase ? signed(sharesOf(purchase).get(viewer) ?? 0n) : null
      if (!purchase || purchase.version !== command.version || share !== command.shareMajor)
        return answer('stale')
      confirm(purchase, viewer)
      if (command.action === 'object')
        purchase.reviews.set(viewer, {
          ...purchase.reviews.get(viewer)!,
          status: 'disputed',
          note: command.note.trim() || null
        })
      return answer('saved')
    }
    case 'change': {
      const purchase = find(command.purchaseId)
      if (!purchase) return answer('stale')
      const { split, preview } = resplit(purchase, viewer, command.position)
      if (preview.revision !== command.revision) return answer('stale')
      purchase.split = split
      confirm(purchase, viewer)
      return answer('saved')
    }
    case 'approve': {
      if (command.fingerprint !== fingerprintOf(state)) return answer('stale')
      state.signOffs.set(viewer, {
        fingerprint: command.fingerprint,
        totalShareMinor: totalShare(state, viewer)
      })
      if (gateOf(state).gate.ready) state.released = true
      return answer('saved')
    }
    case 'postpone':
      state.purchases = state.purchases.filter((purchase) => purchase.id !== command.purchaseId)
      return answer('saved')
    case 'release':
      if (command.fingerprint !== fingerprintOf(state)) return answer('stale')
      state.released = true
      return answer('saved')
  }
}

export function demoShareOptions(
  scenario: string,
  purchaseId: string,
  viewer: string
): { outcome: PurchaseReviewOutcome; options?: MiniAppShareOptions } {
  const purchase = stateOf(scenario)?.purchases.find((entry) => entry.id === purchaseId)
  if (!purchase) return { outcome: 'stale' }
  const shares = sharesOf(purchase)
  const taken =
    purchase.split.mode === 'equal'
      ? 0n
      : [...shares]
          .filter(([id]) => id !== purchase.payer && id !== viewer)
          .reduce((sum, [, minor]) => sum + minor, 0n)
  const equal = demoSharePreview(scenario, purchaseId, { kind: 'equal' }, viewer).preview ?? null
  return {
    outcome: 'ready',
    options: {
      currency: 'GEL',
      priceMajor: signed(purchase.amount),
      shareMajor: signed(shares.get(viewer) ?? 0n),
      maxMajor: signed(purchase.amount - taken),
      equal,
      out: resplit(purchase, viewer, { kind: 'out' }).preview
    }
  }
}

export function demoSharePreview(
  scenario: string,
  purchaseId: string,
  position: SharePosition,
  viewer: string
): { outcome: PurchaseReviewOutcome; preview?: MiniAppSharePreview } {
  const purchase = stateOf(scenario)?.purchases.find((entry) => entry.id === purchaseId)
  if (!purchase) return { outcome: 'stale' }
  try {
    return { outcome: 'ready', preview: resplit(purchase, viewer, position).preview }
  } catch (error) {
    if (error instanceof DomainError) return { outcome: 'out_of_range' }
    throw error
  }
}

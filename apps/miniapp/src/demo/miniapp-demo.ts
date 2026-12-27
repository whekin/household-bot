import {
  chipInAskIsLower,
  chipInCapMinor,
  chipInShares,
  type ChipInAsk,
  type ChipInChoice
} from '@household/domain'

import { majorStringToMinor, minorToMajorString } from '@/lib/money'
import { demoReviewSummaries, type DemoReviewScenario } from './purchase-review-demo'
import type {
  ChipInCommand,
  ContributionCommand,
  MiniAppAdminCycleState,
  MiniAppAdminSettingsPayload,
  MiniAppBalanceStatement,
  MiniAppChipIn,
  MiniAppContribution,
  MiniAppContributions,
  MiniAppDashboard,
  MiniAppPendingMember,
  MiniAppSession
} from '../api'

/**
 * Dev-only demo household. Each scenario is generated from one small set of facts
 * (members, bills, purchases, payments) so every screen reads the same story:
 * what Home says you owe is what Month and History add up to.
 */
export type DemoScenarioId =
  | 'utilities-due'
  | 'rent-due'
  | 'all-set'
  | 'overdue'
  | DemoReviewScenario

export const demoScenarioIds: readonly DemoScenarioId[] = [
  'utilities-due',
  'rent-due',
  'all-set',
  'overdue',
  'review',
  'review-early',
  'review-waiting'
]

type DemoScenarioState = {
  dashboard: MiniAppDashboard
  statement: MiniAppBalanceStatement
  pendingMembers: readonly MiniAppPendingMember[]
  adminSettings: MiniAppAdminSettingsPayload
  cycleState: MiniAppAdminCycleState
}

type DemoStateOverrides = {
  periodOverride?: string | null
  todayOverride?: string | null
}

type Ledger = MiniAppDashboard['ledger']
type MemberId = 'demo-member' | 'member-chorb' | 'member-el'

export const demoMember: NonNullable<MiniAppSession['member']> = {
  id: 'demo-member',
  householdId: 'demo-household',
  householdName: 'Kojori House',
  displayName: 'Stas',
  status: 'active',
  isAdmin: true,
  preferredLocale: 'en',
  householdDefaultLocale: 'en'
}

export const demoTelegramUser: NonNullable<MiniAppSession['telegramUser']> = {
  firstName: 'Stas',
  username: 'stas_demo',
  languageCode: 'en'
}

const NAMES: Record<MemberId, string> = {
  'demo-member': 'Stas',
  'member-chorb': 'Chorbanaut',
  'member-el': 'El'
}
const MEMBER_IDS: readonly MemberId[] = ['demo-member', 'member-chorb', 'member-el']

const RENT_WARNING_DAY = 15
const RENT_DUE_DAY = 20
const UTILITIES_REMINDER_DAY = 1
const UTILITIES_DUE_DAY = 10

/** All amounts below are minor units (tetri). */
const RENT_SHARE = 80500
const UTILITY_BILLS = [
  { id: 'bill-electricity', name: 'Electricity', amount: 16400 },
  { id: 'bill-internet', name: 'Internet', amount: 8000 },
  { id: 'bill-water', name: 'Water', amount: 4200 }
] as const
const UTILITY_SHARES: Record<MemberId, number> = {
  'demo-member': 9533,
  'member-chorb': 9533,
  'member-el': 9534
}

const rentPaymentDestinations = [
  {
    label: 'Landlord · TBC card',
    recipientName: 'Nana Beridze',
    bankName: 'TBC Bank',
    account: '1234 5678 9012 3456',
    note: 'Message: Kojori House rent',
    link: null
  },
  {
    label: 'Bank of Georgia transfer',
    recipientName: 'Nana Beridze',
    bankName: 'Bank of Georgia',
    account: 'GE29BG0000000123456789',
    note: 'Use if the card transfer fails',
    link: 'https://bank.example/rent'
  }
] as const

const utilityCategories = [
  {
    slug: 'electricity',
    name: 'Electricity',
    providerName: 'Telasi',
    customerNumber: '00012345',
    paymentLink: 'https://pay.example/telasi',
    note: null
  },
  {
    slug: 'internet',
    name: 'Internet',
    providerName: 'Magti',
    customerNumber: 'KOJORI-88',
    paymentLink: null,
    note: 'Pay in the Magti app'
  },
  {
    slug: 'water',
    name: 'Water',
    providerName: 'GWP',
    customerNumber: '998877',
    paymentLink: null,
    note: null
  }
] as const

const pendingMembers: readonly MiniAppPendingMember[] = [
  { telegramUserId: '555777', displayName: 'Mia', username: 'mia', languageCode: 'ru' }
]

const money = (minor: number) => minorToMajorString(BigInt(minor))

function pad(value: number) {
  return String(value).padStart(2, '0')
}

function parsePeriod(period: string) {
  const [year, month] = period.split('-').map((part) => Number.parseInt(part, 10))
  return { year: year ?? 2026, month: month ?? 1 }
}

function shiftPeriod(period: string, delta: number) {
  const { year, month } = parsePeriod(period)
  const date = new Date(Date.UTC(year, month - 1 + delta, 1))
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`
}

function day(period: string, value: number, time = '12:00') {
  return `${period}-${pad(value)}T${time}:00.000Z`
}

/* ── Scenario facts ──────────────────────────────────── */

type PurchaseFact = {
  id: string
  title: string
  payer: MemberId
  amount: number
  day: number
  period: 'current' | 'previous'
  /** Shares of each participant, payer included. */
  shares: Record<MemberId, number>
  resolved: boolean
}

type ScenarioFacts = {
  today: number
  purchases: PurchaseFact[]
  /** Utility plan: bill → who pays how much. */
  plan: { billId: string; member: MemberId; amount: number }[]
  /** Utility amounts each member has already paid to providers this period. */
  utilitiesPaid: Partial<Record<MemberId, number>>
  rentPaid: Partial<Record<MemberId, number>>
  /** Unpaid utilities from last month, per member. */
  overdueUtilities?: Partial<Record<MemberId, number>>
  /** Utilities contributions that went into last month's bill. */
  previousContributions?: ContributionFact[]
}

/** Paid into a bill on top of one's own share: the others' amounts go down by `shares`. */
type ContributionFact = {
  id: string
  member: MemberId
  amount: number
  day: number
  note: string | null
  shares: Partial<Record<MemberId, number>>
}

/** Chorbanaut left the gas heater on and put 30.00 into last month's bill. */
const GAS_CONTRIBUTION: ContributionFact = {
  id: 'contribution-gas',
  member: 'member-chorb',
  amount: 3000,
  day: 14,
  note: 'Gas left on',
  shares: { 'demo-member': 1500, 'member-el': 1500 }
}

const PARTY_GROCERIES: PurchaseFact = {
  id: 'purchase-groceries',
  title: 'Groceries for the barbecue',
  payer: 'member-chorb',
  amount: 12000,
  day: 12,
  period: 'current',
  shares: { 'demo-member': 4000, 'member-chorb': 4000, 'member-el': 4000 },
  resolved: false
}

const SPONGES: PurchaseFact = {
  id: 'purchase-sponges',
  title: 'Dish soap and sponges',
  payer: 'demo-member',
  amount: 4500,
  day: 21,
  period: 'current',
  shares: { 'demo-member': 1500, 'member-chorb': 1500, 'member-el': 1500 },
  resolved: false
}

const HEATER: PurchaseFact = {
  id: 'purchase-heater',
  title: 'Gas heater refill',
  payer: 'member-chorb',
  amount: 5400,
  day: 27,
  period: 'previous',
  shares: { 'demo-member': 1800, 'member-chorb': 1800, 'member-el': 1800 },
  resolved: false
}

const FILTERS: PurchaseFact = {
  id: 'purchase-filters',
  title: 'Water filter cartridges',
  payer: 'demo-member',
  amount: 9600,
  day: 3,
  period: 'current',
  shares: { 'demo-member': 3800, 'member-chorb': 2400, 'member-el': 3400 },
  resolved: false
}

const CLEANING: PurchaseFact = {
  id: 'purchase-cleaning',
  title: 'Bulk cleaning supplies',
  payer: 'demo-member',
  amount: 7200,
  day: 18,
  period: 'previous',
  shares: { 'demo-member': 2400, 'member-chorb': 2400, 'member-el': 2400 },
  resolved: true
}

/*
 * Before utilities settle, the open buys are the heater (Chorbanaut) and the filters
 * (Stas): Stas −40.00, Chorbanaut −12.00, El +52.00. Utility targets are the bill share
 * plus that balance, so the plan below hands out exactly 286.00.
 */
const UTILITY_PLAN: ScenarioFacts['plan'] = [
  { billId: 'bill-water', member: 'demo-member', amount: 4200 },
  { billId: 'bill-internet', member: 'demo-member', amount: 1333 },
  { billId: 'bill-internet', member: 'member-chorb', amount: 6667 },
  { billId: 'bill-electricity', member: 'member-chorb', amount: 1666 },
  { billId: 'bill-electricity', member: 'member-el', amount: 14734 }
]

const ALL_UTILITIES_PAID = { 'demo-member': 5533, 'member-chorb': 8333, 'member-el': 14734 }

const scenarioFacts: Record<DemoScenarioId, ScenarioFacts> = {
  'utilities-due': {
    today: 6,
    purchases: [CLEANING, HEATER, FILTERS],
    plan: UTILITY_PLAN,
    utilitiesPaid: { 'member-chorb': 8333 },
    rentPaid: {},
    previousContributions: [GAS_CONTRIBUTION]
  },
  'rent-due': {
    today: 17,
    purchases: [
      CLEANING,
      { ...HEATER, resolved: true },
      { ...FILTERS, resolved: true },
      PARTY_GROCERIES
    ],
    plan: UTILITY_PLAN,
    utilitiesPaid: ALL_UTILITIES_PAID,
    rentPaid: { 'member-el': RENT_SHARE }
  },
  'all-set': {
    today: 23,
    purchases: [
      CLEANING,
      { ...HEATER, resolved: true },
      { ...FILTERS, resolved: true },
      { ...PARTY_GROCERIES, resolved: true },
      SPONGES
    ],
    plan: UTILITY_PLAN,
    utilitiesPaid: ALL_UTILITIES_PAID,
    rentPaid: { 'demo-member': RENT_SHARE, 'member-chorb': RENT_SHARE, 'member-el': RENT_SHARE }
  },
  overdue: {
    today: 12,
    purchases: [CLEANING, HEATER, FILTERS],
    plan: UTILITY_PLAN,
    utilitiesPaid: { 'member-chorb': 8333, 'member-el': 14734 },
    rentPaid: {},
    overdueUtilities: { 'demo-member': 4000 }
  },
  /* The bill is entered but waits for its purchases; see purchase-review-demo.ts. */
  review: { today: 2, purchases: [CLEANING], plan: [], utilitiesPaid: {}, rentPaid: {} },
  'review-waiting': { today: 3, purchases: [CLEANING], plan: [], utilitiesPaid: {}, rentPaid: {} },
  /* Nothing waits yet: purchases for the next bill are checked as they come in. */
  'review-early': {
    today: 23,
    purchases: [
      CLEANING,
      { ...HEATER, resolved: true },
      { ...FILTERS, resolved: true },
      { ...PARTY_GROCERIES, resolved: true }
    ],
    plan: UTILITY_PLAN,
    utilitiesPaid: ALL_UTILITIES_PAID,
    rentPaid: { 'demo-member': RENT_SHARE, 'member-chorb': RENT_SHARE, 'member-el': RENT_SHARE }
  }
}

/* ── Derivations ─────────────────────────────────────── */

function purchaseOffsets(purchases: readonly PurchaseFact[]): Record<MemberId, number> {
  const offsets: Record<MemberId, number> = { 'demo-member': 0, 'member-chorb': 0, 'member-el': 0 }
  for (const purchase of purchases) {
    if (purchase.resolved) continue
    for (const memberId of MEMBER_IDS) {
      if (memberId === purchase.payer) continue
      const share = purchase.shares[memberId]
      offsets[memberId] += share
      offsets[purchase.payer] -= share
    }
  }
  return offsets
}

/* ── Balance statement ───────────────────────────────── */

/** Bought two months back and settled with that month's utilities. */
const OLDER_PURCHASES: readonly Omit<PurchaseFact, 'period' | 'resolved'>[] = [
  {
    id: 'purchase-bulbs',
    title: 'Light bulbs',
    payer: 'demo-member',
    amount: 1800,
    day: 4,
    shares: { 'demo-member': 600, 'member-chorb': 600, 'member-el': 600 }
  },
  {
    id: 'purchase-coffee',
    title: 'Coffee beans',
    payer: 'member-chorb',
    amount: 4700,
    day: 11,
    shares: { 'demo-member': 1567, 'member-chorb': 1566, 'member-el': 1567 }
  },
  {
    id: 'purchase-trash-bags',
    title: 'Trash bags',
    payer: 'demo-member',
    amount: 2340,
    day: 19,
    shares: { 'demo-member': 780, 'member-chorb': 780, 'member-el': 780 }
  }
]

/** Last month El paid Stas back directly. */
const PREVIOUS_TRANSFER = { from: 'member-el', to: 'demo-member', amount: 1000, day: 24 } as const

const OLDER_UTILITY_TOTAL = 27450
const PREVIOUS_UTILITY_TOTAL = 30120
const pastUtilityShare = (total: number) => Math.round(total / MEMBER_IDS.length)

/** What a purchase moves a member's balance by: their share, or minus the others' for the payer. */
function contribution(purchase: Pick<PurchaseFact, 'payer' | 'shares'>, memberId: MemberId) {
  if (memberId !== purchase.payer) return purchase.shares[memberId]
  return -MEMBER_IDS.filter((id) => id !== purchase.payer).reduce(
    (sum, id) => sum + purchase.shares[id],
    0
  )
}

/** What a contribution moves a member's balance by: + for the contributor, − for the rest. */
function contributionEffect(fact: ContributionFact, memberId: MemberId) {
  return memberId === fact.member ? fact.amount : -(fact.shares[memberId] ?? 0)
}

/*
 * Three months per member: two closed ones settled through utilities, then the open
 * bill. The open bill ends on the dashboard's purchase balance; each closed month ends
 * where the next one starts, and its utility payment is whatever makes that true.
 */
function buildStatement(period: string, facts: ScenarioFacts): MiniAppBalanceStatement {
  const previous = shiftPeriod(period, -1)
  const offsets = purchaseOffsets(facts.purchases)
  const months = [
    {
      period: shiftPeriod(period, -2),
      purchases: OLDER_PURCHASES,
      utilityTotal: OLDER_UTILITY_TOTAL
    },
    {
      period: previous,
      purchases: facts.purchases.filter((purchase) => purchase.period === 'previous'),
      utilityTotal: PREVIOUS_UTILITY_TOTAL
    },
    {
      period,
      purchases: facts.purchases.filter((purchase) => purchase.period === 'current'),
      utilityTotal: null
    }
  ]

  return {
    period,
    currency: 'GEL',
    policy: 'utilities',
    members: MEMBER_IDS.map((id) => {
      const transfer = (monthPeriod: string) =>
        monthPeriod !== previous
          ? 0
          : id === PREVIOUS_TRANSFER.from
            ? -PREVIOUS_TRANSFER.amount
            : id === PREVIOUS_TRANSFER.to
              ? PREVIOUS_TRANSFER.amount
              : 0
      const contributed = (monthPeriod: string) =>
        monthPeriod !== previous ? [] : (facts.previousContributions ?? [])
      const bought = (list: readonly Pick<PurchaseFact, 'payer' | 'shares'>[]) =>
        list.reduce((sum, purchase) => sum + contribution(purchase, id), 0)
      const currentOpening = offsets[id] - bought(months[2]!.purchases)
      const closings = [0, currentOpening, offsets[id]]
      let opening = 0

      return {
        memberId: id,
        displayName: NAMES[id],
        balanceMajor: money(offsets[id]),
        months: months.map((month, index) => {
          const purchases = bought(month.purchases)
          const transfers = transfer(month.period)
          const contributions = contributed(month.period)
          const contributionsTotal = contributions.reduce(
            (sum, fact) => sum + contributionEffect(fact, id),
            0
          )
          const closing = closings[index]!
          const settledAmount = closing - opening - purchases - transfers - contributionsTotal
          const share = month.utilityTotal === null ? 0 : pastUtilityShare(month.utilityTotal)
          const remaining = month.period === previous ? (facts.overdueUtilities?.[id] ?? 0) : 0
          const items: MiniAppBalanceStatement['members'][number]['months'][number]['items'] = [
            ...month.purchases.map((purchase) => ({
              kind: 'purchase' as const,
              sourceId: purchase.id,
              title: purchase.title,
              amountMajor: money(contribution(purchase, id)),
              purchaseAmountMajor: money(purchase.amount),
              payerMemberId: purchase.payer,
              payerDisplayName: NAMES[purchase.payer],
              occurredAt: day(month.period, purchase.day, '18:30')
            })),
            ...(transfers === 0
              ? []
              : [
                  {
                    kind: 'transfer' as const,
                    sourceId: 'transfer-el-stas',
                    title: null,
                    amountMajor: money(transfers),
                    purchaseAmountMajor: null,
                    payerMemberId: null,
                    payerDisplayName: null,
                    occurredAt: day(month.period, PREVIOUS_TRANSFER.day, '21:00')
                  }
                ]),
            ...contributions.map((fact) => ({
              kind: 'contribution' as const,
              sourceId: fact.id,
              title: fact.note,
              amountMajor: money(contributionEffect(fact, id)),
              purchaseAmountMajor: money(fact.amount),
              payerMemberId: fact.member,
              payerDisplayName: NAMES[fact.member],
              occurredAt: day(month.period, fact.day, '09:40')
            }))
          ].sort((left, right) => (left.occurredAt ?? '').localeCompare(right.occurredAt ?? ''))
          const result = {
            period: month.period,
            openingMajor: money(opening),
            closingMajor: money(closing),
            purchasesMajor: money(purchases),
            transfersMajor: money(transfers),
            settledOutsideMajor: '0.00',
            contributionsMajor: money(contributionsTotal),
            settled:
              month.utilityTotal === null
                ? null
                : {
                    kind: 'utilities' as const,
                    shareMajor: money(share),
                    paidMajor: money(share - settledAmount - remaining),
                    remainingMajor: money(remaining),
                    amountMajor: money(settledAmount)
                  },
            items
          }
          opening = closing
          return result
        })
      }
    })
  }
}

function buildLedger(period: string, facts: ScenarioFacts): Ledger {
  const previous = shiftPeriod(period, -1)
  const entries: Ledger = []

  for (const purchase of facts.purchases) {
    const origin = purchase.period === 'current' ? period : previous
    entries.push({
      id: purchase.id,
      kind: 'purchase',
      title: purchase.title,
      memberId: purchase.payer,
      paymentKind: null,
      amountMajor: money(purchase.amount),
      currency: 'GEL',
      displayAmountMajor: money(purchase.amount),
      displayCurrency: 'GEL',
      fxRateMicros: null,
      fxEffectiveDate: null,
      actorDisplayName: NAMES[purchase.payer],
      occurredAt: day(origin, purchase.day, '18:30'),
      billingPeriod: origin,
      resolutionStatus: purchase.resolved ? 'resolved' : 'unresolved',
      resolvedAt: purchase.resolved ? day(period, Math.min(facts.today, 9)) : null,
      outstandingByMember: purchase.resolved
        ? []
        : MEMBER_IDS.filter((id) => id !== purchase.payer).map((id) => ({
            memberId: id,
            amountMajor: money(purchase.shares[id])
          })),
      payerMemberId: purchase.payer,
      createdByMemberId: purchase.payer,
      hasRecordedAllocations: purchase.resolved,
      purchaseSplitMode:
        new Set(Object.values(purchase.shares)).size > 1 ? 'custom_amounts' : 'equal',
      purchaseParticipants: MEMBER_IDS.map((id) => ({
        memberId: id,
        included: true,
        shareAmountMajor: money(purchase.shares[id]),
        displayShareAmountMajor: money(purchase.shares[id])
      }))
    })
  }

  UTILITY_BILLS.forEach((bill, index) => {
    entries.push({
      id: bill.id,
      kind: 'utility',
      title: bill.name,
      memberId: null,
      paymentKind: null,
      amountMajor: money(bill.amount),
      currency: 'GEL',
      displayAmountMajor: money(bill.amount),
      displayCurrency: 'GEL',
      fxRateMicros: null,
      fxEffectiveDate: null,
      actorDisplayName: index === 2 ? NAMES['member-chorb'] : NAMES['demo-member'],
      occurredAt: day(period, 1, `0${index + 7}:15`)
    })
  })

  for (const memberId of MEMBER_IDS) {
    const utilities = facts.utilitiesPaid[memberId]
    if (utilities) {
      entries.push(
        paymentEntry(
          memberId,
          'utilities',
          utilities,
          day(period, memberId === 'member-chorb' ? 3 : 8, '20:00')
        )
      )
    }
    const rent = facts.rentPaid[memberId]
    if (rent) {
      entries.push(
        paymentEntry(
          memberId,
          'rent',
          rent,
          day(period, memberId === 'member-el' ? 15 : 19, '10:40')
        )
      )
    }
  }

  return entries.sort((left, right) =>
    (right.occurredAt ?? '').localeCompare(left.occurredAt ?? '')
  )
}

function paymentEntry(
  memberId: MemberId,
  kind: 'rent' | 'utilities',
  amount: number,
  occurredAt: string
): Ledger[number] {
  return {
    id: `payment-${kind}-${memberId}`,
    kind: 'payment',
    title: kind,
    memberId,
    paymentKind: kind,
    amountMajor: money(amount),
    currency: 'GEL',
    displayAmountMajor: money(amount),
    displayCurrency: 'GEL',
    fxRateMicros: null,
    fxEffectiveDate: null,
    actorDisplayName: NAMES[memberId],
    occurredAt
  }
}

function buildDashboard(
  period: string,
  todayDay: number,
  facts: ScenarioFacts,
  statement: MiniAppBalanceStatement
): MiniAppDashboard {
  const previous = shiftPeriod(period, -1)
  const ledger = buildLedger(period, facts)

  // Utilities are settled through the plan; before they are, the open buys feed into it.
  const utilityTargets: Record<MemberId, number> = {
    'demo-member': 0,
    'member-chorb': 0,
    'member-el': 0
  }
  for (const line of facts.plan) utilityTargets[line.member] += line.amount

  const offsets = purchaseOffsets(facts.purchases)
  const rentOpen = todayDay >= RENT_WARNING_DAY
  const utilitiesLate = todayDay > UTILITIES_DUE_DAY
  const rentLate = todayDay > RENT_DUE_DAY

  const utilityRemaining = (id: MemberId) =>
    Math.max(0, utilityTargets[id] - (facts.utilitiesPaid[id] ?? 0))
  const rentRemaining = (id: MemberId) => Math.max(0, RENT_SHARE - (facts.rentPaid[id] ?? 0))

  const members: MiniAppDashboard['members'] = MEMBER_IDS.map((id) => {
    const overdue = facts.overdueUtilities?.[id] ?? 0
    const paid = (facts.utilitiesPaid[id] ?? 0) + (facts.rentPaid[id] ?? 0)
    const netDue = RENT_SHARE + UTILITY_SHARES[id] + offsets[id]
    return {
      memberId: id,
      displayName: NAMES[id],
      status: 'active',
      daysPresent: 30,
      predictedUtilityShareMajor: money(UTILITY_SHARES[id]),
      rentShareMajor: money(RENT_SHARE),
      utilityShareMajor: money(UTILITY_SHARES[id]),
      purchaseOffsetMajor: money(offsets[id]),
      netDueMajor: money(netDue),
      paidMajor: money(paid),
      remainingMajor: money(Math.max(0, netDue - paid)),
      overduePayments: [
        ...(overdue > 0
          ? [{ kind: 'utilities' as const, amountMajor: money(overdue), periods: [previous] }]
          : []),
        ...(utilitiesLate && utilityRemaining(id) > 0
          ? [
              {
                kind: 'utilities' as const,
                amountMajor: money(utilityRemaining(id)),
                periods: [period]
              }
            ]
          : []),
        ...(rentLate && rentRemaining(id) > 0
          ? [{ kind: 'rent' as const, amountMajor: money(rentRemaining(id)), periods: [period] }]
          : [])
      ],
      explanations: []
    }
  })

  const unresolved = (kind: 'rent' | 'utilities') =>
    MEMBER_IDS.map((id) => {
      const due = kind === 'rent' ? RENT_SHARE : utilityTargets[id]
      const paid = kind === 'rent' ? (facts.rentPaid[id] ?? 0) : (facts.utilitiesPaid[id] ?? 0)
      const remaining = Math.max(0, due - paid)
      return {
        memberId: id,
        displayName: NAMES[id],
        suggestedAmountMajor: money(remaining),
        baseDueMajor: money(due),
        paidMajor: money(paid),
        remainingMajor: money(remaining),
        effectivelySettled: remaining === 0
      }
    }).filter((member) => !member.effectivelySettled)

  const kindTotals = (kind: 'rent' | 'utilities') => {
    const due = MEMBER_IDS.reduce(
      (sum, id) => sum + (kind === 'rent' ? RENT_SHARE : utilityTargets[id]),
      0
    )
    const paid = MEMBER_IDS.reduce(
      (sum, id) =>
        sum + (kind === 'rent' ? (facts.rentPaid[id] ?? 0) : (facts.utilitiesPaid[id] ?? 0)),
      0
    )
    return {
      totalDueMajor: money(due),
      totalPaidMajor: money(paid),
      totalRemainingMajor: money(due - paid)
    }
  }

  const paymentPeriods: NonNullable<MiniAppDashboard['paymentPeriods']> = [
    {
      period,
      utilityTotalMajor: '286.00',
      hasOverdueBalance:
        (utilitiesLate && MEMBER_IDS.some((id) => utilityRemaining(id) > 0)) ||
        (rentLate && MEMBER_IDS.some((id) => rentRemaining(id) > 0)),
      isCurrentPeriod: true,
      kinds: [
        {
          kind: 'rent',
          ...kindTotals('rent'),
          unresolvedMembers: rentOpen ? unresolved('rent') : []
        },
        {
          kind: 'utilities',
          ...kindTotals('utilities'),
          unresolvedMembers: unresolved('utilities')
        }
      ]
    }
  ]

  if (facts.overdueUtilities) {
    const overdueMembers = MEMBER_IDS.flatMap((id) => {
      const amount = facts.overdueUtilities?.[id] ?? 0
      return amount > 0
        ? [
            {
              memberId: id,
              displayName: NAMES[id],
              suggestedAmountMajor: money(amount),
              baseDueMajor: money(amount),
              paidMajor: '0.00',
              remainingMajor: money(amount),
              effectivelySettled: false
            }
          ]
        : []
    })
    const total = MEMBER_IDS.reduce((sum, id) => sum + (facts.overdueUtilities?.[id] ?? 0), 0)
    paymentPeriods.push({
      period: previous,
      utilityTotalMajor: '301.20',
      hasOverdueBalance: true,
      isCurrentPeriod: false,
      kinds: [
        {
          kind: 'rent',
          totalDueMajor: money(RENT_SHARE * 3),
          totalPaidMajor: money(RENT_SHARE * 3),
          totalRemainingMajor: '0.00',
          unresolvedMembers: []
        },
        {
          kind: 'utilities',
          totalDueMajor: '301.20',
          totalPaidMajor: money(30120 - total),
          totalRemainingMajor: money(total),
          unresolvedMembers: overdueMembers
        }
      ]
    })
  }

  const planSettled = MEMBER_IDS.every((id) => utilityRemaining(id) === 0)
  const vendorPayments: NonNullable<
    NonNullable<MiniAppDashboard['utilityBillingPlan']>['vendorPayments']
  >[number][] = []
  const categories = facts.plan.map((line, index) => {
    const bill = UTILITY_BILLS.find((entry) => entry.id === line.billId)!
    const memberPaid = facts.utilitiesPaid[line.member] ?? 0
    // A member pays their lines in plan order; whatever they have paid covers the earliest ones.
    const before = facts.plan
      .slice(0, index)
      .filter((entry) => entry.member === line.member)
      .reduce((sum, entry) => sum + entry.amount, 0)
    const paid = Math.max(0, Math.min(line.amount, memberPaid - before))
    if (paid > 0) {
      vendorPayments.push({
        id: `vendor-${line.billId}-${line.member}`,
        utilityBillId: line.billId,
        billName: bill.name,
        payerMemberId: line.member,
        payerDisplayName: NAMES[line.member],
        amountMajor: money(paid),
        matchedPlan: true,
        recordedAt: day(period, line.member === 'member-chorb' ? 3 : 8, '20:00')
      })
    }
    const isFull = line.amount === bill.amount
    return {
      utilityBillId: bill.id,
      billName: bill.name,
      billTotalMajor: money(bill.amount),
      assignedAmountMajor: money(line.amount),
      remainingAmountMajor: money(line.amount - paid),
      assignedMemberId: line.member,
      assignedDisplayName: NAMES[line.member],
      paidAmountMajor: money(paid),
      isFullAssignment: isFull,
      splitGroupId: isFull ? null : bill.id
    }
  })

  const cycleHistory: NonNullable<MiniAppDashboard['cycleHistory']> = [1, 2].map((back) => {
    const historyPeriod = shiftPeriod(period, -back)
    const overdue =
      back === 1 ? MEMBER_IDS.reduce((sum, id) => sum + (facts.overdueUtilities?.[id] ?? 0), 0) : 0
    const utilityTotal = back === 1 ? PREVIOUS_UTILITY_TOTAL : OLDER_UTILITY_TOTAL
    const total = RENT_SHARE * 3 + utilityTotal
    return {
      period: historyPeriod,
      currency: 'GEL',
      source: 'frozen',
      totalDueMajor: money(total),
      totalPaidMajor: money(total - overdue),
      totalRemainingMajor: money(overdue),
      rentTotalMajor: money(RENT_SHARE * 3),
      utilityTotalMajor: money(utilityTotal),
      purchaseVolumeMajor: back === 1 ? '126.00' : '88.40',
      purchaseCount: back === 1 ? 2 : 3,
      // Utility payments are the statement's: paying above the share settled purchases.
      members: MEMBER_IDS.map((id) => {
        const settled = statement.members
          .find((member) => member.memberId === id)
          ?.months.find((month) => month.period === historyPeriod)?.settled
        const utilitiesPaid = majorStringToMinor(settled?.paidMajor ?? '0.00')
        return {
          memberId: id,
          displayName: NAMES[id],
          rentShareMajor: money(RENT_SHARE),
          utilityShareMajor: money(pastUtilityShare(utilityTotal)),
          paidMajor: minorToMajorString(BigInt(RENT_SHARE) + utilitiesPaid),
          remainingMajor: settled?.remainingMajor ?? '0.00'
        }
      }),
      purchaseContributors: [
        {
          memberId: 'demo-member',
          displayName: 'Stas',
          amountMajor: back === 1 ? '72.00' : '41.40',
          purchaseCount: back === 1 ? 1 : 2
        },
        {
          memberId: 'member-chorb',
          displayName: 'Chorbanaut',
          amountMajor: back === 1 ? '54.00' : '47.00',
          purchaseCount: 1
        }
      ]
    }
  })

  const totals = MEMBER_IDS.reduce(
    (sum, id) => ({
      due: sum.due + RENT_SHARE + UTILITY_SHARES[id] + offsets[id],
      paid: sum.paid + (facts.utilitiesPaid[id] ?? 0) + (facts.rentPaid[id] ?? 0)
    }),
    { due: 0, paid: 0 }
  )

  return {
    period,
    currency: 'GEL',
    timezone: 'Asia/Tbilisi',
    rentWarningDay: RENT_WARNING_DAY,
    rentDueDay: RENT_DUE_DAY,
    utilitiesReminderDay: UTILITIES_REMINDER_DAY,
    utilitiesDueDay: UTILITIES_DUE_DAY,
    paymentBalanceAdjustmentPolicy: 'utilities',
    rentPaymentDestinations,
    totalDueMajor: money(totals.due),
    totalPaidMajor: money(totals.paid),
    totalRemainingMajor: money(totals.due - totals.paid),
    billingStage:
      rentOpen && MEMBER_IDS.some((id) => rentRemaining(id) > 0) && planSettled
        ? 'rent'
        : planSettled
          ? 'idle'
          : 'utilities',
    rentSourceAmountMajor: '875.00',
    rentSourceCurrency: 'USD',
    rentDisplayAmountMajor: money(RENT_SHARE * 3),
    rentFxRateMicros: '2760000',
    rentFxEffectiveDate: `${period}-${pad(RENT_WARNING_DAY)}`,
    utilityBillingPlan: {
      version: 1,
      status: planSettled ? 'settled' : 'active',
      dueDate: `${period}-${pad(UTILITIES_DUE_DAY)}`,
      updatedFromVersion: null,
      reason: null,
      categories,
      memberSummaries: MEMBER_IDS.map((id) => ({
        memberId: id,
        displayName: NAMES[id],
        fairShareMajor: money(UTILITY_SHARES[id]),
        vendorPaidMajor: money(facts.utilitiesPaid[id] ?? 0),
        assignedThisCycleMajor: money(utilityRemaining(id)),
        projectedDeltaAfterPlanMajor: '0.00'
      })),
      vendorPayments
    },
    rentBillingState: {
      dueDate: `${period}-${pad(RENT_DUE_DAY)}`,
      paymentDestinations: rentPaymentDestinations,
      memberSummaries: MEMBER_IDS.map((id) => ({
        memberId: id,
        displayName: NAMES[id],
        dueMajor: money(RENT_SHARE),
        paidMajor: money(facts.rentPaid[id] ?? 0),
        remainingMajor: money(rentRemaining(id))
      }))
    },
    utilityCategories,
    members,
    paymentPeriods,
    cycleHistory,
    ledger,
    notifications: []
  }
}

/* ── Admin payloads ──────────────────────────────────── */

function buildAdminSettings(): MiniAppAdminSettingsPayload {
  return {
    householdName: 'Kojori House',
    settings: {
      householdId: 'demo-household',
      settlementCurrency: 'GEL',
      paymentBalanceAdjustmentPolicy: 'utilities',
      purchaseReviewEnabled: true,
      rentAmountMinor: '87500',
      rentCurrency: 'USD',
      rentDueDay: RENT_DUE_DAY,
      rentWarningDay: RENT_WARNING_DAY,
      utilitiesDueDay: UTILITIES_DUE_DAY,
      utilitiesReminderDay: UTILITIES_REMINDER_DAY,
      preferredUtilityPayerMemberId: null,
      timezone: 'Asia/Tbilisi',
      rentPaymentDestinations
    },
    assistantConfig: {
      householdId: 'demo-household',
      assistantContext:
        'A shared house in Kojori with a backyard and a long-running purchase ledger.',
      assistantTone: 'Playful but concise'
    },
    aiBudget: {
      mainModel: 'gpt-6.1-terra',
      monthlyLimitMicroUsd: '1000000',
      monthSpentMicroUsd: '418200',
      mode: 'main'
    },
    notificationSettings: {
      householdId: 'demo-household',
      periodEvents: true,
      planEvents: true,
      purchaseEvents: true,
      paymentEvents: true
    },
    topics: [
      { role: 'purchase', telegramThreadId: '101', topicName: 'Purchases' },
      { role: 'feedback', telegramThreadId: '102', topicName: 'Anonymous feedback' },
      { role: 'payments', telegramThreadId: '104', topicName: 'Счета и оплаты' },
      { role: 'chores', telegramThreadId: '103', topicName: 'Дела по дому' }
    ],
    categories: utilityCategories.map((category, index) => ({
      id: `cat-${category.slug}`,
      householdId: 'demo-household',
      sortOrder: index,
      isActive: true,
      ...category
    })),
    facts: [
      {
        key: 'wifi',
        title: 'Wi-Fi',
        body: 'Network Kojori-5G, password hunter2hunter2',
        updatedAt: '2026-07-01T10:00:00Z'
      },
      {
        key: 'trash-day',
        title: 'Trash',
        body: 'Collected Tuesday and Friday mornings; bins go out the night before.',
        updatedAt: '2026-07-02T08:30:00Z'
      }
    ],
    members: MEMBER_IDS.map((id) => ({
      id,
      displayName: NAMES[id],
      status: 'active',
      rentShareWeight: 1,
      isAdmin: id === 'demo-member'
    }))
  }
}

function buildCycleState(period: string): MiniAppAdminCycleState {
  return {
    cycle: { id: `cycle-demo-${period}`, period, currency: 'GEL' },
    rentRule: null,
    utilityBills: UTILITY_BILLS.map((bill) => ({
      id: bill.id,
      billName: bill.name,
      amountMinor: String(bill.amount),
      currency: 'GEL',
      createdByMemberId: 'demo-member',
      createdAt: day(period, 1, '09:15')
    }))
  }
}

/* ── Public API ──────────────────────────────────────── */

function currentPeriod(): string {
  const now = new Date()
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`
}

export function getDemoScenarioDefaultToday(
  id: DemoScenarioId,
  periodOverride?: string | null
): string {
  const period = periodOverride?.trim() || currentPeriod()
  return `${period}-${pad(scenarioFacts[id].today)}`
}

/** A bill under review has no amounts yet, the way the bot answers. */
function withPurchaseReviews(id: DemoScenarioId, dashboard: MiniAppDashboard): MiniAppDashboard {
  const purchaseReviews = demoReviewSummaries(id, dashboard.period, demoMember.id)
  const held = purchaseReviews.find((review) => review.closed)
  return {
    ...dashboard,
    purchaseReviews,
    ...(held
      ? {
          utilityBillingPlan: null,
          purchaseReview: { kind: held.kind, period: held.period }
        }
      : {})
  }
}

export function getDemoScenarioState(
  id: DemoScenarioId,
  overrides: DemoStateOverrides = {}
): DemoScenarioState {
  const today = overrides.todayOverride?.trim() || null
  const period = overrides.periodOverride?.trim() || today?.slice(0, 7) || currentPeriod()
  const todayDay = today ? Number.parseInt(today.slice(8, 10), 10) : scenarioFacts[id].today

  const statement = buildStatement(period, scenarioFacts[id])

  return {
    dashboard: withPurchaseReviews(
      id,
      buildDashboard(period, todayDay, scenarioFacts[id], statement)
    ),
    statement,
    pendingMembers,
    adminSettings: buildAdminSettings(),
    cycleState: buildCycleState(period)
  }
}

/* ── Utilities contributions ─────────────────────────── */

/* One in-memory list per scenario, so what is added survives switching tabs. */
const demoContributionStore = new Map<DemoScenarioId, MiniAppContribution[]>()

/** An equal split of the rest of the house; the first members take the leftover tetri. */
function splitAmong(amount: number, members: readonly MemberId[]): Record<string, number> {
  const base = Math.floor(amount / members.length)
  const extra = amount - base * members.length
  return Object.fromEntries(members.map((id, index) => [id, base + (index < extra ? 1 : 0)]))
}

/**
 * The /api/miniapp/contributions endpoint for the demo household: list, add and delete
 * against an in-memory list. The demo dashboard stays as it is; the bot would recount it.
 */
export function demoContributionCommand(
  scenario: DemoScenarioId,
  command: ContributionCommand,
  options: { viewerId: string; period?: string | null }
): MiniAppContributions {
  const period = options.period?.trim() || currentPeriod()
  const periods = [period]
  const viewer = MEMBER_IDS.find((id) => id === options.viewerId) ?? 'demo-member'
  // Starts empty: the scenario's own contribution went into last month's bill, which is closed.
  let list = demoContributionStore.get(scenario) ?? []

  if (command.action === 'add' && !list.some((entry) => entry.id === command.id)) {
    if (!periods.includes(command.period)) throw new Error('This bill is closed')
    const amount = Number(majorStringToMinor(command.amountMajor))
    if (amount <= 0) throw new Error('Amount must be positive')
    const shares = splitAmong(
      amount,
      MEMBER_IDS.filter((id) => id !== viewer)
    )
    list = [
      ...list,
      {
        id: command.id,
        memberId: viewer,
        displayName: NAMES[viewer],
        amountMinor: String(amount),
        currency: 'GEL',
        period: command.period,
        note: command.note,
        createdAt: new Date().toISOString(),
        canDelete: true,
        shares: Object.entries(shares).map(([id, share]) => ({
          memberId: id,
          displayName: NAMES[id as MemberId],
          amountMinor: String(share)
        }))
      }
    ]
  }
  if (command.action === 'delete') {
    list = list.filter((entry) => entry.id !== command.id || !entry.canDelete)
  }

  demoContributionStore.set(scenario, list)
  return { contributions: structuredClone(list), periods }
}

type DemoChipIn = { ask: ChipInAsk; choices: Map<string, ChipInChoice> }
const demoChipInStore = new Map<string, DemoChipIn>()

/**
 * The /api/miniapp/chip-in endpoint for the demo household: a 250 ₾ snow shovel that
 * Chorbanaut bought, worked out with the same rules as the bot.
 */
export function demoChipInCommand(
  scenario: DemoScenarioId,
  command: ChipInCommand,
  options: { viewerId: string }
): MiniAppChipIn | null {
  const key = `${scenario}:${command.purchaseId}`
  const payer: MemberId = 'member-chorb'
  const viewer = MEMBER_IDS.find((id) => id === options.viewerId) ?? payer
  const total = 25000n
  // Opened straight from a card link: the chip-in is already on.
  let state = demoChipInStore.get(key) ?? {
    ask: { kind: 'fraction', denominator: 3 } as ChipInAsk,
    choices: new Map<string, ChipInChoice>([['member-el', { kind: 'equal' }]])
  }
  if (command.action === 'stop') {
    demoChipInStore.delete(key)
    return null
  }
  if (command.action === 'ask') {
    const ask: ChipInAsk =
      command.ask.kind === 'amount'
        ? { kind: 'amount', amountMinor: majorStringToMinor(command.ask.amountMajor) }
        : command.ask
    if (!chipInAskIsLower(total, state.ask, ask)) throw new Error('The ask can only go down')
    state = { ...state, ask }
  }
  if (command.action === 'choose') {
    if (viewer === payer) throw new Error('The payer covers the rest')
    const choices = new Map(state.choices)
    const choice = command.choice
    if (choice === null) choices.delete(viewer)
    else
      choices.set(
        viewer,
        choice.kind === 'amount'
          ? { kind: 'amount', amountMinor: majorStringToMinor(choice.amountMajor) }
          : choice
      )
    chipInShares({ totalMinor: total, payerId: payer, ask: state.ask, choices })
    state = { ...state, choices }
  }
  demoChipInStore.set(key, state)

  const shares = chipInShares({
    totalMinor: total,
    payerId: payer,
    ask: state.ask,
    choices: state.choices
  })
  const next = chipInShares({
    totalMinor: total,
    payerId: payer,
    ask: state.ask,
    choices: new Map([...state.choices, ['next', { kind: 'equal' }]])
  }).get('next')!
  const all = chipInShares({
    totalMinor: total,
    payerId: payer,
    ask: state.ask,
    choices: new Map(
      MEMBER_IDS.filter((id) => id !== payer).map((id) => {
        const choice = state.choices.get(id)
        return [id, choice?.kind === 'amount' ? choice : { kind: 'equal' }]
      })
    )
  })
  const cap = chipInCapMinor(total, state.ask)
  const major = (minor: bigint) => minorToMajorString(minor)
  return {
    purchaseId: command.purchaseId,
    description: 'Snow shovel',
    amountMajor: major(total),
    currency: 'GEL',
    payerMemberId: payer,
    payerDisplayName: NAMES[payer],
    billingPeriod: currentPeriod(),
    open: true,
    ask:
      state.ask.kind === 'amount'
        ? { kind: 'amount', amountMajor: major(state.ask.amountMinor) }
        : state.ask,
    capMajor: cap === null ? null : major(cap),
    members: MEMBER_IDS.map((id) => {
      const choice = state.choices.get(id)
      return {
        memberId: id,
        displayName: NAMES[id],
        answer: id === payer ? 'payer' : (choice?.kind ?? 'pending'),
        shareMajor: major(shares.get(id) ?? 0n)
      }
    }),
    collectedMajor: major(total - (shares.get(payer) ?? 0n)),
    equalNextMajor: major(next),
    equalAllMajor: major(all.get('demo-member') ?? 0n)
  }
}

export {
  demoPurchaseReviewCommand,
  demoSharePreview,
  demoShareOptions
} from './purchase-review-demo'

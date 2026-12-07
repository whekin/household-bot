import type {
  MiniAppBalanceStatement,
  MiniAppBalanceStatementItem,
  MiniAppBalanceStatementMonth
} from '@/api'
import { majorStringToMinor, minorToMajorString } from '@/lib/money'

export type StatementMember = MiniAppBalanceStatement['members'][number]

/** Plus: owes for purchases and pays more. Minus: is owed and pays less. */
export type Tone = 'owe' | 'owed' | 'even'

export function signedParts(amountMajor: string): {
  sign: '+' | '−' | ''
  absoluteMajor: string
  tone: Tone
} {
  const minor = majorStringToMinor(amountMajor)
  return {
    sign: minor > 0n ? '+' : minor < 0n ? '−' : '',
    absoluteMajor: minorToMajorString(minor < 0n ? -minor : minor),
    tone: minor > 0n ? 'owe' : minor < 0n ? 'owed' : 'even'
  }
}

function isZero(amountMajor: string): boolean {
  return majorStringToMinor(amountMajor) === 0n
}

export type StatementItemView = {
  key: string
  kind: MiniAppBalanceStatementItem['kind']
  title: string | null
  amountMajor: string
  purchaseAmountMajor: string | null
  payerMemberId: string | null
  payerDisplayName: string | null
  /** The member bought or contributed it: the amount is what the others owed for it. */
  own: boolean
  occurredAt: string | null
}

export type StatementMonthView = {
  period: string
  /** The open bill: no payment against it is counted yet. */
  isCurrent: boolean
  openingMajor: string
  closingMajor: string
  purchasesMajor: string
  purchases: StatementItemView[]
  /** Null when nothing moved this way this month. */
  transfersMajor: string | null
  transfers: StatementItemView[]
  settledOutsideMajor: string | null
  settledOutside: StatementItemView[]
  contributionsMajor: string | null
  contributions: StatementItemView[]
  settled: MiniAppBalanceStatementMonth['settled']
  /** Open bill only: the end balance as /bill splits it, Purchases + Contributions + Carried. */
  bill: { purchasesMajor: string; contributionsMajor: string | null; carryMajor: string } | null
}

/** The viewer first, then everyone else in the household's order. */
export function orderedMembers(
  statement: MiniAppBalanceStatement,
  viewerId: string
): StatementMember[] {
  return [
    ...statement.members.filter((member) => member.memberId === viewerId),
    ...statement.members.filter((member) => member.memberId !== viewerId)
  ]
}

/** The requested member, else the viewer, else whoever comes first. */
export function pickMember(
  statement: MiniAppBalanceStatement,
  memberId: string | null,
  viewerId: string
): StatementMember | null {
  const byId = (id: string | null) =>
    id ? statement.members.find((member) => member.memberId === id) : undefined
  return byId(memberId) ?? byId(viewerId) ?? statement.members[0] ?? null
}

function itemView(item: MiniAppBalanceStatementItem, memberId: string, index: number) {
  return {
    key: `${item.kind}:${item.sourceId ?? index}`,
    kind: item.kind,
    title: item.title,
    amountMajor: item.amountMajor,
    purchaseAmountMajor: item.purchaseAmountMajor,
    payerMemberId: item.payerMemberId,
    payerDisplayName: item.payerDisplayName,
    own: item.payerMemberId === memberId,
    occurredAt: item.occurredAt
  } satisfies StatementItemView
}

/** One member's months, newest first, with the lines a reader needs and nothing that is zero. */
export function statementMonths(
  statement: MiniAppBalanceStatement,
  member: StatementMember
): StatementMonthView[] {
  return member.months
    .map((month): StatementMonthView => {
      const items = month.items.map((item, index) => itemView(item, member.memberId, index))
      const isCurrent = month.period === statement.period
      const ofKind = (kind: MiniAppBalanceStatementItem['kind']) =>
        items.filter((item) => item.kind === kind)
      return {
        period: month.period,
        isCurrent,
        openingMajor: month.openingMajor,
        closingMajor: month.closingMajor,
        purchasesMajor: month.purchasesMajor,
        purchases: ofKind('purchase'),
        transfersMajor: isZero(month.transfersMajor) ? null : month.transfersMajor,
        transfers: ofKind('transfer'),
        settledOutsideMajor: isZero(month.settledOutsideMajor) ? null : month.settledOutsideMajor,
        settledOutside: ofKind('settled_outside'),
        contributionsMajor: isZero(month.contributionsMajor) ? null : month.contributionsMajor,
        contributions: ofKind('contribution'),
        settled: month.settled,
        bill: isCurrent
          ? {
              purchasesMajor: month.purchasesMajor,
              contributionsMajor: isZero(month.contributionsMajor)
                ? null
                : month.contributionsMajor,
              carryMajor: minorToMajorString(
                majorStringToMinor(month.closingMajor) -
                  majorStringToMinor(month.purchasesMajor) -
                  majorStringToMinor(month.contributionsMajor)
              )
            }
          : null
      }
    })
    .toReversed()
}

/** One member's month, for screens that show a single month of the statement. */
export function statementMonth(
  statement: MiniAppBalanceStatement,
  memberId: string,
  period: string
): MiniAppBalanceStatementMonth | null {
  return (
    statement.members
      .find((member) => member.memberId === memberId)
      ?.months.find((month) => month.period === period) ?? null
  )
}

/**
 * One month in one line: what the bill's purchases added, money sent directly
 * (transfers and outside repayments together), utilities contributions, what paying
 * took off, and the end.
 */
export function monthSummary(month: MiniAppBalanceStatementMonth): {
  purchasesMajor: string
  directMajor: string | null
  contributionsMajor: string | null
  settledMajor: string | null
  closingMajor: string
} {
  const direct =
    majorStringToMinor(month.transfersMajor) + majorStringToMinor(month.settledOutsideMajor)
  return {
    purchasesMajor: month.purchasesMajor,
    directMajor: direct === 0n ? null : minorToMajorString(direct),
    contributionsMajor: isZero(month.contributionsMajor) ? null : month.contributionsMajor,
    settledMajor: month.settled?.amountMajor ?? null,
    closingMajor: month.closingMajor
  }
}

/** opening + purchases + transfers + outside + contributions + settled = closing, in minor units. */
export function monthAddsUp(month: MiniAppBalanceStatementMonth): boolean {
  const sum = [
    month.openingMajor,
    month.purchasesMajor,
    month.transfersMajor,
    month.settledOutsideMajor,
    month.contributionsMajor,
    month.settled?.amountMajor ?? '0.00'
  ].reduce((total, value) => total + majorStringToMinor(value), 0n)
  return sum === majorStringToMinor(month.closingMajor)
}

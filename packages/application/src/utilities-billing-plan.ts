import { Money, type CurrencyCode } from '@household/domain'
import type {
  FinanceUtilityBillingPlanPayload,
  FinanceUtilityBillingPlanRecord,
  FinanceUtilityBillingPlanStatus
} from '@household/ports'

export interface UtilityBillingTargetMember {
  memberId: string
  displayName: string
  fairShare: Money
}

export interface UtilityBillingBill {
  utilityBillId: string
  billName: string
  amount: Money
}

export interface UtilityVendorPaymentFactInput {
  utilityBillId: string | null
  billName: string
  payerMemberId: string
  amount: Money
}

export interface UtilityBillingCategoryAssignment {
  utilityBillId: string
  billName: string
  billTotal: Money
  assignedAmount: Money
  remainingAmount: Money
  assignedMemberId: string
  paidAmount: Money
  isFullAssignment: boolean
  splitGroupId: string | null
}

export interface UtilityBillingMemberSummary {
  memberId: string
  fairShare: Money
  vendorPaid: Money
  assignedThisCycle: Money
  projectedDeltaAfterPlan: Money
  /** How far rounding split parts to whole units moved this member's amount. */
  rounding: Money
}

export interface UtilityBillingPlanComputed {
  status: FinanceUtilityBillingPlanStatus
  maxCategoriesPerMemberApplied: number
  preferredUtilityPayerMemberId: string | null
  categories: readonly UtilityBillingCategoryAssignment[]
  memberSummaries: readonly UtilityBillingMemberSummary[]
  fairShareByMember: readonly {
    memberId: string
    amount: Money
  }[]
  purchaseIds: readonly string[]
}

export type UtilityBillingPlanStrategy = 'same_cycle' | 'whole_bills_first'

interface SearchBill {
  utilityBillId: string
  billName: string
  billTotalMinor: bigint
  paidAmountMinor: bigint
  remainingMinor: bigint
}

interface SearchAssignment {
  bill: SearchBill
  assignedMemberId: string
  assignedAmountMinor: bigint
}

interface SearchResult {
  assignments: readonly SearchAssignment[]
  maxCategoriesPerMemberApplied: number
  memberSummaries: readonly UtilityBillingMemberSummary[]
}

type SearchScore = readonly [bigint, bigint, number, number, number, number, number, string]

type LegacyFinanceUtilityBillingPlanPayload = {
  fairShareByMember?: readonly {
    memberId: string
    amountMinor: string
  }[]
  categories?: readonly {
    utilityBillId: string
    billName: string
    amountMinor: string
    assignedMemberId: string
    paidAmountMinor: string
    fullCategoryPayment?: boolean
    splitSourceBillId?: string | null
  }[]
  memberSummaries?: readonly {
    memberId: string
    fairShareMinor: string
    vendorPaidMinor: string
    assignedVendorMinor?: string
    effectiveTargetMinor?: string
    carryoverBeforeMinor?: string
    carryoverAfterMinor?: string
  }[]
  purchaseIds?: readonly string[]
}

function absMinor(value: bigint): bigint {
  return value < 0n ? -value : value
}

function maxMinor(left: bigint, right: bigint): bigint {
  return left > right ? left : right
}

function toMinorString(value: Money): string {
  return value.amountMinor.toString()
}

function candidatePaidByBill(
  bills: readonly UtilityBillingBill[],
  facts: readonly UtilityVendorPaymentFactInput[]
): ReadonlyMap<string, bigint> {
  const amounts = new Map<string, bigint>()
  const billNameToId = new Map(
    bills.map((bill) => [bill.billName.trim().toLowerCase(), bill.utilityBillId] as const)
  )

  for (const fact of facts) {
    const billId =
      fact.utilityBillId ?? billNameToId.get(fact.billName.trim().toLowerCase()) ?? null
    if (!billId) {
      continue
    }

    amounts.set(billId, (amounts.get(billId) ?? 0n) + fact.amount.amountMinor)
  }

  return amounts
}

/**
 * Provider contributions made before the plan was drawn, kept as categories
 * so the card can still show who covered them.
 *
 * The search only distributes what is still owed, so a prior payment would
 * otherwise vanish from the plan entirely — leaving the member who paid it
 * looking like they contributed nothing, and the household unable to see from
 * the plan whether that bill was handled at all. Their remainder is zero; merging them with new assignments preserves both
 * the historical contribution and the exact new amount due.
 */
function paidBillCategories(input: {
  currency: CurrencyCode
  bills: readonly UtilityBillingBill[]
  paidByBillId: ReadonlyMap<string, bigint>
  coveragePayments: readonly UtilityVendorPaymentFactInput[]
}): readonly UtilityBillingCategoryAssignment[] {
  return input.bills.flatMap((bill) => {
    const paidMinor = input.paidByBillId.get(bill.utilityBillId) ?? 0n
    if (paidMinor <= 0n) return []
    const byPayer = new Map<string, bigint>()
    for (const payment of input.coveragePayments) {
      if (
        payment.utilityBillId === bill.utilityBillId ||
        (!payment.utilityBillId &&
          payment.billName.trim().toLowerCase() === bill.billName.trim().toLowerCase())
      ) {
        byPayer.set(
          payment.payerMemberId,
          (byPayer.get(payment.payerMemberId) ?? 0n) + payment.amount.amountMinor
        )
      }
    }
    let unassignedMinor = bill.amount.amountMinor
    const payers = [...byPayer].sort(([a], [b]) => a.localeCompare(b))
    return payers.flatMap(([payerMemberId, payerPaid]) => {
      const amountMinor = payerPaid < unassignedMinor ? payerPaid : unassignedMinor
      if (amountMinor <= 0n) return []
      unassignedMinor -= amountMinor
      return [
        {
          utilityBillId: bill.utilityBillId,
          billName: bill.billName,
          billTotal: bill.amount,
          assignedAmount: Money.fromMinor(amountMinor, input.currency),
          remainingAmount: Money.zero(input.currency),
          assignedMemberId: payerMemberId,
          paidAmount: Money.fromMinor(paidMinor, input.currency),
          isFullAssignment: payers.length === 1,
          splitGroupId: payers.length > 1 ? bill.utilityBillId : null
        }
      ]
    })
  })
}

function mergeCategoryContributions(
  categories: readonly UtilityBillingCategoryAssignment[]
): readonly UtilityBillingCategoryAssignment[] {
  const merged = new Map<string, UtilityBillingCategoryAssignment>()
  for (const category of categories) {
    const key = `${category.utilityBillId}:${category.assignedMemberId}`
    const prior = merged.get(key)
    merged.set(
      key,
      prior
        ? {
            ...category,
            assignedAmount: prior.assignedAmount.add(category.assignedAmount),
            remainingAmount: prior.remainingAmount.add(category.remainingAmount)
          }
        : category
    )
  }
  const counts = new Map<string, number>()
  for (const category of merged.values())
    counts.set(category.utilityBillId, (counts.get(category.utilityBillId) ?? 0) + 1)
  return [...merged.values()].map((category) => ({
    ...category,
    isFullAssignment: counts.get(category.utilityBillId) === 1,
    splitGroupId: counts.get(category.utilityBillId)! > 1 ? category.utilityBillId : null
  }))
}

function summarizeMembers(input: {
  currency: CurrencyCode
  members: readonly UtilityBillingTargetMember[]
  vendorPaidByMemberId: ReadonlyMap<string, bigint>
  assignedThisCycleByMemberId: ReadonlyMap<string, bigint>
  roundingByMemberId?: ReadonlyMap<string, bigint>
}): readonly UtilityBillingMemberSummary[] {
  return input.members.map((member) => {
    const vendorPaidMinor = input.vendorPaidByMemberId.get(member.memberId) ?? 0n
    const assignedThisCycleMinor = input.assignedThisCycleByMemberId.get(member.memberId) ?? 0n
    const projectedDeltaAfterPlanMinor =
      vendorPaidMinor + assignedThisCycleMinor - member.fairShare.amountMinor

    return {
      memberId: member.memberId,
      fairShare: member.fairShare,
      vendorPaid: Money.fromMinor(vendorPaidMinor, input.currency),
      assignedThisCycle: Money.fromMinor(assignedThisCycleMinor, input.currency),
      projectedDeltaAfterPlan: Money.fromMinor(projectedDeltaAfterPlanMinor, input.currency),
      rounding: Money.fromMinor(
        input.roundingByMemberId?.get(member.memberId) ?? 0n,
        input.currency
      )
    }
  })
}

const WHOLE_UNIT_MINOR = 100n

function compareRoundingScore(
  left: readonly (number | bigint | string)[],
  right: readonly (number | bigint | string)[]
): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] === right[index]) continue
    return left[index]! < right[index]! ? -1 : 1
  }
  return 0
}

function* combinations(options: readonly (readonly bigint[])[]): Generator<readonly bigint[]> {
  if (options.length === 0) {
    yield []
    return
  }
  for (const head of options[0]!)
    for (const tail of combinations(options.slice(1))) yield [head, ...tail]
}

/**
 * People pay whole lari, not 44.84: on every split bill, all parts but one are rounded
 * to a whole number, each moved as little as the one-lari limit below allows, and the
 * part farthest from a whole number takes the kopecks. Each
 * part is a transfer someone types, so it is the part that comes out whole. Who pays
 * which bill stays as the search chose it; each bill still adds up exactly. The
 * difference from a fair share is no one's debt: it settles with the month, like any
 * other plan deviation, and no one's is let past one whole unit.
 */
function roundSplitParts(
  assignments: readonly SearchAssignment[],
  priorRounding: ReadonlyMap<string, bigint>
): {
  assignments: readonly SearchAssignment[]
  roundingByMemberId: ReadonlyMap<string, bigint>
} {
  const parts = assignments.map((assignment) => ({ ...assignment }))
  const rounding = new Map(priorRounding)

  for (const billId of new Set(parts.map((part) => part.bill.utilityBillId))) {
    const onBill = parts.filter((part) => part.bill.utilityBillId === billId)
    if (onBill.length < 2) continue

    // Fewest payments under one lari, then the rounded parts moved least (the one
    // farthest from a whole number takes the kopecks); on a tie, someone already
    // paying tetri takes them; then the smallest differences overall.
    type Score = readonly [number, bigint, number, bigint, bigint, string]
    let best: { score: Score; deltas: ReadonlyMap<(typeof parts)[number], bigint> } | null = null
    for (const absorber of onBill) {
      const others = onBill.filter((part) => part !== absorber)
      const options = others.map((part) => {
        const remainder =
          ((part.assignedAmountMinor % WHOLE_UNIT_MINOR) + WHOLE_UNIT_MINOR) % WHOLE_UNIT_MINOR
        if (remainder === 0n) return [0n]
        // A part may round down to nothing: no one tops up a vendor by 0.36.
        return [-remainder, WHOLE_UNIT_MINOR - remainder].filter(
          (delta) => part.assignedAmountMinor + delta >= 0n
        )
      })
      const elsewhere = parts
        .filter((part) => part.assignedMemberId === absorber.assignedMemberId && part !== absorber)
        .reduce((sum, part) => sum + part.assignedAmountMinor, 0n)
      const kopecksAnyway = elsewhere % WHOLE_UNIT_MINOR !== 0n ? 0 : 1

      for (const choice of combinations(options)) {
        const absorberDelta = -choice.reduce((sum, delta) => sum + delta, 0n)
        if (absorber.assignedAmountMinor + absorberDelta <= 0n) continue
        const deltas = new Map(others.map((part, index) => [part, choice[index]!] as const))
        deltas.set(absorber, absorberDelta)
        const after = [...deltas].map(
          ([part, delta]) => (rounding.get(part.assignedMemberId) ?? 0n) + delta
        )
        const widest = after.reduce((max, value) => maxMinor(max, absMinor(value)), 0n)
        // No one is moved off their share by more than one whole unit.
        if (widest > WHOLE_UNIT_MINOR) continue
        const score: Score = [
          [...deltas].filter(([part, delta]) => {
            const amount = part.assignedAmountMinor + delta
            return amount > 0n && amount < WHOLE_UNIT_MINOR
          }).length,
          choice.reduce((max, delta) => maxMinor(max, absMinor(delta)), 0n),
          kopecksAnyway,
          widest,
          after.reduce((sum, value) => sum + absMinor(value), 0n),
          absorber.assignedMemberId
        ]
        if (!best || compareRoundingScore(score, best.score) < 0) best = { score, deltas }
      }
    }

    if (!best) continue
    for (const [part, delta] of best.deltas) {
      part.assignedAmountMinor += delta
      rounding.set(part.assignedMemberId, (rounding.get(part.assignedMemberId) ?? 0n) + delta)
    }
  }

  return {
    assignments: parts.filter((part) => part.assignedAmountMinor > 0n),
    roundingByMemberId: rounding
  }
}

function buildSearchBills(input: {
  bills: readonly UtilityBillingBill[]
  paidByBillId: ReadonlyMap<string, bigint>
}): readonly SearchBill[] {
  return input.bills
    .map((bill) => {
      const paidAmountMinor = input.paidByBillId.get(bill.utilityBillId) ?? 0n
      return {
        utilityBillId: bill.utilityBillId,
        billName: bill.billName,
        billTotalMinor: bill.amount.amountMinor,
        paidAmountMinor,
        remainingMinor: bill.amount.amountMinor - paidAmountMinor
      }
    })
    .filter((bill) => bill.remainingMinor > 0n)
    .sort((left, right) => {
      if (left.remainingMinor === right.remainingMinor) {
        return left.billName.localeCompare(right.billName)
      }

      return left.remainingMinor > right.remainingMinor ? -1 : 1
    })
}

function assignmentLexicalKey(assignments: readonly SearchAssignment[]): string {
  return [...assignments]
    .sort((left, right) => {
      if (left.bill.utilityBillId !== right.bill.utilityBillId) {
        return left.bill.utilityBillId.localeCompare(right.bill.utilityBillId)
      }

      if (left.assignedMemberId !== right.assignedMemberId) {
        return left.assignedMemberId.localeCompare(right.assignedMemberId)
      }

      if (left.assignedAmountMinor === right.assignedAmountMinor) {
        return 0
      }

      return left.assignedAmountMinor > right.assignedAmountMinor ? -1 : 1
    })
    .map(
      (assignment) =>
        `${assignment.bill.utilityBillId}:${assignment.assignedMemberId}:${assignment.assignedAmountMinor.toString()}`
    )
    .join('|')
}

function permuteMemberIndexes(count: number): readonly number[][] {
  const results: number[][] = []
  const indexes = Array.from({ length: count }, (_, index) => index)

  const recurse = (current: number[], remaining: number[]) => {
    if (remaining.length === 0) {
      results.push(current)
      return
    }

    for (let index = 0; index < remaining.length; index += 1) {
      recurse(
        [...current, remaining[index]!],
        remaining.filter((_, candidateIndex) => candidateIndex !== index)
      )
    }
  }

  recurse([], indexes)
  return results
}

function generateAllocationCandidates(input: {
  bill: SearchBill
  members: readonly UtilityBillingTargetMember[]
  vendorPaidByMemberId: ReadonlyMap<string, bigint>
  assignedThisCycleByMemberId: ReadonlyMap<string, bigint>
}): readonly ReadonlyMap<string, bigint>[] {
  const candidates = new Map<string, ReadonlyMap<string, bigint>>()
  const permutations = permuteMemberIndexes(input.members.length)

  for (const permutation of permutations) {
    for (
      let participantCount = 1;
      participantCount <= input.members.length;
      participantCount += 1
    ) {
      let remainingMinor = input.bill.remainingMinor
      const allocation = new Map<string, bigint>()

      for (let index = 0; index < participantCount && remainingMinor > 0n; index += 1) {
        const member = input.members[permutation[index]!]!
        const amountMinor =
          index === participantCount - 1
            ? remainingMinor
            : (() => {
                const alreadyCommittedMinor =
                  (input.vendorPaidByMemberId.get(member.memberId) ?? 0n) +
                  (input.assignedThisCycleByMemberId.get(member.memberId) ?? 0n)
                const remainingTargetMinor = member.fairShare.amountMinor - alreadyCommittedMinor
                if (remainingTargetMinor <= 0n) {
                  return 0n
                }
                return remainingTargetMinor >= remainingMinor
                  ? remainingMinor
                  : remainingTargetMinor
              })()

        if (amountMinor <= 0n) {
          continue
        }

        allocation.set(member.memberId, amountMinor)
        remainingMinor -= amountMinor
      }

      if (remainingMinor !== 0n || allocation.size === 0) {
        continue
      }

      const key = [...allocation.entries()]
        .sort(([leftMemberId], [rightMemberId]) => leftMemberId.localeCompare(rightMemberId))
        .map(([memberId, amountMinor]) => `${memberId}:${amountMinor.toString()}`)
        .join('|')
      if (!candidates.has(key)) {
        candidates.set(key, allocation)
      }
    }
  }

  return [...candidates.values()]
}

function compareScore(left: SearchScore, right: SearchScore): number {
  for (let index = 0; index < left.length - 1; index += 1) {
    const leftValue = left[index]!
    const rightValue = right[index]!
    if (leftValue === rightValue) {
      continue
    }

    return leftValue < rightValue ? -1 : 1
  }

  return (left[left.length - 1] as string).localeCompare(right[right.length - 1] as string)
}

function compareStrategyScore(
  strategy: UtilityBillingPlanStrategy,
  left: SearchScore,
  right: SearchScore
): number {
  if (strategy === 'same_cycle') {
    return compareScore(left, right)
  }

  const remap = (
    score: SearchScore
  ): readonly [number, number, number, number, bigint, bigint, number, string] => [
    score[3],
    score[2],
    score[4],
    score[5],
    score[0],
    score[1],
    score[6],
    score[7]
  ]

  const leftMapped = remap(left)
  const rightMapped = remap(right)

  for (let index = 0; index < leftMapped.length - 1; index += 1) {
    const leftValue = leftMapped[index]!
    const rightValue = rightMapped[index]!
    if (leftValue === rightValue) {
      continue
    }

    return leftValue < rightValue ? -1 : 1
  }

  return (leftMapped[leftMapped.length - 1] as string).localeCompare(
    rightMapped[rightMapped.length - 1] as string
  )
}

function searchAssignments(input: {
  currency: CurrencyCode
  members: readonly UtilityBillingTargetMember[]
  vendorPaidByMemberId: ReadonlyMap<string, bigint>
  bills: readonly SearchBill[]
  strategy: UtilityBillingPlanStrategy
  preferredUtilityPayerMemberId?: string | null
}): SearchResult | null {
  if (input.members.length === 0) {
    return null
  }

  let bestScore: SearchScore | null = null
  let bestResult: SearchResult | null = null

  const assignedActionCount = new Map<string, number>()
  const assignedThisCycleByMemberId = new Map<string, bigint>()
  const assignments: SearchAssignment[] = []

  const finalize = () => {
    const memberSummaries = summarizeMembers({
      currency: input.currency,
      members: input.members,
      vendorPaidByMemberId: input.vendorPaidByMemberId,
      assignedThisCycleByMemberId
    })
    const maxFrontingMinor = memberSummaries.reduce(
      (max, summary) => maxMinor(max, maxMinor(summary.projectedDeltaAfterPlan.amountMinor, 0n)),
      0n
    )
    const totalAbsDeviationMinor = memberSummaries.reduce(
      (sum, summary) => sum + absMinor(summary.projectedDeltaAfterPlan.amountMinor),
      0n
    )
    const splitCategoryCount = new Set(
      input.bills
        .filter(
          (bill) =>
            assignments.filter((assignment) => assignment.bill.utilityBillId === bill.utilityBillId)
              .length > 1
        )
        .map((bill) => bill.utilityBillId)
    ).size
    const preferredWholeBillMissCount = input.preferredUtilityPayerMemberId
      ? input.bills.reduce((count, bill) => {
          const billAssignments = assignments.filter(
            (assignment) => assignment.bill.utilityBillId === bill.utilityBillId
          )
          if (billAssignments.length === 0) {
            return count
          }

          return billAssignments.some(
            (assignment) => assignment.assignedMemberId === input.preferredUtilityPayerMemberId
          )
            ? count
            : count + 1
        }, 0)
      : 0
    const actionCounts = input.members.map(
      (member) => assignedActionCount.get(member.memberId) ?? 0
    )
    const excessActionCount = actionCounts.reduce((sum, count) => sum + Math.max(0, count - 2), 0)
    const maxActionsPerMember = actionCounts.reduce((max, count) => (count > max ? count : max), 0)
    const totalActions = actionCounts.reduce((sum, count) => sum + count, 0)
    const lexical = assignmentLexicalKey(assignments)
    const score: SearchScore = [
      maxFrontingMinor,
      totalAbsDeviationMinor,
      preferredWholeBillMissCount,
      splitCategoryCount,
      excessActionCount,
      maxActionsPerMember,
      totalActions,
      lexical
    ]

    if (!bestScore || compareStrategyScore(input.strategy, score, bestScore) < 0) {
      bestScore = score
      bestResult = {
        assignments: [...assignments],
        maxCategoriesPerMemberApplied: maxActionsPerMember,
        memberSummaries
      }
    }
  }

  const recurse = (index: number) => {
    if (index >= input.bills.length) {
      finalize()
      return
    }

    const bill = input.bills[index]!
    const candidates = generateAllocationCandidates({
      bill,
      members: input.members,
      vendorPaidByMemberId: input.vendorPaidByMemberId,
      assignedThisCycleByMemberId
    })

    for (const candidate of candidates) {
      const appliedMembers: string[] = []
      for (const [memberId, amountMinor] of candidate.entries()) {
        assignedActionCount.set(memberId, (assignedActionCount.get(memberId) ?? 0) + 1)
        assignedThisCycleByMemberId.set(
          memberId,
          (assignedThisCycleByMemberId.get(memberId) ?? 0n) + amountMinor
        )
        assignments.push({
          bill,
          assignedMemberId: memberId,
          assignedAmountMinor: amountMinor
        })
        appliedMembers.push(memberId)
      }

      recurse(index + 1)

      for (let reverseIndex = assignments.length - 1; reverseIndex >= 0; reverseIndex -= 1) {
        if (assignments[reverseIndex]!.bill.utilityBillId !== bill.utilityBillId) {
          break
        }
        assignments.pop()
      }

      for (const memberId of appliedMembers) {
        const amountMinor = candidate.get(memberId) ?? 0n
        assignedThisCycleByMemberId.set(
          memberId,
          (assignedThisCycleByMemberId.get(memberId) ?? 0n) - amountMinor
        )
        const nextCount = (assignedActionCount.get(memberId) ?? 0) - 1
        if (nextCount <= 0) {
          assignedActionCount.delete(memberId)
        } else {
          assignedActionCount.set(memberId, nextCount)
        }
      }
    }
  }

  recurse(0)
  return bestResult
}

export function computeUtilityBillingPlan(input: {
  currency: CurrencyCode
  members: readonly UtilityBillingTargetMember[]
  bills: readonly UtilityBillingBill[]
  vendorPayments: readonly UtilityVendorPaymentFactInput[]
  billCoveragePayments?: readonly UtilityVendorPaymentFactInput[]
  strategy?: UtilityBillingPlanStrategy
  preferredUtilityPayerMemberId?: string | null
  purchaseIds?: readonly string[]
  /** Round split parts so people pay whole units; see roundSplitParts. */
  wholeUnits?: boolean
  /**
   * The rounding the plan before this one asked for. It stands: someone may have paid
   * the rounded amount already, and a redraw must not ask them for the tetri again.
   */
  priorRounding?: ReadonlyMap<string, bigint>
}): UtilityBillingPlanComputed {
  const paidByBillId = candidatePaidByBill(
    input.bills,
    input.billCoveragePayments ?? input.vendorPayments
  )
  const vendorPaidByMemberId = new Map<string, bigint>()

  for (const fact of input.vendorPayments) {
    vendorPaidByMemberId.set(
      fact.payerMemberId,
      (vendorPaidByMemberId.get(fact.payerMemberId) ?? 0n) + fact.amount.amountMinor
    )
  }

  const searchBills = buildSearchBills({
    bills: input.bills,
    paidByBillId
  })
  const priorRounding = new Map(
    input.wholeUnits
      ? input.members.flatMap((member) => {
          const minor = input.priorRounding?.get(member.memberId) ?? 0n
          return minor === 0n ? [] : [[member.memberId, minor] as const]
        })
      : []
  )
  const emptySummary = summarizeMembers({
    currency: input.currency,
    members: input.members,
    vendorPaidByMemberId,
    assignedThisCycleByMemberId: new Map<string, bigint>(),
    roundingByMemberId: priorRounding
  })

  if (searchBills.length === 0) {
    return {
      status: 'settled',
      maxCategoriesPerMemberApplied: 0,
      preferredUtilityPayerMemberId: input.preferredUtilityPayerMemberId ?? null,
      categories: paidBillCategories({
        currency: input.currency,
        bills: input.bills,
        paidByBillId,
        coveragePayments: input.billCoveragePayments ?? input.vendorPayments
      }),
      memberSummaries: emptySummary,
      fairShareByMember: input.members.map((member) => ({
        memberId: member.memberId,
        amount: member.fairShare
      })),
      purchaseIds: input.purchaseIds ?? []
    }
  }

  let best = searchAssignments({
    currency: input.currency,
    // Earlier rounding is part of what each member is asked for.
    members: input.members.map((member) => ({
      ...member,
      fairShare: Money.fromMinor(
        member.fairShare.amountMinor + (priorRounding.get(member.memberId) ?? 0n),
        input.currency
      )
    })),
    vendorPaidByMemberId,
    bills: searchBills,
    strategy: input.strategy ?? 'same_cycle',
    preferredUtilityPayerMemberId: input.preferredUtilityPayerMemberId ?? null
  })

  const rounded = best && input.wholeUnits ? roundSplitParts(best.assignments, priorRounding) : null
  if (best && rounded) {
    const assignedThisCycleByMemberId = new Map<string, bigint>()
    for (const assignment of rounded.assignments)
      assignedThisCycleByMemberId.set(
        assignment.assignedMemberId,
        (assignedThisCycleByMemberId.get(assignment.assignedMemberId) ?? 0n) +
          assignment.assignedAmountMinor
      )
    best = {
      ...best,
      assignments: rounded.assignments,
      memberSummaries: summarizeMembers({
        currency: input.currency,
        members: input.members,
        vendorPaidByMemberId,
        assignedThisCycleByMemberId,
        roundingByMemberId: rounded.roundingByMemberId
      })
    }
  }

  if (!best) {
    return {
      status: 'settled',
      maxCategoriesPerMemberApplied: 0,
      preferredUtilityPayerMemberId: input.preferredUtilityPayerMemberId ?? null,
      categories: [],
      memberSummaries: emptySummary,
      fairShareByMember: input.members.map((member) => ({
        memberId: member.memberId,
        amount: member.fairShare
      })),
      purchaseIds: input.purchaseIds ?? []
    }
  }

  const assignmentCountByBillId = best.assignments.reduce((counts, assignment) => {
    counts.set(assignment.bill.utilityBillId, (counts.get(assignment.bill.utilityBillId) ?? 0) + 1)
    return counts
  }, new Map<string, number>())

  return {
    status: best.assignments.length === 0 ? 'settled' : 'active',
    maxCategoriesPerMemberApplied: best.maxCategoriesPerMemberApplied,
    preferredUtilityPayerMemberId: input.preferredUtilityPayerMemberId ?? null,
    categories: mergeCategoryContributions([
      ...paidBillCategories({
        currency: input.currency,
        bills: input.bills,
        paidByBillId,
        coveragePayments: input.billCoveragePayments ?? input.vendorPayments
      }),
      ...best.assignments.map((assignment) => ({
        utilityBillId: assignment.bill.utilityBillId,
        billName: assignment.bill.billName,
        billTotal: Money.fromMinor(assignment.bill.billTotalMinor, input.currency),
        assignedAmount: Money.fromMinor(assignment.assignedAmountMinor, input.currency),
        remainingAmount: Money.fromMinor(assignment.assignedAmountMinor, input.currency),
        assignedMemberId: assignment.assignedMemberId,
        paidAmount: Money.fromMinor(assignment.bill.paidAmountMinor, input.currency),
        isFullAssignment: (assignmentCountByBillId.get(assignment.bill.utilityBillId) ?? 0) === 1,
        splitGroupId:
          (assignmentCountByBillId.get(assignment.bill.utilityBillId) ?? 0) > 1
            ? assignment.bill.utilityBillId
            : null
      }))
    ]),
    memberSummaries: best.memberSummaries,
    fairShareByMember: input.members.map((member) => ({
      memberId: member.memberId,
      amount: member.fairShare
    })),
    purchaseIds: input.purchaseIds ?? []
  }
}

export function serializeUtilityBillingPlanPayload(
  plan: UtilityBillingPlanComputed
): FinanceUtilityBillingPlanPayload {
  return {
    preferredUtilityPayerMemberId: plan.preferredUtilityPayerMemberId,
    fairShareByMember: plan.fairShareByMember.map((member) => ({
      memberId: member.memberId,
      amountMinor: toMinorString(member.amount)
    })),
    categories: plan.categories.map((category) => ({
      utilityBillId: category.utilityBillId,
      billName: category.billName,
      billTotalMinor: toMinorString(category.billTotal),
      assignedAmountMinor: toMinorString(category.assignedAmount),
      remainingAmountMinor: toMinorString(category.remainingAmount),
      assignedMemberId: category.assignedMemberId,
      paidAmountMinor: toMinorString(category.paidAmount),
      isFullAssignment: category.isFullAssignment,
      splitGroupId: category.splitGroupId
    })),
    memberSummaries: plan.memberSummaries.map((summary) => ({
      memberId: summary.memberId,
      fairShareMinor: toMinorString(summary.fairShare),
      vendorPaidMinor: toMinorString(summary.vendorPaid),
      assignedThisCycleMinor: toMinorString(summary.assignedThisCycle),
      projectedDeltaAfterPlanMinor: toMinorString(summary.projectedDeltaAfterPlan),
      ...(summary.rounding.amountMinor !== 0n
        ? { roundingMinor: toMinorString(summary.rounding) }
        : {})
    })),
    purchaseIds: plan.purchaseIds
  }
}

function materializeLegacyCategoryPayload(input: {
  category: {
    utilityBillId: string
    billName: string
    amountMinor: string
    assignedMemberId: string
    paidAmountMinor: string
    fullCategoryPayment?: boolean
    splitSourceBillId?: string | null
  }
  currency: CurrencyCode
  billTotalMinorByBillId: ReadonlyMap<string, bigint>
}): UtilityBillingCategoryAssignment {
  const assignedAmount = Money.fromMinor(input.category.amountMinor, input.currency)
  return {
    utilityBillId: input.category.utilityBillId,
    billName: input.category.billName,
    billTotal: Money.fromMinor(
      input.billTotalMinorByBillId.get(input.category.utilityBillId) ?? input.category.amountMinor,
      input.currency
    ),
    assignedAmount,
    remainingAmount: assignedAmount,
    assignedMemberId: input.category.assignedMemberId,
    paidAmount: Money.fromMinor(input.category.paidAmountMinor, input.currency),
    isFullAssignment: input.category.fullCategoryPayment ?? true,
    splitGroupId: input.category.splitSourceBillId ?? null
  }
}

export function materializeUtilityBillingPlanRecord(
  record: FinanceUtilityBillingPlanRecord
): UtilityBillingPlanComputed {
  const currency = record.currency
  const payload = record.payload as
    | FinanceUtilityBillingPlanPayload
    | LegacyFinanceUtilityBillingPlanPayload

  const legacyCategories = (payload.categories ?? []) as NonNullable<
    LegacyFinanceUtilityBillingPlanPayload['categories']
  >
  const billTotalMinorByBillId = legacyCategories.reduce((totals, category) => {
    const assignedAmountMinor = BigInt(
      String(
        (category as { amountMinor?: string; assignedAmountMinor?: string }).amountMinor ??
          (category as { amountMinor?: string; assignedAmountMinor?: string })
            .assignedAmountMinor ??
          '0'
      )
    )
    totals.set(
      category.utilityBillId,
      (totals.get(category.utilityBillId) ?? BigInt(category.paidAmountMinor)) + assignedAmountMinor
    )
    return totals
  }, new Map<string, bigint>())

  return {
    status: record.status,
    maxCategoriesPerMemberApplied: record.maxCategoriesPerMemberApplied,
    preferredUtilityPayerMemberId:
      'preferredUtilityPayerMemberId' in payload
        ? (payload.preferredUtilityPayerMemberId ?? null)
        : null,
    categories: (payload.categories ?? []).map((category) => {
      const nextCategory = category as FinanceUtilityBillingPlanPayload['categories'][number] & {
        amountMinor?: string
        fullCategoryPayment?: boolean
        splitSourceBillId?: string | null
      }

      if ('assignedAmountMinor' in nextCategory && nextCategory.assignedAmountMinor !== undefined) {
        return {
          utilityBillId: nextCategory.utilityBillId,
          billName: nextCategory.billName,
          billTotal: Money.fromMinor(nextCategory.billTotalMinor, currency),
          assignedAmount: Money.fromMinor(nextCategory.assignedAmountMinor, currency),
          remainingAmount:
            nextCategory.remainingAmountMinor !== undefined
              ? Money.fromMinor(nextCategory.remainingAmountMinor, currency)
              : BigInt(nextCategory.paidAmountMinor) >= BigInt(nextCategory.billTotalMinor)
                ? Money.zero(currency)
                : Money.fromMinor(nextCategory.assignedAmountMinor, currency),
          assignedMemberId: nextCategory.assignedMemberId,
          paidAmount: Money.fromMinor(nextCategory.paidAmountMinor, currency),
          isFullAssignment: nextCategory.isFullAssignment,
          splitGroupId: nextCategory.splitGroupId
        }
      }

      return materializeLegacyCategoryPayload({
        category: {
          utilityBillId: nextCategory.utilityBillId,
          billName: nextCategory.billName,
          amountMinor: String(nextCategory.amountMinor ?? nextCategory.assignedAmountMinor),
          assignedMemberId: nextCategory.assignedMemberId,
          paidAmountMinor: nextCategory.paidAmountMinor,
          ...(nextCategory.fullCategoryPayment === undefined
            ? {}
            : { fullCategoryPayment: nextCategory.fullCategoryPayment }),
          ...(nextCategory.splitSourceBillId === undefined
            ? {}
            : { splitSourceBillId: nextCategory.splitSourceBillId })
        },
        currency,
        billTotalMinorByBillId
      })
    }),
    memberSummaries: (payload.memberSummaries ?? []).map((summary) => {
      const nextSummary = summary as FinanceUtilityBillingPlanPayload['memberSummaries'][number] & {
        assignedVendorMinor?: string
      }

      if (
        'assignedThisCycleMinor' in nextSummary &&
        nextSummary.assignedThisCycleMinor !== undefined
      ) {
        return {
          memberId: nextSummary.memberId,
          fairShare: Money.fromMinor(nextSummary.fairShareMinor, currency),
          vendorPaid: Money.fromMinor(nextSummary.vendorPaidMinor, currency),
          assignedThisCycle: Money.fromMinor(nextSummary.assignedThisCycleMinor, currency),
          projectedDeltaAfterPlan: Money.fromMinor(
            nextSummary.projectedDeltaAfterPlanMinor,
            currency
          ),
          rounding: Money.fromMinor(nextSummary.roundingMinor ?? '0', currency)
        }
      }

      const vendorPaidMinor = BigInt(nextSummary.vendorPaidMinor)
      const fairShareMinor = BigInt(nextSummary.fairShareMinor)
      const assignedVendorMinor = BigInt(
        nextSummary.assignedVendorMinor ?? nextSummary.vendorPaidMinor
      )

      return {
        memberId: nextSummary.memberId,
        fairShare: Money.fromMinor(fairShareMinor, currency),
        vendorPaid: Money.fromMinor(vendorPaidMinor, currency),
        assignedThisCycle: Money.fromMinor(assignedVendorMinor - vendorPaidMinor, currency),
        projectedDeltaAfterPlan: Money.fromMinor(assignedVendorMinor - fairShareMinor, currency),
        rounding: Money.zero(currency)
      }
    }),
    fairShareByMember: (payload.fairShareByMember ?? []).map((member) => ({
      memberId: member.memberId,
      amount: Money.fromMinor(member.amountMinor, currency)
    })),
    purchaseIds: payload.purchaseIds ?? []
  }
}

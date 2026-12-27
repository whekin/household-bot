import { instantToDate, nowInstant, type Instant } from '@household/domain'
import {
  billingPeriodForPurchaseConfirmedAt,
  chipInAskColumns,
  shareLockPurchaseReviewBills
} from '@household/adapters-db'
import { createDbClient, schema } from '@household/db'
import { and, asc, desc, eq, gt, inArray, isNull, lt } from 'drizzle-orm'

import type { PurchaseInterpretation } from '../openai-purchase-interpreter'
import {
  canConfirmActivePurchaseProposal,
  explicitPurchaseParticipantMemberIds,
  finalizePayerDecision,
  resolveProposalParticipantSelection,
  type PurchaseMessageIngestionRepository,
  type PurchaseMessageIngestionResult,
  type PurchasePersistenceDecision,
  type PurchaseProposalActionResult,
  type PurchaseTopicRecord
} from '../purchase-topic-ingestion'

const MIN_PROPOSAL_CONFIDENCE = 70
const CLARIFICATION_CONTEXT_MAX_AGE_MS = 30 * 60_000
const MAX_CLARIFICATION_CONTEXT_MESSAGES = 3

type StoredPurchaseProcessingStatus =
  | 'pending_confirmation'
  | 'clarification_needed'
  | 'ignored_not_purchase'
  | 'parse_failed'
  | 'confirmed'
  | 'cancelled'
  | 'parsed'
  | 'needs_review'

interface StoredPurchaseMessageRow {
  id: string
  householdId: string
  senderMemberId: string | null
  payerMemberId: string | null
  senderTelegramUserId: string
  parsedAmountMinor: bigint | null
  parsedCurrency: 'GEL' | 'USD' | null
  parsedItemDescription: string | null
  parserConfidence: number | null
  parserMode: 'llm' | null
  processingStatus: StoredPurchaseProcessingStatus
}

interface StoredPurchaseParticipantRow {
  id: string
  purchaseMessageId: string
  memberId: string
  displayName: string
  telegramUserId: string
  memberStatus: 'active' | 'away' | 'left'
  included: boolean
}

function normalizeInterpretation(
  interpretation: PurchaseInterpretation | null,
  parserError: string | null
): PurchasePersistenceDecision {
  if (parserError !== null || interpretation === null) {
    return {
      status: 'parse_failed',
      parsedAmountMinor: null,
      parsedCurrency: null,
      parsedItemDescription: null,
      payerMemberId: null,
      payerCandidateMemberIds: null,
      amountSource: null,
      calculationExplanation: null,
      participantMemberIds: null,
      parserConfidence: null,
      parserMode: null,
      clarificationQuestion: null,
      parserError: parserError ?? 'Purchase interpreter returned no result',
      needsReview: true
    }
  }

  if (interpretation.decision === 'not_purchase') {
    return {
      status: 'ignored_not_purchase',
      parsedAmountMinor: interpretation.amountMinor,
      parsedCurrency: interpretation.currency,
      parsedItemDescription: interpretation.itemDescription,
      payerMemberId: interpretation.payerMemberId ?? null,
      payerCandidateMemberIds: null,
      amountSource: interpretation.amountSource ?? null,
      calculationExplanation: interpretation.calculationExplanation ?? null,
      participantMemberIds: interpretation.participantMemberIds ?? null,
      parserConfidence: interpretation.confidence,
      parserMode: interpretation.parserMode,
      clarificationQuestion: null,
      parserError: null,
      needsReview: false
    }
  }

  const missingRequiredFields =
    interpretation.amountMinor === null ||
    interpretation.currency === null ||
    interpretation.itemDescription === null

  if (
    interpretation.decision === 'clarification' ||
    missingRequiredFields ||
    interpretation.confidence < MIN_PROPOSAL_CONFIDENCE
  ) {
    return {
      status: 'clarification_needed',
      parsedAmountMinor: interpretation.amountMinor,
      parsedCurrency: interpretation.currency,
      parsedItemDescription: interpretation.itemDescription,
      payerMemberId: interpretation.payerMemberId ?? null,
      payerCandidateMemberIds: null,
      amountSource: interpretation.amountSource ?? null,
      calculationExplanation: interpretation.calculationExplanation ?? null,
      participantMemberIds: interpretation.participantMemberIds ?? null,
      parserConfidence: interpretation.confidence,
      parserMode: interpretation.parserMode,
      clarificationQuestion: interpretation.clarificationQuestion,
      parserError: null,
      needsReview: true
    }
  }

  return {
    status: 'pending_confirmation',
    parsedAmountMinor: interpretation.amountMinor,
    parsedCurrency: interpretation.currency,
    parsedItemDescription: interpretation.itemDescription,
    payerMemberId: interpretation.payerMemberId ?? null,
    payerCandidateMemberIds: null,
    amountSource: interpretation.amountSource ?? null,
    calculationExplanation: interpretation.calculationExplanation ?? null,
    participantMemberIds: interpretation.participantMemberIds ?? null,
    parserConfidence: interpretation.confidence,
    parserMode: interpretation.parserMode,
    clarificationQuestion: null,
    parserError: null,
    needsReview: false
  }
}

function needsReviewAsInt(value: boolean): number {
  return value ? 1 : 0
}

function participantIncludedAsInt(value: boolean): number {
  return value ? 1 : 0
}

function normalizeLifecycleStatus(value: string): 'active' | 'away' | 'left' {
  return value === 'away' || value === 'left' ? value : 'active'
}

function toStoredPurchaseRow(row: {
  id: string
  householdId: string
  senderMemberId: string | null
  payerMemberId: string | null
  senderTelegramUserId: string
  parsedAmountMinor: bigint | null
  parsedCurrency: string | null
  parsedItemDescription: string | null
  parserConfidence: number | null
  parserMode: string | null
  processingStatus: string
}): StoredPurchaseMessageRow {
  return {
    id: row.id,
    householdId: row.householdId,
    senderMemberId: row.senderMemberId,
    payerMemberId: row.payerMemberId,
    senderTelegramUserId: row.senderTelegramUserId,
    parsedAmountMinor: row.parsedAmountMinor,
    parsedCurrency:
      row.parsedCurrency === 'USD' || row.parsedCurrency === 'GEL' ? row.parsedCurrency : null,
    parsedItemDescription: row.parsedItemDescription,
    parserConfidence: row.parserConfidence,
    parserMode: row.parserMode === 'llm' ? 'llm' : null,
    processingStatus:
      row.processingStatus === 'pending_confirmation' ||
      row.processingStatus === 'clarification_needed' ||
      row.processingStatus === 'ignored_not_purchase' ||
      row.processingStatus === 'parse_failed' ||
      row.processingStatus === 'confirmed' ||
      row.processingStatus === 'cancelled' ||
      row.processingStatus === 'parsed' ||
      row.processingStatus === 'needs_review'
        ? row.processingStatus
        : 'parse_failed'
  }
}

function toProposalFields(row: StoredPurchaseMessageRow) {
  return {
    parsedAmountMinor: row.parsedAmountMinor,
    parsedCurrency: row.parsedCurrency,
    parsedItemDescription: row.parsedItemDescription,
    payerMemberId: row.payerMemberId,
    payerDisplayName: null,
    amountSource: null,
    calculationExplanation: null,
    parserConfidence: row.parserConfidence,
    parserMode: row.parserMode
  }
}

function toProposalParticipants(rows: readonly StoredPurchaseParticipantRow[]) {
  return rows.map((row) => ({
    id: row.id,
    memberId: row.memberId,
    displayName: row.displayName,
    included: row.included,
    memberStatus: row.memberStatus
  }))
}

export type AutoConfirmedPurchase = Extract<
  PurchaseProposalActionResult,
  { status: 'confirmed' | 'already_confirmed' | 'cancelled' | 'already_cancelled' }
>

export interface PurchaseAutoConfirmRepository {
  /**
   * Confirms proposals that nobody answered, posted between `notOlderThan` and
   * `olderThan`. Only proposals the bot posted a chat message for qualify, so rows from
   * before that message was recorded are never confirmed on someone's behalf.
   */
  autoConfirmStale(input: {
    olderThan: Instant
    notOlderThan: Instant
  }): Promise<readonly AutoConfirmedPurchase[]>
}

export function createPurchaseMessageRepository(databaseUrl: string): {
  repository: PurchaseMessageIngestionRepository
  autoConfirm: PurchaseAutoConfirmRepository
  close: () => Promise<void>
} {
  const { db, close: closeDbClient } = createDbClient(databaseUrl)

  async function getClarificationContext(
    record: PurchaseTopicRecord
  ): Promise<readonly string[] | undefined> {
    const rows = await db
      .select({
        rawText: schema.purchaseMessages.rawText,
        messageSentAt: schema.purchaseMessages.messageSentAt,
        ingestedAt: schema.purchaseMessages.ingestedAt
      })
      .from(schema.purchaseMessages)
      .where(
        and(
          eq(schema.purchaseMessages.householdId, record.householdId),
          eq(schema.purchaseMessages.senderTelegramUserId, record.senderTelegramUserId),
          eq(schema.purchaseMessages.telegramThreadId, record.threadId),
          eq(schema.purchaseMessages.processingStatus, 'clarification_needed')
        )
      )
      .orderBy(
        desc(schema.purchaseMessages.messageSentAt),
        desc(schema.purchaseMessages.ingestedAt)
      )
      .limit(MAX_CLARIFICATION_CONTEXT_MESSAGES)

    const currentMessageTimestamp = instantToDate(record.messageSentAt).getTime()
    const recentMessages = rows
      .filter((row) => {
        const referenceTimestamp = (row.messageSentAt ?? row.ingestedAt)?.getTime()
        return (
          referenceTimestamp !== undefined &&
          currentMessageTimestamp - referenceTimestamp >= 0 &&
          currentMessageTimestamp - referenceTimestamp <= CLARIFICATION_CONTEXT_MAX_AGE_MS
        )
      })
      .reverse()
      .map((row) => row.rawText.trim())
      .filter((value) => value.length > 0)

    return recentMessages.length > 0 ? recentMessages : undefined
  }

  async function getStoredMessage(
    purchaseMessageId: string
  ): Promise<StoredPurchaseMessageRow | null> {
    const rows = await db
      .select({
        id: schema.purchaseMessages.id,
        householdId: schema.purchaseMessages.householdId,
        senderMemberId: schema.purchaseMessages.senderMemberId,
        payerMemberId: schema.purchaseMessages.payerMemberId,
        senderTelegramUserId: schema.purchaseMessages.senderTelegramUserId,
        parsedAmountMinor: schema.purchaseMessages.parsedAmountMinor,
        parsedCurrency: schema.purchaseMessages.parsedCurrency,
        parsedItemDescription: schema.purchaseMessages.parsedItemDescription,
        parserConfidence: schema.purchaseMessages.parserConfidence,
        parserMode: schema.purchaseMessages.parserMode,
        processingStatus: schema.purchaseMessages.processingStatus
      })
      .from(schema.purchaseMessages)
      .where(eq(schema.purchaseMessages.id, purchaseMessageId))
      .limit(1)

    const row = rows[0]
    return row ? toStoredPurchaseRow(row) : null
  }

  async function getStoredParticipants(
    purchaseMessageId: string
  ): Promise<readonly StoredPurchaseParticipantRow[]> {
    const rows = await db
      .select({
        id: schema.purchaseMessageParticipants.id,
        purchaseMessageId: schema.purchaseMessageParticipants.purchaseMessageId,
        memberId: schema.purchaseMessageParticipants.memberId,
        displayName: schema.members.displayName,
        telegramUserId: schema.members.telegramUserId,
        memberStatus: schema.members.lifecycleStatus,
        included: schema.purchaseMessageParticipants.included
      })
      .from(schema.purchaseMessageParticipants)
      .innerJoin(schema.members, eq(schema.purchaseMessageParticipants.memberId, schema.members.id))
      .where(eq(schema.purchaseMessageParticipants.purchaseMessageId, purchaseMessageId))

    return rows.map((row) => ({
      id: row.id,
      purchaseMessageId: row.purchaseMessageId,
      memberId: row.memberId,
      displayName: row.displayName,
      telegramUserId: row.telegramUserId,
      memberStatus: normalizeLifecycleStatus(row.memberStatus),
      included: row.included === 1
    }))
  }

  async function loadHouseholdMembers(householdId: string) {
    return (
      await db
        .select({
          memberId: schema.members.id,
          displayName: schema.members.displayName,
          telegramUserId: schema.members.telegramUserId,
          status: schema.members.lifecycleStatus
        })
        .from(schema.members)
        .where(eq(schema.members.householdId, householdId))
    ).map((member) => ({
      memberId: member.memberId,
      displayName: member.displayName,
      telegramUserId: member.telegramUserId,
      status: normalizeLifecycleStatus(member.status)
    }))
  }

  function findMemberDisplayName(
    members: readonly { memberId: string; displayName: string }[],
    memberId: string | null
  ): string | null {
    if (!memberId) {
      return null
    }

    return members.find((member) => member.memberId === memberId)?.displayName ?? null
  }

  function payerCandidatesFromIds(
    members: readonly {
      memberId: string
      displayName: string
      status: 'active' | 'away' | 'left'
    }[],
    candidateIds: readonly string[] | null
  ) {
    if (!candidateIds || candidateIds.length === 0) {
      return []
    }

    const wanted = new Set(candidateIds)
    return members
      .filter((member) => member.status !== 'left')
      .filter((member) => wanted.has(member.memberId))
      .map((member) => ({
        memberId: member.memberId,
        displayName: member.displayName
      }))
  }

  async function defaultProposalParticipants(input: {
    householdId: string
    senderTelegramUserId: string
    senderMemberId: string | null
    payerMemberId: string | null
    messageSentAt: Instant
    explicitParticipantMemberIds: readonly string[] | null
  }): Promise<readonly { memberId: string; included: boolean }[]> {
    const members = await db
      .select({
        id: schema.members.id,
        telegramUserId: schema.members.telegramUserId,
        lifecycleStatus: schema.members.lifecycleStatus
      })
      .from(schema.members)
      .where(eq(schema.members.householdId, input.householdId))

    return resolveProposalParticipantSelection({
      members: members.map((member) => ({
        memberId: member.id,
        telegramUserId: member.telegramUserId,
        lifecycleStatus: normalizeLifecycleStatus(member.lifecycleStatus)
      })),
      senderTelegramUserId: input.senderTelegramUserId,
      senderMemberId: input.senderMemberId,
      payerMemberId: input.payerMemberId,
      explicitParticipantMemberIds: input.explicitParticipantMemberIds
    })
  }

  /**
   * An item saved earlier whose card never reached the chat: nobody can answer it, and
   * auto-confirmation skips it, so it has to be offered again.
   */
  async function proposalWithoutCard(
    record: PurchaseTopicRecord,
    householdMembers: Awaited<ReturnType<typeof loadHouseholdMembers>>
  ): Promise<PurchaseMessageIngestionResult | null> {
    const [row] = await db
      .select({ id: schema.purchaseMessages.id })
      .from(schema.purchaseMessages)
      .leftJoin(
        schema.purchaseTopicMessages,
        eq(schema.purchaseTopicMessages.purchaseMessageId, schema.purchaseMessages.id)
      )
      .where(
        and(
          eq(schema.purchaseMessages.householdId, record.householdId),
          eq(schema.purchaseMessages.telegramChatId, record.chatId),
          eq(schema.purchaseMessages.telegramMessageId, record.messageId),
          eq(schema.purchaseMessages.messageItem, record.messageItem ?? 0),
          eq(schema.purchaseMessages.processingStatus, 'pending_confirmation'),
          isNull(schema.purchaseTopicMessages.purchaseMessageId)
        )
      )
      .limit(1)
    const stored = row && (await getStoredMessage(row.id))
    if (!stored) return null
    return {
      status: 'pending_confirmation',
      purchaseMessageId: stored.id,
      ...toProposalFields(stored),
      parsedAmountMinor: stored.parsedAmountMinor!,
      parsedCurrency: stored.parsedCurrency!,
      parsedItemDescription: stored.parsedItemDescription!,
      payerDisplayName: findMemberDisplayName(householdMembers, stored.payerMemberId),
      parserConfidence: stored.parserConfidence ?? MIN_PROPOSAL_CONFIDENCE,
      parserMode: stored.parserMode ?? 'llm',
      participants: toProposalParticipants(await getStoredParticipants(stored.id))
    }
  }

  async function applyProposalStatus(
    existing: NonNullable<Awaited<ReturnType<typeof getStoredMessage>>>,
    purchaseMessageId: string,
    targetStatus: 'confirmed' | 'cancelled'
  ): Promise<PurchaseProposalActionResult> {
    // Already settled either way: say how, so the tap can show what is there now.
    if (existing.processingStatus === 'confirmed' || existing.processingStatus === 'cancelled') {
      return {
        status:
          existing.processingStatus === 'confirmed' ? 'already_confirmed' : 'already_cancelled',
        purchaseMessageId: existing.id,
        householdId: existing.householdId,
        participants: toProposalParticipants(await getStoredParticipants(existing.id)),
        ...toProposalFields(existing)
      }
    }

    const canMutateFromStatus =
      existing.processingStatus === 'pending_confirmation' ||
      (targetStatus === 'cancelled' && existing.processingStatus === 'clarification_needed')

    if (!canMutateFromStatus) {
      return {
        status: 'not_pending',
        householdId: existing.householdId
      }
    }

    if (targetStatus === 'confirmed') {
      const [participants, householdMembers] = await Promise.all([
        getStoredParticipants(existing.id),
        loadHouseholdMembers(existing.householdId)
      ])

      if (
        !canConfirmActivePurchaseProposal({
          payerMemberId: existing.payerMemberId,
          participants,
          members: householdMembers
        })
      ) {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }
    }

    const rows = await db.transaction(async (tx) => {
      // The bill still open now, not when the message came in: a purchase confirmed
      // after its month's bill closed waits for the next one. That bill's close day has
      // not passed, so its review cannot be released yet; its review row is locked
      // anyway (purchase first, HOUSEBOT-101), so a release racing the close moment
      // sees this purchase or waits for it.
      let billingPeriod: string | null = null
      if (targetStatus === 'confirmed') {
        await tx
          .select({ id: schema.purchaseMessages.id })
          .from(schema.purchaseMessages)
          .where(eq(schema.purchaseMessages.id, purchaseMessageId))
          .for('no key update')
        billingPeriod = await billingPeriodForPurchaseConfirmedAt(
          tx,
          existing.householdId,
          nowInstant()
        )
        await shareLockPurchaseReviewBills(tx, existing.householdId, [billingPeriod])
      }
      return tx
        .update(schema.purchaseMessages)
        .set({
          processingStatus: targetStatus,
          ...(targetStatus === 'confirmed' ? { needsReview: 0, billingPeriod } : {})
        })
        .where(
          and(
            eq(schema.purchaseMessages.id, purchaseMessageId),
            targetStatus === 'cancelled'
              ? inArray(schema.purchaseMessages.processingStatus, [
                  'pending_confirmation',
                  'clarification_needed'
                ])
              : eq(schema.purchaseMessages.processingStatus, 'pending_confirmation')
          )
        )
        .returning({
          id: schema.purchaseMessages.id,
          householdId: schema.purchaseMessages.householdId,
          senderMemberId: schema.purchaseMessages.senderMemberId,
          payerMemberId: schema.purchaseMessages.payerMemberId,
          senderTelegramUserId: schema.purchaseMessages.senderTelegramUserId,
          parsedAmountMinor: schema.purchaseMessages.parsedAmountMinor,
          parsedCurrency: schema.purchaseMessages.parsedCurrency,
          parsedItemDescription: schema.purchaseMessages.parsedItemDescription,
          parserConfidence: schema.purchaseMessages.parserConfidence,
          parserMode: schema.purchaseMessages.parserMode,
          processingStatus: schema.purchaseMessages.processingStatus
        })
    })

    const updated = rows[0]
    if (!updated) {
      const reloaded = await getStoredMessage(purchaseMessageId)
      if (!reloaded) {
        return {
          status: 'not_found'
        }
      }

      if (reloaded.processingStatus === 'confirmed' || reloaded.processingStatus === 'cancelled') {
        return {
          status:
            reloaded.processingStatus === 'confirmed' ? 'already_confirmed' : 'already_cancelled',
          purchaseMessageId: reloaded.id,
          householdId: reloaded.householdId,
          participants: toProposalParticipants(await getStoredParticipants(reloaded.id)),
          ...toProposalFields(reloaded)
        }
      }

      return {
        status: 'not_pending',
        householdId: reloaded.householdId
      }
    }

    const stored = toStoredPurchaseRow(updated)
    return {
      status: targetStatus,
      purchaseMessageId: stored.id,
      householdId: stored.householdId,
      participants: toProposalParticipants(await getStoredParticipants(stored.id)),
      ...toProposalFields(stored)
    }
  }

  async function mutateProposalStatus(
    purchaseMessageId: string,
    actorTelegramUserId: string,
    targetStatus: 'confirmed' | 'cancelled'
  ): Promise<PurchaseProposalActionResult> {
    const existing = await getStoredMessage(purchaseMessageId)
    if (!existing) {
      return {
        status: 'not_found'
      }
    }

    const actorRows = await db
      .select({
        memberId: schema.members.id,
        isAdmin: schema.members.isAdmin,
        lifecycleStatus: schema.members.lifecycleStatus
      })
      .from(schema.members)
      .where(
        and(
          eq(schema.members.householdId, existing.householdId),
          eq(schema.members.telegramUserId, actorTelegramUserId)
        )
      )
      .limit(1)

    const actor = actorRows[0]
    const actorIsActiveAdmin =
      actor?.isAdmin === 1 && normalizeLifecycleStatus(actor.lifecycleStatus) === 'active'
    const actorIsAllowed =
      existing.senderTelegramUserId === actorTelegramUserId ||
      actorIsActiveAdmin ||
      (actor?.memberId !== undefined && actor.memberId === existing.payerMemberId)

    if (!actorIsAllowed) {
      return {
        status: 'forbidden',
        householdId: existing.householdId
      }
    }

    return applyProposalStatus(existing, purchaseMessageId, targetStatus)
  }

  const repository: PurchaseMessageIngestionRepository = {
    async hasClarificationContext(record) {
      const clarificationContext = await getClarificationContext(record)
      return Boolean(clarificationContext && clarificationContext.length > 0)
    },

    async clearClarificationContext(record) {
      await db
        .update(schema.purchaseMessages)
        .set({
          processingStatus: 'ignored_not_purchase',
          needsReview: 0
        })
        .where(
          and(
            eq(schema.purchaseMessages.householdId, record.householdId),
            eq(schema.purchaseMessages.senderTelegramUserId, record.senderTelegramUserId),
            eq(schema.purchaseMessages.telegramThreadId, record.threadId),
            eq(schema.purchaseMessages.processingStatus, 'clarification_needed')
          )
        )
    },

    async saveWithInterpretation(record, interpretation) {
      const matchedMember = await db
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(
          and(
            eq(schema.members.householdId, record.householdId),
            eq(schema.members.telegramUserId, record.senderTelegramUserId)
          )
        )
        .limit(1)

      const senderMemberId = matchedMember[0]?.id ?? null
      const householdMembers = (await loadHouseholdMembers(record.householdId)).filter(
        (member) => member.status !== 'left'
      )
      const decision = finalizePayerDecision({
        decision: normalizeInterpretation(interpretation, null),
        rawText: record.rawText,
        householdMembers,
        senderMemberId
      })

      const participants =
        decision.status === 'pending_confirmation'
          ? await defaultProposalParticipants({
              householdId: record.householdId,
              senderTelegramUserId: record.senderTelegramUserId,
              senderMemberId,
              payerMemberId: decision.payerMemberId,
              messageSentAt: record.messageSentAt,
              explicitParticipantMemberIds: explicitPurchaseParticipantMemberIds({
                rawText: record.rawText,
                participantMemberIds: decision.participantMemberIds
              })
            })
          : []

      const insertedRow = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(schema.purchaseMessages)
          .values({
            householdId: record.householdId,
            senderMemberId,
            payerMemberId: decision.payerMemberId,
            senderTelegramUserId: record.senderTelegramUserId,
            senderDisplayName: record.senderDisplayName,
            rawText: record.rawText,
            telegramChatId: record.chatId,
            telegramMessageId: record.messageId,
            messageItem: record.messageItem ?? 0,
            telegramThreadId: record.threadId,
            telegramUpdateId: String(record.updateId),
            messageSentAt: instantToDate(record.messageSentAt),
            parsedAmountMinor: decision.parsedAmountMinor,
            parsedCurrency: decision.parsedCurrency,
            parsedItemDescription: decision.parsedItemDescription,
            parserMode: decision.parserMode,
            parserConfidence: decision.parserConfidence,
            needsReview: needsReviewAsInt(decision.needsReview),
            parserError: decision.parserError,
            processingStatus: decision.status
          })
          .onConflictDoNothing({
            target: [
              schema.purchaseMessages.householdId,
              schema.purchaseMessages.telegramChatId,
              schema.purchaseMessages.telegramMessageId,
              schema.purchaseMessages.messageItem
            ]
          })
          .returning({ id: schema.purchaseMessages.id })
        if (row && participants.length > 0) {
          await tx.insert(schema.purchaseMessageParticipants).values(
            participants.map((participant) => ({
              purchaseMessageId: row.id,
              memberId: participant.memberId,
              included: participantIncludedAsInt(participant.included)
            }))
          )
        }
        return row
      })

      if (!insertedRow) {
        return (await proposalWithoutCard(record, householdMembers)) ?? { status: 'duplicate' }
      }

      switch (decision.status) {
        case 'ignored_not_purchase':
          return {
            status: 'ignored_not_purchase',
            purchaseMessageId: insertedRow.id
          }
        case 'clarification_needed':
          return {
            status: 'clarification_needed',
            purchaseMessageId: insertedRow.id,
            clarificationQuestion: decision.clarificationQuestion,
            parsedAmountMinor: decision.parsedAmountMinor,
            parsedCurrency: decision.parsedCurrency,
            parsedItemDescription: decision.parsedItemDescription,
            payerMemberId: decision.payerMemberId,
            payerDisplayName: findMemberDisplayName(householdMembers, decision.payerMemberId),
            amountSource: decision.amountSource,
            calculationExplanation: decision.calculationExplanation,
            parserConfidence: decision.parserConfidence,
            parserMode: decision.parserMode,
            ...(decision.payerCandidateMemberIds
              ? {
                  payerCandidates: payerCandidatesFromIds(
                    householdMembers,
                    decision.payerCandidateMemberIds
                  )
                }
              : {})
          }
        case 'pending_confirmation':
          return {
            status: 'pending_confirmation',
            purchaseMessageId: insertedRow.id,
            parsedAmountMinor: decision.parsedAmountMinor!,
            parsedCurrency: decision.parsedCurrency!,
            parsedItemDescription: decision.parsedItemDescription!,
            payerMemberId: decision.payerMemberId,
            payerDisplayName: findMemberDisplayName(householdMembers, decision.payerMemberId),
            amountSource: decision.amountSource,
            calculationExplanation: decision.calculationExplanation,
            parserConfidence: decision.parserConfidence ?? MIN_PROPOSAL_CONFIDENCE,
            parserMode: decision.parserMode ?? 'llm',
            participants: toProposalParticipants(await getStoredParticipants(insertedRow.id))
          }
        case 'parse_failed':
          return {
            status: 'parse_failed',
            purchaseMessageId: insertedRow.id
          }
      }
    },

    async recordProposalMessage(purchaseMessageId, message) {
      await db
        .insert(schema.purchaseTopicMessages)
        .values({
          purchaseMessageId,
          householdId: message.householdId,
          telegramChatId: message.telegramChatId,
          telegramThreadId: message.telegramThreadId,
          telegramMessageId: message.telegramMessageId,
          status: 'sent'
        })
        .onConflictDoNothing({ target: schema.purchaseTopicMessages.purchaseMessageId })
    },

    async confirm(purchaseMessageId, actorTelegramUserId) {
      return mutateProposalStatus(purchaseMessageId, actorTelegramUserId, 'confirmed')
    },

    async proposalStatus(purchaseMessageId) {
      return (await getStoredMessage(purchaseMessageId))?.processingStatus ?? null
    },

    async confirmAsChipIn(purchaseMessageId, actorTelegramUserId, options) {
      const found = await getStoredMessage(purchaseMessageId)
      if (!found) return { status: 'not_found' }
      // Asked before the transaction: it may need a connection of its own.
      const openPeriod = await options.openPeriod(found.householdId)

      const outcome = await db.transaction(async (tx) => {
        // The proposal first, so a toggle, a plain confirm or the sweeper waits for this
        // to finish and then sees the purchase saved. Locks go purchase, then bill, the
        // same order as leaving a saved purchase's split.
        const [existing] = await tx
          .select({
            status: schema.purchaseMessages.processingStatus,
            householdId: schema.purchaseMessages.householdId,
            payerMemberId: schema.purchaseMessages.payerMemberId,
            parsedAmountMinor: schema.purchaseMessages.parsedAmountMinor
          })
          .from(schema.purchaseMessages)
          .where(eq(schema.purchaseMessages.id, purchaseMessageId))
          .for('update')
          .limit(1)
        if (!existing) return { status: 'not_found' as const }

        const members = await tx
          .select({
            memberId: schema.members.id,
            telegramUserId: schema.members.telegramUserId,
            status: schema.members.lifecycleStatus
          })
          .from(schema.members)
          .where(eq(schema.members.householdId, existing.householdId))
        // Someone from elsewhere learns nothing about this purchase, not even its state.
        if (!members.some((member) => member.telegramUserId === actorTelegramUserId))
          return { status: 'payer_only' as const }
        if (existing.status === 'confirmed') return { status: 'already_confirmed' as const }
        if (existing.status === 'cancelled') return { status: 'already_cancelled' as const }
        if (existing.status !== 'pending_confirmation') return { status: 'not_pending' as const }

        const active = members.filter(
          (member) => normalizeLifecycleStatus(member.status) === 'active'
        )
        const payer = active.find((member) => member.memberId === existing.payerMemberId)
        if (!payer || payer.telegramUserId !== actorTelegramUserId)
          return { status: 'payer_only' as const }
        if (existing.parsedAmountMinor === null || existing.parsedAmountMinor <= 0n)
          return { status: 'not_pending' as const }

        const billingPeriod = await billingPeriodForPurchaseConfirmedAt(
          tx,
          existing.householdId,
          nowInstant()
        )
        if (!openPeriod || billingPeriod === null || billingPeriod.localeCompare(openPeriod) < 0)
          return { status: 'closed' as const }
        // Its review row next, before the months (HOUSEBOT-101 lock order).
        await shareLockPurchaseReviewBills(tx, existing.householdId, [billingPeriod])
        // The open bill and the one the purchase goes into, shared and oldest first: closing
        // either waits until this is saved. The open bill was looked up before the
        // transaction, so it is checked again here. A later bill may not exist yet.
        const bills = await tx
          .select({
            period: schema.billingCycles.period,
            closedAt: schema.billingCycles.closedAt
          })
          .from(schema.billingCycles)
          .where(
            and(
              eq(schema.billingCycles.householdId, existing.householdId),
              inArray(schema.billingCycles.period, [openPeriod, billingPeriod])
            )
          )
          .orderBy(asc(schema.billingCycles.period))
          .for('share')
        const stillOpen = bills.find((row) => row.period === openPeriod)
        const bill = bills.find((row) => row.period === billingPeriod)
        if (!stillOpen || stillOpen.closedAt || bill?.closedAt) return { status: 'closed' as const }

        await tx
          .update(schema.purchaseMessages)
          .set({
            processingStatus: 'confirmed',
            needsReview: 0,
            billingPeriod,
            participantSplitMode: 'custom_amounts'
          })
          .where(eq(schema.purchaseMessages.id, purchaseMessageId))
        // Until someone chips in, the payer covers it all: the same split a chip-in
        // with no answers works out to, so the first answer only adds to it.
        await tx
          .delete(schema.purchaseMessageParticipants)
          .where(eq(schema.purchaseMessageParticipants.purchaseMessageId, purchaseMessageId))
        await tx.insert(schema.purchaseMessageParticipants).values([
          {
            purchaseMessageId,
            memberId: payer.memberId,
            included: 1,
            shareAmountMinor: existing.parsedAmountMinor
          },
          ...active
            .filter((member) => member.memberId !== payer.memberId)
            .map((member) => ({
              purchaseMessageId,
              memberId: member.memberId,
              included: 0,
              shareAmountMinor: null
            }))
        ])
        await tx
          .insert(schema.purchaseChipIns)
          .values({
            purchaseMessageId,
            householdId: existing.householdId,
            ...chipInAskColumns(options.ask)
          })
          .onConflictDoNothing()
        return { status: 'confirmed' as const }
      })

      if (outcome.status === 'payer_only' || outcome.status === 'closed')
        return { status: outcome.status, householdId: found.householdId }
      if (outcome.status === 'not_pending')
        return { status: 'not_pending', householdId: found.householdId }
      const stored = await getStoredMessage(purchaseMessageId)
      if (outcome.status === 'not_found' || !stored) return { status: 'not_found' }
      return {
        status: outcome.status,
        purchaseMessageId: stored.id,
        householdId: stored.householdId,
        participants: toProposalParticipants(await getStoredParticipants(stored.id)),
        ...toProposalFields(stored)
      }
    },

    async cancel(purchaseMessageId, actorTelegramUserId) {
      return mutateProposalStatus(purchaseMessageId, actorTelegramUserId, 'cancelled')
    },

    async toggleParticipant(participantId, actorTelegramUserId) {
      const rows = await db
        .select({
          participantId: schema.purchaseMessageParticipants.id,
          purchaseMessageId: schema.purchaseMessageParticipants.purchaseMessageId,
          memberId: schema.purchaseMessageParticipants.memberId,
          included: schema.purchaseMessageParticipants.included,
          householdId: schema.purchaseMessages.householdId,
          payerMemberId: schema.purchaseMessages.payerMemberId,
          senderTelegramUserId: schema.purchaseMessages.senderTelegramUserId,
          parsedAmountMinor: schema.purchaseMessages.parsedAmountMinor,
          parsedCurrency: schema.purchaseMessages.parsedCurrency,
          parsedItemDescription: schema.purchaseMessages.parsedItemDescription,
          parserConfidence: schema.purchaseMessages.parserConfidence,
          parserMode: schema.purchaseMessages.parserMode,
          processingStatus: schema.purchaseMessages.processingStatus
        })
        .from(schema.purchaseMessageParticipants)
        .innerJoin(
          schema.purchaseMessages,
          eq(schema.purchaseMessageParticipants.purchaseMessageId, schema.purchaseMessages.id)
        )
        .where(eq(schema.purchaseMessageParticipants.id, participantId))
        .limit(1)

      const existing = rows[0]
      if (!existing) {
        return {
          status: 'not_found'
        }
      }

      if (existing.processingStatus !== 'pending_confirmation') {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }

      const actorRows = await db
        .select({
          memberId: schema.members.id,
          isAdmin: schema.members.isAdmin,
          lifecycleStatus: schema.members.lifecycleStatus
        })
        .from(schema.members)
        .where(
          and(
            eq(schema.members.householdId, existing.householdId),
            eq(schema.members.telegramUserId, actorTelegramUserId)
          )
        )
        .limit(1)

      const actor = actorRows[0]
      const actorIsActiveAdmin =
        actor?.isAdmin === 1 && normalizeLifecycleStatus(actor.lifecycleStatus) === 'active'
      if (existing.senderTelegramUserId !== actorTelegramUserId && !actorIsActiveAdmin) {
        return {
          status: 'forbidden',
          householdId: existing.householdId
        }
      }

      // Locked and checked again inside, so a toggle never lands on a purchase that a
      // confirm, a chip-in or the sweeper saved in the meantime.
      const outcome = await db.transaction(async (tx) => {
        const [purchase] = await tx
          .select({ status: schema.purchaseMessages.processingStatus })
          .from(schema.purchaseMessages)
          .where(eq(schema.purchaseMessages.id, existing.purchaseMessageId))
          .for('update')
          .limit(1)
        if (purchase?.status !== 'pending_confirmation') return 'not_pending' as const

        const current = await tx
          .select({
            id: schema.purchaseMessageParticipants.id,
            included: schema.purchaseMessageParticipants.included,
            memberStatus: schema.members.lifecycleStatus
          })
          .from(schema.purchaseMessageParticipants)
          .innerJoin(
            schema.members,
            eq(schema.purchaseMessageParticipants.memberId, schema.members.id)
          )
          .where(
            eq(schema.purchaseMessageParticipants.purchaseMessageId, existing.purchaseMessageId)
          )
        const target = current.find((participant) => participant.id === participantId)
        if (!target) return 'not_found' as const
        if (target.included !== 1 && normalizeLifecycleStatus(target.memberStatus) !== 'active')
          return 'not_editable' as const
        if (
          target.included === 1 &&
          current.filter((participant) => participant.included === 1).length <= 1
        )
          return 'at_least_one_required' as const

        await tx
          .update(schema.purchaseMessageParticipants)
          .set({ included: target.included === 1 ? 0 : 1, updatedAt: new Date() })
          .where(eq(schema.purchaseMessageParticipants.id, participantId))
        return 'updated' as const
      })

      if (outcome === 'not_found') return { status: 'not_found' }
      if (outcome !== 'updated') return { status: outcome, householdId: existing.householdId }

      const householdMembers = await loadHouseholdMembers(existing.householdId)

      return {
        status: 'updated',
        purchaseMessageId: existing.purchaseMessageId,
        householdId: existing.householdId,
        parsedAmountMinor: existing.parsedAmountMinor,
        parsedCurrency:
          existing.parsedCurrency === 'GEL' || existing.parsedCurrency === 'USD'
            ? existing.parsedCurrency
            : null,
        parsedItemDescription: existing.parsedItemDescription,
        payerMemberId: existing.payerMemberId,
        payerDisplayName: findMemberDisplayName(householdMembers, existing.payerMemberId),
        parserConfidence: existing.parserConfidence,
        parserMode: existing.parserMode === 'llm' ? 'llm' : null,
        participants: toProposalParticipants(
          await getStoredParticipants(existing.purchaseMessageId)
        )
      }
    },

    async selectPayer(purchaseMessageId, memberId, actorTelegramUserId, proposalMessage) {
      const existing = await getStoredMessage(purchaseMessageId)
      if (!existing) {
        return {
          status: 'not_found'
        }
      }

      if (existing.senderTelegramUserId !== actorTelegramUserId) {
        return {
          status: 'forbidden',
          householdId: existing.householdId
        }
      }

      if (existing.processingStatus !== 'clarification_needed') {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }

      if (
        existing.parsedAmountMinor === null ||
        existing.parsedCurrency === null ||
        existing.parsedItemDescription === null
      ) {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }

      const householdMembers = await loadHouseholdMembers(existing.householdId)
      const payer = householdMembers.find(
        (candidate) => candidate.memberId === memberId && candidate.status === 'active'
      )

      if (!payer) {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }

      const participants = await defaultProposalParticipants({
        householdId: existing.householdId,
        senderTelegramUserId: existing.senderTelegramUserId,
        senderMemberId: existing.senderMemberId,
        payerMemberId: payer.memberId,
        messageSentAt: nowInstant(),
        explicitParticipantMemberIds: null
      })

      // Two payer taps at once: only the one that moves the purchase on rebuilds its
      // participants, so a proposal confirmed in between keeps its own.
      const selected = await db.transaction(async (tx) => {
        const updated = await tx
          .update(schema.purchaseMessages)
          .set({
            payerMemberId: payer.memberId,
            processingStatus: 'pending_confirmation',
            needsReview: 1
          })
          .where(
            and(
              eq(schema.purchaseMessages.id, purchaseMessageId),
              eq(schema.purchaseMessages.senderTelegramUserId, actorTelegramUserId),
              eq(schema.purchaseMessages.processingStatus, 'clarification_needed')
            )
          )
          .returning({ id: schema.purchaseMessages.id })
        if (updated.length === 0) return false

        await tx
          .delete(schema.purchaseMessageParticipants)
          .where(eq(schema.purchaseMessageParticipants.purchaseMessageId, purchaseMessageId))
        if (participants.length > 0) {
          await tx.insert(schema.purchaseMessageParticipants).values(
            participants.map((participant) => ({
              purchaseMessageId,
              memberId: participant.memberId,
              included: participantIncludedAsInt(participant.included)
            }))
          )
        }
        // Saved with the pick: a proposal is only confirmed by itself once its message
        // is known, and a redraw that fails after this is fixed by that confirmation.
        if (proposalMessage)
          await tx
            .insert(schema.purchaseTopicMessages)
            .values({
              purchaseMessageId,
              householdId: existing.householdId,
              ...proposalMessage,
              status: 'sent'
            })
            .onConflictDoNothing()
        return true
      })
      if (!selected) {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }

      return {
        status: 'selected',
        purchaseMessageId,
        householdId: existing.householdId,
        parsedAmountMinor: existing.parsedAmountMinor,
        parsedCurrency: existing.parsedCurrency,
        parsedItemDescription: existing.parsedItemDescription,
        payerMemberId: payer.memberId,
        payerDisplayName: payer.displayName,
        parserConfidence: existing.parserConfidence,
        parserMode: existing.parserMode,
        participants: toProposalParticipants(await getStoredParticipants(purchaseMessageId))
      }
    },

    async requestAmountCorrection(purchaseMessageId, actorTelegramUserId) {
      const existing = await getStoredMessage(purchaseMessageId)
      if (!existing) {
        return {
          status: 'not_found'
        }
      }

      if (existing.senderTelegramUserId !== actorTelegramUserId) {
        return {
          status: 'forbidden',
          householdId: existing.householdId
        }
      }

      if (existing.processingStatus === 'clarification_needed') {
        return {
          status: 'already_requested',
          purchaseMessageId: existing.id,
          householdId: existing.householdId
        }
      }

      if (existing.processingStatus !== 'pending_confirmation') {
        return {
          status: 'not_pending',
          householdId: existing.householdId
        }
      }

      const rows = await db
        .update(schema.purchaseMessages)
        .set({
          processingStatus: 'clarification_needed',
          needsReview: 1
        })
        .where(
          and(
            eq(schema.purchaseMessages.id, purchaseMessageId),
            eq(schema.purchaseMessages.senderTelegramUserId, actorTelegramUserId),
            eq(schema.purchaseMessages.processingStatus, 'pending_confirmation')
          )
        )
        .returning({
          id: schema.purchaseMessages.id,
          householdId: schema.purchaseMessages.householdId
        })

      const updated = rows[0]
      if (!updated) {
        const reloaded = await getStoredMessage(purchaseMessageId)
        if (!reloaded) {
          return {
            status: 'not_found'
          }
        }

        if (reloaded.processingStatus === 'clarification_needed') {
          return {
            status: 'already_requested',
            purchaseMessageId: reloaded.id,
            householdId: reloaded.householdId
          }
        }

        return {
          status: 'not_pending',
          householdId: reloaded.householdId
        }
      }

      return {
        status: 'requested',
        purchaseMessageId: updated.id,
        householdId: updated.householdId
      }
    }
  }

  const autoConfirm: PurchaseAutoConfirmRepository = {
    async autoConfirmStale({ olderThan, notOlderThan }) {
      const candidates = await db
        .select({ id: schema.purchaseMessages.id })
        .from(schema.purchaseMessages)
        .innerJoin(
          schema.purchaseTopicMessages,
          eq(schema.purchaseTopicMessages.purchaseMessageId, schema.purchaseMessages.id)
        )
        .where(
          and(
            eq(schema.purchaseMessages.processingStatus, 'pending_confirmation'),
            // Aged from when the proposal was posted: one that first asked who paid
            // becomes a proposal only once someone picks the payer.
            lt(schema.purchaseTopicMessages.createdAt, instantToDate(olderThan)),
            gt(schema.purchaseTopicMessages.createdAt, instantToDate(notOlderThan))
          )
        )
        .orderBy(schema.purchaseTopicMessages.createdAt)

      const confirmed: AutoConfirmedPurchase[] = []
      for (const { id } of candidates) {
        const existing = await getStoredMessage(id)
        if (!existing) {
          continue
        }
        const result = await applyProposalStatus(existing, id, 'confirmed')
        if (result.status === 'confirmed') {
          const payerRows = result.payerMemberId
            ? await db
                .select({ displayName: schema.members.displayName })
                .from(schema.members)
                .where(eq(schema.members.id, result.payerMemberId))
                .limit(1)
            : []
          confirmed.push({ ...result, payerDisplayName: payerRows[0]?.displayName ?? null })
        }
      }

      return confirmed
    }
  }

  return {
    repository,
    autoConfirm,
    close: async () => {
      await closeDbClient()
    }
  }
}

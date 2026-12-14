import type { HouseholdAuditNotificationService } from '@household/application'
import type { Logger } from '@household/observability'
import type { HouseholdAuditNotificationCategory } from '@household/ports'

import type { MiniAppSessionResult } from './miniapp-auth'
import type { PurchaseTopicNoticeService } from './purchase-topic-notices'

/** What a mini app write leaves behind for the chat: an audit line and a redrawn card. */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const moneyMetadata = (amount: { amountMinor: bigint; currency: string }) => ({
  amountMinor: amount.amountMinor.toString(),
  currency: amount.currency
})

export async function recordMiniAppAuditEvent(input: {
  service: HouseholdAuditNotificationService | undefined
  logger: Logger | undefined
  authMember: NonNullable<MiniAppSessionResult['member']>
  category: HouseholdAuditNotificationCategory
  eventType: string
  summaryText: string
  metadata?: Record<string, unknown>
}) {
  if (!input.service) {
    return
  }

  try {
    await input.service.recordEvent({
      householdId: input.authMember.householdId,
      actorMemberId: input.authMember.id,
      actorDisplayName: input.authMember.displayName,
      eventType: input.eventType,
      category: input.category,
      summaryText: input.summaryText,
      metadata: input.metadata ?? {}
    })
  } catch (error) {
    input.logger?.warn(
      {
        event: 'miniapp.audit_event_failed',
        householdId: input.authMember.householdId,
        eventType: input.eventType,
        error: error instanceof Error ? error.message : String(error)
      },
      'Failed to record mini app audit event'
    )
  }
}

export async function recordMiniAppPurchaseTopicNotice(input: {
  service: PurchaseTopicNoticeService | undefined
  logger: Logger | undefined
  action: 'publish' | 'sync' | 'delete'
  householdId: string
  purchaseId: string
}) {
  if (!input.service) {
    return
  }

  try {
    if (input.action === 'publish') {
      await input.service.publishPurchase({
        householdId: input.householdId,
        purchaseId: input.purchaseId
      })
      return
    }

    if (input.action === 'sync') {
      await input.service.syncPurchase({
        householdId: input.householdId,
        purchaseId: input.purchaseId
      })
      return
    }

    await input.service.markPurchaseDeleted({
      householdId: input.householdId,
      purchaseId: input.purchaseId
    })
  } catch (error) {
    input.logger?.warn(
      {
        event: 'miniapp.purchase_topic_notice_failed',
        householdId: input.householdId,
        purchaseId: input.purchaseId,
        action: input.action,
        error: error instanceof Error ? error.message : String(error)
      },
      'Failed to update purchase topic notice'
    )
  }
}

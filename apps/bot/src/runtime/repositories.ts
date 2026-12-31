import {
  createDbAiBudgetRepository,
  createDbChoreRepository,
  createDbAdHocNotificationRepository,
  createDbAuditNotificationRepository,
  createDbHouseholdConfigurationRepository,
  createDbProcessedBotMessageRepository,
  createDbScheduledDispatchRepository,
  createDbTelegramPendingActionRepository,
  createDbTelegramPaymentCardRepository,
  createDbOverduePaymentDigestRepository,
  createDbTopicMessageHistoryRepository,
  createDbYearWrappedRepository
} from '@household/adapters-db'
import { instrumentRepository } from '@household/observability'

import type { BotRuntimeConfig } from '../config'
import { createPurchaseMessageRepository } from '../adapters/purchase-message-repository'

interface RepositoryClient<T> {
  repository: T
  close: () => Promise<void>
}

// Timed at the adapter boundary so the per-request log reflects real database work.
function instrumented<C extends RepositoryClient<object>>(
  label: string,
  client: C | null
): C | null {
  return client ? { ...client, repository: instrumentRepository(label, client.repository) } : null
}

export function createBotRepositoryClients(
  runtime: Pick<BotRuntimeConfig, 'databaseUrl' | 'scheduledDispatchEnabled'>
) {
  const householdConfiguration = runtime.databaseUrl
    ? instrumented('householdConfig', createDbHouseholdConfigurationRepository(runtime.databaseUrl))
    : null
  const scheduledDispatch =
    runtime.databaseUrl && runtime.scheduledDispatchEnabled
      ? instrumented('scheduledDispatch', createDbScheduledDispatchRepository(runtime.databaseUrl))
      : null
  const telegramPendingAction = runtime.databaseUrl
    ? instrumented('pendingAction', createDbTelegramPendingActionRepository(runtime.databaseUrl))
    : null
  const processedBotMessage = runtime.databaseUrl
    ? instrumented('processedMessage', createDbProcessedBotMessageRepository(runtime.databaseUrl))
    : null
  const purchaseMessages = runtime.databaseUrl
    ? instrumented('purchaseMessages', createPurchaseMessageRepository(runtime.databaseUrl))
    : null
  const topicMessageHistory = runtime.databaseUrl
    ? instrumented('topicHistory', createDbTopicMessageHistoryRepository(runtime.databaseUrl))
    : null
  const adHocNotification = runtime.databaseUrl
    ? instrumented('adHocNotification', createDbAdHocNotificationRepository(runtime.databaseUrl))
    : null
  const auditNotification = runtime.databaseUrl
    ? instrumented('auditNotification', createDbAuditNotificationRepository(runtime.databaseUrl))
    : null
  const paymentCards = runtime.databaseUrl
    ? instrumented('paymentCards', createDbTelegramPaymentCardRepository(runtime.databaseUrl))
    : null

  const overduePaymentDigests = runtime.databaseUrl
    ? instrumented('overdueDigests', createDbOverduePaymentDigestRepository(runtime.databaseUrl))
    : null

  const chores = runtime.databaseUrl
    ? instrumented('chores', createDbChoreRepository(runtime.databaseUrl))
    : null

  const aiBudget = runtime.databaseUrl
    ? instrumented('aiBudget', createDbAiBudgetRepository(runtime.databaseUrl))
    : null

  const yearWrapped = runtime.databaseUrl
    ? instrumented('yearWrapped', createDbYearWrappedRepository(runtime.databaseUrl))
    : null

  const closeableClients = [
    aiBudget,
    chores,
    householdConfiguration,
    scheduledDispatch,
    telegramPendingAction,
    processedBotMessage,
    purchaseMessages,
    topicMessageHistory,
    adHocNotification,
    auditNotification,
    paymentCards,
    overduePaymentDigests,
    yearWrapped
  ]

  return {
    aiBudget,
    chores,
    householdConfiguration,
    scheduledDispatch,
    telegramPendingAction,
    processedBotMessage,
    purchaseMessages,
    topicMessageHistory,
    adHocNotification,
    auditNotification,
    paymentCards,
    overduePaymentDigests,
    yearWrapped,
    close: async () => {
      await Promise.allSettled(closeableClients.map((client) => client?.close()))
    }
  }
}

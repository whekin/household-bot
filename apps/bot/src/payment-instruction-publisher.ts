import type { FinanceCommandService } from '@household/application'
import type { Logger } from '@household/observability'
import type {
  HouseholdConfigurationRepository,
  ProcessedBotMessageRepository
} from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { buildPaymentInstructionContent } from './payment-instruction-content'
import type { LivePaymentCardService } from './live-payment-cards'
import { topicThreadFor } from './household-topics'

export type PaymentInstructionKind = 'utilities' | 'rent'

export type PaymentInstructionPublishStatus =
  | 'sent'
  | 'skipped_duplicate'
  | 'skipped_missing_chat'
  | 'skipped_no_plan'
  | 'skipped_review_pending'

export interface PaymentInstructionPublishResult {
  status: PaymentInstructionPublishStatus
}

export interface PaymentInstructionPublisher {
  sendPaymentInstruction(input: {
    householdId: string
    kind: PaymentInstructionKind
    period: string
  }): Promise<PaymentInstructionPublishResult>
}

export function createPaymentInstructionPublisher(options: {
  householdConfigurationRepository: Pick<
    HouseholdConfigurationRepository,
    'getHouseholdChatByHouseholdId' | 'getHouseholdTopicBinding'
  >
  financeServiceForHousehold: (householdId: string) => FinanceCommandService
  processedBotMessageRepository?: ProcessedBotMessageRepository
  sendTopicMessage: (input: {
    householdId: string
    chatId: string
    threadId: string | null
    text: string
    parseMode?: 'HTML'
    replyMarkup?: InlineKeyboardMarkup
  }) => Promise<{ telegramMessageId: string } | void>
  livePaymentCardService?: LivePaymentCardService
  botUsername?: string
  miniAppUrl?: string
  logger?: Logger
}): PaymentInstructionPublisher {
  function sourceKey(input: {
    kind: PaymentInstructionKind
    period: string
    planId?: string
    planVersion?: number
    rentDueDate?: string
  }): string {
    return input.kind === 'utilities'
      ? `utilities:${input.period}:${input.planId ?? 'no-plan'}:v${input.planVersion ?? 0}`
      : `rent:${input.period}:${input.rentDueDate ?? 'no-due-date'}`
  }

  return {
    async sendPaymentInstruction(input) {
      // The payments topic, or the main chat without one.
      const [chat, threadId] = await Promise.all([
        options.householdConfigurationRepository.getHouseholdChatByHouseholdId(input.householdId),
        topicThreadFor(options.householdConfigurationRepository, input.householdId, 'payments')
      ])
      if (!chat) {
        return { status: 'skipped_missing_chat' }
      }

      const dashboard = await options
        .financeServiceForHousehold(input.householdId)
        .generateDashboard(input.period)
      if (dashboard?.purchaseReview?.kind === input.kind)
        return { status: 'skipped_review_pending' }
      if (!dashboard) {
        return { status: 'skipped_no_plan' }
      }

      if (
        input.kind === 'utilities' &&
        (!dashboard.utilityBillingPlan || dashboard.utilityBillingPlan.categories.length === 0)
      ) {
        return { status: 'skipped_no_plan' }
      }

      const key =
        input.kind === 'utilities'
          ? sourceKey({
              kind: input.kind,
              period: input.period,
              planId: dashboard.utilityBillingPlan!.id,
              planVersion: dashboard.utilityBillingPlan!.version
            })
          : sourceKey({
              kind: input.kind,
              period: input.period,
              rentDueDate: dashboard.rentBillingState.dueDate
            })
      try {
        const content = buildPaymentInstructionContent({
          locale: chat.defaultLocale,
          kind: input.kind,
          dispatchKind: input.kind === 'utilities' ? 'utilities' : 'rent_due',
          period: input.period,
          dashboard,
          viewMode: 'compact',
          ...(options.botUsername ? { botUsername: options.botUsername } : {}),
          ...(options.miniAppUrl ? { miniAppUrl: options.miniAppUrl } : {})
        })

        const send = () =>
          options.sendTopicMessage({
            householdId: input.householdId,
            chatId: chat.telegramChatId,
            threadId,
            text: content.text,
            parseMode: content.parseMode,
            ...(content.replyMarkup ? { replyMarkup: content.replyMarkup } : {})
          })
        const delivery = options.processedBotMessageRepository
          ? await options.processedBotMessageRepository.deliverOnce(
              {
                householdId: input.householdId,
                source: 'payment-instruction',
                sourceMessageKey: key
              },
              send
            )
          : { sent: true, result: await send() }
        if (!delivery.sent) return { status: 'skipped_duplicate' }
        const sent = delivery.result
        if (sent?.telegramMessageId && options.livePaymentCardService) {
          await options.livePaymentCardService
            .register({
              householdId: input.householdId,
              kind: input.kind,
              period: input.period,
              surface: 'instruction',
              locale: chat.defaultLocale,
              telegramChatId: chat.telegramChatId,
              telegramThreadId: threadId,
              telegramMessageId: sent.telegramMessageId
            })
            .catch((error: unknown) => {
              // Telegram already received it. Keep the dedupe claim even if
              // registering the live card failed.
              options.logger?.warn(
                {
                  event: 'payment_instruction.register_failed',
                  householdId: input.householdId,
                  error
                },
                'Could not register the sent payment card'
              )
            })
        }

        return { status: 'sent' }
      } catch (error) {
        options.logger?.warn(
          {
            event: 'payment_instruction.send_failed',
            householdId: input.householdId,
            kind: input.kind,
            period: input.period,
            error
          },
          'Failed to send payment instruction'
        )
        throw error
      }
    }
  }
}

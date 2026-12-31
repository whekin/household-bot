import { coalesced } from './coalesced'
import { deliverReviewedBills } from './purchase-review-delivery'
import { createMiniAppPurchaseReviewHandler } from './miniapp-purchase-review'
import { createPurchaseReviewNotifier } from './purchase-review-notifier'
import { createChoreRuntime } from './chores'
import { createWrappedService, registerWrappedPredictions, withWrapped } from './wrapped'
import { renderWrappedCards } from './wrapped-image'
import { InputFile, webhookCallback } from 'grammy'

import {
  createAdHocNotificationService,
  createHouseholdAuditNotificationService,
  paymentProgressFromDashboard,
  createHouseholdAdminService,
  createHouseholdOnboardingService,
  createHouseholdSetupService,
  createLocalePreferenceService,
  createMiniAppAdminService
} from '@household/application'
import {
  configureLogger,
  getLogger,
  setErrorLogSink,
  withQueryMetrics
} from '@household/observability'

import { registerAdHocNotifications } from './ad-hoc-notifications'
import { registerAuditNotificationCallbacks } from './audit-notifications'
import { registerAnonymousFeedback, registerAnonymousTopicRelay } from './anonymous-feedback'
import {
  createInMemoryAssistantConversationMemoryStore,
  createInMemoryAssistantRateLimiter
} from './assistant-state'
import { createFinanceCommandsService } from './finance-commands'
import { createTelegramBot } from './bot'
import { getBotRuntimeConfig, type BotRuntimeConfig } from './config'
import { registerHouseholdSetupCommands } from './household-setup'
import { HouseholdContextCache } from './household-context-cache'
import { createMiniAppAuthHandler, createMiniAppJoinHandler } from './miniapp-auth'
import {
  createMiniAppApproveMemberHandler,
  createMiniAppPendingMembersHandler,
  createMiniAppPromoteMemberHandler,
  createMiniAppDemoteMemberHandler,
  createMiniAppRejectMemberHandler,
  createMiniAppSettingsHandler,
  createMiniAppUpdateMemberDisplayNameHandler,
  createMiniAppUpdateMemberRentWeightHandler,
  createMiniAppUpdateMemberStatusHandler,
  createMiniAppUpdateMemberPresenceDaysHandler,
  createMiniAppUpdateOwnDisplayNameHandler,
  createMiniAppUpdateSettingsHandler,
  createMiniAppUpsertFactHandler,
  createMiniAppDeleteFactHandler,
  createMiniAppUpsertUtilityCategoryHandler
} from './miniapp-admin'
import { createMembershipNotices } from './membership-notices'
import { createBalanceCheckService } from './balance-check'
import { createMiniAppBalanceStatementHandler } from './miniapp-balance-statement'
import { createMiniAppDashboardHandler } from './miniapp-dashboard'
import { withMiniAppTiming } from './miniapp-timing'
import {
  createMiniAppAddPaymentHandler,
  createMiniAppChipInHandler,
  createMiniAppContributionsHandler,
  createMiniAppRepaymentsHandler,
  createMiniAppAddPurchaseHandler,
  createMiniAppAddUtilityBillHandler,
  createMiniAppBillingCycleHandler,
  createMiniAppClosePaymentPeriodHandler,
  createMiniAppRefreshUtilityPlanHandler,
  createMiniAppCloseCycleHandler,
  createMiniAppDeletePaymentHandler,
  createMiniAppDeletePurchaseHandler,
  createMiniAppPurchaseBillHandler,
  createMiniAppDeleteUtilityBillHandler,
  createMiniAppOpenCycleHandler,
  createMiniAppDeleteUtilityVendorPaymentHandler,
  createMiniAppRecordUtilityVendorPaymentHandler,
  createMiniAppRentUpdateHandler,
  createMiniAppResolveUtilityPlanHandler,
  createMiniAppSubmitUtilityBillHandler,
  createMiniAppUpdatePaymentHandler,
  createMiniAppUpdatePurchaseHandler,
  createMiniAppUpdateUtilityBillHandler
} from './miniapp-billing'
import { createMiniAppLocalePreferenceHandler } from './miniapp-locale'
import {
  createMiniAppCancelNotificationHandler,
  createMiniAppUpdateNotificationHandler
} from './miniapp-notifications'
import { createNotificationDraftPublisher } from './ad-hoc-notifications'
import { registerAgentActionCallbacks } from './agent-confirmations'
import { registerHouseholdAgent } from './household-agent'
import { registerPurchaseTopicCallbacks } from './purchase-topic-ingestion'
import { createPurchaseAutoConfirmSweeper } from './purchase-auto-confirm'
import { createPurchaseTopicNoticeService } from './purchase-topic-notices'
import { registerPaymentTopicCallbacks } from './payment-topic-ingestion'
import { createOpenAiWakeClassifier } from './wake-gate'
import { createOpenAiClient } from './openai-client'
import { createPaymentInstructionPublisher } from './payment-instruction-publisher'
import { registerPaymentReminderActions } from './payment-reminder-actions'
import { registerPaymentReceiptPrompts } from './payment-receipt-prompts'
import { registerReminderTopicUtilities } from './reminder-topic-utilities'
import { renamePendingTopics } from './topic-renames'
import { registerUtilityScreenshotEntry } from './utility-screenshot-entry'
import { createOpenAiUtilityImageRecognizer } from './openai-utility-image-recognizer'
import { createSchedulerRequestAuthorizer } from './scheduler-auth'
import { createScheduledDispatchHandler } from './scheduled-dispatch-handler'
import { createLivePaymentCardService } from './live-payment-cards'
import { createBotWebhookServer } from './server'
import { createOpsAlerter } from './ops-alerts'
import { createOverdueDigestService } from './overdue-digest'
import { buildBillPhotoContent } from './bill-photo'
import { createPlanChangeNoticeService } from './plan-change-notices'
import { renderOverdueDigestImage } from './overdue-digest-image'
import { createTelegramTransport } from './runtime/telegram-transport'
import { createFinanceServiceRegistry } from './runtime/finance-service-registry'
import { createBotRepositoryClients } from './runtime/repositories'
import { createScheduledDispatchRuntime } from './runtime/scheduled-dispatch-runtime'
import { createAnonymousFeedbackServiceRegistry } from './runtime/anonymous-feedback-registry'
import { syncTelegramCommandMenu } from './telegram-commands'

export interface BotRuntimeApp {
  readonly fetch: (request: Request) => Promise<Response>
  readonly runBackgroundTick: () => Promise<void>
  readonly shutdown: () => Promise<void>
  readonly runtime: BotRuntimeConfig
}

export async function createBotRuntimeApp(): Promise<BotRuntimeApp> {
  const runtime = getBotRuntimeConfig()

  configureLogger({
    level: runtime.logLevel,
    service: '@household/bot'
  })

  const logger = getLogger('runtime')
  const shutdownTasks: Array<() => Promise<void>> = []
  const repositoryClients = createBotRepositoryClients(runtime)
  shutdownTasks.push(repositoryClients.close)
  const {
    aiBudget: aiBudgetRepositoryClient,
    householdConfiguration: householdConfigurationRepositoryClient,
    scheduledDispatch: scheduledDispatchRepositoryClient,
    telegramPendingAction: telegramPendingActionRepositoryClient,
    processedBotMessage: processedBotMessageRepositoryClient,
    purchaseMessages: purchaseRepositoryClient,
    topicMessageHistory: topicMessageHistoryRepositoryClient,
    adHocNotification: adHocNotificationRepositoryClient,
    auditNotification: auditNotificationRepositoryClient,
    paymentCards: paymentCardRepositoryClient,
    overduePaymentDigests: overduePaymentDigestRepositoryClient,
    yearWrapped: yearWrappedRepositoryClient
  } = repositoryClients
  const commandOptions = {
    reminderCommandsAvailable: Boolean(
      householdConfigurationRepositoryClient &&
      telegramPendingActionRepositoryClient &&
      adHocNotificationRepositoryClient
    ),
    homeMenuAvailable: Boolean(householdConfigurationRepositoryClient),
    miniAppAvailable: Boolean(runtime.miniAppUrl),
    anonymousFeedbackAvailable: runtime.anonymousFeedbackEnabled,
    financeCommandsAvailable: runtime.financeCommandsEnabled,
    setupCommandsAvailable: Boolean(householdConfigurationRepositoryClient)
  }
  const bot = createTelegramBot(
    runtime.telegramBotToken,
    getLogger('telegram'),
    householdConfigurationRepositoryClient?.repository,
    commandOptions
  )
  bot.botInfo = await bot.api.getMe()
  // In the background: a slow or failing Telegram call must not hold up startup.
  void syncTelegramCommandMenu(bot.api, commandOptions).catch((error) =>
    logger.warn({ event: 'telegram.command_menu_sync_failed', error }, 'Command menu not updated')
  )
  if (householdConfigurationRepositoryClient) {
    void renamePendingTopics({
      repository: householdConfigurationRepositoryClient.repository,
      renameTopic: async ({ chatId, threadId, name }) => {
        await bot.api.editForumTopic(chatId, Number(threadId), { name })
      },
      logger: getLogger('topic-renames')
    }).catch((error) =>
      logger.warn({ event: 'topic_rename.run_failed', error }, 'Topic renames did not run')
    )
  }
  const webhookHandler = webhookCallback(bot, 'std/http', {
    onTimeout: 'return'
  })
  const telegramTransport = createTelegramTransport(bot)
  const opsAlertTelegramUserId = runtime.opsAlertTelegramUserId
  if (opsAlertTelegramUserId) {
    const alerter = createOpsAlerter({
      send: (text) =>
        telegramTransport.sendDirectMessage({ telegramUserId: opsAlertTelegramUserId, text }),
      // warn, not error: a failed alert must not trigger another alert.
      onSendFailed: (error) =>
        logger.warn({ event: 'ops_alert.send_failed', error }, 'Operator alert was not delivered')
    })
    setErrorLogSink(alerter.notify)
    shutdownTasks.push(async () => setErrorLogSink(null))
  }
  const financeServiceRegistry =
    runtime.databaseUrl && householdConfigurationRepositoryClient
      ? createFinanceServiceRegistry({
          databaseUrl: runtime.databaseUrl,
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          exchangeRateLogger: getLogger('fx'),
          financeLogger: getLogger('finance'),
          onClose: (task) => shutdownTasks.push(task)
        })
      : null
  const financeRepositoryForHousehold = (householdId: string) =>
    financeServiceRegistry!.financeRepositoryForHousehold(householdId)
  const financeServiceForHousehold = (householdId: string) =>
    financeServiceRegistry!.financeServiceForHousehold(householdId)
  const paymentConfirmationServiceForHousehold = (householdId: string) =>
    financeServiceRegistry!.paymentConfirmationServiceForHousehold(householdId)
  const livePaymentCardService = paymentCardRepositoryClient
    ? createLivePaymentCardService({
        repository: paymentCardRepositoryClient.repository,
        financeServiceForHousehold,
        editMessage: async (input) => {
          await bot.api.editMessageText(input.chatId, Number(input.messageId), input.text, {
            parse_mode: input.parseMode,
            ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {})
          })
        },
        editPhoto: async (input) => {
          await bot.api.editMessageMedia(
            input.chatId,
            Number(input.messageId),
            {
              type: 'photo',
              media: new InputFile(input.photo, 'bill.png'),
              caption: input.caption,
              parse_mode: input.parseMode
            },
            input.replyMarkup ? { reply_markup: input.replyMarkup } : {}
          )
        },
        // The digest service is built further down; by the first payment it exists.
        redrawOverdueDigest: async (householdId) => overdueDigestService?.redraw(householdId),
        ...(runtime.miniAppUrl ? { miniAppUrl: runtime.miniAppUrl } : {}),
        ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
        logger: getLogger('payment-cards')
      })
    : null
  const householdOnboardingService = householdConfigurationRepositoryClient
    ? createHouseholdOnboardingService({
        repository: householdConfigurationRepositoryClient.repository
      })
    : null
  const choreRuntime =
    repositoryClients.chores && householdConfigurationRepositoryClient
      ? createChoreRuntime({
          repository: repositoryClients.chores.repository,
          households: householdConfigurationRepositoryClient.repository,
          transport: {
            async send(input) {
              const sent = await bot.api.sendMessage(input.chatId, input.text, {
                parse_mode: 'HTML',
                ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}),
                link_preview_options: { is_disabled: true },
                ...(input.threadId ? { message_thread_id: Number(input.threadId) } : {}),
                // A nudge only makes sense under its card: without it, nothing is sent.
                ...(input.replyToMessageId
                  ? {
                      reply_parameters: {
                        message_id: Number(input.replyToMessageId),
                        allow_sending_without_reply: false
                      }
                    }
                  : {})
              })
              return { messageId: sent.message_id.toString() }
            },
            async edit(input) {
              await bot.api.editMessageText(input.chatId, Number(input.messageId), input.text, {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {})
              })
            },
            async clearButtons(input) {
              await bot.api.editMessageReplyMarkup(input.chatId, Number(input.messageId), {
                reply_markup: { inline_keyboard: [] }
              })
            },
            async remove(input) {
              await bot.api.deleteMessage(input.chatId, Number(input.messageId))
            },
            async pin(input) {
              await bot.api.pinChatMessage(input.chatId, Number(input.messageId), {
                disable_notification: true
              })
            },
            async unpin(input) {
              await bot.api.unpinChatMessage(input.chatId, Number(input.messageId))
            }
          },
          logger: getLogger('chores')
        })
      : null
  choreRuntime?.register(bot)
  const scheduledDispatchRuntime = createScheduledDispatchRuntime({
    runtime,
    repository: scheduledDispatchRepositoryClient?.repository ?? null,
    householdConfigurationRepository: householdConfigurationRepositoryClient?.repository ?? null
  })
  const scheduledDispatchService = scheduledDispatchRuntime.service
  const localePreferenceService = householdConfigurationRepositoryClient
    ? createLocalePreferenceService(householdConfigurationRepositoryClient.repository)
    : null
  const assistantMemoryStore = createInMemoryAssistantConversationMemoryStore(
    runtime.assistantMemoryMaxTurns
  )
  const assistantRateLimiter = createInMemoryAssistantRateLimiter({
    limit: runtime.assistantRateLimitBurst,
    windowMs: runtime.assistantRateLimitBurstWindowMs
  })
  // Without a database there is nowhere to keep the spend, so there is no OpenAI either.
  const openAiClient =
    runtime.openaiApiKey && aiBudgetRepositoryClient
      ? createOpenAiClient({
          apiKey: runtime.openaiApiKey,
          budget: aiBudgetRepositoryClient.repository,
          ...(opsAlertTelegramUserId
            ? {
                notifyOperator: (text) =>
                  telegramTransport.sendDirectMessage({
                    telegramUserId: opsAlertTelegramUserId,
                    text
                  })
              }
            : {}),
          logger: getLogger('openai')
        })
      : null
  const householdContextCache = new HouseholdContextCache()
  const anonymousFeedbackServiceRegistry = runtime.databaseUrl
    ? createAnonymousFeedbackServiceRegistry({
        databaseUrl: runtime.databaseUrl,
        onClose: (task) => shutdownTasks.push(task)
      })
    : null
  const auditNotificationService =
    auditNotificationRepositoryClient && householdConfigurationRepositoryClient
      ? createHouseholdAuditNotificationService({
          repository: auditNotificationRepositoryClient.repository,
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          sendTopicMessage: async (input) => {
            return telegramTransport.sendTopicMessage(input)
          },
          ...(financeServiceRegistry
            ? {
                paymentProgress: async ({ householdId, kind, period }) => {
                  const dashboard =
                    await financeServiceForHousehold(householdId).generateDashboard(period)
                  return dashboard ? paymentProgressFromDashboard(dashboard, kind, period) : null
                }
              }
            : {}),
          logger: getLogger('audit-notifications')
        })
      : null
  if (runtime.anonymousFeedbackEnabled && householdConfigurationRepositoryClient) {
    registerAnonymousTopicRelay({
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      logger: getLogger('anonymous-feedback')
    })
  }
  if (auditNotificationRepositoryClient) {
    registerAuditNotificationCallbacks({
      bot,
      repository: auditNotificationRepositoryClient.repository,
      logger: getLogger('audit-notifications')
    })
  }
  const adHocNotificationService =
    adHocNotificationRepositoryClient && householdConfigurationRepositoryClient
      ? createAdHocNotificationService({
          repository: adHocNotificationRepositoryClient.repository,
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          ...(scheduledDispatchService
            ? {
                scheduledDispatchService
              }
            : {})
        })
      : null
  const miniAppAdminService = householdConfigurationRepositoryClient
    ? createMiniAppAdminService(
        householdConfigurationRepositoryClient.repository,
        scheduledDispatchService ?? undefined,
        {
          resolveEffectiveFromPeriod: async (householdId) => {
            const cycle = await financeServiceForHousehold(householdId).getOpenCycle()
            return cycle?.period ?? null
          }
        },
        auditNotificationRepositoryClient?.repository,
        openAiClient ? aiBudgetRepositoryClient?.repository : undefined
      )
    : null

  const anonymousFeedbackServiceForHousehold = (householdId: string) =>
    anonymousFeedbackServiceRegistry!.serviceForHousehold(householdId)

  const paymentInstructionPublisher =
    householdConfigurationRepositoryClient && processedBotMessageRepositoryClient
      ? createPaymentInstructionPublisher({
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          financeServiceForHousehold,
          processedBotMessageRepository: processedBotMessageRepositoryClient.repository,
          sendTopicMessage: (input) => telegramTransport.sendTopicMessage(input),
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          ...(runtime.miniAppUrl ? { miniAppUrl: runtime.miniAppUrl } : {}),
          ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
          logger: getLogger('payment-instructions')
        })
      : null

  const membershipNotices =
    householdConfigurationRepositoryClient && processedBotMessageRepositoryClient
      ? createMembershipNotices({
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          processedBotMessageRepository: processedBotMessageRepositoryClient.repository,
          async sendMessage(input) {
            await bot.api.sendMessage(input.telegramUserId, input.text, {
              parse_mode: 'HTML',
              ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {})
            })
          },
          ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
          logger: getLogger('membership')
        })
      : null

  const purchaseTopicNoticeService =
    runtime.databaseUrl && householdConfigurationRepositoryClient
      ? createPurchaseTopicNoticeService({
          bot,
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          financeRepositoryForHousehold: (householdId) =>
            financeRepositoryForHousehold(householdId),
          financeServiceForHousehold,
          logger: getLogger('purchase-topic-notices')
        })
      : null

  const purchaseAutoConfirmSweeper = purchaseRepositoryClient
    ? createPurchaseAutoConfirmSweeper({
        repository: purchaseRepositoryClient.autoConfirm,
        ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
        ...(auditNotificationService ? { auditNotificationService } : {}),
        logger: getLogger('purchase-auto-confirm')
      })
    : null
  // Each job runs on its own: the reminders scanned after these must go out even
  // when the chores or the purchase sweep throw.
  const backgroundLogger = getLogger('scheduler')
  const runIsolatedJob = async (job: string, run: (() => Promise<unknown>) | undefined) => {
    if (!run) return
    try {
      await run()
    } catch (error) {
      backgroundLogger.error(
        {
          event: 'scheduler.background_job_failed',
          job,
          error: error instanceof Error ? error.message : String(error)
        },
        'Background job failed; continuing with the rest of the tick'
      )
    }
  }
  const overdueDigestService =
    householdConfigurationRepositoryClient &&
    financeServiceRegistry &&
    overduePaymentDigestRepositoryClient
      ? createOverdueDigestService({
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          financeServiceForHousehold,
          repository: overduePaymentDigestRepositoryClient.repository,
          renderImage: (view) => renderOverdueDigestImage(view),
          transport: {
            async sendPhoto(input) {
              const message = await bot.api.sendPhoto(
                input.chatId,
                new InputFile(input.photo, 'unpaid.png'),
                {
                  caption: input.caption,
                  parse_mode: 'HTML',
                  ...(input.threadId ? { message_thread_id: Number(input.threadId) } : {}),
                  reply_markup: input.replyMarkup
                }
              )
              return { telegramMessageId: message.message_id.toString() }
            },
            async sendMessage(input) {
              const message = await bot.api.sendMessage(input.chatId, input.text, {
                parse_mode: 'HTML',
                ...(input.threadId ? { message_thread_id: Number(input.threadId) } : {}),
                reply_markup: input.replyMarkup
              })
              return { telegramMessageId: message.message_id.toString() }
            },
            async deleteMessage(input) {
              await bot.api.deleteMessage(input.chatId, Number(input.messageId))
            },
            async editPhoto(input) {
              await bot.api.editMessageMedia(
                input.chatId,
                Number(input.messageId),
                {
                  type: 'photo',
                  media: new InputFile(input.photo, 'unpaid.png'),
                  caption: input.caption,
                  parse_mode: 'HTML'
                },
                { reply_markup: input.replyMarkup }
              )
            },
            async editText(input) {
              await bot.api.editMessageText(input.chatId, Number(input.messageId), input.text, {
                parse_mode: 'HTML',
                reply_markup: input.replyMarkup
              })
            }
          },
          logger: getLogger('overdue-digest')
        })
      : null
  const planChangeNoticeService =
    householdConfigurationRepositoryClient && financeServiceRegistry
      ? createPlanChangeNoticeService({
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          financeRepositoryForHousehold,
          financeServiceForHousehold,
          livePaymentCardService,
          paymentCardRepository: paymentCardRepositoryClient?.repository ?? null,
          transport: {
            async sendMessage(input) {
              await bot.api.sendMessage(input.chatId, input.text, {
                parse_mode: 'HTML',
                ...(input.threadId ? { message_thread_id: Number(input.threadId) } : {}),
                ...(input.replyToMessageId
                  ? {
                      reply_parameters: {
                        message_id: Number(input.replyToMessageId),
                        allow_sending_without_reply: true
                      }
                    }
                  : {})
              })
            },
            async sendBillCard(input) {
              const photo = await buildBillPhotoContent({
                locale: input.locale,
                period: input.period,
                dashboard: input.dashboard,
                ...(runtime.miniAppUrl ? { miniAppUrl: runtime.miniAppUrl } : {}),
                ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {})
              })
              if (!photo) return null
              const sent = await bot.api.sendPhoto(
                input.chatId,
                new InputFile(photo.photo, 'bill.png'),
                {
                  caption: photo.caption,
                  parse_mode: photo.parseMode,
                  ...(input.threadId ? { message_thread_id: Number(input.threadId) } : {}),
                  ...(photo.replyMarkup ? { reply_markup: photo.replyMarkup } : {})
                }
              )
              return { messageId: sent.message_id.toString() }
            }
          },
          logger: getLogger('plan-change-notice')
        })
      : null
  const balanceCheckService =
    householdConfigurationRepositoryClient && financeServiceRegistry
      ? createBalanceCheckService({
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          financeServiceForHousehold,
          logger: getLogger('balance-check')
        })
      : null
  const purchaseReviewNotifier =
    householdConfigurationRepositoryClient &&
    financeServiceRegistry &&
    processedBotMessageRepositoryClient
      ? createPurchaseReviewNotifier({
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          financeServiceForHousehold,
          reviewsForHousehold: (householdId) =>
            financeRepositoryForHousehold(householdId).purchaseReviews,
          processedBotMessageRepository: processedBotMessageRepositoryClient.repository,
          transport: {
            async sendMessage(input) {
              const message = await bot.api.sendMessage(input.chatId, input.text, {
                parse_mode: 'HTML',
                ...(input.threadId ? { message_thread_id: Number(input.threadId) } : {}),
                ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}),
                ...(input.silent ? { disable_notification: true } : {})
              })
              return { telegramMessageId: message.message_id.toString() }
            },
            async editMessage(input) {
              await bot.api.editMessageText(input.chatId, Number(input.messageId), input.text, {
                parse_mode: 'HTML',
                ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {})
              })
            },
            async deleteMessage(input) {
              await bot.api.deleteMessage(input.chatId, Number(input.messageId))
            }
          },
          ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
          logger: getLogger('purchase-review')
        })
      : null
  const wrappedService =
    runtime.newYearWrappedAt &&
    runtime.newYearGreetingAt &&
    householdConfigurationRepositoryClient &&
    yearWrappedRepositoryClient
      ? createWrappedService({
          albumAt: runtime.newYearWrappedAt,
          greetingAt: runtime.newYearGreetingAt,
          quoteApprovals: runtime.newYearWrappedQuoteApprovals,
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          repository: yearWrappedRepositoryClient.repository,
          renderCards: (summary, locale) => renderWrappedCards(summary, locale),
          transport: {
            async sendAlbum({ chatId, cards }) {
              const photos = cards.map(({ name, png }) => new InputFile(png, `${name}.png`))
              // An album takes two pictures or more.
              if (photos.length === 1) await bot.api.sendPhoto(chatId, photos[0]!)
              else
                await bot.api.sendMediaGroup(
                  chatId,
                  photos.map((media) => ({ type: 'photo' as const, media }))
                )
            },
            async sendGreeting({ chatId, text, replyMarkup }) {
              await bot.api.sendMessage(chatId, text, {
                parse_mode: 'HTML',
                reply_markup: replyMarkup
              })
            }
          },
          ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
          logger: getLogger('wrapped')
        })
      : null
  /** Posts the bills a household's review has let go. */
  const deliverReviewed = async (householdId: string) => {
    const reviews = financeRepositoryForHousehold(householdId).purchaseReviews
    if (!reviews || !paymentInstructionPublisher) return
    await deliverReviewedBills({
      householdId,
      reviews,
      finance: financeServiceForHousehold(householdId),
      publisher: paymentInstructionPublisher,
      ...(livePaymentCardService ? { cards: livePaymentCardService } : {})
    })
  }
  // A quick run through the cards saves one decision after another; they share the redraw.
  const followUpReview = coalesced((householdId) =>
    runIsolatedJob('review_follow_up', async () => {
      await deliverReviewed(householdId)
      await purchaseReviewNotifier?.sync(householdId)
    })
  )
  let builtInRemindersReconciled = false
  const runJobs = async () => {
    if (!builtInRemindersReconciled && scheduledDispatchService) {
      await runIsolatedJob('reconcile_reminders', async () => {
        await scheduledDispatchService.reconcileAllBuiltInDispatches()
        builtInRemindersReconciled = true
      })
    }
    if (
      householdConfigurationRepositoryClient &&
      financeServiceRegistry &&
      paymentInstructionPublisher
    ) {
      await runIsolatedJob('purchase_reviews', async () => {
        for (const {
          householdId
        } of await householdConfigurationRepositoryClient.repository.listHouseholdTargets())
          await runIsolatedJob('review_delivery', () => deliverReviewed(householdId))
      })
    }
    await runIsolatedJob(
      'purchase_review_messages',
      purchaseReviewNotifier ? () => purchaseReviewNotifier.tick() : undefined
    )
    await runIsolatedJob('chores', choreRuntime ? () => choreRuntime.tick() : undefined)
    await runIsolatedJob(
      'purchase_auto_confirm',
      purchaseAutoConfirmSweeper ? () => purchaseAutoConfirmSweeper.sweep() : undefined
    )
    await runIsolatedJob(
      'overdue_digest',
      overdueDigestService ? () => overdueDigestService.tick() : undefined
    )
    await runIsolatedJob(
      'plan_change_notices',
      planChangeNoticeService ? () => planChangeNoticeService.tick() : undefined
    )
    await runIsolatedJob(
      'balance_check',
      balanceCheckService ? () => balanceCheckService.tick() : undefined
    )
  }
  const runWrapped = () => runIsolatedJob('new_year_wrapped', wrappedService?.tick)
  const runBackgroundTick = wrappedService ? withWrapped(runJobs, runWrapped) : runJobs

  if (householdConfigurationRepositoryClient && yearWrappedRepositoryClient) {
    registerWrappedPredictions({
      repository: yearWrappedRepositoryClient.repository,
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      logger: getLogger('wrapped')
    })
  }

  if (purchaseRepositoryClient && householdConfigurationRepositoryClient) {
    registerPurchaseTopicCallbacks(
      bot,
      householdConfigurationRepositoryClient.repository,
      purchaseRepositoryClient.repository,
      {
        ...(topicMessageHistoryRepositoryClient
          ? {
              historyRepository: topicMessageHistoryRepositoryClient.repository
            }
          : {}),
        ...(auditNotificationService ? { auditNotificationService } : {}),
        ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
        ...(financeServiceRegistry
          ? {
              chipInOpenPeriod: async (householdId: string) =>
                (await financeServiceForHousehold(householdId).getOpenCycle())?.period ?? null
            }
          : {}),
        logger: getLogger('purchase-ingestion')
      }
    )

    registerPaymentTopicCallbacks(
      bot,
      householdConfigurationRepositoryClient.repository,
      telegramPendingActionRepositoryClient!.repository,
      financeServiceForHousehold,
      paymentConfirmationServiceForHousehold,
      {
        memoryStore: assistantMemoryStore,
        ...(topicMessageHistoryRepositoryClient
          ? {
              historyRepository: topicMessageHistoryRepositoryClient.repository
            }
          : {}),
        logger: getLogger('payment-ingestion'),
        ...(auditNotificationService ? { auditNotificationService } : {}),
        ...(livePaymentCardService ? { livePaymentCardService } : {})
      }
    )
  } else {
    logger.warn(
      {
        event: 'runtime.feature_disabled',
        feature: 'purchase-topic-ingestion'
      },
      'Purchase topic ingestion is disabled. Set DATABASE_URL to enable Telegram topic lookups.'
    )
  }

  if (
    householdConfigurationRepositoryClient &&
    telegramPendingActionRepositoryClient &&
    paymentCardRepositoryClient &&
    financeServiceRegistry
  ) {
    registerUtilityScreenshotEntry({
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      promptRepository: telegramPendingActionRepositoryClient.repository,
      paymentCardRepository: paymentCardRepositoryClient.repository,
      financeServiceForHousehold,
      importServiceForHousehold: (householdId) =>
        financeServiceRegistry.utilityBillImportServiceForHousehold(householdId),
      token: runtime.telegramBotToken,
      timeoutMs: runtime.assistantTimeoutMs,
      ...(openAiClient
        ? {
            recognize: createOpenAiUtilityImageRecognizer({
              client: openAiClient,
              timeoutMs: runtime.assistantTimeoutMs
            })
          }
        : {}),
      ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
      ...(livePaymentCardService ? { livePaymentCardService } : {}),
      ...(paymentInstructionPublisher ? { paymentInstructionPublisher } : {}),
      logger: getLogger('utility-screenshot')
    })
  }

  if (runtime.financeCommandsEnabled) {
    const financeCommands = createFinanceCommandsService({
      householdConfigurationRepository: householdConfigurationRepositoryClient!.repository,
      financeServiceForHousehold,
      ...(telegramPendingActionRepositoryClient
        ? {
            promptRepository: telegramPendingActionRepositoryClient.repository
          }
        : {}),
      ...(runtime.miniAppUrl
        ? {
            miniAppUrl: runtime.miniAppUrl,
            botUsername: bot.botInfo?.username
          }
        : {}),
      ...(auditNotificationService ? { auditNotificationService } : {}),
      ...(livePaymentCardService ? { livePaymentCardService } : {})
    })

    financeCommands.register(bot)
  } else {
    logger.warn(
      {
        event: 'runtime.feature_disabled',
        feature: 'finance-commands'
      },
      'Finance commands are disabled. Set DATABASE_URL to enable household lookups.'
    )
  }

  if (householdConfigurationRepositoryClient) {
    registerHouseholdSetupCommands({
      bot,
      householdSetupService: createHouseholdSetupService(
        householdConfigurationRepositoryClient.repository,
        scheduledDispatchService ?? undefined
      ),
      householdAdminService: createHouseholdAdminService(
        householdConfigurationRepositoryClient.repository
      ),
      householdOnboardingService: householdOnboardingService!,
      ...(membershipNotices ? { membershipNotices } : {}),
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      ...(telegramPendingActionRepositoryClient
        ? {
            promptRepository: telegramPendingActionRepositoryClient.repository
          }
        : {}),
      ...(runtime.miniAppUrl
        ? {
            miniAppUrl: runtime.miniAppUrl
          }
        : {}),
      anonymousFeedbackAvailable: runtime.anonymousFeedbackEnabled,
      logger: getLogger('household-setup')
    })
  } else {
    logger.warn(
      {
        event: 'runtime.feature_disabled',
        feature: 'household-setup'
      },
      'Household setup commands are disabled. Set DATABASE_URL to enable.'
    )
  }

  if (householdConfigurationRepositoryClient && telegramPendingActionRepositoryClient) {
    registerReminderTopicUtilities({
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      promptRepository: telegramPendingActionRepositoryClient.repository,
      financeServiceForHousehold,
      ...(paymentInstructionPublisher ? { paymentInstructionPublisher } : {}),
      logger: getLogger('reminder-utilities')
    })
  }

  if (
    householdConfigurationRepositoryClient &&
    telegramPendingActionRepositoryClient &&
    adHocNotificationService
  ) {
    registerAdHocNotifications({
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      promptRepository: telegramPendingActionRepositoryClient.repository,
      notificationService: adHocNotificationService,
      logger: getLogger('ad-hoc-notifications')
    })
  }

  const scheduledDispatchHandler =
    scheduledDispatchService &&
    adHocNotificationRepositoryClient &&
    householdConfigurationRepositoryClient
      ? createScheduledDispatchHandler({
          scheduledDispatchService,
          adHocNotificationRepository: adHocNotificationRepositoryClient.repository,
          householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
          sendTopicMessage: (input) => telegramTransport.sendTopicMessage(input),
          sendTopicPhoto: (input) => telegramTransport.sendTopicPhoto(input),
          sendDirectMessage: async (input) => {
            await telegramTransport.sendDirectMessage(input)
          },
          financeServiceForHousehold,
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          ...(paymentInstructionPublisher ? { paymentInstructionPublisher } : {}),
          ...(runtime.miniAppUrl
            ? {
                miniAppUrl: runtime.miniAppUrl
              }
            : {}),
          ...(bot.botInfo?.username
            ? {
                botUsername: bot.botInfo.username
              }
            : {}),
          logger: getLogger('scheduler')
        })
      : null

  if (!scheduledDispatchHandler) {
    logger.warn(
      {
        event: 'runtime.feature_disabled',
        feature: 'scheduled-dispatch'
      },
      'Scheduled dispatch is disabled. Configure DATABASE_URL and SCHEDULER_SHARED_SECRET to enable reminder delivery.'
    )
  }

  if (
    runtime.anonymousFeedbackEnabled &&
    householdConfigurationRepositoryClient &&
    telegramPendingActionRepositoryClient
  ) {
    registerAnonymousFeedback({
      bot,
      anonymousFeedbackServiceForHousehold,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      promptRepository: telegramPendingActionRepositoryClient.repository,
      logger: getLogger('anonymous-feedback')
    })
  } else {
    logger.warn(
      {
        event: 'runtime.feature_disabled',
        feature: 'anonymous-feedback'
      },
      'Anonymous feedback is disabled. Set DATABASE_URL to enable household and topic lookups.'
    )
  }

  // Before the agent: a receipt photo in the payments topic is answered here, without AI.
  if (householdConfigurationRepositoryClient && financeServiceRegistry) {
    registerPaymentReceiptPrompts({
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      financeServiceForHousehold,
      logger: getLogger('payment-receipts')
    })
  }

  if (
    runtime.assistantEnabled &&
    openAiClient &&
    householdConfigurationRepositoryClient &&
    telegramPendingActionRepositoryClient
  ) {
    registerAgentActionCallbacks(bot, {
      promptRepository: telegramPendingActionRepositoryClient.repository,
      financeServiceForHousehold,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      onHouseholdFactsChanged: (householdId) => householdContextCache.invalidate(householdId),
      ...(auditNotificationService ? { auditNotificationService } : {}),
      ...(choreRuntime ? { chores: choreRuntime.app } : {}),
      logger: getLogger('agent-actions')
    })

    registerHouseholdAgent(bot, {
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      financeServiceForHousehold,
      promptRepository: telegramPendingActionRepositoryClient.repository,
      client: openAiClient,
      timeoutMs: runtime.assistantTimeoutMs,
      ...(purchaseRepositoryClient
        ? { purchaseRepository: purchaseRepositoryClient.repository }
        : {}),
      notificationDraftPublisher: createNotificationDraftPublisher({
        householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
        promptRepository: telegramPendingActionRepositoryClient.repository
      }),
      ...(topicMessageHistoryRepositoryClient
        ? { historyRepository: topicMessageHistoryRepositoryClient.repository }
        : {}),
      memoryStore: assistantMemoryStore,
      rateLimiter: assistantRateLimiter,
      contextCache: householdContextCache,
      ...(processedBotMessageRepositoryClient
        ? { processedBotMessageRepository: processedBotMessageRepositoryClient.repository }
        : {}),
      wakeClassifier: createOpenAiWakeClassifier(
        openAiClient,
        runtime.assistantTimeoutMs,
        getLogger('wake-gate')
      ),
      ...(choreRuntime ? { chores: choreRuntime.app } : {}),
      logger: getLogger('household-agent')
    })
  } else {
    logger.warn(
      {
        event: 'runtime.feature_disabled',
        feature: 'household-agent'
      },
      'Household agent is disabled. Set DATABASE_URL and OPENAI_API_KEY to enable group chat handling.'
    )
  }

  if (householdConfigurationRepositoryClient && telegramPendingActionRepositoryClient) {
    registerPaymentReminderActions({
      bot,
      householdConfigurationRepository: householdConfigurationRepositoryClient.repository,
      financeServiceForHousehold,
      ...(auditNotificationService ? { auditNotificationService } : {}),
      ...(livePaymentCardService ? { livePaymentCardService } : {}),
      ...(paymentCardRepositoryClient
        ? { paymentCards: paymentCardRepositoryClient.repository }
        : {}),
      ...(overdueDigestService ? { overdueDigests: overdueDigestService } : {}),
      ...(runtime.miniAppUrl ? { miniAppUrl: runtime.miniAppUrl } : {}),
      ...(bot.botInfo?.username ? { botUsername: bot.botInfo.username } : {}),
      logger: getLogger('payment-reminders')
    })
  }

  const server = createBotWebhookServer({
    miniAppChores:
      choreRuntime && householdOnboardingService
        ? choreRuntime.miniAppHandler({
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            allowedOrigins: runtime.miniAppAllowedOrigins
          })
        : undefined,
    webhookPath: runtime.telegramWebhookPath,
    webhookSecret: runtime.telegramWebhookSecret,
    webhookHandler,
    miniAppAuth: householdOnboardingService
      ? createMiniAppAuthHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          logger: getLogger('miniapp-auth')
        })
      : undefined,
    miniAppJoin: householdOnboardingService
      ? createMiniAppJoinHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          ...(membershipNotices ? { membershipNotices } : {}),
          logger: getLogger('miniapp-auth')
        })
      : undefined,
    miniAppDashboard: householdOnboardingService
      ? createMiniAppDashboardHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          financeServiceForHousehold,
          adHocNotificationService: adHocNotificationService!,
          onboardingService: householdOnboardingService,
          ...(householdConfigurationRepositoryClient
            ? {
                householdConfigurationRepository: householdConfigurationRepositoryClient.repository
              }
            : {}),
          logger: getLogger('miniapp-dashboard')
        })
      : undefined,
    miniAppBalanceStatement: householdOnboardingService
      ? createMiniAppBalanceStatementHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          financeServiceForHousehold,
          onboardingService: householdOnboardingService,
          logger: getLogger('miniapp-balance-statement')
        })
      : undefined,
    miniAppUpdateNotification:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppUpdateNotificationHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            adHocNotificationService,
            logger: getLogger('miniapp-notifications')
          })
        : undefined,
    miniAppCancelNotification:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppCancelNotificationHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            adHocNotificationService,
            logger: getLogger('miniapp-notifications')
          })
        : undefined,
    miniAppPendingMembers: householdOnboardingService
      ? createMiniAppPendingMembersHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppApproveMember: householdOnboardingService
      ? createMiniAppApproveMemberHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          ...(membershipNotices ? { membershipNotices } : {}),
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppRejectMember: householdOnboardingService
      ? createMiniAppRejectMemberHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppSettings: householdOnboardingService
      ? createMiniAppSettingsHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpdateSettings: householdOnboardingService
      ? createMiniAppUpdateSettingsHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          onSettingsUpdated: (householdId) => householdContextCache.invalidate(householdId),
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpsertUtilityCategory: householdOnboardingService
      ? createMiniAppUpsertUtilityCategoryHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpsertFact: householdOnboardingService
      ? createMiniAppUpsertFactHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          onFactsUpdated: (householdId) => householdContextCache.invalidate(householdId),
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppDeleteFact: householdOnboardingService
      ? createMiniAppDeleteFactHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          onFactsUpdated: (householdId) => householdContextCache.invalidate(householdId),
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppPromoteMember: householdOnboardingService
      ? createMiniAppPromoteMemberHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppDemoteMember: householdOnboardingService
      ? createMiniAppDemoteMemberHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpdateOwnDisplayName: householdOnboardingService
      ? createMiniAppUpdateOwnDisplayNameHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpdateMemberDisplayName: householdOnboardingService
      ? createMiniAppUpdateMemberDisplayNameHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpdateMemberRentWeight: householdOnboardingService
      ? createMiniAppUpdateMemberRentWeightHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpdateMemberStatus: householdOnboardingService
      ? createMiniAppUpdateMemberStatusHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppUpdateMemberPresenceDays: householdOnboardingService
      ? createMiniAppUpdateMemberPresenceDaysHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          miniAppAdminService: miniAppAdminService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    miniAppBillingCycle: householdOnboardingService
      ? createMiniAppBillingCycleHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppOpenCycle: householdOnboardingService
      ? createMiniAppOpenCycleHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppCloseCycle: householdOnboardingService
      ? createMiniAppCloseCycleHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppRentUpdate: householdOnboardingService
      ? createMiniAppRentUpdateHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppAddUtilityBill: householdOnboardingService
      ? createMiniAppAddUtilityBillHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppSubmitUtilityBill: householdOnboardingService
      ? createMiniAppSubmitUtilityBillHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppUpdateUtilityBill: householdOnboardingService
      ? createMiniAppUpdateUtilityBillHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppDeleteUtilityBill: householdOnboardingService
      ? createMiniAppDeleteUtilityBillHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppAddPurchase:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppAddPurchaseHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            financeServiceForHousehold,
            adHocNotificationService,
            ...(auditNotificationService ? { auditNotificationService } : {}),
            ...(livePaymentCardService ? { livePaymentCardService } : {}),
            ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
            ...(householdConfigurationRepositoryClient
              ? {
                  householdConfigurationRepository:
                    householdConfigurationRepositoryClient.repository
                }
              : {}),
            logger: getLogger('miniapp-billing')
          })
        : undefined,
    miniAppUpdatePurchase:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppUpdatePurchaseHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            financeServiceForHousehold,
            adHocNotificationService,
            ...(auditNotificationService ? { auditNotificationService } : {}),
            ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
            ...(householdConfigurationRepositoryClient
              ? {
                  householdConfigurationRepository:
                    householdConfigurationRepositoryClient.repository
                }
              : {}),
            logger: getLogger('miniapp-billing')
          })
        : undefined,
    miniAppDeletePurchase:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppDeletePurchaseHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            financeServiceForHousehold,
            adHocNotificationService,
            ...(auditNotificationService ? { auditNotificationService } : {}),
            ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
            ...(householdConfigurationRepositoryClient
              ? {
                  householdConfigurationRepository:
                    householdConfigurationRepositoryClient.repository
                }
              : {}),
            logger: getLogger('miniapp-billing')
          })
        : undefined,
    miniAppPurchaseBill:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppPurchaseBillHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            financeServiceForHousehold,
            adHocNotificationService,
            ...(auditNotificationService ? { auditNotificationService } : {}),
            ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
            ...(householdConfigurationRepositoryClient
              ? {
                  householdConfigurationRepository:
                    householdConfigurationRepositoryClient.repository
                }
              : {}),
            logger: getLogger('miniapp-billing')
          })
        : undefined,
    miniAppRepayments: householdOnboardingService
      ? createMiniAppRepaymentsHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold
        })
      : undefined,
    miniAppContributions: householdOnboardingService
      ? createMiniAppContributionsHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold
        })
      : undefined,
    miniAppChipIn: householdOnboardingService
      ? createMiniAppChipInHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
          logger: getLogger('miniapp-chip-in')
        })
      : undefined,
    miniAppPurchaseReview: householdOnboardingService
      ? createMiniAppPurchaseReviewHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          ...(purchaseTopicNoticeService ? { purchaseTopicNoticeService } : {}),
          followUp: {
            // Not awaited by the request: the decision is saved, and the tick repeats
            // whatever fails here.
            changed: ({ householdId }) => followUpReview(householdId),
            objected: (input) => void purchaseReviewNotifier?.objected(input)
          },
          logger: getLogger('miniapp-purchase-review')
        })
      : undefined,
    miniAppAddPayment:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppAddPaymentHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            financeServiceForHousehold,
            adHocNotificationService,
            ...(auditNotificationService ? { auditNotificationService } : {}),
            ...(livePaymentCardService ? { livePaymentCardService } : {}),
            ...(householdConfigurationRepositoryClient
              ? {
                  householdConfigurationRepository:
                    householdConfigurationRepositoryClient.repository
                }
              : {}),
            logger: getLogger('miniapp-billing')
          })
        : undefined,
    miniAppRefreshUtilityPlan: householdOnboardingService
      ? createMiniAppRefreshUtilityPlanHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppClosePaymentPeriod:
      householdOnboardingService && adHocNotificationService
        ? createMiniAppClosePaymentPeriodHandler({
            allowedOrigins: runtime.miniAppAllowedOrigins,
            botToken: runtime.telegramBotToken,
            onboardingService: householdOnboardingService,
            financeServiceForHousehold,
            adHocNotificationService,
            ...(auditNotificationService ? { auditNotificationService } : {}),
            ...(livePaymentCardService ? { livePaymentCardService } : {}),
            ...(householdConfigurationRepositoryClient
              ? {
                  householdConfigurationRepository:
                    householdConfigurationRepositoryClient.repository
                }
              : {}),
            logger: getLogger('miniapp-billing')
          })
        : undefined,
    miniAppUpdatePayment: householdOnboardingService
      ? createMiniAppUpdatePaymentHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppDeletePayment: householdOnboardingService
      ? createMiniAppDeletePaymentHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppResolveUtilityPlan: householdOnboardingService
      ? createMiniAppResolveUtilityPlanHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppRecordUtilityVendorPayment: householdOnboardingService
      ? createMiniAppRecordUtilityVendorPaymentHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppDeleteUtilityVendorPayment: householdOnboardingService
      ? createMiniAppDeleteUtilityVendorPaymentHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          financeServiceForHousehold,
          ...(auditNotificationService ? { auditNotificationService } : {}),
          ...(livePaymentCardService ? { livePaymentCardService } : {}),
          logger: getLogger('miniapp-billing')
        })
      : undefined,
    miniAppLocalePreference: householdOnboardingService
      ? createMiniAppLocalePreferenceHandler({
          allowedOrigins: runtime.miniAppAllowedOrigins,
          botToken: runtime.telegramBotToken,
          onboardingService: householdOnboardingService,
          localePreferenceService: localePreferenceService!,
          logger: getLogger('miniapp-admin')
        })
      : undefined,
    scheduler:
      scheduledDispatchHandler && runtime.schedulerSharedSecret
        ? {
            pathPrefix: '/jobs',
            authorize: createSchedulerRequestAuthorizer({
              sharedSecret: runtime.schedulerSharedSecret
            }).authorize,
            handler: async (request, jobPath) => {
              if (jobPath === 'dispatch-due') {
                await runBackgroundTick()
                return scheduledDispatchHandler.handleDueDispatches(request)
              }

              if (jobPath.startsWith('dispatch/')) {
                return scheduledDispatchHandler.handle(request, jobPath.slice('dispatch/'.length))
              }

              return new Response('Not Found', { status: 404 })
            }
          }
        : undefined
  })

  if (scheduledDispatchService) {
    // A database hiccup here must not crash-loop the bot. Without this reconcile
    // there may be no reminder left to send, so the tick retries it until it works.
    await runIsolatedJob('reconcile_reminders', async () => {
      await scheduledDispatchService.reconcileAllBuiltInDispatches()
      builtInRemindersReconciled = true
    })
  }

  // Poll for due dispatches in-process too: delivery is claimed per dispatch, so this
  // and the scheduler service calling /jobs/dispatch-due never send one twice.
  if (scheduledDispatchHandler) {
    if (wrappedService) {
      const cancel = wrappedService.scheduleStarts(runWrapped)
      shutdownTasks.push(async () => cancel())
    }
    const schedulerLogger = getLogger('scheduler')
    const intervalMs = runtime.schedulerPollIntervalMs
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let stopped = false

    const tick = async () => {
      try {
        await runBackgroundTick()
        await scheduledDispatchHandler.handleDueDispatches(
          new Request('http://internal/jobs/dispatch-due?limit=25')
        )
      } catch (error) {
        schedulerLogger.error(
          {
            event: 'scheduler.in_process_tick_failed',
            error: error instanceof Error ? error.message : String(error)
          },
          'In-process scheduled dispatch poll failed'
        )
      } finally {
        if (!stopped) {
          pollTimer = setTimeout(() => void tick(), intervalMs)
        }
      }
    }

    pollTimer = setTimeout(() => void tick(), intervalMs)
    shutdownTasks.push(async () => {
      stopped = true
      if (pollTimer) {
        clearTimeout(pollTimer)
      }
    })

    schedulerLogger.info(
      { event: 'scheduler.in_process_poller_started', intervalMs },
      'In-process scheduled dispatch poller started'
    )
  }

  // Without a scheduler (local development) nothing else drives the background tick,
  // and chores would never be posted.
  if (choreRuntime && !runtime.scheduledDispatchEnabled) {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      await runIsolatedJob('chores', () => choreRuntime.tick())
      if (!stopped) timer = setTimeout(() => void tick(), 60_000)
    }
    timer = setTimeout(() => void tick(), 1000)
    shutdownTasks.push(async () => {
      stopped = true
      clearTimeout(timer)
    })
  }

  return {
    // Repository-call counts are not SQL statement counts; summed concurrent call
    // times can exceed wall time. Both help identify where a slow request waits.
    fetch: async (request) => {
      const startedAt = performance.now()
      const url = new URL(request.url)
      if (url.pathname === '/healthz') {
        return server.fetch(request)
      }

      const { result, metrics } = await withQueryMetrics(() => server.fetch(request))
      const durationMs = Math.round(performance.now() - startedAt)
      logger.info(
        {
          event: 'http.request_handled',
          method: request.method,
          path: url.pathname,
          status: result.status,
          durationMs,
          ...metrics
        },
        'Handled request'
      )

      return url.pathname.startsWith('/api/miniapp/')
        ? withMiniAppTiming(result, durationMs, metrics)
        : result
    },
    runtime,
    runBackgroundTick,
    shutdown: async () => {
      await Promise.allSettled(shutdownTasks.map((close) => close()))
    }
  }
}

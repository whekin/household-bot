import type { HouseholdOnboardingService, MiniAppAdminService } from '@household/application'
import { aiBudgetMode, type AiBudgetState } from '@household/domain'
import type { Logger } from '@household/observability'
import {
  HOUSEHOLD_MEMBER_LIFECYCLE_STATUSES,
  type HouseholdBillingSettingsRecord,
  type HouseholdFactRecord,
  type HouseholdMemberLifecycleStatus,
  type HouseholdNotificationSettingsRecord
} from '@household/ports'
import type { MiniAppSessionResult } from './miniapp-auth'

import type { MembershipNotices } from './membership-notices'
import {
  allowedMiniAppOrigin,
  createMiniAppSessionService,
  miniAppErrorResponse,
  miniAppJsonResponse,
  readMiniAppRequestPayload
} from './miniapp-auth'

async function readApprovalPayload(request: Request): Promise<{
  initData: string
  pendingTelegramUserId: string
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { pendingTelegramUserId?: string }
  try {
    parsed = JSON.parse(text) as { pendingTelegramUserId?: string }
  } catch {
    throw new Error('Invalid JSON body')
  }

  const pendingTelegramUserId = parsed.pendingTelegramUserId?.trim()
  if (!pendingTelegramUserId) {
    throw new Error('Missing pendingTelegramUserId')
  }

  return {
    initData: payload.initData,
    pendingTelegramUserId
  }
}

async function readSettingsUpdatePayload(request: Request): Promise<{
  initData: string
  householdName?: string
  settlementCurrency?: string
  paymentBalanceAdjustmentPolicy?: string
  purchaseReviewEnabled?: boolean
  rentAmountMajor?: string
  rentCurrency?: string
  rentDueDay?: number
  rentWarningDay?: number
  utilitiesDueDay?: number
  utilitiesReminderDay?: number
  preferredUtilityPayerMemberId?: string | null
  timezone?: string
  rentPaymentDestinations?: unknown
  assistantContext?: string
  assistantTone?: string
  aiMainModel?: string
  aiMonthlyLimitUsd?: string
  notificationSettings?: {
    periodEvents?: boolean
    planEvents?: boolean
    purchaseEvents?: boolean
    paymentEvents?: boolean
  }
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: {
    householdName?: string
    settlementCurrency?: string
    paymentBalanceAdjustmentPolicy?: string
    purchaseReviewEnabled?: boolean
    rentAmountMajor?: string
    rentCurrency?: string
    rentDueDay?: number
    rentWarningDay?: number
    utilitiesDueDay?: number
    utilitiesReminderDay?: number
    preferredUtilityPayerMemberId?: string | null
    timezone?: string
    rentPaymentDestinations?: unknown
    assistantContext?: string
    assistantTone?: string
    aiMainModel?: string
    aiMonthlyLimitUsd?: string
    notificationSettings?: {
      periodEvents?: boolean
      planEvents?: boolean
      purchaseEvents?: boolean
      paymentEvents?: boolean
    }
  }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  const days = [
    parsed.rentDueDay,
    parsed.rentWarningDay,
    parsed.utilitiesDueDay,
    parsed.utilitiesReminderDay
  ]
  if (
    days.some((day) => day !== undefined && typeof day !== 'number') ||
    (parsed.timezone !== undefined && typeof parsed.timezone !== 'string')
  ) {
    throw new Error('Invalid billing settings fields')
  }

  return {
    initData: payload.initData,
    ...(typeof parsed.householdName === 'string'
      ? {
          householdName: parsed.householdName
        }
      : {}),
    ...(typeof parsed.rentAmountMajor === 'string'
      ? {
          rentAmountMajor: parsed.rentAmountMajor
        }
      : {}),
    ...(typeof parsed.settlementCurrency === 'string'
      ? {
          settlementCurrency: parsed.settlementCurrency
        }
      : {}),
    ...(typeof parsed.paymentBalanceAdjustmentPolicy === 'string'
      ? {
          paymentBalanceAdjustmentPolicy: parsed.paymentBalanceAdjustmentPolicy
        }
      : {}),
    ...(typeof parsed.purchaseReviewEnabled === 'boolean'
      ? { purchaseReviewEnabled: parsed.purchaseReviewEnabled }
      : {}),
    ...(typeof parsed.rentCurrency === 'string'
      ? {
          rentCurrency: parsed.rentCurrency
        }
      : {}),
    ...(typeof parsed.assistantContext === 'string'
      ? {
          assistantContext: parsed.assistantContext
        }
      : {}),
    ...(typeof parsed.assistantTone === 'string'
      ? {
          assistantTone: parsed.assistantTone
        }
      : {}),
    ...(typeof parsed.aiMainModel === 'string' ? { aiMainModel: parsed.aiMainModel } : {}),
    ...(typeof parsed.aiMonthlyLimitUsd === 'string'
      ? { aiMonthlyLimitUsd: parsed.aiMonthlyLimitUsd }
      : {}),
    ...(parsed.rentPaymentDestinations !== undefined
      ? {
          rentPaymentDestinations: parsed.rentPaymentDestinations
        }
      : {}),
    ...(parsed.notificationSettings !== null &&
    parsed.notificationSettings !== undefined &&
    typeof parsed.notificationSettings === 'object'
      ? {
          notificationSettings: {
            ...(typeof parsed.notificationSettings.periodEvents === 'boolean'
              ? {
                  periodEvents: parsed.notificationSettings.periodEvents
                }
              : {}),
            ...(typeof parsed.notificationSettings.planEvents === 'boolean'
              ? {
                  planEvents: parsed.notificationSettings.planEvents
                }
              : {}),
            ...(typeof parsed.notificationSettings.purchaseEvents === 'boolean'
              ? {
                  purchaseEvents: parsed.notificationSettings.purchaseEvents
                }
              : {}),
            ...(typeof parsed.notificationSettings.paymentEvents === 'boolean'
              ? {
                  paymentEvents: parsed.notificationSettings.paymentEvents
                }
              : {})
          }
        }
      : {}),
    ...(parsed.rentDueDay !== undefined ? { rentDueDay: parsed.rentDueDay } : {}),
    ...(parsed.rentWarningDay !== undefined ? { rentWarningDay: parsed.rentWarningDay } : {}),
    ...(parsed.utilitiesDueDay !== undefined ? { utilitiesDueDay: parsed.utilitiesDueDay } : {}),
    ...(parsed.utilitiesReminderDay !== undefined
      ? { utilitiesReminderDay: parsed.utilitiesReminderDay }
      : {}),
    ...(parsed.preferredUtilityPayerMemberId === null ||
    typeof parsed.preferredUtilityPayerMemberId === 'string'
      ? {
          preferredUtilityPayerMemberId: parsed.preferredUtilityPayerMemberId
        }
      : {}),
    ...(parsed.timezone !== undefined ? { timezone: parsed.timezone } : {})
  }
}

async function readFactPayload(request: Request): Promise<{
  initData: string
  key?: string
  title?: string
  body?: string
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { key?: string; title?: string; body?: string }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  return {
    initData: payload.initData,
    ...(typeof parsed.key === 'string' ? { key: parsed.key } : {}),
    ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
    ...(typeof parsed.body === 'string' ? { body: parsed.body } : {})
  }
}

async function readUtilityCategoryPayload(request: Request): Promise<{
  initData: string
  slug?: string
  name: string
  sortOrder: number
  isActive: boolean
  providerName?: string | null
  customerNumber?: string | null
  paymentLink?: string | null
  note?: string | null
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: {
    slug?: string
    name?: string
    sortOrder?: number
    isActive?: boolean
    providerName?: string | null
    customerNumber?: string | null
    paymentLink?: string | null
    note?: string | null
  }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  if (
    typeof parsed.name !== 'string' ||
    typeof parsed.sortOrder !== 'number' ||
    typeof parsed.isActive !== 'boolean'
  ) {
    throw new Error('Missing utility category fields')
  }

  return {
    initData: payload.initData,
    ...(typeof parsed.slug === 'string' && parsed.slug.trim().length > 0
      ? {
          slug: parsed.slug.trim()
        }
      : {}),
    name: parsed.name,
    sortOrder: parsed.sortOrder,
    isActive: parsed.isActive,
    ...(typeof parsed.providerName === 'string' || parsed.providerName === null
      ? { providerName: parsed.providerName ?? null }
      : {}),
    ...(typeof parsed.customerNumber === 'string' || parsed.customerNumber === null
      ? { customerNumber: parsed.customerNumber ?? null }
      : {}),
    ...(typeof parsed.paymentLink === 'string' || parsed.paymentLink === null
      ? { paymentLink: parsed.paymentLink ?? null }
      : {}),
    ...(typeof parsed.note === 'string' || parsed.note === null
      ? { note: parsed.note ?? null }
      : {})
  }
}

async function readPromoteMemberPayload(request: Request): Promise<{
  initData: string
  memberId: string
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { memberId?: string }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  const memberId = parsed.memberId?.trim()
  if (!memberId) {
    throw new Error('Missing memberId')
  }

  return {
    initData: payload.initData,
    memberId
  }
}

async function readDisplayNamePayload(request: Request): Promise<{
  initData: string
  displayName: string
  memberId?: string
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { memberId?: string; displayName?: string }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  const displayName = parsed.displayName?.trim()
  if (!displayName) {
    throw new Error('Missing displayName')
  }

  return {
    initData: payload.initData,
    displayName,
    ...(typeof parsed.memberId === 'string' && parsed.memberId.trim().length > 0
      ? {
          memberId: parsed.memberId.trim()
        }
      : {})
  }
}

async function readRentWeightPayload(request: Request): Promise<{
  initData: string
  memberId: string
  rentShareWeight: number
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { memberId?: string; rentShareWeight?: number }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  const memberId = parsed.memberId?.trim()
  if (!memberId || typeof parsed.rentShareWeight !== 'number') {
    throw new Error('Missing member rent weight fields')
  }

  return {
    initData: payload.initData,
    memberId,
    rentShareWeight: parsed.rentShareWeight
  }
}

async function readMemberStatusPayload(request: Request): Promise<{
  initData: string
  memberId: string
  status: HouseholdMemberLifecycleStatus
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { memberId?: string; status?: string }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  const memberId = parsed.memberId?.trim()
  const status = parsed.status?.trim().toLowerCase()
  if (!memberId || !status) {
    throw new Error('Missing member status fields')
  }

  if (!(HOUSEHOLD_MEMBER_LIFECYCLE_STATUSES as readonly string[]).includes(status)) {
    throw new Error('Invalid member status')
  }

  return {
    initData: payload.initData,
    memberId,
    status: status as HouseholdMemberLifecycleStatus
  }
}

async function readMemberPresenceDaysPayload(request: Request): Promise<{
  initData: string
  memberId: string
  period: string
  daysPresent: number
}> {
  const clonedRequest = request.clone()
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    throw new Error('Missing initData')
  }

  const text = await clonedRequest.text()
  let parsed: { memberId?: string; period?: string; daysPresent?: number }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Invalid JSON body')
  }

  const memberId = parsed.memberId?.trim()
  const period = parsed.period?.trim()
  const daysPresent = parsed.daysPresent
  if (!memberId || !period || !Number.isInteger(daysPresent)) {
    throw new Error('Missing member presence days fields')
  }

  return {
    initData: payload.initData,
    memberId,
    period,
    daysPresent: Number(daysPresent)
  }
}

function serializeBillingSettings(settings: HouseholdBillingSettingsRecord) {
  return {
    householdId: settings.householdId,
    settlementCurrency: settings.settlementCurrency,
    paymentBalanceAdjustmentPolicy: settings.paymentBalanceAdjustmentPolicy ?? 'utilities',
    purchaseReviewEnabled: settings.purchaseReviewEnabled ?? false,
    rentAmountMinor: settings.rentAmountMinor?.toString() ?? null,
    rentCurrency: settings.rentCurrency,
    rentDueDay: settings.rentDueDay,
    rentWarningDay: settings.rentWarningDay,
    utilitiesDueDay: settings.utilitiesDueDay,
    utilitiesReminderDay: settings.utilitiesReminderDay,
    preferredUtilityPayerMemberId: settings.preferredUtilityPayerMemberId,
    timezone: settings.timezone,
    rentPaymentDestinations: settings.rentPaymentDestinations ?? null
  }
}

function serializeAiBudget(state: AiBudgetState) {
  return {
    mainModel: state.mainModel,
    monthlyLimitMicroUsd: state.monthlyLimitMicroUsd.toString(),
    monthSpentMicroUsd: state.monthSpentMicroUsd.toString(),
    mode: aiBudgetMode(state)
  }
}

function serializeAssistantConfig(config: {
  householdId: string
  assistantContext: string | null
  assistantTone: string | null
}) {
  return {
    householdId: config.householdId,
    assistantContext: config.assistantContext,
    assistantTone: config.assistantTone
  }
}

async function authenticateFactAdmin(
  sessionService: ReturnType<typeof createMiniAppSessionService>,
  initData: string,
  origin: string | undefined
): Promise<Response | NonNullable<MiniAppSessionResult['member']>> {
  const session = await sessionService.authenticate({ initData })
  if (!session) {
    return miniAppJsonResponse({ ok: false, error: 'Invalid Telegram init data' }, 401, origin)
  }

  if (
    !session.authorized ||
    !session.member ||
    session.member.status !== 'active' ||
    !session.member.isAdmin
  ) {
    return miniAppJsonResponse(
      { ok: false, error: 'Admin access required for active household members' },
      403,
      origin
    )
  }

  return session.member
}

function factRejectionMessage(
  reason: 'not_admin' | 'invalid_fact' | 'fact_limit_reached' | 'unsupported'
): string {
  switch (reason) {
    case 'not_admin':
      return 'Admin access required'
    case 'fact_limit_reached':
      return 'Household fact limit reached'
    case 'unsupported':
      return 'Household facts are not available'
    case 'invalid_fact':
      return 'Invalid household fact'
  }
}

function factRejectionStatus(
  reason: 'not_admin' | 'invalid_fact' | 'fact_limit_reached' | 'unsupported'
): number {
  if (reason === 'not_admin') {
    return 403
  }
  return reason === 'unsupported' ? 501 : 400
}

function serializeFact(fact: HouseholdFactRecord) {
  return {
    key: fact.key,
    title: fact.title,
    body: fact.body,
    updatedAt: fact.updatedAt.toString()
  }
}

function serializeNotificationSettings(settings: HouseholdNotificationSettingsRecord) {
  return {
    householdId: settings.householdId,
    periodEvents: settings.periodEvents,
    planEvents: settings.planEvents,
    purchaseEvents: settings.purchaseEvents,
    paymentEvents: settings.paymentEvents
  }
}

async function authenticateAdminSession(
  request: Request,
  sessionService: ReturnType<typeof createMiniAppSessionService>,
  origin: string | undefined
): Promise<
  | Response
  | {
      member: NonNullable<MiniAppSessionResult['member']>
    }
> {
  const payload = await readMiniAppRequestPayload(request)
  if (!payload.initData) {
    return miniAppJsonResponse({ ok: false, error: 'Missing initData' }, 400, origin)
  }

  const session = await sessionService.authenticate(payload)
  if (!session) {
    return miniAppJsonResponse({ ok: false, error: 'Invalid Telegram init data' }, 401, origin)
  }

  if (!session.authorized || !session.member) {
    return miniAppJsonResponse(
      { ok: false, error: 'Admin access required for active household members' },
      403,
      origin
    )
  }

  if (session.member.status !== 'active' || !session.member.isAdmin) {
    return miniAppJsonResponse(
      { ok: false, error: 'Admin access required for active household members' },
      403,
      origin
    )
  }

  return {
    member: session.member
  }
}

export function createMiniAppPendingMembersHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readMiniAppRequestPayload(request)
        if (!payload.initData) {
          return miniAppJsonResponse({ ok: false, error: 'Missing initData' }, 400, origin)
        }

        const session = await sessionService.authenticate(payload)
        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.listPendingMembers({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            members: result.members
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppSettingsHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const auth = await authenticateAdminSession(request, sessionService, origin)
        if (auth instanceof Response) {
          return auth
        }
        const { member } = auth

        const result = await options.miniAppAdminService.getSettings({
          householdId: member.householdId,
          actorIsAdmin: member.isAdmin
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse({ ok: false, error: 'Admin access required' }, 403, origin)
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            householdName: result.householdName,
            settings: serializeBillingSettings(result.settings),
            assistantConfig: serializeAssistantConfig(result.assistantConfig),
            notificationSettings: serializeNotificationSettings(result.notificationSettings),
            topics: result.topics,
            categories: result.categories,
            facts: result.facts.map(serializeFact),
            members: result.members,
            aiBudget: result.aiBudget && serializeAiBudget(result.aiBudget)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateSettingsHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  onSettingsUpdated?: (householdId: string) => void
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readSettingsUpdatePayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.updateSettings({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          ...(payload.householdName !== undefined
            ? {
                householdName: payload.householdName
              }
            : {}),
          ...(payload.settlementCurrency
            ? {
                settlementCurrency: payload.settlementCurrency
              }
            : {}),
          ...(payload.paymentBalanceAdjustmentPolicy
            ? {
                paymentBalanceAdjustmentPolicy: payload.paymentBalanceAdjustmentPolicy
              }
            : {}),
          ...(payload.purchaseReviewEnabled !== undefined
            ? { purchaseReviewEnabled: payload.purchaseReviewEnabled }
            : {}),
          ...(payload.rentAmountMajor !== undefined
            ? {
                rentAmountMajor: payload.rentAmountMajor
              }
            : {}),
          ...(payload.rentCurrency
            ? {
                rentCurrency: payload.rentCurrency
              }
            : {}),
          ...(payload.rentDueDay !== undefined ? { rentDueDay: payload.rentDueDay } : {}),
          ...(payload.rentWarningDay !== undefined
            ? { rentWarningDay: payload.rentWarningDay }
            : {}),
          ...(payload.utilitiesDueDay !== undefined
            ? { utilitiesDueDay: payload.utilitiesDueDay }
            : {}),
          ...(payload.utilitiesReminderDay !== undefined
            ? { utilitiesReminderDay: payload.utilitiesReminderDay }
            : {}),
          ...(payload.preferredUtilityPayerMemberId !== undefined
            ? {
                preferredUtilityPayerMemberId: payload.preferredUtilityPayerMemberId
              }
            : {}),
          ...(payload.timezone !== undefined ? { timezone: payload.timezone } : {}),
          ...(payload.rentPaymentDestinations !== undefined
            ? {
                rentPaymentDestinations: payload.rentPaymentDestinations
              }
            : {}),
          ...(payload.assistantContext !== undefined
            ? {
                assistantContext: payload.assistantContext
              }
            : {}),
          ...(payload.assistantTone !== undefined
            ? {
                assistantTone: payload.assistantTone
              }
            : {}),
          ...(payload.aiMainModel !== undefined ? { aiMainModel: payload.aiMainModel } : {}),
          ...(payload.aiMonthlyLimitUsd !== undefined
            ? { aiMonthlyLimitUsd: payload.aiMonthlyLimitUsd }
            : {}),
          ...(payload.notificationSettings !== undefined
            ? {
                notificationSettings: payload.notificationSettings
              }
            : {})
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'invalid_settings'
                  ? 'Invalid billing settings'
                  : 'Admin access required'
            },
            result.reason === 'invalid_settings' ? 400 : 403,
            origin
          )
        }

        options.onSettingsUpdated?.(session.member.householdId)

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            householdName: result.householdName,
            settings: serializeBillingSettings(result.settings),
            assistantConfig: serializeAssistantConfig(result.assistantConfig),
            notificationSettings: serializeNotificationSettings(result.notificationSettings)
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpsertUtilityCategoryHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readUtilityCategoryPayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.upsertUtilityCategory({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          ...(payload.slug
            ? {
                slug: payload.slug
              }
            : {}),
          name: payload.name,
          sortOrder: payload.sortOrder,
          isActive: payload.isActive,
          ...(payload.providerName !== undefined ? { providerName: payload.providerName } : {}),
          ...(payload.customerNumber !== undefined
            ? { customerNumber: payload.customerNumber }
            : {}),
          ...(payload.paymentLink !== undefined ? { paymentLink: payload.paymentLink } : {}),
          ...(payload.note !== undefined ? { note: payload.note } : {})
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'invalid_category'
                  ? 'Invalid utility category'
                  : 'Admin access required'
            },
            result.reason === 'invalid_category' ? 400 : 403,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            category: result.category
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpsertFactHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  onFactsUpdated?: (householdId: string) => void
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readFactPayload(request)
        const member = await authenticateFactAdmin(sessionService, payload.initData, origin)
        if (member instanceof Response) {
          return member
        }

        const result = await options.miniAppAdminService.upsertFact({
          householdId: member.householdId,
          actorIsAdmin: member.isAdmin,
          ...(payload.key !== undefined ? { key: payload.key } : {}),
          title: payload.title ?? '',
          body: payload.body ?? ''
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            { ok: false, error: factRejectionMessage(result.reason) },
            factRejectionStatus(result.reason),
            origin
          )
        }

        options.onFactsUpdated?.(member.householdId)

        return miniAppJsonResponse(
          { ok: true, authorized: true, fact: serializeFact(result.fact) },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppDeleteFactHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  onFactsUpdated?: (householdId: string) => void
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readFactPayload(request)
        const member = await authenticateFactAdmin(sessionService, payload.initData, origin)
        if (member instanceof Response) {
          return member
        }

        const result = await options.miniAppAdminService.deleteFact({
          householdId: member.householdId,
          actorIsAdmin: member.isAdmin,
          key: payload.key ?? ''
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            { ok: false, error: factRejectionMessage(result.reason) },
            factRejectionStatus(result.reason),
            origin
          )
        }

        options.onFactsUpdated?.(member.householdId)

        return miniAppJsonResponse(
          { ok: true, authorized: true, deleted: result.deleted },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppPromoteMemberHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readPromoteMemberPayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.promoteMemberToAdmin({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          memberId: payload.memberId
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'member_not_found' ? 'Member not found' : 'Admin access required'
            },
            result.reason === 'member_not_found' ? 404 : 403,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppDemoteMemberHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readPromoteMemberPayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.demoteMemberFromAdmin({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          memberId: payload.memberId
        })

        if (result.status === 'rejected') {
          const status =
            result.reason === 'member_not_found' ? 404 : result.reason === 'last_admin' ? 409 : 403
          const error =
            result.reason === 'member_not_found'
              ? 'Member not found'
              : result.reason === 'last_admin'
                ? 'Cannot remove the last household admin'
                : 'Admin access required'

          return miniAppJsonResponse({ ok: false, error }, status, origin)
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateOwnDisplayNameHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readDisplayNamePayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (!session || !session.authorized || !session.member) {
          return miniAppJsonResponse(
            { ok: false, error: 'Active household membership required' },
            session ? 403 : 401,
            origin
          )
        }

        const result = await options.miniAppAdminService.updateOwnDisplayName({
          householdId: session.member.householdId,
          actorMemberId: session.member.id,
          displayName: payload.displayName
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'invalid_display_name'
                  ? 'Invalid display name'
                  : 'Member not found'
            },
            result.reason === 'invalid_display_name' ? 400 : 404,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateMemberRentWeightHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readRentWeightPayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.updateMemberRentShareWeight({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          memberId: payload.memberId,
          rentShareWeight: payload.rentShareWeight
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'invalid_weight'
                  ? 'Invalid rent share weight'
                  : result.reason === 'member_not_found'
                    ? 'Member not found'
                    : 'Admin access required'
            },
            result.reason === 'invalid_weight'
              ? 400
              : result.reason === 'member_not_found'
                ? 404
                : 403,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateMemberDisplayNameHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readDisplayNamePayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (
          !session ||
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            session ? 403 : 401,
            origin
          )
        }

        if (!payload.memberId) {
          return miniAppJsonResponse({ ok: false, error: 'Missing memberId' }, 400, origin)
        }

        const result = await options.miniAppAdminService.updateMemberDisplayName({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          memberId: payload.memberId,
          displayName: payload.displayName
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'invalid_display_name'
                  ? 'Invalid display name'
                  : result.reason === 'member_not_found'
                    ? 'Member not found'
                    : 'Admin access required'
            },
            result.reason === 'invalid_display_name'
              ? 400
              : result.reason === 'member_not_found'
                ? 404
                : 403,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateMemberStatusHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readMemberStatusPayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (
          !session ||
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            session ? 403 : 401,
            origin
          )
        }

        const result = await options.miniAppAdminService.updateMemberStatus({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          memberId: payload.memberId,
          status: payload.status
        })

        if (result.status === 'rejected') {
          return miniAppJsonResponse(
            {
              ok: false,
              error:
                result.reason === 'member_not_found' ? 'Member not found' : 'Admin access required'
            },
            result.reason === 'member_not_found' ? 404 : 403,
            origin
          )
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppUpdateMemberPresenceDaysHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readMemberPresenceDaysPayload(request)
        const session = await sessionService.authenticate({
          initData: payload.initData
        })

        if (
          !session ||
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            session ? 403 : 401,
            origin
          )
        }

        const result = await options.miniAppAdminService.updateMemberPresenceDays({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          memberId: payload.memberId,
          period: payload.period,
          daysPresent: payload.daysPresent
        })

        if (result.status === 'rejected') {
          const status =
            result.reason === 'member_not_found'
              ? 404
              : result.reason === 'invalid_days'
                ? 400
                : 403
          const error =
            result.reason === 'member_not_found'
              ? 'Member not found'
              : result.reason === 'invalid_days'
                ? 'Invalid presence days value'
                : 'Admin access required'

          return miniAppJsonResponse({ ok: false, error }, status, origin)
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            presenceDays: result.presenceDays
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppApproveMemberHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  membershipNotices?: Pick<MembershipNotices, 'approved'>
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readApprovalPayload(request)

        const session = await sessionService.authenticate({
          initData: payload.initData
        })
        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.approvePendingMember({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          pendingTelegramUserId: payload.pendingTelegramUserId
        })

        if (result.status === 'rejected') {
          const status = result.reason === 'pending_not_found' ? 404 : 403
          const error =
            result.reason === 'pending_not_found'
              ? 'Pending member not found'
              : 'Admin access required'

          return miniAppJsonResponse({ ok: false, error }, status, origin)
        }

        void options.membershipNotices?.approved(result.member)
        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true,
            member: result.member
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

export function createMiniAppRejectMemberHandler(options: {
  allowedOrigins: readonly string[]
  botToken: string
  onboardingService: HouseholdOnboardingService
  miniAppAdminService: MiniAppAdminService
  logger?: Logger
}): {
  handler: (request: Request) => Promise<Response>
} {
  const sessionService = createMiniAppSessionService({
    botToken: options.botToken,
    onboardingService: options.onboardingService
  })

  return {
    handler: async (request) => {
      const origin = allowedMiniAppOrigin(request, options.allowedOrigins)

      if (request.method === 'OPTIONS') {
        return miniAppJsonResponse({ ok: true }, 204, origin)
      }

      if (request.method !== 'POST') {
        return miniAppJsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, origin)
      }

      try {
        const payload = await readApprovalPayload(request)

        const session = await sessionService.authenticate({
          initData: payload.initData
        })
        if (!session) {
          return miniAppJsonResponse(
            { ok: false, error: 'Invalid Telegram init data' },
            401,
            origin
          )
        }

        if (
          !session.authorized ||
          !session.member ||
          session.member.status !== 'active' ||
          !session.member.isAdmin
        ) {
          return miniAppJsonResponse(
            { ok: false, error: 'Admin access required for active household members' },
            403,
            origin
          )
        }

        const result = await options.miniAppAdminService.rejectPendingMember({
          householdId: session.member.householdId,
          actorIsAdmin: session.member.isAdmin,
          pendingTelegramUserId: payload.pendingTelegramUserId
        })

        if (result.status === 'rejected') {
          const status = result.reason === 'pending_not_found' ? 404 : 403
          const error =
            result.reason === 'pending_not_found'
              ? 'Pending member not found'
              : 'Admin access required'

          return miniAppJsonResponse({ ok: false, error }, status, origin)
        }

        return miniAppJsonResponse(
          {
            ok: true,
            authorized: true
          },
          200,
          origin
        )
      } catch (error) {
        return miniAppErrorResponse(error, origin, options.logger)
      }
    }
  }
}

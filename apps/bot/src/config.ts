import { Temporal } from '@household/domain'
import type { WrappedQuoteApproval } from '@household/ports'

import { WRAPPED_GIT_STATS } from './wrapped-git-stats'

export interface BotRuntimeConfig {
  port: number
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  telegramBotToken: string
  telegramWebhookSecret: string
  telegramWebhookPath: string
  databaseUrl?: string
  financeCommandsEnabled: boolean
  anonymousFeedbackEnabled: boolean
  assistantEnabled: boolean
  miniAppAllowedOrigins: readonly string[]
  miniAppAuthEnabled: boolean
  schedulerSharedSecret?: string
  // Telegram user who gets a DM for every error the bot logs (the operator).
  opsAlertTelegramUserId?: string
  // Reminders and other scheduled messages: on with a database and the shared secret
  // the scheduler service calls /jobs with. The bot also polls for due ones itself.
  scheduledDispatchEnabled: boolean
  schedulerPollIntervalMs: number
  openaiApiKey?: string
  assistantTimeoutMs: number
  assistantMemoryMaxTurns: number
  assistantRateLimitBurst: number
  assistantRateLimitBurstWindowMs: number
  miniAppUrl?: string
  // When the New Year post goes out (HOUSEBOT-093); without it, it does not.
  newYearWrappedAt?: Temporal.Instant
  newYearGreetingAt?: Temporal.Instant
  newYearWrappedQuoteApprovals: readonly WrappedQuoteApproval[]
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return 3000
  }

  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid PORT value: ${raw}`)
  }

  return parsed
}

function parseLogLevel(raw: string | undefined): 'debug' | 'info' | 'warn' | 'error' {
  if (raw === undefined) {
    return 'info'
  }

  const normalized = raw.trim().toLowerCase()

  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error'
  ) {
    return normalized
  }

  throw new Error(`Invalid LOG_LEVEL value: ${raw}`)
}

function requireValue(value: string | undefined, key: string): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`${key} environment variable is required`)
  }

  return value
}

function parseOptionalValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

function parseOptionalCsv(value: string | undefined): readonly string[] {
  const trimmed = value?.trim()

  if (!trimmed) {
    return []
  }

  return trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function parsePositiveInteger(raw: string | undefined, fallback: number, key: string): number {
  if (raw === undefined) {
    return fallback
  }

  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${key} value: ${raw}`)
  }

  return parsed
}

function parseOptionalInstant(raw: string | undefined, key: string): Temporal.Instant | undefined {
  const value = parseOptionalValue(raw)
  if (value === undefined) {
    return undefined
  }

  try {
    return Temporal.Instant.from(value)
  } catch {
    throw new Error(
      `Invalid ${key} value: ${value}. Use a date and time with an offset, such as 2026-12-31T18:00:00+04:00`
    )
  }
}

function parseQuoteApprovals(raw: string | undefined): WrappedQuoteApproval[] {
  const entries = parseOptionalCsv(raw)
  if (entries.length > 3) {
    throw new Error('Invalid NEW_YEAR_WRAPPED_QUOTE_APPROVALS: at most 3 approvals')
  }
  return entries.map((entry) => {
    const match = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([0-9a-f]{64})$/i.exec(entry)
    if (!match?.[1] || !match[2]) {
      throw new Error('Invalid NEW_YEAR_WRAPPED_QUOTE_APPROVALS: expected UUID:SHA256')
    }
    return { id: match[1].toLowerCase(), sha256: match[2].toLowerCase() }
  })
}

export function getBotRuntimeConfig(env: NodeJS.ProcessEnv = process.env): BotRuntimeConfig {
  const databaseUrl = parseOptionalValue(env.DATABASE_URL)
  const schedulerSharedSecret = parseOptionalValue(env.SCHEDULER_SHARED_SECRET)
  const opsAlertTelegramUserId = parseOptionalValue(env.OPS_ALERT_TELEGRAM_USER_ID)
  const miniAppAllowedOrigins = parseOptionalCsv(env.MINI_APP_ALLOWED_ORIGINS)
  const miniAppUrl = parseOptionalValue(env.MINI_APP_URL)

  const financeCommandsEnabled = databaseUrl !== undefined
  const anonymousFeedbackEnabled = databaseUrl !== undefined
  const assistantEnabled = databaseUrl !== undefined
  const miniAppAuthEnabled = databaseUrl !== undefined

  const runtime: BotRuntimeConfig = {
    port: parsePort(env.PORT),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    telegramBotToken: requireValue(env.TELEGRAM_BOT_TOKEN, 'TELEGRAM_BOT_TOKEN'),
    telegramWebhookSecret: requireValue(env.TELEGRAM_WEBHOOK_SECRET, 'TELEGRAM_WEBHOOK_SECRET'),
    telegramWebhookPath: env.TELEGRAM_WEBHOOK_PATH ?? '/webhook/telegram',
    financeCommandsEnabled,
    anonymousFeedbackEnabled,
    assistantEnabled,
    miniAppAllowedOrigins,
    miniAppAuthEnabled,
    scheduledDispatchEnabled: databaseUrl !== undefined && schedulerSharedSecret !== undefined,
    schedulerPollIntervalMs: parsePositiveInteger(
      env.SCHEDULER_POLL_INTERVAL_MS,
      60_000,
      'SCHEDULER_POLL_INTERVAL_MS'
    ),
    assistantTimeoutMs: parsePositiveInteger(
      env.ASSISTANT_TIMEOUT_MS,
      20_000,
      'ASSISTANT_TIMEOUT_MS'
    ),
    assistantMemoryMaxTurns: parsePositiveInteger(
      env.ASSISTANT_MEMORY_MAX_TURNS,
      12,
      'ASSISTANT_MEMORY_MAX_TURNS'
    ),
    assistantRateLimitBurst: parsePositiveInteger(
      env.ASSISTANT_RATE_LIMIT_BURST,
      5,
      'ASSISTANT_RATE_LIMIT_BURST'
    ),
    assistantRateLimitBurstWindowMs: parsePositiveInteger(
      env.ASSISTANT_RATE_LIMIT_BURST_WINDOW_MS,
      60_000,
      'ASSISTANT_RATE_LIMIT_BURST_WINDOW_MS'
    ),
    newYearWrappedQuoteApprovals: parseQuoteApprovals(env.NEW_YEAR_WRAPPED_QUOTE_APPROVALS)
  }

  if (databaseUrl !== undefined) {
    runtime.databaseUrl = databaseUrl
  }
  if (schedulerSharedSecret !== undefined) {
    runtime.schedulerSharedSecret = schedulerSharedSecret
  }
  if (opsAlertTelegramUserId !== undefined) {
    runtime.opsAlertTelegramUserId = opsAlertTelegramUserId
  }
  if (miniAppUrl !== undefined) {
    runtime.miniAppUrl = miniAppUrl
  }
  const newYearWrappedAt = parseOptionalInstant(env.NEW_YEAR_WRAPPED_AT, 'NEW_YEAR_WRAPPED_AT')
  const newYearGreetingAt = parseOptionalInstant(env.NEW_YEAR_GREETING_AT, 'NEW_YEAR_GREETING_AT')
  if (newYearWrappedAt || newYearGreetingAt) {
    const { year } = WRAPPED_GIT_STATS
    const eve = Temporal.Instant.from(`${year}-12-31T18:00:00+04:00`)
    // Late cards wait for the greeting's window to close, so the two never overlap.
    const lateFrom = eve.add({ hours: 12 }).epochMilliseconds
    const lateUntil = eve.add({ hours: 24 }).epochMilliseconds
    if (
      !newYearWrappedAt ||
      !(
        newYearWrappedAt.equals(eve) ||
        (newYearWrappedAt.epochMilliseconds >= lateFrom &&
          newYearWrappedAt.epochMilliseconds <= lateUntil)
      )
    ) {
      throw new Error(
        'Invalid NEW_YEAR_WRAPPED_AT: expected 18:00 Tbilisi on December 31 of the reporting year, or 06:00-18:00 the next day'
      )
    }
    if (!newYearGreetingAt?.equals(Temporal.Instant.from(`${year + 1}-01-01T00:00:00+04:00`))) {
      throw new Error(
        'Invalid NEW_YEAR_GREETING_AT: expected midnight Tbilisi on January 1 after the reporting year'
      )
    }
    runtime.newYearWrappedAt = newYearWrappedAt
    runtime.newYearGreetingAt = newYearGreetingAt
  }
  const openaiApiKey = parseOptionalValue(env.OPENAI_API_KEY)
  if (openaiApiKey !== undefined) {
    runtime.openaiApiKey = openaiApiKey
  }

  return runtime
}

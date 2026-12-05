import type { ErrorLogEntry } from '@household/observability'

/** Fields worth reading in an alert; the rest stays in the log line. */
const CONTEXT_FIELDS = [
  'householdId',
  'route',
  'kind',
  'period',
  'dispatchId',
  'job',
  'updateId',
  'paymentId'
] as const

const MAX_ALERT_LENGTH = 1500

function errorText(fields: Record<string, unknown>): string | null {
  for (const key of ['error', 'err']) {
    const value = fields[key]
    if (value instanceof Error) return value.message
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && 'message' in value) {
      const message = (value as { message: unknown }).message
      if (typeof message === 'string') return message
    }
  }
  return null
}

export function formatOpsAlert(entry: ErrorLogEntry, suppressedSinceLast: number): string {
  const lines = [`⚠️ ${entry.event ?? 'error'}${entry.logger ? ` · ${entry.logger}` : ''}`]
  if (entry.message) lines.push(entry.message)
  const error = errorText(entry.fields)
  if (error && error !== entry.message) lines.push(`error: ${error}`)
  for (const key of CONTEXT_FIELDS) {
    const value = entry.fields[key]
    if (value !== undefined && value !== null && value !== '')
      lines.push(`${key}: ${String(value)}`)
  }
  if (suppressedSinceLast > 0) {
    lines.push(`(+${suppressedSinceLast} more like this in the previous hour)`)
  }
  const text = lines.join('\n')
  return text.length > MAX_ALERT_LENGTH ? `${text.slice(0, MAX_ALERT_LENGTH - 1)}…` : text
}

/**
 * Turns error log lines into a direct message to the operator, at most once per
 * error kind per window, so a failure is noticed the day it happens instead of
 * when someone complains in the chat.
 */
export function createOpsAlerter(options: {
  send: (text: string) => Promise<void>
  onSendFailed: (error: unknown) => void
  windowMs?: number
  now?: () => number
}) {
  const windowMs = options.windowMs ?? 60 * 60_000
  const now = options.now ?? Date.now
  const windows = new Map<string, { openedAt: number; suppressed: number }>()

  return {
    notify(entry: ErrorLogEntry): void {
      const key = `${entry.logger ?? ''}:${entry.event ?? entry.message}`
      const at = now()
      const window = windows.get(key)
      if (window && at - window.openedAt < windowMs) {
        window.suppressed += 1
        return
      }
      windows.set(key, { openedAt: at, suppressed: 0 })
      options.send(formatOpsAlert(entry, window?.suppressed ?? 0)).catch(options.onSendFailed)
    }
  }
}

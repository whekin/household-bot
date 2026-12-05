import pino, { type Bindings, type Logger, type LoggerOptions } from 'pino'

export type { Logger }

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** One `error`-level log line, flattened for whoever must hear about it. */
export interface ErrorLogEntry {
  logger: string | null
  event: string | null
  message: string
  fields: Record<string, unknown>
}

let errorSink: ((entry: ErrorLogEntry) => void) | null = null

/**
 * Receive every `error`-level log line, so failures reach a person and not only
 * the container's log, which is lost on each deploy. The sink must not log at
 * `error` itself.
 */
export function setErrorLogSink(sink: ((entry: ErrorLogEntry) => void) | null): void {
  errorSink = sink
}

const PINO_ERROR_LEVEL = 50

const hooks: NonNullable<LoggerOptions['hooks']> = {
  logMethod(args, method, level) {
    if (level >= PINO_ERROR_LEVEL && errorSink) {
      try {
        const [first, second] = args as unknown[]
        const fields = {
          ...(this.bindings() as Record<string, unknown>),
          ...(first && typeof first === 'object' ? (first as Record<string, unknown>) : {})
        }
        errorSink({
          logger: typeof fields.logger === 'string' ? fields.logger : null,
          event: typeof fields.event === 'string' ? fields.event : null,
          message: typeof first === 'string' ? first : typeof second === 'string' ? second : '',
          fields
        })
      } catch {
        // Alerting must never break logging.
      }
    }
    method.apply(this, args)
  }
}

let rootLogger = pino({
  level: 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
  base: null,
  hooks,
  formatters: {
    level(label) {
      return {
        level: label
      }
    }
  }
})

export function configureLogger(
  options: {
    level?: LogLevel
    service?: string
    base?: Bindings
  } = {}
): Logger {
  const loggerOptions: LoggerOptions = {
    level: options.level ?? 'info',
    timestamp: pino.stdTimeFunctions.isoTime,
    base: null,
    hooks,
    formatters: {
      level(label) {
        return {
          level: label
        }
      }
    }
  }

  rootLogger = pino(loggerOptions).child({
    service: options.service ?? 'household',
    ...options.base
  })

  return rootLogger
}

export function getLogger(name: string, bindings: Bindings = {}): Logger {
  return rootLogger.child({
    logger: name,
    ...bindings
  })
}

export {
  currentQueryMetrics,
  instrumentRepository,
  recordQuery,
  withQueryMetrics,
  type QueryMetricsSnapshot
} from './query-metrics'

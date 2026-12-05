import { afterEach, expect, test } from 'bun:test'

import { configureLogger, getLogger, setErrorLogSink, type ErrorLogEntry } from './index'

afterEach(() => setErrorLogSink(null))

test('error-level lines reach the sink with their logger, event and fields', () => {
  configureLogger({ level: 'error', service: 'test' })
  const entries: ErrorLogEntry[] = []
  setErrorLogSink((entry) => entries.push(entry))

  const logger = getLogger('scheduler')
  logger.warn({ event: 'quiet' }, 'not an error')
  logger.error({ event: 'scheduler.tick_failed', householdId: 'h1' }, 'Tick failed')

  expect(entries).toEqual([
    {
      logger: 'scheduler',
      event: 'scheduler.tick_failed',
      message: 'Tick failed',
      fields: expect.objectContaining({ householdId: 'h1', service: 'test' })
    }
  ])
})

test('a throwing sink does not break logging', () => {
  configureLogger({ level: 'error', service: 'test' })
  setErrorLogSink(() => {
    throw new Error('sink down')
  })

  expect(() => getLogger('x').error({ event: 'e' }, 'still logged')).not.toThrow()
})

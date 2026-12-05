import { expect, test } from 'bun:test'

import { createOpsAlerter, formatOpsAlert } from './ops-alerts'

const entry = {
  logger: 'miniapp-billing',
  event: 'miniapp.request_failed',
  message: 'Mini app request failed',
  fields: {
    route: 'miniapp.billing.payment_period.close',
    householdId: 'household-1',
    error: 'Utility payment cycle is closed',
    noise: 'not shown'
  }
}

test('an alert names the failure, its error and the context needed to look it up', () => {
  expect(formatOpsAlert(entry, 0)).toBe(
    [
      '⚠️ miniapp.request_failed · miniapp-billing',
      'Mini app request failed',
      'error: Utility payment cycle is closed',
      'householdId: household-1',
      'route: miniapp.billing.payment_period.close'
    ].join('\n')
  )
})

test('repeats of one failure are sent once per hour with a count of the rest', async () => {
  let clock = 0
  const sent: string[] = []
  const alerter = createOpsAlerter({
    send: async (text) => {
      sent.push(text)
    },
    onSendFailed: () => {},
    now: () => clock
  })

  alerter.notify(entry)
  clock = 10 * 60_000
  alerter.notify(entry)
  alerter.notify(entry)
  alerter.notify({ ...entry, event: 'scheduler.background_job_failed' })
  clock = 61 * 60_000
  alerter.notify(entry)
  await Promise.resolve()

  expect(sent).toHaveLength(3)
  expect(sent[1]).toStartWith('⚠️ scheduler.background_job_failed')
  expect(sent[2]).toEndWith('(+2 more like this in the previous hour)')
})

test('a failed send is reported without throwing into the logger', async () => {
  const failures: unknown[] = []
  const alerter = createOpsAlerter({
    send: async () => {
      throw new Error('bot blocked by user')
    },
    onSendFailed: (error) => failures.push(error)
  })

  expect(() => alerter.notify(entry)).not.toThrow()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(failures).toHaveLength(1)
})

import { describe, expect, test } from 'bun:test'

import { createSchedulerRequestAuthorizer } from './scheduler-auth'

const request = (headers: Record<string, string>) =>
  new Request('http://localhost/jobs/dispatch/test-dispatch', { headers })

describe('createSchedulerRequestAuthorizer', () => {
  const authorizer = createSchedulerRequestAuthorizer({ sharedSecret: 'secret' })

  test('accepts the shared secret in its header or as a bearer token', async () => {
    expect(await authorizer.authorize(request({ 'x-household-scheduler-secret': 'secret' }))).toBe(
      true
    )
    expect(await authorizer.authorize(request({ authorization: 'Bearer secret' }))).toBe(true)
  })

  test('rejects anything else', async () => {
    expect(await authorizer.authorize(request({}))).toBe(false)
    expect(await authorizer.authorize(request({ authorization: 'Bearer nope' }))).toBe(false)
    expect(await authorizer.authorize(request({ 'x-household-scheduler-secret': '' }))).toBe(false)
    expect(
      await createSchedulerRequestAuthorizer({ sharedSecret: ' ' }).authorize(
        request({ 'x-household-scheduler-secret': ' ' })
      )
    ).toBe(false)
  })
})

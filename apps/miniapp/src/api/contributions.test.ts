/// <reference types="bun" />

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { MiniAppApiError } from './client'
import { contributionAddCommand, executeContribution } from './contributions'

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
const originalFetch = globalThis.fetch
let requests: { url: string; body: unknown }[] = []

function respond(status: number, payload: unknown) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return Response.json(payload, { status })
  }) as typeof fetch
}

beforeEach(() => {
  requests = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __HOUSEHOLD_CONFIG__: { botApiUrl: 'https://miniapp-api.example' } }
  })
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (windowDescriptor) {
    Object.defineProperty(globalThis, 'window', windowDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'window')
  }
})

describe('contributionAddCommand', () => {
  test('sends the amount with two decimals and a blank note as null', () => {
    expect(
      contributionAddCommand({ id: 'c-1', amount: '30', period: '2026-12', note: '  ' })
    ).toEqual({
      action: 'add',
      id: 'c-1',
      amountMajor: '30.00',
      period: '2026-12',
      note: null
    })
    expect(
      contributionAddCommand({ id: 'c-2', amount: '12,5', period: '2027-01', note: ' газ ' })
    ).toMatchObject({ amountMajor: '12.50', note: 'газ' })
  })
})

describe('executeContribution', () => {
  test('posts the command with initData and returns the list and open bills', async () => {
    const contributions = [{ id: 'c-1', amountMinor: '3000' }]
    respond(200, { ok: true, authorized: true, contributions, periods: ['2026-12', '2027-01'] })

    const result = await executeContribution('init', {
      action: 'add',
      id: 'c-1',
      amountMajor: '30.00',
      period: '2026-12',
      note: 'gas'
    })

    expect(requests).toEqual([
      {
        url: 'https://miniapp-api.example/api/miniapp/contributions',
        body: {
          initData: 'init',
          action: 'add',
          id: 'c-1',
          amountMajor: '30.00',
          period: '2026-12',
          note: 'gas'
        }
      }
    ])
    expect(result).toEqual({ contributions, periods: ['2026-12', '2027-01'] } as never)
  })

  test("throws the server's error", async () => {
    respond(400, { ok: false, error: 'This bill is closed' })
    const failure = await executeContribution('init', { action: 'delete', id: 'c-1' }).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(MiniAppApiError)
    expect((failure as MiniAppApiError).message).toBe('This bill is closed')
    expect((failure as MiniAppApiError).status).toBe(400)
  })
})

import { describe, expect, test } from 'bun:test'

import {
  createPurchaseReviewDesk,
  type FinanceCommandService,
  type HouseholdOnboardingService,
  type PurchaseReviewDesk
} from '@household/application'
import { instantFromIso } from '@household/domain'
import type {
  PurchaseReviewBillItem,
  PurchaseReviewRepository,
  PurchaseReviewRow,
  PurchaseReviewSignOffRow
} from '@household/ports'

import { createMiniAppPurchaseReviewHandler } from './miniapp-purchase-review'
import { buildMiniAppInitData } from './telegram-miniapp-test-helpers'

const SOAP = '11111111-1111-4111-8111-111111111111'
const initData = buildMiniAppInitData('test-bot-token', Math.floor(Date.now() / 1000), {
  id: 1,
  first_name: 'Ion'
})

function purchase(overrides: Partial<PurchaseReviewBillItem> = {}): PurchaseReviewBillItem {
  return {
    purchaseId: SOAP,
    description: 'Soap',
    occurredAt: instantFromIso('2026-11-20T10:00:00Z'),
    coreVersion: 2,
    payerMemberId: 'stas',
    amountMinor: 3001n,
    currency: 'GEL',
    splitMode: 'equal',
    participants: ['ion', 'stas'].map((memberId) => ({
      memberId,
      included: true,
      shareAmountMinor: null
    })),
    shares: new Map([
      ['ion', 1501n],
      ['stas', 1500n]
    ]),
    chipIn: false,
    movedFrom: null,
    ...overrides
  }
}

/** The December bill, closed for purchases, held in memory. */
function setup(
  input: {
    items?: PurchaseReviewBillItem[]
    member?: { id: string; isAdmin?: boolean; status?: 'active' | 'away' }
  } = {}
) {
  const items = input.items ?? [purchase()]
  const reviews: PurchaseReviewRow[] = []
  const signOffs: PurchaseReviewSignOffRow[] = []
  const calls: unknown[] = []
  let released = false
  const repository = {
    listOutstandingBills: async () =>
      released ? [] : [{ billingPeriod: '2026-12', status: 'pending' }],
    getBill: async (billingPeriod: string) =>
      billingPeriod === '2026-12' ? { status: released ? 'released' : 'pending' } : null,
    async saveReview(decision: Parameters<PurchaseReviewRepository['saveReview']>[0]) {
      const item = items.find((entry) => entry.purchaseId === decision.purchaseId)
      if (!item) return { status: 'not_found' }
      if (
        item.coreVersion !== decision.expectedCoreVersion ||
        item.shares!.get(decision.memberId) !== decision.expectedShareMinor
      )
        return { status: 'stale' }
      reviews.push({
        ...decision,
        coreVersion: item.coreVersion,
        seenShareMinor: decision.expectedShareMinor,
        updatedAt: instantFromIso('2026-12-02T00:00:00Z')
      })
      return { status: 'saved' }
    },
    withBillReview: async (billingPeriod: string, work: (scope: never) => Promise<unknown>) =>
      work({
        bill: { billingPeriod, status: released ? 'released' : 'pending' },
        context: async () => ({
          enabled: true,
          kind: 'utilities',
          issued: false,
          reviewerIds: ['ion', 'stas'],
          currency: 'GEL',
          rates: new Map(),
          closed: false,
          timezone: 'Asia/Tbilisi',
          closeDay: 1
        }),
        listPurchases: async () => items,
        listReviews: async () => reviews,
        listSignOffs: async () => signOffs,
        async saveSignOff(signOff: { memberId: string }) {
          signOffs.push({ ...signOff, billingPeriod } as PurchaseReviewSignOffRow)
          return { status: 'saved' }
        },
        async releaseBill() {
          released = true
          return true
        }
      } as never)
  } as unknown as PurchaseReviewRepository
  const unused = async () => {
    throw new Error('not used')
  }
  const desk: PurchaseReviewDesk = createPurchaseReviewDesk({
    reviews: repository,
    now: () => instantFromIso('2026-12-02T10:00:00Z'),
    context: async () => ({
      enabled: true,
      openPeriod: '2026-12',
      acceptingPeriod: '2027-01',
      members: [
        { id: 'ion', status: 'active', isAdmin: false },
        { id: 'stas', status: 'active', isAdmin: true }
      ]
    }),
    refreshBill: unused,
    positionOptions: unused,
    settledPurchaseIds: async () => new Set(),
    async previewPosition(request) {
      calls.push(request.position)
      return {
        revision: 'r1',
        shareMinor: 500n,
        currency: 'GEL',
        shares: new Map([
          ['ion', 500n],
          ['stas', 2501n]
        ]),
        deltas: new Map([
          ['ion', -1001n],
          ['stas', 1001n]
        ])
      }
    },
    changePosition: unused,
    async postpone(move) {
      calls.push(move)
      return true
    }
  })
  const member = { id: 'ion', isAdmin: false, status: 'active' as const, ...input.member }
  const { handler } = createMiniAppPurchaseReviewHandler({
    allowedOrigins: [],
    botToken: 'test-bot-token',
    onboardingService: {
      getMiniAppAccess: async () => ({
        status: 'active',
        member: {
          ...member,
          householdId: 'household-1',
          displayName: member.id,
          preferredLocale: 'ru',
          householdDefaultLocale: 'ru',
          rentShareWeight: 1
        }
      })
    } as unknown as HouseholdOnboardingService,
    financeServiceForHousehold: () =>
      ({
        purchaseReviews: desk,
        getPurchase: async () => null,
        listMembers: async () => [
          { id: 'ion', displayName: 'Ion' },
          { id: 'stas', displayName: 'Stas' }
        ]
      }) as unknown as FinanceCommandService,
    followUp: {
      changed: (event) => calls.push({ changed: event.billingPeriod }),
      objected: (event) => calls.push({ objected: event.purchaseId, by: event.memberId })
    }
  })
  return {
    calls,
    async send(body: Record<string, unknown>, data: string = initData) {
      const response = await handler(
        new Request('http://localhost/api/miniapp/purchase-review', {
          method: 'POST',
          body: JSON.stringify({ initData: data, period: '2026-12', ...body })
        })
      )
      return { status: response.status, body: (await response.json()) as Record<string, any> }
    }
  }
}

const seen = { purchaseId: SOAP, version: 2, shareMajor: '15.01', currency: 'GEL' }

describe('mini app purchase review', () => {
  test('answers with amounts as strings and names, for the member of the session', async () => {
    const { send } = setup()
    const { status, body } = await send({ action: 'get', memberId: 'stas' })
    expect(status).toBe(200)
    expect(body.review).toMatchObject({
      status: 'pending',
      period: '2026-12',
      nextPeriod: '2027-01',
      closed: true,
      totalShareMajor: '15.01',
      paidMajor: '0.00',
      balanceMajor: '15.01',
      signedOff: false
    })
    expect(body.review.items).toEqual([
      {
        purchaseId: SOAP,
        version: 2,
        title: 'Soap',
        occurredAt: '2026-11-20T10:00:00Z',
        payerMemberId: 'stas',
        payerDisplayName: 'Stas',
        paidByViewer: false,
        payerActive: true,
        amountMajor: '30.01',
        currency: 'GEL',
        state: 'to_review',
        changedSinceReview: false,
        agreedShareMajor: null,
        shareMajor: '15.01',
        billShareMajor: '15.01',
        split: 'equal',
        chipIn: false,
        movedFrom: null,
        agreed: false,
        shares: [
          { memberId: 'ion', displayName: 'Ion', shareMajor: '15.01' },
          { memberId: 'stas', displayName: 'Stas', shareMajor: '15.00' }
        ],
        objections: []
      }
    ])
  })

  test('shows what the payer gets back as a negative balance', async () => {
    const { send } = setup({ member: { id: 'stas' } })
    expect((await send({ action: 'get' })).body.review).toMatchObject({
      totalShareMajor: '15.00',
      paidMajor: '30.01',
      balanceMajor: '-15.01'
    })
  })

  test('confirms what the member saw and refuses anything else as stale', async () => {
    const { calls, send } = setup()
    const other = await send({ action: 'confirm', ...seen, shareMajor: '0.01' })
    expect(other.body.outcome).toBe('stale')
    expect(other.body.review.items[0].state).toBe('to_review')
    expect((await send({ action: 'confirm', ...seen, version: 1 })).body.outcome).toBe('stale')
    expect(calls).toEqual([])

    const saved = await send({ action: 'confirm', ...seen })
    expect(saved.body.outcome).toBe('saved')
    expect(saved.body.review).toMatchObject({ canSignOff: true, signedOff: false })
    expect(calls).toEqual([{ changed: '2026-12' }])
  })

  test('an objection keeps its note and tells the payer once', async () => {
    const { calls, send } = setup()
    const { body } = await send({ action: 'object', ...seen, note: `  ${'x'.repeat(400)}` })
    expect(body.outcome).toBe('saved')
    expect(body.review.items[0].objections).toEqual([
      { memberId: 'ion', displayName: 'Ion', note: 'x'.repeat(300) }
    ])
    expect(calls).toEqual([{ changed: '2026-12' }, { objected: SOAP, by: 'ion' }])
  })

  test('approval needs the exact total and list the member saw', async () => {
    const { send } = setup()
    const { review } = (await send({ action: 'confirm', ...seen })).body
    const approval = { action: 'approve', currency: 'GEL', fingerprint: review.fingerprint }
    expect((await send({ ...approval, totalShareMajor: '1.00' })).body.outcome).toBe('stale')
    const done = await send({ ...approval, totalShareMajor: review.totalShareMajor })
    expect(done.body).toMatchObject({ outcome: 'saved', review: { signedOff: true } })
  })

  test('previews a share without reloading the list, and never as a float', async () => {
    const { calls, send } = setup()
    const { body } = await send({
      action: 'preview',
      purchaseId: SOAP,
      currency: 'GEL',
      position: { kind: 'amount', amountMajor: '5' }
    })
    expect(calls).toEqual([{ kind: 'amount', amountMinor: 500n }])
    expect(body.review).toBeUndefined()
    expect(body.preview).toEqual({
      revision: 'r1',
      shareMajor: '5.00',
      changes: [
        { memberId: 'ion', displayName: 'Ion', shareMajor: '5.00', deltaMajor: '-10.01' },
        { memberId: 'stas', displayName: 'Stas', shareMajor: '25.01', deltaMajor: '10.01' }
      ]
    })
  })

  test('only an admin moves purchases, by the household record and not the request', async () => {
    const move = { action: 'postpone', purchaseId: SOAP, version: 2, isAdmin: true }
    const member = setup()
    expect((await member.send(move)).body.outcome).toBe('forbidden')
    expect(member.calls).toEqual([])
    const admin = setup({ member: { id: 'stas', isAdmin: true } })
    expect((await admin.send(move)).body.outcome).toBe('saved')
    expect(admin.calls).toEqual([
      { purchaseId: SOAP, coreVersion: 2, from: '2026-12', to: '2027-01' },
      { changed: '2026-12' }
    ])
  })

  test('refuses other sessions, other bills, and malformed requests', async () => {
    const { send } = setup()
    expect((await send({ action: 'get' }, 'forged')).status).toBe(401)
    expect(
      (await setup({ member: { id: 'ion', status: 'away' } }).send({ action: 'get' })).status
    ).toBe(403)
    expect((await send({ action: 'get', period: '2026-03' })).body).toMatchObject({
      outcome: 'ready',
      review: { status: 'not_found' }
    })
    for (const body of [
      { action: 'get', period: 'december' },
      { action: 'get', period: 202612 },
      { action: 'erase' },
      { action: 'confirm', ...seen, purchaseId: 'soap' },
      { action: 'confirm', ...seen, version: '2' },
      { action: 'confirm', ...seen, shareMajor: 15.01 },
      { action: 'confirm', ...seen, currency: 'BTC' },
      { action: 'confirm', ...seen, shareMajor: 'lots' },
      { action: 'preview', purchaseId: SOAP, currency: 'GEL', position: { kind: 'everything' } }
    ])
      expect((await send(body)).status).toBe(400)
  })
})

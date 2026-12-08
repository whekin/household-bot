import { describe, expect, test } from 'bun:test'

import { instantFromIso, type ChipInAsk, type ChipInChoice } from '@household/domain'
import type {
  ChipInRepository,
  FinanceParsedPurchaseRecord,
  PurchaseChipIn
} from '@household/ports'

import { ChipInError, createChipInService } from './chip-in-service'

function setup(
  input: {
    billingPeriod?: string
    openPeriod?: string | null
    bill?: { currency: 'GEL' | 'USD'; closed: boolean }
  } = {}
) {
  let chipIns: PurchaseChipIn[] = []
  const repository: ChipInRepository = {
    getChipIn: async (id) => chipIns.find((record) => record.purchaseId === id) ?? null,
    listChipInPurchaseIds: async () => chipIns.map((record) => record.purchaseId),
    async startChipIn({ purchaseId, ask }) {
      if (chipIns.some((record) => record.purchaseId === purchaseId)) return false
      chipIns.push({ purchaseId, ask, choices: [], createdAt: '2026-12-07T00:00:00Z' })
      return true
    },
    async setChipInAsk({ purchaseId, ask }) {
      chipIns = chipIns.map((r) => (r.purchaseId === purchaseId ? { ...r, ask } : r))
    },
    async setChipInChoice({ purchaseId, memberId, choice }) {
      chipIns = chipIns.map((r) => {
        if (r.purchaseId !== purchaseId) return r
        const rest = r.choices.filter((entry) => entry.memberId !== memberId)
        return {
          ...r,
          choices: choice
            ? [...rest, { memberId, choice, updatedAt: '2026-12-07T00:00:00Z' }]
            : rest
        }
      })
    },
    async deleteChipIn(purchaseId) {
      const before = chipIns.length
      chipIns = chipIns.filter((r) => r.purchaseId !== purchaseId)
      return chipIns.length < before
    }
  }
  let purchase: FinanceParsedPurchaseRecord = {
    id: 'shovel',
    cycleId: null,
    createdByMemberId: 'stas',
    payerMemberId: 'stas',
    amountMinor: 25000n,
    currency: 'GEL',
    description: 'Snow shovel',
    occurredAt: null,
    recordedAt: instantFromIso('2026-12-07T10:00:00Z'),
    billingPeriod: input.billingPeriod ?? '2027-01',
    billingPeriodOverride: null,
    splitMode: 'equal',
    participants: []
  }
  const members = [
    { id: 'stas', status: 'active' },
    { id: 'sasha', status: 'active' },
    { id: 'dima', status: 'active' },
    { id: 'olya', status: 'active' }
  ]
  const saved: (Record<string, bigint> | null)[] = []
  const service = createChipInService({
    repository,
    context: async () => ({
      members,
      openPeriod: input.openPeriod === undefined ? '2026-12' : input.openPeriod
    }),
    bill: async () => input.bill ?? { currency: 'GEL', closed: false },
    purchase: async (id) => (id === purchase.id ? purchase : null),
    async saveSplit(current, shares) {
      saved.push(shares ? Object.fromEntries(shares) : null)
      purchase = {
        ...current,
        splitMode: shares ? 'custom_amounts' : 'equal',
        participants: shares
          ? [...shares]
              .filter(([, minor]) => minor > 0n)
              .map(([memberId, minor]) => ({ memberId, included: true, shareAmountMinor: minor }))
          : members.map((member) => ({ memberId: member.id, shareAmountMinor: null }))
      }
    }
  })
  return {
    service,
    repository,
    saved,
    members,
    chipIns: () => chipIns,
    purchase: () => purchase
  }
}

const equal: ChipInChoice = { kind: 'equal' }
const third: ChipInAsk = { kind: 'fraction', denominator: 3 }

describe('chip-in service', () => {
  test('the payer starts one asking a third; answers move the purchase split', async () => {
    const { service, saved, purchase } = setup()
    const started = await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    expect(started).toMatchObject({
      open: true,
      ask: third,
      capMinor: 8333n,
      collectedMinor: 0n,
      equalNextMinor: 8333n,
      equalAllMinor: 6250n
    })
    expect(started?.members.map((m) => [m.memberId, m.answer, m.shareMinor])).toEqual([
      ['stas', 'payer', 25000n],
      ['sasha', 'pending', 0n],
      ['dima', 'pending', 0n],
      ['olya', 'pending', 0n]
    ])
    expect(saved).toEqual([{ stas: 25000n }])

    await service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal })
    await service.execute('olya', {
      action: 'choose',
      purchaseId: 'shovel',
      choice: { kind: 'declined' }
    })
    const view = await service.execute('dima', {
      action: 'choose',
      purchaseId: 'shovel',
      choice: equal
    })
    expect(view?.collectedMinor).toBe(16666n)
    expect(view?.members.map((m) => m.answer)).toEqual(['payer', 'equal', 'equal', 'declined'])
    expect(purchase().participants).toEqual([
      { memberId: 'stas', included: true, shareAmountMinor: 8334n },
      { memberId: 'dima', included: true, shareAmountMinor: 8333n },
      { memberId: 'sasha', included: true, shareAmountMinor: 8333n }
    ])

    // Olya changes her mind: everyone drops to a quarter.
    const all = await service.execute('olya', {
      action: 'choose',
      purchaseId: 'shovel',
      choice: equal
    })
    expect(all?.members.map((m) => m.shareMinor)).toEqual([6250n, 6250n, 6250n, 6250n])
  })

  test('only the payer starts, asks and stops; the ask only goes down', async () => {
    const { service } = setup()
    await expect(
      service.execute('sasha', { action: 'start', purchaseId: 'shovel' })
    ).rejects.toThrow(ChipInError)
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    await expect(
      service.execute('stas', { action: 'ask', purchaseId: 'shovel', ask: { kind: 'none' } })
    ).rejects.toThrow('only go down')
    const lower = await service.execute('stas', {
      action: 'ask',
      purchaseId: 'shovel',
      ask: { kind: 'amount', amountMinor: 5000n }
    })
    expect(lower?.capMinor).toBe(5000n)
    await expect(
      service.execute('stas', { action: 'choose', purchaseId: 'shovel', choice: equal })
    ).rejects.toThrow(ChipInError)
    await expect(service.execute('dima', { action: 'stop', purchaseId: 'shovel' })).rejects.toThrow(
      ChipInError
    )
  })

  test('an amount of their own may pass the ask but not what is left to cover', async () => {
    const { service } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    const generous = await service.execute('sasha', {
      action: 'choose',
      purchaseId: 'shovel',
      choice: { kind: 'amount', amountMinor: 20000n }
    })
    expect(generous?.members.find((m) => m.memberId === 'sasha')?.shareMinor).toBe(20000n)
    await expect(
      service.execute('dima', {
        action: 'choose',
        purchaseId: 'shovel',
        choice: { kind: 'amount', amountMinor: 6000n }
      })
    ).rejects.toThrow('more than is left')
  })

  test('stopping goes back to an even split among everyone here', async () => {
    const { service, saved, chipIns } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    expect(await service.execute('stas', { action: 'stop', purchaseId: 'shovel' })).toBeNull()
    expect(saved.at(-1)).toBeNull()
    expect(chipIns()).toEqual([])
  })

  test('a purchase in a bill already being paid off cannot change', async () => {
    const { service } = setup({ billingPeriod: '2026-11' })
    await expect(
      service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    ).rejects.toThrow('closed')
  })

  test('the bill the purchase goes into decides: its currency, and closed or not', async () => {
    for (const [bill, code] of [
      [{ currency: 'USD', closed: false }, 'currency'],
      [{ currency: 'GEL', closed: true }, 'closed']
    ] as const) {
      const { service } = setup({ bill })
      expect(await service.canStart('shovel')).toBe(false)
      await expect(
        service.execute('stas', { action: 'start', purchaseId: 'shovel' })
      ).rejects.toMatchObject({ code })
    }
    expect(await setup().service.canStart('shovel')).toBe(true)
  })

  test('a bill opened in another currency later stops the answers, not the stop', async () => {
    const bill: { currency: 'GEL' | 'USD'; closed: boolean } = { currency: 'GEL', closed: false }
    const { service, saved } = setup({ bill })
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    bill.currency = 'USD'

    await expect(
      service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal })
    ).rejects.toMatchObject({ code: 'currency' })
    await expect(
      service.execute('stas', {
        action: 'ask',
        purchaseId: 'shovel',
        ask: { kind: 'fraction', denominator: 4 }
      })
    ).rejects.toMatchObject({ code: 'currency' })
    expect(await service.view('shovel')).toMatchObject({ open: false })
    expect(saved).toEqual([{ stas: 25000n }])

    // Back to an even split, which reads the same in any currency.
    await expect(
      service.execute('stas', { action: 'stop', purchaseId: 'shovel' })
    ).resolves.toBeNull()
    expect(saved).toEqual([{ stas: 25000n }, null])
  })

  test('a bill closing while a chip-in starts takes the start back', async () => {
    const bill: { currency: 'GEL' | 'USD'; closed: boolean } = { currency: 'GEL', closed: false }
    const { service, repository, saved, chipIns } = setup({ bill })
    const start = repository.startChipIn
    repository.startChipIn = async (input) => {
      const started = await start(input)
      bill.closed = true
      return started
    }

    await expect(
      service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    ).rejects.toMatchObject({ code: 'closed' })
    expect(chipIns()).toEqual([])
    expect(saved).toEqual([])
  })

  test('looking at it repairs a split that fell one answer behind', async () => {
    const { service, saved } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    await service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal })
    expect(saved).toHaveLength(2)
    // Nothing changed: no write.
    await service.execute('dima', { action: 'get', purchaseId: 'shovel' })
    expect(saved).toHaveLength(2)
    // The read-only view never writes.
    expect((await service.view('shovel'))?.collectedMinor).toBe(8333n)
    expect(saved).toHaveLength(2)
  })

  test('two answers at once both end up in the split', async () => {
    const { service, purchase } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    await Promise.all([
      service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal }),
      service.execute('dima', { action: 'choose', purchaseId: 'shovel', choice: equal })
    ])
    expect(purchase().participants?.map((p) => [p.memberId, p.shareAmountMinor])).toEqual([
      ['stas', 8334n],
      ['dima', 8333n],
      ['sasha', 8333n]
    ])
  })

  test('someone moving back in trims the latest amounts instead of breaking it', async () => {
    const { service, members } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    await service.execute('sasha', {
      action: 'choose',
      purchaseId: 'shovel',
      choice: { kind: 'amount', amountMinor: 20000n }
    })
    members[1]!.status = 'left'
    await service.execute('dima', {
      action: 'choose',
      purchaseId: 'shovel',
      choice: { kind: 'amount', amountMinor: 15000n }
    })
    // Sasha left: not listed, not counted.
    expect((await service.view('shovel'))?.members.map((m) => m.memberId)).toEqual([
      'stas',
      'dima',
      'olya'
    ])
    members[1]!.status = 'active'
    const back = await service.execute('olya', { action: 'get', purchaseId: 'shovel' })
    expect(back?.members.map((m) => [m.memberId, m.shareMinor])).toEqual([
      ['stas', 0n],
      ['sasha', 20000n],
      ['dima', 5000n],
      ['olya', 0n]
    ])
  })

  test('nothing changes while the payer is away; a repeated start just finishes', async () => {
    const { service, members, chipIns } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    expect(await service.execute('stas', { action: 'start', purchaseId: 'shovel' })).not.toBeNull()
    expect(chipIns()).toHaveLength(1)
    members[0]!.status = 'away'
    await expect(
      service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal })
    ).rejects.toMatchObject({ code: 'payer_away' })
  })
})

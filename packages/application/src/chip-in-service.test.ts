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
    closedPeriods?: readonly string[]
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
    coreVersion: 1,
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
    billClosed: async (period) => input.closedPeriods?.includes(period) ?? false,
    purchase: async (id) => (id === purchase.id ? purchase : null),
    async saveSplit(current, shares, { change, openPeriod }) {
      if (input.openPeriod !== undefined && input.openPeriod !== openPeriod)
        throw new ChipInError('Closed', 'closed')
      const purchaseId = current.id
      switch (change.action) {
        case 'start':
          await repository.startChipIn({ purchaseId, ask: change.ask })
          break
        case 'ask':
          await repository.setChipInAsk({ purchaseId, ask: change.ask })
          break
        case 'choose':
          await repository.setChipInChoice({
            purchaseId,
            memberId: change.memberId,
            choice: change.choice
          })
          break
        case 'stop':
          await repository.deleteChipIn(purchaseId)
          break
      }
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

  test('a purchase going into a bill already closed cannot start one', async () => {
    const { service } = setup({ closedPeriods: ['2027-01'] })
    expect(await service.canStart('shovel')).toBe(false)
    await expect(
      service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    ).rejects.toMatchObject({ code: 'closed' })
  })

  test('a purchase in another currency chips in like any other', async () => {
    const { service, saved, purchase } = setup()
    purchase().currency = 'USD'
    expect(await service.canStart('shovel')).toBe(true)
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    await service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal })
    expect(saved.at(-1)).toEqual({ stas: 16667n, sasha: 8333n })
  })

  test('switching to equal replaces the previous amount and rejects a stale quote', async () => {
    const { service, purchase, saved } = setup()
    purchase().amountMinor = 3000n
    const purchaseId = 'shovel'
    await service.execute('stas', { action: 'start', purchaseId })
    await service.execute('sasha', {
      action: 'choose',
      purchaseId,
      choice: { kind: 'amount', amountMinor: 2400n }
    })
    const choose = (shareMinor: bigint) =>
      service.execute('sasha', {
        action: 'choose',
        purchaseId,
        choice: equal,
        expected: { shareMinor, currency: 'GEL' }
      })
    await expect(choose(300n)).rejects.toMatchObject({ code: 'stale' })
    expect(saved).toHaveLength(2)
    expect((await service.view(purchaseId))?.collectedMinor).toBe(2400n)
    expect((await choose(1000n))?.collectedMinor).toBe(1000n)
  })

  test('opening a chip-in never writes, even when the stored split differs', async () => {
    const { service, saved, purchase } = setup()
    await service.execute('stas', { action: 'start', purchaseId: 'shovel' })
    await service.execute('sasha', { action: 'choose', purchaseId: 'shovel', choice: equal })
    expect(saved).toHaveLength(2)
    purchase().participants = []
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

  test('withdrawing after a price reduction restores the other raw answer in both the split and the card', async () => {
    const { service, purchase, saved } = setup()
    const purchaseId = 'shovel'
    await service.execute('stas', { action: 'start', purchaseId })
    for (const actor of ['sasha', 'dima']) {
      await service.execute(actor, {
        action: 'choose',
        purchaseId,
        choice: { kind: 'amount', amountMinor: 6000n }
      })
    }
    purchase().amountMinor = 10000n
    const preview = await service.execute('sasha', { action: 'get', purchaseId })
    expect(preview?.replacement).toEqual({ equalMinor: 2000n, maxOwnMinor: 4000n })
    const displayed = await service.execute('sasha', {
      action: 'choose',
      purchaseId,
      choice: { kind: 'declined' }
    })
    expect(displayed?.collectedMinor).toBe(6000n)
    expect(saved.at(-1)).toEqual({ stas: 4000n, dima: 6000n })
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

import { describe, expect, test } from 'bun:test'

import type { MiniAppContribution, MiniAppDashboard } from '@/api'
import { contributionPeers, contributionPreview, sortContributions } from './contribution-model'

describe('contributionPreview', () => {
  test('raises the contributor by the whole amount and lowers each other member equally', () => {
    expect(contributionPreview(3000n, 3)).toEqual({
      amountMinor: 3000n,
      others: 3,
      eachMinMinor: 1000n,
      eachMaxMinor: 1000n
    })
  })

  test('gives the range when the tetri do not split evenly', () => {
    expect(contributionPreview(1000n, 3)).toEqual({
      amountMinor: 1000n,
      others: 3,
      eachMinMinor: 333n,
      eachMaxMinor: 334n
    })
    expect(contributionPreview(1n, 2)).toMatchObject({ eachMinMinor: 0n, eachMaxMinor: 1n })
  })

  test('has nothing to show without an amount or anyone to share with', () => {
    expect(contributionPreview(0n, 3)).toBeNull()
    expect(contributionPreview(-100n, 3)).toBeNull()
    expect(contributionPreview(3000n, 0)).toBeNull()
  })
})

describe('contributionPeers', () => {
  const member = (memberId: string, status?: 'active' | 'away' | 'left') =>
    ({
      memberId,
      displayName: memberId,
      ...(status ? { status } : {})
    }) as unknown as MiniAppDashboard['members'][number]

  test('keeps the other active members, counting a missing status as active', () => {
    const dashboard = {
      members: [
        member('me'),
        member('a', 'active'),
        member('b'),
        member('c', 'left'),
        member('d', 'away')
      ]
    }
    expect(contributionPeers(dashboard, 'me').map((entry) => entry.memberId)).toEqual(['a', 'b'])
  })
})

describe('sortContributions', () => {
  test('puts the newest first without changing the input', () => {
    const entry = (id: string, createdAt: string) => ({ id, createdAt }) as MiniAppContribution
    const list = [
      entry('old', '2026-12-01T10:00:00.000Z'),
      entry('new', '2026-12-05T10:00:00.000Z')
    ]
    expect(sortContributions(list).map((item) => item.id)).toEqual(['new', 'old'])
    expect(list.map((item) => item.id)).toEqual(['old', 'new'])
  })
})

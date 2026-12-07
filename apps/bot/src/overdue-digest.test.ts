import { describe, expect, test } from 'bun:test'
import { GrammyError } from 'grammy'

import type { FinanceDashboard } from '@household/application'
import { Money, Temporal } from '@household/domain'
import type { OverduePaymentDigestRecord, OverduePaymentDigestRepository } from '@household/ports'

import { createOverdueDigestService } from './overdue-digest'

const gel = (minor: bigint) => Money.fromMinor(minor, 'GEL')
const ALISA = '6a318dd6-c150-4c33-b9b4-ca94635c019c'

// November utilities (due the 5th) are still open for Alisa.
function overdueDashboard(owesMinor = 11621n): FinanceDashboard {
  return {
    period: '2026-12',
    currency: 'GEL',
    rentDueDay: 20,
    utilitiesDueDay: 5,
    billingStage: 'utilities',
    utilityBillingPlan: null,
    paymentPeriods: [
      {
        period: '2026-11',
        utilityTotal: gel(0n),
        hasOverdueBalance: true,
        isCurrentPeriod: false,
        kinds: [
          {
            kind: 'utilities',
            totalDue: gel(0n),
            totalPaid: gel(0n),
            totalRemaining: gel(owesMinor),
            unresolvedMembers:
              owesMinor > 0n
                ? [
                    {
                      memberId: ALISA,
                      displayName: 'Алиса',
                      suggestedAmount: gel(owesMinor),
                      baseDue: gel(owesMinor),
                      paid: gel(0n),
                      remaining: gel(owesMinor),
                      effectivelySettled: false
                    }
                  ]
                : []
          }
        ]
      }
    ]
  } as unknown as FinanceDashboard
}

const rejected = () =>
  new GrammyError(
    'Call failed',
    { ok: false, error_code: 400, description: 'Bad Request: message to delete not found' },
    'sendPhoto',
    {}
  )

const clock = { now: Temporal.Instant.from('2026-12-06T06:05:00Z') } // 10:05 in Tbilisi
const at = (iso: string) => {
  clock.now = Temporal.Instant.from(iso)
}

// Same unique key as the Postgres table.
function memoryRepository(): OverduePaymentDigestRepository & {
  rows: Map<string, OverduePaymentDigestRecord>
} {
  const rows = new Map<string, OverduePaymentDigestRecord>()
  const key = (input: { householdId: string; localDate: string }) =>
    `${input.householdId}:${input.localDate}`
  return {
    rows,
    async claimDigest(input) {
      if (rows.has(key(input))) return false
      rows.set(key(input), {
        householdId: input.householdId,
        localDate: input.localDate,
        status: 'sending',
        telegramChatId: null,
        telegramMessageId: null,
        claimedAt: clock.now,
        sentAt: null,
        clearedAt: null
      })
      return true
    },
    async releaseDigest(input) {
      if (rows.get(key(input))?.status === 'sending') rows.delete(key(input))
    },
    async markDigestSent(input) {
      const row = rows.get(key(input))!
      rows.set(key(input), {
        ...row,
        status: 'sent',
        telegramChatId: input.telegramChatId,
        telegramMessageId: input.telegramMessageId,
        sentAt: input.sentAt
      })
    },
    async listDigestsToClear(input) {
      return [...rows.values()]
        .filter(
          (row) =>
            row.householdId === input.householdId &&
            row.status === 'sent' &&
            row.clearedAt === null &&
            row.localDate < input.beforeLocalDate
        )
        .sort((left, right) => left.localDate.localeCompare(right.localDate))
    },
    async markDigestCleared(input) {
      const row = rows.get(key(input))!
      rows.set(key(input), { ...row, clearedAt: input.clearedAt })
    }
  }
}

function setup(
  input: {
    repository?: ReturnType<typeof memoryRepository>
    dashboard?: () => Promise<FinanceDashboard | null>
    sendError?: () => Error | null
    deleteError?: () => Error | null
    failRender?: boolean
    renderTakes?: { minutes: number }
    noTopic?: boolean
  } = {}
) {
  const repository = input.repository ?? memoryRepository()
  const sent: { kind: 'photo' | 'text'; caption: string; messageId: string }[] = []
  const deleted: string[] = []
  const errors: string[] = []
  let nextMessageId = 100
  const service = createOverdueDigestService({
    householdConfigurationRepository: {
      listReminderTargets: async () => [
        {
          householdId: 'h',
          householdName: 'Кожур',
          telegramChatId: '-100',
          telegramThreadId: '2033',
          locale: 'ru',
          timezone: 'Asia/Tbilisi',
          rentDueDay: 20,
          rentWarningDay: 15,
          utilitiesDueDay: 5,
          utilitiesReminderDay: 1
        }
      ],
      getHouseholdTopicBinding: async () =>
        input.noTopic
          ? null
          : { householdId: 'h', role: 'payments', telegramThreadId: '136', topicName: 'Оплаты' }
    },
    financeServiceForHousehold: () => ({
      generateDashboard: input.dashboard ?? (async () => overdueDashboard())
    }),
    repository,
    renderImage: async () => {
      if (input.renderTakes) clock.now = clock.now.add(input.renderTakes)
      if (input.failRender) throw new Error('wasm missing')
      return new Uint8Array([1, 2, 3])
    },
    transport: {
      async sendPhoto(message) {
        const error = input.sendError?.()
        if (error) throw error
        const messageId = String(nextMessageId++)
        sent.push({ kind: 'photo', caption: message.caption, messageId })
        return { telegramMessageId: messageId }
      },
      async sendMessage(message) {
        const error = input.sendError?.()
        if (error) throw error
        const messageId = String(nextMessageId++)
        sent.push({ kind: 'text', caption: message.text, messageId })
        return { telegramMessageId: messageId }
      },
      async deleteMessage(message) {
        const error = input.deleteError?.()
        if (error) throw error
        deleted.push(message.messageId)
      }
    },
    now: () => clock.now,
    logger: {
      error: (fields: { event: string }) => errors.push(fields.event),
      warn: () => {},
      info: () => {},
      debug: () => {}
    } as never
  })
  return { service, repository, sent, deleted, errors }
}

describe('overdue digest', () => {
  test('sends once a day in daytime, and never twice, even after a restart', async () => {
    at('2026-12-06T05:30:00Z') // 09:30 local: too early
    const first = setup()
    await first.service.tick()
    expect(first.sent).toEqual([])

    at('2026-12-06T06:05:00Z')
    await first.service.tick()
    await first.service.tick()
    expect(first.sent).toHaveLength(1)
    expect(first.sent[0]!.kind).toBe('photo')
    // The picture lists who owes what; the caption under it only sums up.
    expect(first.sent[0]!.caption).toContain('Всего 116.21 ₾')
    expect(first.sent[0]!.caption).not.toContain('Алиса —')

    const restarted = setup({ repository: first.repository })
    at('2026-12-06T12:00:00Z')
    await restarted.service.tick()
    expect(restarted.sent).toEqual([])

    at('2026-12-06T18:30:00Z') // 22:30 local: too late, even for a new day's process
    const late = setup()
    await late.service.tick()
    expect(late.sent).toEqual([])
  })

  test('two overlapping ticks share one run', async () => {
    at('2026-12-06T06:05:00Z')
    const f = setup()
    await Promise.all([f.service.tick(), f.service.tick()])
    expect(f.sent).toHaveLength(1)
  })

  test('the next day posts a new digest and deletes the previous one', async () => {
    at('2026-12-06T06:05:00Z')
    const f = setup()
    await f.service.tick()
    at('2026-12-07T06:05:00Z')
    await f.service.tick()

    expect(f.sent.map((item) => item.messageId)).toEqual(['100', '101'])
    expect(f.deleted).toEqual(['100'])
    expect(f.repository.rows.get('h:2026-12-06')!.clearedAt).not.toBeNull()
  })

  test('once everyone has paid, nothing new is sent and the old digest is removed', async () => {
    let owes = 11621n
    at('2026-12-06T06:05:00Z')
    const f = setup({ dashboard: async () => overdueDashboard(owes) })
    await f.service.tick()
    owes = 0n
    at('2026-12-07T06:05:00Z')
    await f.service.tick()

    expect(f.sent).toHaveLength(1)
    expect(f.deleted).toEqual(['100'])
    expect([...f.repository.rows.keys()]).toEqual(['h:2026-12-06'])
  })

  test('a delete that failed in transit is tried again; one Telegram refuses is let go', async () => {
    const repository = memoryRepository()
    at('2026-12-06T06:05:00Z')
    await setup({ repository }).service.tick()

    at('2026-12-07T06:05:00Z')
    const flaky = setup({ repository, deleteError: () => new Error('socket hang up') })
    await flaky.service.tick()
    expect(repository.rows.get('h:2026-12-06')!.clearedAt).toBeNull()

    at('2026-12-08T06:05:00Z')
    const refused = setup({ repository, deleteError: rejected })
    await refused.service.tick()
    expect(repository.rows.get('h:2026-12-06')!.clearedAt).not.toBeNull()
    expect(repository.rows.get('h:2026-12-07')!.clearedAt).not.toBeNull()
  })

  test('a send Telegram rejects gives the claim back and is retried after a few minutes', async () => {
    let failing = true
    at('2026-12-06T06:05:00Z')
    const f = setup({ sendError: () => (failing ? rejected() : null) })
    await f.service.tick()
    expect(f.sent).toEqual([])
    expect(f.errors).toContain('overdue_digest.send_failed')
    expect(f.repository.rows.size).toBe(0)

    failing = false
    at('2026-12-06T06:07:00Z')
    await f.service.tick()
    expect(f.sent).toEqual([])
    at('2026-12-06T06:11:00Z')
    await f.service.tick()
    expect(f.sent).toHaveLength(1)
  })

  test('a send that may have gone through is never repeated that day', async () => {
    let failing = true
    at('2026-12-06T06:05:00Z')
    const f = setup({ sendError: () => (failing ? new Error('ETIMEDOUT') : null) })
    await f.service.tick()
    expect(f.errors).toContain('overdue_digest.send_uncertain')

    failing = false
    at('2026-12-06T09:00:00Z')
    await f.service.tick()
    const restarted = setup({ repository: f.repository })
    await restarted.service.tick()
    expect([...f.sent, ...restarted.sent]).toEqual([])
  })

  test('a claim held by another worker is left alone, however old', async () => {
    const repository = memoryRepository()
    at('2026-12-06T06:05:00Z')
    await repository.claimDigest({ householdId: 'h', localDate: '2026-12-06' })

    at('2026-12-06T09:00:00Z')
    const f = setup({ repository })
    await f.service.tick()
    expect(f.sent).toEqual([])
  })

  test('a run that started just before the window closed does not post after it', async () => {
    at('2026-12-06T16:59:30Z') // 20:59:30 local
    const f = setup({ renderTakes: { minutes: 1 } })
    await f.service.tick()
    expect(f.sent).toEqual([])
    expect(f.repository.rows.size).toBe(0)
  })

  test('a broken image still sends the text, and the operator hears about it', async () => {
    at('2026-12-06T06:05:00Z')
    const f = setup({ failRender: true })
    await f.service.tick()
    expect(f.sent.map((item) => item.kind)).toEqual(['text'])
    expect(f.errors).toContain('overdue_digest.render_failed')
  })

  test('a dashboard failure is reported and retried later; no payments topic is skipped', async () => {
    at('2026-12-06T06:05:00Z')
    let fail = true
    const f = setup({
      dashboard: async () => {
        if (fail) throw new Error('FX provider down')
        return overdueDashboard()
      }
    })
    await f.service.tick()
    expect(f.errors).toEqual(['overdue_digest.dashboard_failed'])
    fail = false
    at('2026-12-06T06:25:00Z')
    await f.service.tick()
    expect(f.sent).toHaveLength(1)

    const noTopic = setup({ noTopic: true })
    await noTopic.service.tick()
    expect(noTopic.sent).toEqual([])
  })
})

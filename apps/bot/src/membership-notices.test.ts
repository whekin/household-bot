import { expect, test } from 'bun:test'

import type { HouseholdMemberRecord } from '@household/ports'

import { createMembershipNotices } from './membership-notices'

function harness(send?: (telegramUserId: string) => void) {
  const sent: { telegramUserId: string; text: string }[] = []
  const claims = new Set<string>()
  const person = (id: string, extra: object) =>
    ({
      id,
      telegramUserId: `tg-${id}`,
      status: 'active',
      isAdmin: true,
      preferredLocale: null,
      householdDefaultLocale: 'ru',
      ...extra
    }) as unknown as HouseholdMemberRecord
  return {
    sent,
    notices: createMembershipNotices({
      householdConfigurationRepository: {
        listHouseholdMembers: async () => [
          person('stas', {}),
          person('mia', { preferredLocale: 'en' }),
          person('gone', { status: 'left' }),
          person('ion', { isAdmin: false })
        ],
        getHouseholdChatByHouseholdId: async () => ({ householdName: 'Дом <3>' }) as never
      },
      processedBotMessageRepository: {
        async deliverOnce({ sourceMessageKey }, deliver) {
          if (claims.has(sourceMessageKey)) return { sent: false }
          const result = await deliver()
          claims.add(sourceMessageKey)
          return { sent: true, result }
        }
      },
      async sendMessage({ telegramUserId, text }) {
        send?.(telegramUserId)
        sent.push({ telegramUserId, text })
      }
    })
  }
}

const request = { householdId: 'h', telegramUserId: '7', displayName: 'Анна <b>' }

test('a join request reaches each active admin once a day, in their language', async () => {
  const { notices, sent } = harness()
  await notices.requested(request)
  await notices.requested(request)
  expect(sent.map((message) => message.telegramUserId)).toEqual(['tg-stas', 'tg-mia'])
  expect(sent[0]!.text).toContain('<b>Анна &lt;b&gt;</b> просится в дом')
  expect(sent[1]!.text).toContain('asks to join')
})

test('one admin who blocked the bot does not keep it from the others', async () => {
  const { notices, sent } = harness((id) => {
    if (id === 'tg-stas') throw new Error('Forbidden')
  })
  await notices.requested(request)
  expect(sent.map((message) => message.telegramUserId)).toEqual(['tg-mia'])
})

test('the newcomer hears they are in', async () => {
  const { notices, sent } = harness()
  await notices.approved({
    householdId: 'h',
    telegramUserId: '7',
    preferredLocale: null,
    householdDefaultLocale: 'ru'
  })
  expect(sent).toHaveLength(1)
  expect(sent[0]!.text).toContain('Добро пожаловать в <b>Дом &lt;3&gt;</b>')
})

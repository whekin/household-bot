import { describe, expect, test } from 'bun:test'
import { GrammyError } from 'grammy'

import type { HouseholdTopicRole } from '@household/ports'

import { renamePendingTopics } from './topic-renames'

function setup(rename: (name: string) => Promise<void>) {
  const pending = [
    {
      householdId: 'h',
      role: 'chores' as HouseholdTopicRole,
      telegramThreadId: '11',
      topicName: 'Напоминания',
      telegramChatId: '-100',
      pendingName: 'Дела по дому'
    }
  ]
  const settled: { role: string; renamedTo: string | null }[] = []
  const renamed: { chatId: string; threadId: string; name: string }[] = []
  const run = () =>
    renamePendingTopics({
      repository: {
        listPendingTopicRenames: async () => pending,
        settleTopicRename: async (input) => {
          settled.push({ role: input.role, renamedTo: input.renamedTo })
        }
      },
      renameTopic: async (input) => {
        renamed.push(input)
        await rename(input.name)
      }
    })
  return { run, settled, renamed }
}

const refusal = (description: string, errorCode = 400) =>
  new GrammyError(
    'Call failed',
    { ok: false, error_code: errorCode, description },
    'editForumTopic',
    {}
  )

describe('renamePendingTopics', () => {
  test('renames the topic and remembers its new name', async () => {
    const f = setup(async () => {})
    await f.run()
    expect(f.renamed).toEqual([{ chatId: '-100', threadId: '11', name: 'Дела по дому' }])
    expect(f.settled).toEqual([{ role: 'chores', renamedTo: 'Дела по дому' }])
  })

  test('a topic that already has the name counts as renamed', async () => {
    const f = setup(async () => {
      throw refusal('Bad Request: TOPIC_NOT_MODIFIED')
    })
    await f.run()
    expect(f.settled).toEqual([{ role: 'chores', renamedTo: 'Дела по дому' }])
  })

  test('a refusal keeps the old name and is not tried again', async () => {
    const f = setup(async () => {
      throw refusal('Bad Request: not enough rights to manage topics')
    })
    await f.run()
    expect(f.settled).toEqual([{ role: 'chores', renamedTo: null }])
  })

  test('a flood wait leaves the rename for the next start', async () => {
    const f = setup(async () => {
      throw refusal('Too Many Requests: retry after 5', 429)
    })
    await f.run()
    expect(f.settled).toEqual([])
  })

  test('a network failure leaves the rename for the next start', async () => {
    const f = setup(async () => {
      throw new Error('socket hang up')
    })
    await f.run()
    expect(f.settled).toEqual([])
  })
})

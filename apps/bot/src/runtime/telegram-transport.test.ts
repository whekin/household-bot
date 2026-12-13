import { expect, test } from 'bun:test'
import { Bot } from 'grammy'

import { createTelegramTransport } from './telegram-transport'

test('direct reminders render member text literally with HTML enabled', async () => {
  const bot = new Bot('000000:test-token')
  const requests: unknown[] = []
  bot.api.config.use(async (_next, method, payload) => {
    requests.push({ method, payload })
    return { ok: true, result: true } as never
  })
  await createTelegramTransport(bot).sendDirectMessage({
    telegramUserId: '123',
    text: '⏰ Reminder: <b>milk</b> & tea'
  })
  expect(requests).toMatchObject([
    {
      method: 'sendMessage',
      payload: {
        chat_id: '123',
        parse_mode: 'HTML',
        text: '⏰ Reminder: &lt;b&gt;milk&lt;/b&gt; &amp; tea'
      }
    }
  ])
})

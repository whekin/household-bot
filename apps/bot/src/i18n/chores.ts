import type { BotLocale } from './types'

// Household chores in the reminders topic. Messages are Telegram HTML: the caller
// escapes titles and names. Toasts are plain text.

const ru = {
  due: (title: string) => `🔔 Пора: <b>${title}</b>`,
  lastDone: (name: string, date: string) => `Прошлый раз — ${name}, ${date}`,
  done: (title: string, name: string) => `✅ <b>${title}</b> — ${name}`,
  next: (date: string) => `Следующий раз — ${date}`,
  doneButton: 'Готово',
  toastDone: (next: string | null) => (next ? `Записано. Следующий раз — ${next}` : 'Записано'),
  toastStale: 'Это уже отмечено',
  toastMembersOnly: 'Отмечать могут участники дома',
  toastFailed: 'Не получилось. Попробуйте ещё раз.'
}

const en: typeof ru = {
  due: (title) => `🔔 Time to: <b>${title}</b>`,
  lastDone: (name, date) => `Last time — ${name}, ${date}`,
  done: (title, name) => `✅ <b>${title}</b> — ${name}`,
  next: (date) => `Next time — ${date}`,
  doneButton: 'Done',
  toastDone: (next) => (next ? `Saved. Next time — ${next}` : 'Saved'),
  toastStale: 'This is already done',
  toastMembersOnly: 'Only household members can mark this',
  toastFailed: 'That did not work. Try again.'
}

export const choreCopy: Record<BotLocale, typeof ru> = { ru, en }

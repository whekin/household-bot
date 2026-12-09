import type { BotLocale } from './types'

// Household chores in the chores topic. Messages are Telegram HTML: the caller
// escapes titles and names. Toasts are plain text.

const ru = {
  due: (title: string) => `🔔 Пора: <b>${title}</b>`,
  lastDone: (name: string, date: string) => `Прошлый раз — ${name}, ${date}`,
  done: (title: string, name: string) => `✅ <b>${title}</b> — ${name}`,
  next: (date: string) => `Следующий раз — ${date}`,
  taken: (title: string) => `🧽 <b>${title}</b>`,
  takenBy: (name: string, date: string) => `Взято: ${name} · с ${date}`,
  skipped: (title: string) => `⏭ <b>${title}</b> — в этот раз пропустили`,
  nudgeOpen: (title: string) => `🔔 Всё ещё ждёт: <b>${title}</b>. Кто возьмётся?`,
  nudgeTaker: (mention: string, title: string) => `${mention}, как там «${title}»?`,
  doneButton: 'Готово',
  takeButton: 'Беру',
  releaseButton: 'Вернуть',
  toastDone: (next: string | null) => (next ? `Записано. Следующий раз — ${next}` : 'Записано'),
  toastTaken: 'Записали на вас. Нажмите «Готово», когда сделаете',
  toastAlreadyTaken: (name: string) => `Уже взято: ${name}`,
  toastReleased: 'Вернули в общий список',
  toastNotTaker: 'Вернуть может тот, кто взял',
  toastStale: 'Это уже отмечено',
  toastMembersOnly: 'Отмечать могут участники дома',
  toastFailed: 'Не получилось. Попробуйте ещё раз.'
}

const en: typeof ru = {
  due: (title) => `🔔 Time to: <b>${title}</b>`,
  lastDone: (name, date) => `Last time — ${name}, ${date}`,
  done: (title, name) => `✅ <b>${title}</b> — ${name}`,
  next: (date) => `Next time — ${date}`,
  taken: (title) => `🧽 <b>${title}</b>`,
  takenBy: (name, date) => `Taken: ${name} · since ${date}`,
  skipped: (title) => `⏭ <b>${title}</b> — skipped this time`,
  nudgeOpen: (title) => `🔔 Still waiting: <b>${title}</b>. Who takes it?`,
  nudgeTaker: (mention, title) => `${mention}, how is «${title}» going?`,
  doneButton: 'Done',
  takeButton: 'On it',
  releaseButton: 'Give back',
  toastDone: (next) => (next ? `Saved. Next time — ${next}` : 'Saved'),
  toastTaken: 'It is yours. Press «Done» once it is done',
  toastAlreadyTaken: (name) => `Already taken: ${name}`,
  toastReleased: 'Back for anyone to take',
  toastNotTaker: 'Only who took it can give it back',
  toastStale: 'This is already done',
  toastMembersOnly: 'Only household members can mark this',
  toastFailed: 'That did not work. Try again.'
}

export const choreCopy: Record<BotLocale, typeof ru> = { ru, en }

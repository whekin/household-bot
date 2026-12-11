import type { BotLocale } from './types'

// Household chores in the chores topic. Messages are Telegram HTML: the caller
// escapes titles and names. Toasts are plain text.

function ruDays(days: number): string {
  const last = days % 10
  const lastTwo = days % 100
  if (last === 1 && lastTwo !== 11) return 'день'
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return 'дня'
  return 'дней'
}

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
  until: (date: string) => `до ${date}`,
  nudgeOpenLastDay: (title: string) => `🔔 Сегодня последний день: <b>${title}</b>. Кто возьмётся?`,
  nudgeTakerLastDay: (mention: string, title: string) =>
    `${mention}, сегодня последний день для «${title}»`,
  // Assistant confirmation cards; each reads after «🤖 …?» and in «… — сохранено».
  every: (days: number | null) =>
    days === null
      ? 'один раз'
      : days === 1
        ? 'каждый день'
        : days === 7
          ? 'раз в неделю'
          : days === 14
            ? 'раз в 2 недели'
            : days === 30
              ? 'раз в месяц'
              : `раз в ${days} ${ruDays(days)}`,
  agentCreate: (title: string, every: string | null, first: string, until: string | null) =>
    every === null
      ? `добавить дело «${title}» на ${first}${until ? ` · до ${until}` : ''}`
      : `добавить дело «${title}» · ${every} · первый раз ${first}`,
  agentDeadline: (date: string | null) => (date ? `сделать до ${date}` : 'без срока'),
  // What the confirmed card says once it is done.
  agentCreated: (title: string, every: string | null, first: string, until: string | null) =>
    every === null
      ? `Добавлено дело «${title}» на ${first}${until ? ` · до ${until}` : ''}`
      : `Добавлено дело «${title}» · ${every} · первый раз ${first}`,
  agentUpdated: (title: string, changes: string) => `Изменено дело «${title}»: ${changes}`,
  agentDeleted: (title: string) => `Удалено дело «${title}»`,
  agentTook: (title: string, name: string) => `${name} берёт «${title}»`,
  agentReleased: (title: string) => `«${title}» снова общее`,
  agentDid: (title: string, name: string) => `«${title}» сделано · ${name}`,
  agentSkipped: (title: string) => `«${title}» пропущено в этот раз`,
  agentUpdate: (title: string, changes: string) => `изменить дело «${title}»: ${changes}`,
  agentRename: (title: string) => `название «${title}»`,
  agentEvery: (every: string) => every,
  agentDue: (date: string) => `в следующий раз ${date}`,
  agentDelete: (title: string) => `удалить дело «${title}»`,
  agentTake: (title: string, name: string) => `${name} берёт «${title}»`,
  agentRelease: (title: string, name: string) => `вернуть «${title}» в общий список (${name})`,
  agentDone: (title: string, name: string) => `«${title}» сделано · ${name}`,
  agentSkip: (title: string) => `пропустить «${title}» в этот раз`,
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
  until: (date) => `by ${date}`,
  nudgeOpenLastDay: (title) => `🔔 Last day today: <b>${title}</b>. Who takes it?`,
  nudgeTakerLastDay: (mention, title) => `${mention}, today is the last day for «${title}»`,
  every: (days) =>
    days === null
      ? 'once'
      : days === 1
        ? 'every day'
        : days === 7
          ? 'every week'
          : days === 14
            ? 'every 2 weeks'
            : days === 30
              ? 'every month'
              : `every ${days} days`,
  agentCreate: (title, every, first, until) =>
    every === null
      ? `add the chore «${title}» for ${first}${until ? ` · by ${until}` : ''}`
      : `add the chore «${title}» · ${every} · first on ${first}`,
  agentDeadline: (date) => (date ? `done by ${date}` : 'no deadline'),
  agentCreated: (title, every, first, until) =>
    every === null
      ? `Added the chore «${title}» for ${first}${until ? ` · by ${until}` : ''}`
      : `Added the chore «${title}» · ${every} · first on ${first}`,
  agentUpdated: (title, changes) => `Changed the chore «${title}»: ${changes}`,
  agentDeleted: (title) => `Deleted the chore «${title}»`,
  agentTook: (title, name) => `${name} takes «${title}»`,
  agentReleased: (title) => `«${title}» is anyone's again`,
  agentDid: (title, name) => `«${title}» done · ${name}`,
  agentSkipped: (title) => `«${title}» skipped this time`,
  agentUpdate: (title, changes) => `change the chore «${title}»: ${changes}`,
  agentRename: (title) => `name «${title}»`,
  agentEvery: (every) => every,
  agentDue: (date) => `next on ${date}`,
  agentDelete: (title) => `delete the chore «${title}»`,
  agentTake: (title, name) => `${name} takes «${title}»`,
  agentRelease: (title, name) => `give «${title}» back to everyone (${name})`,
  agentDone: (title, name) => `«${title}» done · ${name}`,
  agentSkip: (title) => `skip «${title}» this time`,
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

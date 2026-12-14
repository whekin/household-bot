import { formatMonthDisplay, pluralRu } from '@household/domain'

import type { BotLocale } from './types'

// The purchase review in the chat: one card in the group, private nudges, objections.
// Names and notes arrive escaped. The group card never says who objects or to what.

const ru = {
  cardTitle: (period: string) =>
    `🛒 <b>Проверка покупок · счёт за ${formatMonthDisplay(period, 'ru')}</b>`,
  cardIntro: 'Счёт придёт, когда все согласуют покупки.',
  cardProgress: (done: number, total: number) => `Проверили ${done} из ${total}`,
  cardObjection: 'По одной из покупок есть возражение: счёт подождёт, пока вопрос не решится.',
  cardBroken:
    'В одной из покупок не сходятся доли. Счёт подождёт, пока её не исправит админ или тот, кто платил.',
  cardDone: (period: string) =>
    `✅ <b>Покупки в счёте за ${formatMonthDisplay(period, 'ru')} проверены</b>`,
  cardBillSoon: 'Счёт придёт сюда, как только будет готов.',
  button: 'Проверить мои покупки',
  openButton: 'Открыть проверку',
  /** A held bill, wherever a bill would have been shown. */
  held: (period: string, kind: 'utilities' | 'rent') =>
    `⏳ ${kind === 'rent' ? 'Аренда' : 'Коммуналка'} за ${formatMonthDisplay(period, 'ru')} ждёт проверки покупок. Пока платить не нужно.`,
  nudgeReview: (period: string, count: number) =>
    `🛒 Счёт за ${formatMonthDisplay(period, 'ru')} ждёт вас: осталось проверить ${count} ${pluralRu(count, ['покупку', 'покупки', 'покупок'])}.`,
  nudgeApprove: (period: string) =>
    `🛒 Все покупки проверены. Чтобы счёт за ${formatMonthDisplay(period, 'ru')} мог прийти, осталось согласовать итог.`,
  nudgeObjection: (period: string) =>
    `🛒 По вашей покупке есть возражение, поэтому счёт за ${formatMonthDisplay(period, 'ru')} ждёт. Поправьте её или договоритесь.`,
  nudgeBroken: (period: string, title: string) =>
    `🛒 В покупке «${title}» не сходятся доли, поэтому счёт за ${formatMonthDisplay(period, 'ru')} ждёт. Исправьте её, и проверка откроется.`,
  objection: (name: string, title: string, note: string | null) =>
    `💬 ${name}: возражение к вашей покупке «${title}».${note ? `\n<blockquote>${note}</blockquote>` : ''}\nПоправьте покупку или договоритесь: счёт подождёт.`,
  untitled: 'без названия',
  unreachable: (mention: string, period: string) =>
    `${mention}, счёт за ${formatMonthDisplay(period, 'ru')} ждёт вашей проверки. Лично написать не вышло: сначала нужно открыть чат с ботом.`,
  stuck: (period: string, names: string) =>
    `⏳ Счёт за ${formatMonthDisplay(period, 'ru')} всё ещё ждёт. Не готово: ${names}.\nМожно не ждать: в проверке есть кнопка «Не ждать остальных». Несогласованные покупки перейдут в следующий счёт.`
}

const en: typeof ru = {
  cardTitle: (period) => `🛒 <b>Purchase review · ${formatMonthDisplay(period, 'en')} bill</b>`,
  cardIntro: 'The bill comes once everyone has approved the purchases.',
  cardProgress: (done, total) => `${done} of ${total} done`,
  cardObjection: 'Someone objects to a purchase: the bill waits until it’s settled.',
  cardBroken:
    'The shares of one purchase don’t add up. The bill waits until an admin or whoever paid fixes it.',
  cardDone: (period) =>
    `✅ <b>Purchases in the ${formatMonthDisplay(period, 'en')} bill are checked</b>`,
  cardBillSoon: 'The bill comes here as soon as it’s ready.',
  button: 'Check my purchases',
  openButton: 'Open the review',
  held: (period, kind) =>
    `⏳ ${formatMonthDisplay(period, 'en')} ${kind} is waiting for the purchase review. No payment is due yet.`,
  nudgeReview: (period, count) =>
    `🛒 The ${formatMonthDisplay(period, 'en')} bill is waiting for you: ${count} ${count === 1 ? 'purchase' : 'purchases'} left to check.`,
  nudgeApprove: (period) =>
    `🛒 Every purchase is checked. Approve the total so the ${formatMonthDisplay(period, 'en')} bill can go out.`,
  nudgeObjection: (period) =>
    `🛒 Someone objects to a purchase you paid for, so the ${formatMonthDisplay(period, 'en')} bill is waiting. Fix it or talk it over.`,
  nudgeBroken: (period, title) =>
    `🛒 The shares of “${title}” don’t add up, so the ${formatMonthDisplay(period, 'en')} bill is waiting. Fix it and the review opens.`,
  objection: (name, title, note) =>
    `💬 ${name} objects to your purchase “${title}”.${note ? `\n<blockquote>${note}</blockquote>` : ''}\nFix it or talk it over: the bill will wait.`,
  untitled: 'untitled',
  unreachable: (mention, period) =>
    `${mention}, the ${formatMonthDisplay(period, 'en')} bill is waiting for your check. I couldn’t message you: open a chat with the bot first.`,
  stuck: (period, names) =>
    `⏳ The ${formatMonthDisplay(period, 'en')} bill is still waiting. Not done: ${names}.\nYou don’t have to wait: the review has a “Don’t wait for the rest” button. Purchases not agreed on move to the next bill.`
}

export const purchaseReviewCopy: Record<BotLocale, typeof ru> = { ru, en }

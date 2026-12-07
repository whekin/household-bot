import { formatMonthDisplay } from '@household/domain'

import type { BotLocale } from './types'

// Copy drawn into the /bill picture. Plain text only: it is laid out by satori, not
// parsed by Telegram. Third person: the whole household reads it.

const ru = {
  title: (period: string) => `Коммуналка за ${formatMonthDisplay(period, 'ru')}`,
  subtitle: (total: string, dueDate: string | null) =>
    `Всего ${total}${dueDate ? ` · до ${dueDate}` : ''}`,
  member: 'Кто',
  share: 'Доля',
  purchases: 'Покупки',
  carry: 'Перенос',
  amount: 'Итого',
  paid: 'оплачено',
  nothing: 'платить нечего',
  treat: (name: string, amount: string) => `${name} проставляется: ${amount}`,
  treatEffect: (each: string | null) =>
    each ? `У остальных доли меньше на ${each}` : 'У остальных доли меньше',
  shareLegend: 'доля',
  purchasesLegend: 'покупки',
  carryLegend: 'перенос с прошлых месяцев',
  roundingLegend: 'округление до лари, учтётся потом',
  roundingNote: 'Суммы округлены до целых лари, разница учтётся в следующем месяце.',
  purchasesHeading: (count: number, total: string) => `Покупки в этом счёте · ${count} на ${total}`,
  equalHeading: 'Поровну на всех',
  otherHeading: 'Другие доли',
  purchase: 'Покупка',
  payer: 'Платил',
  price: 'Цена',
  each: 'С каждого',
  parts: (list: string) => `Доли: ${list}`,
  payers: (list: string) => `Платили: ${list}`,
  more: (count: number, total: string) =>
    `И ещё ${count} на ${total}. Весь список — в выписке в приложении`,
  untitledPurchase: 'Без названия'
}

const en: typeof ru = {
  title: (period) => `${formatMonthDisplay(period, 'en')} utilities`,
  subtitle: (total, dueDate) => `Total ${total}${dueDate ? ` · due ${dueDate}` : ''}`,
  member: 'Who',
  share: 'Share',
  purchases: 'Purchases',
  carry: 'Carried',
  amount: 'Total',
  paid: 'paid',
  nothing: 'nothing to pay',
  treat: (name, amount) => `${name} is treating everyone: ${amount}`,
  treatEffect: (each) =>
    each ? `Everyone else's share is ${each} lower` : "Everyone else's share is lower",
  shareLegend: 'share',
  purchasesLegend: 'purchases',
  carryLegend: 'carried from earlier months',
  roundingLegend: 'rounding to whole lari, settled later',
  roundingNote: 'Amounts are rounded to whole lari; the difference counts next month.',
  purchasesHeading: (count, total) => `Purchases in this bill · ${count} for ${total}`,
  equalHeading: 'Split equally',
  otherHeading: 'Other splits',
  purchase: 'Purchase',
  payer: 'Paid by',
  price: 'Price',
  each: 'Each',
  parts: (list) => `Shares: ${list}`,
  payers: (list) => `Paid by ${list}`,
  more: (count, total) => `And ${count} more for ${total}. The full list is in the app's statement`,
  untitledPurchase: 'Untitled'
}

export const billImageCopy: Record<BotLocale, typeof ru> = { ru, en }

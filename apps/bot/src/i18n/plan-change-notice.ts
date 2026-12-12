import { pluralRu } from '@household/domain'

import type { BotLocale } from './types'

// Copy for the message that tells the household its utilities split changed.
// Third person and plain facts: the whole household reads it.

const ru = {
  title: (month: string) => `🔄 Коммуналка за ${month} пересчитана`,
  addedPurchase: (name: string) => `Новая покупка: ${name}`,
  addedPurchases: (names: string) => `Новые покупки: ${names}`,
  addedCount: (count: number) =>
    `${pluralRu(count, ['Добавлена', 'Добавлено', 'Добавлено'])} ${count} ${pluralRu(count, ['покупка', 'покупки', 'покупок'])}`,
  removedCount: (count: number) =>
    `${pluralRu(count, ['Убрана', 'Убрано', 'Убрано'])} ${count} ${pluralRu(count, ['покупка', 'покупки', 'покупок'])}`,
  // No verb and no case ending: names do not decline, and «внёс» would need a gender.
  contribution: (name: string, amount: string, note: string | null) =>
    `${name} проставляется: ${amount}${note ? ` · «${note}»` : ''}`,
  contributionExplained: 'У остальных доли меньше.',
  contributionCancelled: (count: number) =>
    count === 1 ? 'Простава отменена' : `Отменено простав: ${count}`,
  billsChanged: 'Изменились счета',
  assignmentsChanged: 'Изменилось, кто какие счета оплачивает',
  otherChange: 'Изменились доли в покупках или пришла оплата',
  untitledPurchase: 'без названия',
  amountsHeading: 'За месяц:',
  memberLine: (name: string, before: string, after: string) => `${name}: ${before} → ${after}`,
  // A contributor's own bill, then what they gave: the two never read as one sum.
  contributorLine: (name: string, before: string, after: string | null, contribution: string) =>
    `${name}: ${before}${after ? ` → ${after}` : ''} · простава ${contribution}`,
  cardUpdated: 'Сколько осталось заплатить — в карточке выше.',
  seeBill: 'Сколько осталось заплатить — /bill'
}

const en: typeof ru = {
  title: (month) => `🔄 ${month} utilities recalculated`,
  addedPurchase: (name) => `New purchase: ${name}`,
  addedPurchases: (names) => `New purchases: ${names}`,
  addedCount: (count) => `${count} ${count === 1 ? 'purchase' : 'purchases'} added`,
  removedCount: (count) => `${count} ${count === 1 ? 'purchase' : 'purchases'} removed`,
  contribution: (name, amount, note) =>
    `${name} is treating everyone: ${amount}${note ? ` · «${note}»` : ''}`,
  contributionExplained: "Everyone else's share is lower.",
  contributionCancelled: (count) =>
    count === 1 ? 'A treat was taken back' : `${count} treats taken back`,
  billsChanged: 'Bills changed',
  assignmentsChanged: 'Who pays which bill has changed',
  otherChange: 'Purchase shares changed or a payment came in',
  untitledPurchase: 'untitled',
  amountsHeading: 'For the month:',
  memberLine: (name, before, after) => `${name}: ${before} → ${after}`,
  contributorLine: (name, before, after, contribution) =>
    `${name}: ${before}${after ? ` → ${after}` : ''} · treat ${contribution}`,
  cardUpdated: 'What is left to pay is in the card above.',
  seeBill: 'What is left to pay — /bill'
}

export const planChangeNoticeCopy: Record<BotLocale, typeof ru> = { ru, en }

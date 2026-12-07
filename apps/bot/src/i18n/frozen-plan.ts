import { formatMonthDisplay } from '@household/domain'

import type { BotLocale } from './types'

// Copy for a utilities card that a newer one replaced. It stays in the chat as a
// short reference: who was asked for how much back then. Third person: the whole
// household reads it.

const ru = {
  title: 'Прежний план',
  subtitle: (period: string, total: string) =>
    `Коммуналка за ${formatMonthDisplay(period, 'ru')} · всего ${total}`,
  heading: (period: string) => `Коммуналка за ${formatMonthDisplay(period, 'ru')} · прежний план`,
  paid: 'оплачено',
  caption: 'Прежний план: с тех пор суммы изменились.',
  currentLink: 'Актуальный план',
  currentHint: 'Актуальный план — /bill'
}

const en: typeof ru = {
  title: 'Earlier plan',
  subtitle: (period, total) => `${formatMonthDisplay(period, 'en')} utilities · total ${total}`,
  heading: (period) => `${formatMonthDisplay(period, 'en')} utilities · earlier plan`,
  paid: 'paid',
  caption: 'Earlier plan: the amounts have changed since.',
  currentLink: 'Current plan',
  currentHint: 'Current plan — /bill'
}

export const frozenPlanCopy: Record<BotLocale, typeof ru> = { ru, en }

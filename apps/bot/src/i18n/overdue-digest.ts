import { pluralRu } from '@household/domain'

import type { BotLocale } from './types'

// Copy for the daily "still unpaid" message in the payments topic. Plain facts, no
// blame: «оплатили» and «нажмите» stay plural, so no one is singled out.

type Kind = 'rent' | 'utilities'

const ru = {
  captionTitle: (date: string) => `Не оплачено на ${date}`,
  // "газ, свет за декабрь" names what to pay; plain "коммуналка" when the plan does not say.
  partLabel: (kind: Kind, month: string, bills: readonly string[]) =>
    `${bills.length > 0 ? bills.join(', ') : kind === 'rent' ? 'аренда' : 'коммуналка'} за ${month}`,
  memberWithParts: (name: string, total: string) => `${name} — ${total}`,
  partLine: (label: string, amount: string) => `· ${label} — ${amount}`,
  memberSinglePart: (name: string, label: string, amount: string) =>
    `${name} — ${label}, ${amount}`,
  memberCollapsed: (name: string, total: string, count: number) =>
    `${name} — ${total} (${count} ${pluralRu(count, ['платёж', 'платежа', 'платежей'])})`,
  total: (amount: string) => `Всего ${amount}`,
  hint: 'Уже оплатили? Нажмите свою кнопку — платёж запишется.',
  moreMembers: (count: number) => `…и ещё ${count}`,
  moreButtons: (count: number) =>
    `Ещё ${count} ${pluralRu(count, ['платёж', 'платежа', 'платежей'])} можно отметить в приложении.`,
  // An action, not a status: a ✅ here read as "already paid". The label is only there
  // to tell one member's payments apart, and goes last so a narrow screen cuts it first.
  button: (name: string, amount: string, label: string | null) =>
    `💳 Отметить: ${name} · ${amount}${label ? ` · ${label}` : ''}`,
  imageTitle: 'Не оплачено',
  imageDate: (date: string) => `на ${date}`,
  imageTotal: 'Всего',
  imageKind: (kind: Kind): string => (kind === 'rent' ? 'аренда' : 'коммуналка')
}

const en: typeof ru = {
  captionTitle: (date) => `Unpaid as of ${date}`,
  partLabel: (kind, month, bills) =>
    `${month} ${bills.length > 0 ? bills.join(', ') : kind === 'rent' ? 'rent' : 'utilities'}`,
  memberWithParts: (name, total) => `${name} — ${total}`,
  partLine: (label, amount) => `· ${label} — ${amount}`,
  memberSinglePart: (name, label, amount) => `${name} — ${label}, ${amount}`,
  memberCollapsed: (name, total, count) =>
    `${name} — ${total} (${count} ${count === 1 ? 'payment' : 'payments'})`,
  total: (amount) => `Total ${amount}`,
  hint: 'Already paid? Tap your button and it will be recorded.',
  moreMembers: (count) => `…and ${count} more`,
  moreButtons: (count) =>
    `${count} more ${count === 1 ? 'payment' : 'payments'} can be marked in the app.`,
  button: (name, amount, label) => `💳 Mark paid: ${name} · ${amount}${label ? ` · ${label}` : ''}`,
  imageTitle: 'Unpaid',
  imageDate: (date) => `as of ${date}`,
  imageTotal: 'Total',
  imageKind: (kind) => kind
}

export const overdueDigestCopy: Record<BotLocale, typeof ru> = { ru, en }

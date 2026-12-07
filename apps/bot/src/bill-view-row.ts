import { TELEGRAM_HOME_MY_BILL_FULL_CALLBACK, type TelegramInlineCallbackButton } from './home-menu'
import type { BotLocale } from './i18n'
import { financeViewCopy } from './i18n/finance-views'

export const BILL_VIEW_CALLBACK_PREFIX = 'bill:view:'

/** Which of the three /bill views a message shows, so its switch row offers the other two. */
export type BillView = 'household' | 'full' | 'viewer' | 'mine'

/** The row under a /bill card that switches to the other views. */
export function billViewRow(locale: BotLocale, current: BillView): TelegramInlineCallbackButton[] {
  const t = financeViewCopy[locale]
  const household = {
    text: t.householdBillButton,
    callback_data: `${BILL_VIEW_CALLBACK_PREFIX}household`
  }
  const mine = { text: t.myBillButton, callback_data: `${BILL_VIEW_CALLBACK_PREFIX}mine` }

  switch (current) {
    case 'household':
      return [mine, { text: t.detailsButton, callback_data: `${BILL_VIEW_CALLBACK_PREFIX}full` }]
    case 'full':
    case 'viewer':
      return [household, mine]
    case 'mine':
      return [
        household,
        { text: t.detailsButton, callback_data: TELEGRAM_HOME_MY_BILL_FULL_CALLBACK }
      ]
  }
}

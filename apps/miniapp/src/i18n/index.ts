import * as activity from './activity'
import * as billPayment from './bill-payment'
import * as buys from './buys'
import * as chipIn from './chip-in'
import * as chores from './chores'
import * as common from './common'
import * as contribution from './contribution'
import * as forms from './forms'
import * as history from './history'
import * as home from './home'
import * as house from './house'
import * as month from './month'
import * as purchaseReview from './purchase-review'
import * as session from './session'
import * as settings from './settings'
import * as shell from './shell'
import * as statement from './statement'

export type Locale = 'en' | 'ru'

const en = {
  ...common.en,
  ...session.en,
  ...home.en,
  ...activity.en,
  ...settings.en,
  ...shell.en,
  ...month.en,
  ...history.en,
  ...house.en,
  ...forms.en,
  ...buys.en,
  ...statement.en,
  ...contribution.en,
  ...chipIn.en,
  ...billPayment.en,
  ...chores.en,
  ...purchaseReview.en
}

const ru: typeof en = {
  ...common.ru,
  ...session.ru,
  ...home.ru,
  ...activity.ru,
  ...settings.ru,
  ...shell.ru,
  ...month.ru,
  ...history.ru,
  ...house.ru,
  ...forms.ru,
  ...buys.ru,
  ...statement.ru,
  ...contribution.ru,
  ...chipIn.ru,
  ...billPayment.ru,
  ...chores.ru,
  ...purchaseReview.ru
}

export const dictionary: Record<Locale, typeof en> = { en, ru }

export type Copy = typeof en

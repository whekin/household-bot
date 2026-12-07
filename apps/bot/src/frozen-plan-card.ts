import type { FinanceDashboard } from '@household/application'
import { formatMoneyDisplay } from '@household/domain'
import type { FinanceUtilityBillingPlanRecord } from '@household/ports'
import type { InlineKeyboardMarkup } from 'grammy/types'

import { buildBillImageView } from './bill-image-content'
import { escapeHtml } from './html'
import type { BotLocale } from './i18n'
import { frozenPlanCopy } from './i18n/frozen-plan'
import { card, memberRow, page, renderPicture } from './image-kit'

// A utilities card a newer one replaced is not deleted: someone may have paid by it
// and not marked it yet. It shrinks to who was asked for how much, without buttons,
// and points to the card that replaced it. The bot no longer redraws it.

export interface FrozenPlan {
  period: string
  currency: string
  members: readonly {
    name: string
    amountMinor: bigint
    paid: boolean
    /** Which bills the member was to pay, and how much of each: a bill paid by the old
     * plan but not marked may since have gone to someone else. */
    bills: readonly FrozenBill[]
  }[]
}

type FrozenBill = { name: string; amountMinor: bigint }

/** Each member's bills in a plan, in plan order; one line per bill name. */
function billsByMember(
  categories: readonly {
    memberId: string
    billName: string
    assignedMinor: bigint
    paidMinor: bigint
  }[]
): Map<string, FrozenBill[]> {
  const byMember = new Map<string, FrozenBill[]>()
  for (const category of categories) {
    const amountMinor = category.assignedMinor > 0n ? category.assignedMinor : category.paidMinor
    if (amountMinor <= 0n) continue
    const bills = byMember.get(category.memberId) ?? []
    const same = bills.find((bill) => bill.name === category.billName)
    if (same) same.amountMinor += amountMinor
    else bills.push({ name: category.billName, amountMinor })
    byMember.set(category.memberId, bills)
  }
  return byMember
}

/** The amounts a live card shows now. Null when the month has no utilities plan. */
export function frozenPlanFromDashboard(dashboard: FinanceDashboard): FrozenPlan | null {
  const view = buildBillImageView({ dashboard, locale: 'en' })
  if (!view) return null
  const bills = billsByMember(
    (dashboard.utilityBillingPlan?.categories ?? []).map((category) => ({
      memberId: category.assignedMemberId,
      billName: category.billName,
      assignedMinor: category.assignedAmount.amountMinor,
      paidMinor: category.paidAmount.amountMinor
    }))
  )
  return {
    period: dashboard.period,
    currency: view.currency,
    members: view.members.map((member) => ({
      name: member.name,
      amountMinor: member.amountMinor,
      paid: member.status === 'paid',
      bills: bills.get(member.memberId) ?? []
    }))
  }
}

/** The amounts a stored plan version asked for, named as the household is now. */
export function frozenPlanFromRecord(input: {
  plan: FinanceUtilityBillingPlanRecord
  period: string
  nameOf: (memberId: string) => string
}): FrozenPlan {
  const bills = billsByMember(
    input.plan.payload.categories.map((category) => ({
      memberId: category.assignedMemberId,
      billName: category.billName,
      assignedMinor: BigInt(category.assignedAmountMinor),
      paidMinor: BigInt(category.paidAmountMinor)
    }))
  )
  return {
    period: input.period,
    currency: input.plan.currency,
    members: input.plan.payload.memberSummaries.map((summary) => {
      const vendorPaid = BigInt(summary.vendorPaidMinor)
      const assigned = BigInt(summary.assignedThisCycleMinor)
      return {
        name: input.nameOf(summary.memberId),
        amountMinor: vendorPaid + assigned,
        paid: assigned <= 0n && vendorPaid > 0n,
        bills: bills.get(summary.memberId) ?? []
      }
    })
  }
}

/**
 * A link to a message, for supergroups only: Telegram has no message links in basic
 * groups or private chats.
 */
export function messageLink(input: {
  chatId: string
  threadId: string | null
  messageId: string
}): string | null {
  if (!input.chatId.startsWith('-100')) return null
  const chat = input.chatId.slice(4)
  return input.threadId
    ? `https://t.me/c/${chat}/${input.threadId}/${input.messageId}`
    : `https://t.me/c/${chat}/${input.messageId}`
}

const billsLine = (bills: readonly FrozenBill[], money: (minor: bigint) => string) =>
  bills.map((bill) => `${bill.name} ${money(bill.amountMinor)}`).join(' · ')

// No buttons: paying from an old card would pay the old amounts.
const noButtons: InlineKeyboardMarkup = { inline_keyboard: [] }

function currentLine(locale: BotLocale, link: string | null): string {
  const t = frozenPlanCopy[locale]
  return link
    ? `<a href="${escapeHtml(link)}">${escapeHtml(t.currentLink)} →</a>`
    : escapeHtml(t.currentHint)
}

export function buildFrozenPlanText(input: {
  locale: BotLocale
  plan: FrozenPlan
  link: string | null
}): { text: string; parseMode: 'HTML'; replyMarkup: InlineKeyboardMarkup } {
  const t = frozenPlanCopy[input.locale]
  const money = (minor: bigint) => formatMoneyDisplay(minor, input.plan.currency, input.locale)
  return {
    text: [
      `<b>${escapeHtml(t.heading(input.plan.period))}</b>`,
      ...input.plan.members.map((member) => {
        const bills = billsLine(member.bills, money)
        return escapeHtml(
          `${member.name} — ${money(member.amountMinor)}${member.paid ? ` (${t.paid})` : ''}${bills ? `: ${bills}` : ''}`
        )
      }),
      '',
      currentLine(input.locale, input.link)
    ].join('\n'),
    parseMode: 'HTML',
    replyMarkup: noButtons
  }
}

export async function renderFrozenPlanImage(input: {
  locale: BotLocale
  plan: FrozenPlan
}): Promise<Uint8Array> {
  const t = frozenPlanCopy[input.locale]
  const money = (minor: bigint) => formatMoneyDisplay(minor, input.plan.currency, input.locale)
  const total = input.plan.members.reduce((sum, member) => sum + member.amountMinor, 0n)
  return renderPicture(
    page({ title: t.title, subtitle: t.subtitle(input.plan.period, money(total)) }, [
      card(
        input.plan.members.map((member, index) =>
          memberRow(
            {
              name: member.name,
              amount: money(member.amountMinor),
              status: member.paid ? { label: t.paid, tone: 'neutral' } : null,
              detail: billsLine(member.bills, money) || null,
              muted: true
            },
            index === 0
          )
        )
      )
    ])
  )
}

export function buildFrozenPlanCaption(input: { locale: BotLocale; link: string | null }): {
  caption: string
  parseMode: 'HTML'
  replyMarkup: InlineKeyboardMarkup
} {
  const t = frozenPlanCopy[input.locale]
  return {
    caption: `<i>${escapeHtml(t.caption)}</i>\n${currentLine(input.locale, input.link)}`,
    parseMode: 'HTML',
    replyMarkup: noButtons
  }
}

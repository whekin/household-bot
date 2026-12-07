import { formatAmountDisplay, formatMoneyDisplay } from '@household/domain'

import { formatAmountBreakdown } from './amount-breakdown'
import type { BillImagePurchase, BillImageView } from './bill-image-content'
import { billImageCopy } from './i18n/bill-image'
import {
  card,
  listRow,
  memberRow,
  note,
  page,
  renderPicture,
  section,
  text,
  type
} from './image-kit'
import { palette } from './image-render'
import type { SatoriNode } from './image-render'

// The /bill picture: a statement. One row per member with their amount and how it
// comes about (share, this bill's purchases, what carries over), then the purchases
// behind it.

const column = { price: 44, each: 76 }

function membersCard(view: BillImageView): SatoriNode {
  const t = billImageCopy[view.locale]
  const explained =
    view.columns.purchases ||
    view.columns.carry ||
    view.columns.contribution ||
    view.columns.rounding
  return card([
    ...view.members.map((member, index) => {
      const money = (minor: bigint) => formatMoneyDisplay(minor, view.currency, view.locale)
      // The member's own bill leads; what they gave the others is said beside it.
      const contribution =
        member.ownContributionMinor > 0n
          ? t.ownContribution(money(member.ownContributionMinor), money(member.amountMinor))
          : null
      return memberRow(
        {
          name: member.name,
          // The plan clamps and rounds, so the amount can fall short of the contribution.
          amount: money(
            member.amountMinor > member.ownContributionMinor
              ? member.amountMinor - member.ownContributionMinor
              : 0n
          ),
          status:
            member.status === 'paid'
              ? { label: t.paid, tone: 'buys' }
              : member.status === 'nothing'
                ? { label: t.nothing, tone: 'neutral' }
                : null,
          detail: explained
            ? formatAmountBreakdown({
                locale: view.locale,
                currency: view.currency,
                shareMinor: member.shareMinor,
                purchasesMinor: member.purchasesMinor ?? 0n,
                contributionMinor: member.contributionMinor,
                carryMinor: member.carryMinor ?? 0n,
                roundingMinor: member.roundingMinor
              })
            : null,
          note: [contribution, member.note].filter(Boolean).join(' · ') || null
        },
        index === 0
      )
    }),
    ...(view.columns.carry ? [note(t.carryNote)] : []),
    ...(view.columns.rounding ? [note(t.roundingNote)] : [])
  ])
}

function equalRows(view: BillImageView, purchases: readonly BillImagePurchase[]): SatoriNode[] {
  const t = billImageCopy[view.locale]
  const amount = (minor: bigint) => formatAmountDisplay(minor, view.locale)
  return [
    section({
      title: t.equalHeading,
      columns: [
        { label: t.price, width: column.price },
        { label: t.each, width: column.each }
      ]
    }),
    ...purchases.map((purchase) =>
      listRow({
        title: purchase.title,
        aside: purchase.payerName,
        figures: [
          { value: amount(purchase.amountMinor), width: column.price },
          { value: amount(purchase.eachMinor ?? 0n), width: column.each, strong: true }
        ]
      })
    )
  ]
}

function otherRows(view: BillImageView, purchases: readonly BillImagePurchase[]): SatoriNode[] {
  const t = billImageCopy[view.locale]
  const amount = (minor: bigint) => formatAmountDisplay(minor, view.locale)
  return [
    section({
      title: t.otherHeading,
      columns: [{ label: t.price, width: column.price + column.each }]
    }),
    ...purchases.map((purchase) =>
      listRow({
        title: purchase.title,
        aside: purchase.payerName,
        figures: [
          { value: amount(purchase.amountMinor), width: column.price + column.each, strong: true }
        ],
        detail: t.parts(
          purchase.parts.map((part) => `${part.name} ${amount(part.amountMinor)}`).join(' · ')
        )
      })
    )
  ]
}

function purchasesCard(view: BillImageView): SatoriNode | null {
  const purchases = view.purchases
  if (!purchases) return null
  const t = billImageCopy[view.locale]
  const money = (minor: bigint) => formatMoneyDisplay(minor, view.currency, view.locale)
  return card([
    section(
      { title: t.purchasesHeading(purchases.count, money(purchases.totalMinor)), tone: 'buys' },
      true
    ),
    text(
      t.payers(
        purchases.payers.map((payer) => `${payer.name} ${money(payer.amountMinor)}`).join(' · ')
      ),
      type.detail,
      { color: palette.muted, paddingBottom: 2 }
    ),
    ...(purchases.equal.length > 0 ? equalRows(view, purchases.equal) : []),
    ...(purchases.other.length > 0 ? otherRows(view, purchases.other) : []),
    ...(purchases.hidden
      ? [note(t.more(purchases.hidden.count, money(purchases.hidden.totalMinor)))]
      : [])
  ])
}

export async function renderBillImage(
  view: BillImageView,
  options: { onMissingGlyphs?: (segments: string[]) => void } = {}
): Promise<Uint8Array> {
  const tree = page({ title: view.title, subtitle: view.subtitle, tone: 'util' }, [
    membersCard(view),
    purchasesCard(view)
  ])
  return renderPicture(tree, options)
}

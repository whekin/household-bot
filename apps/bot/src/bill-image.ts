import { formatAmountDisplay, formatMoneyDisplay } from '@household/domain'

import type { BillImagePurchase, BillImageView } from './bill-image-content'
import { billImageCopy } from './i18n/bill-image'
import {
  banner,
  card,
  iconFigure,
  legend,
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

const figureColor = { share: palette.muted, purchases: palette.buys, carry: palette.rent }

function membersCard(view: BillImageView): SatoriNode {
  const t = billImageCopy[view.locale]
  const money = (minor: bigint) => formatMoneyDisplay(minor, view.currency, view.locale)
  const amount = (minor: bigint) => formatAmountDisplay(minor < 0n ? -minor : minor, view.locale)
  const signed = (minor: bigint) => `${minor < 0n ? '−' : '+'}${amount(minor)}`
  const explained = view.columns.purchases || view.columns.carry || view.columns.rounding
  return card([
    ...view.members.map((member, index) =>
      memberRow(
        {
          name: member.name,
          // The member's own bill: what they gave the others is told once, in the banner.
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
          // How the amount comes about, one pill per part; the legend says which is which.
          chips: explained
            ? [
                iconFigure({
                  icon: 'share',
                  value: amount(member.shareMinor),
                  color: figureColor.share
                }),
                ...((member.purchasesMinor ?? 0n) !== 0n
                  ? [
                      iconFigure({
                        icon: 'purchases',
                        value: signed(member.purchasesMinor!),
                        color: figureColor.purchases
                      })
                    ]
                  : []),
                ...((member.carryMinor ?? 0n) !== 0n
                  ? [
                      iconFigure({
                        icon: 'carry',
                        value: signed(member.carryMinor!),
                        color: figureColor.carry
                      })
                    ]
                  : []),
                ...(member.roundingMinor !== 0n
                  ? [
                      iconFigure({
                        icon: null,
                        mark: '≈',
                        value: signed(member.roundingMinor),
                        color: palette.faint,
                        plain: true
                      })
                    ]
                  : [])
              ]
            : [],
          note: member.note
        },
        index === 0
      )
    ),
    ...(explained
      ? [
          legend([
            { icon: 'share', color: figureColor.share, label: t.shareLegend },
            ...(view.columns.purchases
              ? [
                  {
                    icon: 'purchases' as const,
                    color: figureColor.purchases,
                    label: t.purchasesLegend
                  }
                ]
              : []),
            ...(view.columns.carry
              ? [{ icon: 'carry' as const, color: figureColor.carry, label: t.carryLegend }]
              : []),
            ...(view.columns.rounding
              ? [{ icon: null, mark: '≈', color: palette.faint, label: t.roundingLegend }]
              : [])
          ])
        ]
      : [])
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

/** Someone paying toward the others' part is a one-off: it stands apart from the rows. */
function contributorsBanner(view: BillImageView): SatoriNode | null {
  if (view.contributors.length === 0) return null
  const t = billImageCopy[view.locale]
  const money = (minor: bigint) => formatMoneyDisplay(minor, view.currency, view.locale)
  return banner({
    tone: 'util',
    icon: 'treat',
    lines: view.contributors.map((giver) => ({
      title: t.treat(giver.name, money(giver.amountMinor)),
      detail: t.treatEffect(giver.eachMinor === null ? null : money(giver.eachMinor))
    }))
  })
}

export async function renderBillImage(
  view: BillImageView,
  options: { onMissingGlyphs?: (segments: string[]) => void } = {}
): Promise<Uint8Array> {
  const tree = page({ title: view.title, subtitle: view.subtitle, tone: 'util' }, [
    contributorsBanner(view),
    membersCard(view),
    purchasesCard(view)
  ])
  return renderPicture(tree, options)
}

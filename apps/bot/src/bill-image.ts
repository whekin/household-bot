import { formatAmountDisplay, formatMoneyDisplay } from '@household/domain'

import type { BillImagePurchase, BillImageView } from './bill-image-content'
import { billImageCopy } from './i18n/bill-image'
import { div, FONT, renderPng, tabular, type SatoriNode, type Style } from './image-render'

// The /bill picture: a statement. One row per member adds up their amount (share,
// this bill's purchases, what carries over), then the purchases behind it. Sized to
// stay readable once Telegram scales it down to a chat bubble.

const WIDTH = 720

const color = {
  canvas: '#F4F5F7',
  card: '#FFFFFF',
  border: '#E5E7EB',
  rule: '#EEF0F3',
  text: '#111827',
  muted: '#6B7280',
  accent: '#C2410C',
  paid: '#15803D'
}

const width = { share: 92, purchases: 104, carry: 100, amount: 138, payer: 90, price: 70, each: 96 }

function text(value: string, size: number, style: Style = {}): SatoriNode {
  return div({ fontSize: size, color: color.text, ...style }, value)
}

function figure(value: string, size: number, columnWidth: number, style: Style = {}): SatoriNode {
  return text(value, size, {
    width: columnWidth,
    flexShrink: 0,
    justifyContent: 'flex-end',
    ...tabular,
    ...style
  })
}

function grow(value: string, size: number, style: Style = {}): SatoriNode {
  return text(value, size, {
    flexGrow: 1,
    flexBasis: 0,
    minWidth: 0,
    paddingRight: 8,
    ...style
  })
}

function card(children: SatoriNode[]): SatoriNode {
  return div(
    {
      flexDirection: 'column',
      backgroundColor: color.card,
      border: `1px solid ${color.border}`,
      borderRadius: 18,
      paddingTop: 14,
      paddingBottom: 16,
      paddingLeft: 18,
      paddingRight: 18
    },
    children
  )
}

function signed(minor: bigint, locale: BillImageView['locale']): string {
  return minor > 0n ? `+${formatAmountDisplay(minor, locale)}` : formatAmountDisplay(minor, locale)
}

function membersCard(view: BillImageView): SatoriNode {
  const t = billImageCopy[view.locale]
  const amount = (minor: bigint) => formatAmountDisplay(minor, view.locale)
  const header = div({ paddingBottom: 6 }, [
    grow(t.member, 16, { color: color.muted }),
    figure(t.share, 16, width.share, { color: color.muted }),
    ...(view.columns.purchases
      ? [figure(t.purchases, 16, width.purchases, { color: color.muted })]
      : []),
    ...(view.columns.carry ? [figure(t.carry, 16, width.carry, { color: color.muted })] : []),
    figure(t.amount, 16, width.amount, { color: color.muted })
  ])

  const rows = view.members.map((member) =>
    div(
      {
        flexDirection: 'column',
        borderTop: `1px solid ${color.rule}`,
        paddingTop: 6,
        paddingBottom: 6
      },
      [
        div({ alignItems: 'center' }, [
          div({ flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }, [
            text(member.name, 24, {
              fontWeight: 600,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }),
            ...(member.status
              ? [
                  text(member.status === 'paid' ? t.paid : t.nothing, 15, {
                    color: member.status === 'paid' ? color.paid : color.muted,
                    fontWeight: member.status === 'paid' ? 600 : 400
                  })
                ]
              : [])
          ]),
          figure(amount(member.shareMinor), 21, width.share),
          ...(view.columns.purchases
            ? [figure(signed(member.purchasesMinor ?? 0n, view.locale), 21, width.purchases)]
            : []),
          ...(view.columns.carry
            ? [figure(signed(member.carryMinor ?? 0n, view.locale), 21, width.carry)]
            : []),
          figure(
            formatMoneyDisplay(member.amountMinor, view.currency, view.locale),
            29,
            width.amount,
            {
              fontWeight: 600,
              color: member.status === 'paid' ? color.paid : color.text
            }
          )
        ]),
        ...(member.note ? [text(member.note, 15, { color: color.muted, marginTop: 2 })] : [])
      ]
    )
  )

  return card([
    header,
    ...rows,
    ...(view.columns.carry
      ? [text(t.carryNote, 15, { color: color.muted, marginTop: 6, lineHeight: 1.35 })]
      : [])
  ])
}

function sectionHeading(value: string, trailing: SatoriNode[] = []): SatoriNode {
  return div({ alignItems: 'flex-end', marginTop: 12, paddingBottom: 4 }, [
    grow(value, 19, { fontWeight: 600, color: color.accent }),
    ...trailing
  ])
}

function equalTable(view: BillImageView, purchases: readonly BillImagePurchase[]): SatoriNode[] {
  const t = billImageCopy[view.locale]
  const amount = (minor: bigint) => formatAmountDisplay(minor, view.locale)
  const line = (cells: SatoriNode[]) =>
    div(
      {
        alignItems: 'center',
        borderTop: `1px solid ${color.rule}`,
        paddingTop: 3,
        paddingBottom: 3
      },
      cells
    )
  return [
    sectionHeading(t.equalHeading, [
      text(t.payer, 15, { width: width.payer, color: color.muted }),
      figure(t.price, 15, width.price, { color: color.muted }),
      figure(t.each, 15, width.each, { color: color.muted })
    ]),
    ...purchases.map((purchase) =>
      line([
        grow(purchase.title, 19, {
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis'
        }),
        text(purchase.payerName ?? '—', 17, {
          width: width.payer,
          color: color.muted,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis'
        }),
        figure(amount(purchase.amountMinor), 19, width.price),
        figure(amount(purchase.eachMinor ?? 0n), 19, width.each, { fontWeight: 600 })
      ])
    )
  ]
}

function otherTable(view: BillImageView, purchases: readonly BillImagePurchase[]): SatoriNode[] {
  const t = billImageCopy[view.locale]
  const amount = (minor: bigint) => formatAmountDisplay(minor, view.locale)
  return [
    sectionHeading(t.otherHeading, [
      text(t.payer, 15, { width: width.payer, color: color.muted }),
      figure(t.price, 15, width.price + width.each, { color: color.muted })
    ]),
    ...purchases.map((purchase) =>
      div(
        {
          flexDirection: 'column',
          borderTop: `1px solid ${color.rule}`,
          paddingTop: 3,
          paddingBottom: 4
        },
        [
          div({ alignItems: 'center' }, [
            grow(purchase.title, 19, {
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }),
            text(purchase.payerName ?? '—', 17, { width: width.payer, color: color.muted }),
            figure(amount(purchase.amountMinor), 19, width.price + width.each, {
              fontWeight: 600
            })
          ]),
          text(
            t.parts(
              purchase.parts.map((part) => `${part.name} ${amount(part.amountMinor)}`).join(' · ')
            ),
            16,
            { color: color.muted }
          )
        ]
      )
    )
  ]
}

function purchasesCard(view: BillImageView): SatoriNode | null {
  const purchases = view.purchases
  if (!purchases) return null
  const t = billImageCopy[view.locale]
  const money = (minor: bigint) => formatMoneyDisplay(minor, view.currency, view.locale)
  return card([
    text(t.purchasesHeading(purchases.count, money(purchases.totalMinor)), 22, {
      fontWeight: 600
    }),
    ...(purchases.equal.length > 0 ? equalTable(view, purchases.equal) : []),
    ...(purchases.other.length > 0 ? otherTable(view, purchases.other) : []),
    ...(purchases.hidden
      ? [
          text(t.more(purchases.hidden.count, money(purchases.hidden.totalMinor)), 16, {
            color: color.muted,
            marginTop: 8
          })
        ]
      : [])
  ])
}

function tree(view: BillImageView): SatoriNode {
  const purchases = purchasesCard(view)
  return div(
    {
      width: '100%',
      flexDirection: 'column',
      gap: 12,
      padding: 20,
      backgroundColor: color.canvas,
      fontFamily: FONT
    },
    [
      div({ flexDirection: 'column', paddingLeft: 4, paddingBottom: 2 }, [
        text(view.title, 32, { fontWeight: 600, letterSpacing: -0.5 }),
        text(view.subtitle, 18, { color: color.muted, marginTop: 2 })
      ]),
      membersCard(view),
      ...(purchases ? [purchases] : [])
    ]
  )
}

export async function renderBillImage(
  view: BillImageView,
  options: { onMissingGlyphs?: (segments: string[]) => void } = {}
): Promise<Uint8Array> {
  return renderPng(tree(view), { width: WIDTH, onMissingGlyphs: options.onMissingGlyphs })
}

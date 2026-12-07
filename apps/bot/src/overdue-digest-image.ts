import { card, chip, memberRow, note, page, renderPicture, total } from './image-kit'
import type { OverdueDigestImageView } from './overdue-digest-content'

// The daily "still unpaid" picture: one row per member with what they owe, one chip
// per unpaid bill, and how the open utilities amount came about.

export async function renderOverdueDigestImage(
  view: OverdueDigestImageView,
  options: { onMissingGlyphs?: (segments: string[]) => void } = {}
): Promise<Uint8Array> {
  const rows = view.members.map((member, index) =>
    memberRow(
      {
        name: member.name,
        amount: member.total,
        chips: [
          ...member.chips.map((item) =>
            chip({
              tone: item.kind === 'rent' ? 'rent' : 'util',
              label: item.label,
              // With one bill the amount is already on the right of the row.
              ...(member.chips.length > 1 ? { amount: item.amount } : {})
            })
          ),
          ...(member.moreChips > 0
            ? [chip({ tone: 'neutral', label: `+${member.moreChips}` })]
            : [])
        ],
        detail: member.detail
      },
      index === 0
    )
  )
  const tree = page({ title: view.title, subtitle: view.dateLabel, tone: 'danger' }, [
    card([
      ...rows,
      ...(view.moreMembers > 0 ? [memberRow({ name: `+${view.moreMembers}`, amount: '' })] : []),
      ...(view.note ? [note(view.note)] : [])
    ]),
    total(view.totalLabel, view.total)
  ])
  return renderPicture(tree, options)
}

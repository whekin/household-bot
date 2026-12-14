import { useState } from 'react'

import type { MiniAppPurchaseReviewItem } from '@/api'
import { useReadySession } from '@/app/session-context'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { useI18n } from '@/i18n/context'

const MAX_NOTE_LENGTH = 300

/** «Не согласен(а)», with an optional word on why. It holds the bill, and says so first. */
export function ObjectionSheet({
  item,
  onClose,
  onSend
}: {
  item: MiniAppPurchaseReviewItem
  onClose: () => void
  onSend: (note: string) => Promise<void>
}) {
  const { copy } = useI18n()
  const meId = useReadySession().member.id
  const [note, setNote] = useState(
    item.objections.find((objection) => objection.memberId === meId)?.note ?? ''
  )
  const [sending, setSending] = useState(false)

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={copy.reviewObjectTitle}
      description={
        item.paidByViewer
          ? copy.reviewObjectBodyOwn
          : copy.reviewObjectBody.replace('{payer}', item.payerDisplayName)
      }
    >
      <div className="space-y-3">
        <textarea
          data-autofocus
          aria-label={copy.reviewObjectTitle}
          value={note}
          maxLength={MAX_NOTE_LENGTH}
          rows={3}
          placeholder={copy.reviewObjectPlaceholder}
          onChange={(event) => setNote(event.target.value)}
          className="w-full resize-none rounded-[20px] bg-card px-4 py-3 text-base outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          loading={sending}
          onClick={() => {
            setSending(true)
            void onSend(note).finally(() => setSending(false))
          }}
        >
          {copy.reviewObjectSend}
        </Button>
      </div>
    </Sheet>
  )
}

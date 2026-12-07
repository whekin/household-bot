import type { InlineKeyboardMarkup } from 'grammy/types'

import { renderBillImage } from './bill-image'
import { buildBillImageView } from './bill-image-content'
import {
  buildScheduledPaymentReminderContent,
  type PaymentReminderContentInput
} from './payment-reminder-content'

// Telegram counts a caption's visible characters, after HTML is parsed.
const CAPTION_LIMIT = 1024

export interface BillPhotoContent {
  photo: Uint8Array
  caption: string
  parseMode: 'HTML'
  replyMarkup?: InlineKeyboardMarkup
}

function visibleLength(html: string): number {
  const text = html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
  // Telegram measures in UTF-16 code units, as JavaScript strings do.
  return text.length
}

/**
 * The utilities bill as a photo: the picture adds each member's amount up and lists
 * the purchases behind it, and the caption says who pays which bill and what is
 * left. Null when there is no utilities plan to draw, or the caption cannot fit even
 * without the per-bill lines; the caller then sends the text card instead.
 */
export async function buildBillPhotoContent(
  input: Omit<PaymentReminderContentInput, 'kind' | 'dispatchKind' | 'viewMode' | 'captionFor'>
): Promise<BillPhotoContent | null> {
  const view = buildBillImageView({ dashboard: input.dashboard, locale: input.locale })
  if (!view) return null

  const caption = (['bill-photo', 'bill-photo-members-only'] as const)
    .map((captionFor) =>
      buildScheduledPaymentReminderContent({
        ...input,
        kind: 'utilities',
        dispatchKind: 'utilities',
        viewMode: 'compact',
        captionFor
      })
    )
    .find((content) => visibleLength(content.text) <= CAPTION_LIMIT)
  if (!caption) return null

  return {
    photo: await renderBillImage(view),
    caption: caption.text,
    parseMode: caption.parseMode,
    ...(caption.replyMarkup ? { replyMarkup: caption.replyMarkup } : {})
  }
}

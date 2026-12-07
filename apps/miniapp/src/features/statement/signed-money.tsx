import type { MiniAppBalanceStatement } from '@/api'
import { formatMoney } from '@/components/money'
import { cn } from '@/lib/cn'
import { signedParts, type Tone } from './statement-model'

type Currency = MiniAppBalanceStatement['currency']

/** "+22.04 ₾" / "−31.54 ₾" / "0.00 ₾": on the statement the sign is the meaning. */
export function formatSignedMoney(amountMajor: string, currency: Currency): string {
  const parts = signedParts(amountMajor)
  return `${parts.sign}${formatMoney(parts.absoluteMajor, currency)}`
}

export const TONE_TEXT: Record<Tone, string> = {
  owe: 'text-util-ink',
  owed: 'text-buys-ink',
  even: 'text-faint'
}

export function SignedMoney({
  value,
  currency,
  className,
  muted = false
}: {
  value: string
  currency: Currency
  className?: string
  /** Neutral ink, for running balances that are not a movement themselves. */
  muted?: boolean
}) {
  const parts = signedParts(value)
  return (
    <span
      className={cn('whitespace-nowrap tabular-nums', !muted && TONE_TEXT[parts.tone], className)}
    >
      {parts.sign}
      {formatMoney(parts.absoluteMajor, currency)}
    </span>
  )
}

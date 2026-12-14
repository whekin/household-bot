import { useId, type ReactNode } from 'react'

import { cn } from '@/lib/cn'
import { sanitizeMoneyInput } from '@/lib/money'

const PLACEHOLDER = '0.00'
const AMOUNT_TEXT = 'font-display text-[44px] font-bold leading-tight tabular-nums'

/**
 * The amount is the first thing every money form asks for, so it gets the room:
 * a large centered field in the display face, with the currency picker beneath.
 */
export function AmountInput({
  value,
  onChange,
  currency,
  label,
  autoFocus,
  disabled,
  footer
}: {
  value: string
  onChange: (value: string) => void
  currency: 'USD' | 'GEL'
  label: string
  autoFocus?: boolean
  disabled?: boolean
  footer?: ReactNode
}) {
  const id = useId()
  return (
    <div className="rounded-[24px] bg-card px-4 pb-4 pt-3 text-center">
      <label htmlFor={id} className="text-[13px] font-medium text-faint">
        {label}
      </label>
      <div className="mt-1 flex items-baseline justify-center gap-1.5">
        {currency === 'USD' ? (
          <span className="font-display text-3xl font-bold text-faint">$</span>
        ) : null}
        {/* An invisible copy of the text sizes the field, so the symbol hugs the digits
            (WebKit has no field-sizing yet). */}
        <span className={cn('relative inline-block min-w-0 overflow-hidden px-1', AMOUNT_TEXT)}>
          <span aria-hidden className="invisible whitespace-pre">
            {value || PLACEHOLDER}
          </span>
          <input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            placeholder={PLACEHOLDER}
            data-autofocus={autoFocus ? '' : undefined}
            disabled={disabled}
            value={value}
            onChange={(event) => onChange(sanitizeMoneyInput(event.target.value))}
            // A suggested amount is replaced by typing, not erased digit by digit.
            // Deferred: WebKit moves the caret after focus and drops an early selection.
            onFocus={(event) => {
              const input = event.currentTarget
              const focused = input.value
              setTimeout(() => {
                // Digits typed in between are already the new amount.
                if (input.value === focused) input.setSelectionRange(0, focused.length)
              }, 0)
            }}
            className="absolute inset-0 w-full bg-transparent text-center text-foreground outline-none placeholder:text-border-hover disabled:opacity-50"
          />
        </span>
        {currency === 'GEL' ? (
          <span className="font-display text-3xl font-bold text-faint">₾</span>
        ) : null}
      </div>
      {footer ? <div className="mt-3">{footer}</div> : null}
    </div>
  )
}

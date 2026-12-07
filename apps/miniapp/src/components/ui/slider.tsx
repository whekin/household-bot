import { useId } from 'react'

import { cn } from '@/lib/cn'
import { haptics } from '@/telegram/webapp'

/**
 * A wide range slider with labelled marks under it. Native input underneath, so it
 * drags, steps with the keyboard and reads out like any other control.
 */
export function Slider({
  value,
  min,
  max,
  step = 1,
  onChange,
  marks = [],
  ariaLabel,
  disabled,
  className
}: {
  value: number
  min: number
  max: number
  step?: number
  onChange: (value: number) => void
  marks?: readonly { value: number; label: string }[]
  ariaLabel: string
  disabled?: boolean
  className?: string
}) {
  const id = useId()
  const span = max - min
  const position = (at: number) => (span > 0 ? ((at - min) / span) * 100 : 0)
  const fill = position(Math.min(max, Math.max(min, value)))

  return (
    <div className={cn('relative pt-1', className)}>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(event) => {
          const next = Number(event.target.value)
          if (next !== value) haptics.selection()
          onChange(next)
        }}
        style={{
          background: `linear-gradient(to right, var(--color-primary) ${fill}%, var(--color-field) ${fill}%)`
        }}
        className={cn(
          'h-3 w-full cursor-pointer appearance-none rounded-full outline-none disabled:opacity-50',
          '[&::-webkit-slider-thumb]:size-7 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-card [&::-webkit-slider-thumb]:shadow-md [&::-webkit-slider-thumb]:ring-4 [&::-webkit-slider-thumb]:ring-primary',
          '[&::-moz-range-thumb]:size-7 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-card [&::-moz-range-thumb]:shadow-md'
        )}
      />
      {marks.length > 0 ? (
        <div aria-hidden className="relative mt-2 h-4 text-[11px] font-medium text-faint">
          {marks.map((mark) => (
            <span
              key={`${mark.value}:${mark.label}`}
              className="absolute -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${Math.min(92, Math.max(8, position(mark.value)))}%` }}
            >
              {mark.label}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

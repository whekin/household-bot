import { Check, Loader2 } from 'lucide-react'

import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { haptics } from '@/telegram/webapp'
import {
  choreDaysLeft,
  choreDueLabel,
  daysUntil,
  everyLabel,
  lastDoneLabel,
  type Chore
} from './chores-model'

/**
 * One chore: a done button, then what it is and when it is due. Tapping the text opens
 * it for editing when `onOpen` is given.
 */
export function ChoreRow({
  chore,
  today,
  busy,
  disabled,
  onDone,
  onOpen,
  showLast = true
}: {
  chore: Chore
  today: string
  busy: boolean
  disabled: boolean
  onDone: () => void
  onOpen?: () => void
  showLast?: boolean
}) {
  const { copy, locale } = useI18n()
  const left = choreDaysLeft(chore, today)
  const due = daysUntil(chore.dueDate, today) <= 0
  const text = (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-[15px] font-medium">{chore.title}</span>
      <span className="block truncate text-xs text-faint">
        <span
          className={cn(
            'font-semibold',
            left < 0 ? 'text-danger-ink' : due ? 'text-chore-ink' : 'text-muted-foreground'
          )}
        >
          {choreDueLabel(chore, today, copy, locale)}
        </span>
        {' · '}
        {everyLabel(chore.intervalDays, copy, locale)}
      </span>
      {chore.takenByName ? (
        <span className="block truncate text-xs font-medium text-chore-ink">
          {chore.takenByMe
            ? copy.choresTakenByMe
            : copy.choresTakenBy.replace('{name}', chore.takenByName)}
        </span>
      ) : showLast ? (
        <span className="block truncate text-xs text-faint">
          {lastDoneLabel(chore, copy, locale)}
        </span>
      ) : null}
    </span>
  )

  return (
    <div className="flex min-h-16 items-center gap-3 py-2">
      <button
        type="button"
        aria-label={`${copy.choresDone}: ${chore.title}`}
        disabled={disabled}
        onClick={() => {
          haptics.impact('medium')
          onDone()
        }}
        className={cn(
          'flex size-11 shrink-0 items-center justify-center rounded-full border-2 transition-colors disabled:opacity-50',
          // Empty until pressed: a check here read as "already done".
          due
            ? 'border-chore bg-chore-soft text-transparent active:bg-chore active:text-white'
            : 'border-border-hover text-transparent active:bg-field-hover active:text-faint'
        )}
      >
        {busy ? (
          <Loader2 className="size-4 animate-spin text-chore-ink" aria-hidden />
        ) : (
          <Check className="size-4" strokeWidth={3} />
        )}
      </button>
      {onOpen ? (
        <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 text-left">
          {text}
        </button>
      ) : (
        text
      )}
    </div>
  )
}

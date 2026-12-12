import { Trash2 } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { haptics } from '@/telegram/webapp'
import {
  addDays,
  dueLabel,
  INTERVAL_DAYS,
  intervalOption,
  type Chore,
  type ChoreInterval
} from './chores-model'
import type { useChores } from './use-chores'

const OPTIONS: ChoreInterval[] = ['once', 'week', 'twoWeeks', 'month', 'other']

/**
 * Adding or editing one chore: what, how often, and when to remind first. A new chore's
 * first reminder follows the chosen interval until the date is picked by hand.
 */
export function ChoreSheet({
  open,
  onOpenChange,
  chore,
  today,
  chores
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  chore: Chore | null
  today: string
  chores: ReturnType<typeof useChores>
}) {
  const { copy, locale } = useI18n()
  const [title, setTitle] = useState(chore?.title ?? '')
  const [interval, setChosen] = useState<ChoreInterval>(
    chore ? intervalOption(chore.intervalDays) : 'twoWeeks'
  )
  const [otherDays, setOtherDays] = useState(
    chore?.intervalDays && intervalOption(chore.intervalDays) === 'other'
      ? String(chore.intervalDays)
      : '3'
  )
  const [pickedDate, setPickedDate] = useState<string | null>(chore?.dueDate ?? null)
  const [pickedDeadline, setPickedDeadline] = useState<string | null>(chore?.deadline ?? null)

  // Whole days only: "7.5" must not quietly become 7.
  const parsedOther = /^\d{1,3}$/.test(otherDays.trim()) ? Number(otherDays.trim()) : Number.NaN
  const intervalDays = interval === 'other' ? parsedOther : INTERVAL_DAYS[interval]
  const intervalValid =
    intervalDays === null ||
    (Number.isInteger(intervalDays) && intervalDays >= 1 && intervalDays <= 365)
  const dueDate =
    pickedDate ?? addDays(today, intervalDays === null || !intervalValid ? 1 : intervalDays)
  // Only a one-off chore has a last day, never before its first.
  const deadline = intervalDays === null ? pickedDeadline : null
  const valid =
    title.trim().length > 0 &&
    intervalValid &&
    /^\d{4}-\d{2}-\d{2}$/.test(dueDate) &&
    (deadline === null || deadline >= dueDate)
  const optionLabel: Record<ChoreInterval, string> = {
    once: copy.choreOptionOnce,
    week: copy.choreOptionWeek,
    twoWeeks: copy.choreOptionTwoWeeks,
    month: copy.choreOptionMonth,
    other: copy.choreOptionOther
  }

  async function save() {
    if (!valid || chores.busy) return
    const saved = await chores.run(
      {
        operation: 'save',
        ...(chore ? { id: chore.id, version: chore.version } : {}),
        title,
        intervalDays,
        dueDate,
        deadline
      },
      'save',
      copy.choreSaved
    )
    if (saved) onOpenChange(false)
  }

  async function remove() {
    if (!chore || chores.busy) return
    if (
      await chores.run(
        { operation: 'delete', id: chore.id, version: chore.version },
        'delete',
        copy.choreDeleted
      )
    )
      onOpenChange(false)
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={chore ? copy.choreEdit : copy.choreNew}
      footer={
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          loading={chores.busy === 'save'}
          disabled={!valid || (chores.busy !== null && chores.busy !== 'save')}
          onClick={() => void save()}
        >
          {copy.choreSave}
        </Button>
      }
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <Field label={copy.choreWhat}>
          <Input
            data-autofocus
            value={title}
            maxLength={60}
            enterKeyHint="done"
            placeholder={copy.choreWhatPlaceholder}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>

        <div className="space-y-2">
          <span className="block px-0.5 text-[13px] font-medium text-muted-foreground">
            {copy.choreHowOften}
          </span>
          <div role="radiogroup" aria-label={copy.choreHowOften} className="flex flex-wrap gap-2">
            {OPTIONS.map((option) => {
              const active = option === interval
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    if (!active) haptics.selection()
                    setChosen(option)
                  }}
                  className={cn(
                    'h-10 rounded-full px-4 text-[14px] font-semibold transition-colors',
                    active
                      ? 'bg-chore-soft text-chore-ink ring-2 ring-chore ring-inset'
                      : 'bg-field text-muted-foreground active:bg-field-hover'
                  )}
                >
                  {optionLabel[option]}
                </button>
              )
            })}
          </div>
          {interval === 'other' ? (
            <label className="flex items-center gap-2 pt-1 text-[15px]">
              <span className="text-muted-foreground">{copy.choreEvery}</span>
              <Input
                type="number"
                inputMode="numeric"
                min={1}
                max={365}
                value={otherDays}
                onChange={(event) => setOtherDays(event.target.value)}
                className="w-20 text-center tabular-nums"
                aria-invalid={!intervalValid}
              />
              <span className="text-muted-foreground">{copy.choreDays}</span>
            </label>
          ) : null}
        </div>

        <Field
          label={copy.choreWhen}
          hint={
            intervalDays === null
              ? dueLabel(dueDate, today, copy, locale)
              : `${dueLabel(dueDate, today, copy, locale)} · ${copy.choreWhenHint}`
          }
        >
          <Input
            type="date"
            value={dueDate}
            onChange={(event) => setPickedDate(event.target.value || null)}
          />
        </Field>

        {intervalDays === null ? (
          <Field label={copy.choreDeadline} hint={copy.choreDeadlineHint}>
            <div className="flex items-center gap-2">
              <Input
                type="date"
                value={pickedDeadline ?? ''}
                min={dueDate}
                aria-invalid={deadline !== null && deadline < dueDate}
                onChange={(event) => setPickedDeadline(event.target.value || null)}
              />
              {pickedDeadline ? (
                <Button variant="secondary" onClick={() => setPickedDeadline(null)}>
                  {copy.choreDeadlineClear}
                </Button>
              ) : null}
            </div>
          </Field>
        ) : null}

        {chore && chore.dueDate <= today ? (
          // What the group card offers, plus skipping, which only the app does.
          <div className="flex flex-wrap gap-2">
            {!chore.takenByName || chore.takenByMe ? (
              <Button
                variant="secondary"
                className="flex-1"
                loading={chores.busy === `${chore.takenByMe ? 'release' : 'take'}:${chore.id}`}
                disabled={chores.busy !== null}
                onClick={() =>
                  void chores
                    .act(chore, chore.takenByMe ? 'release' : 'take')
                    .then((ok) => ok && onOpenChange(false))
                }
              >
                {chore.takenByMe ? copy.choresRelease : copy.choresTake}
              </Button>
            ) : null}
            {chore.intervalDays !== null ? (
              <Button
                variant="secondary"
                className="flex-1"
                loading={chores.busy === `skip:${chore.id}`}
                disabled={chores.busy !== null}
                onClick={() =>
                  void chores.act(chore, 'skip').then((ok) => ok && onOpenChange(false))
                }
              >
                {copy.choresSkip}
              </Button>
            ) : null}
          </div>
        ) : null}

        {chore ? (
          <Button
            variant="destructive"
            className="w-full"
            loading={chores.busy === 'delete'}
            disabled={chores.busy !== null && chores.busy !== 'delete'}
            onClick={() => void remove()}
          >
            <Trash2 className="size-4" />
            {copy.choreDelete}
          </Button>
        ) : null}
      </form>
    </Sheet>
  )
}

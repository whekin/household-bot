import { ChevronRight } from 'lucide-react'

import { useAppNav } from '@/app/app-nav'
import { ChoreRow } from '@/features/chores/chore-row'
import { isChoreDue } from '@/features/chores/chores-model'
import { useChores } from '@/features/chores/use-chores'
import { useI18n } from '@/i18n/context'

/** The chores due now, doable right here. Hidden while nothing is due. */
export function ChoresCard() {
  const { copy } = useI18n()
  const { openChores } = useAppNav()
  const chores = useChores()
  const due = chores.chores.filter((chore) => isChoreDue(chore, chores.today))

  if (chores.loadFailed)
    return (
      <div role="alert" className="rounded-2xl bg-card p-4 text-sm">
        {copy.choresLoadFailed}{' '}
        <button className="font-semibold underline" onClick={chores.retry}>
          {copy.choresRetry}
        </button>
      </div>
    )
  if (chores.loading || due.length === 0) return null

  return (
    <section className="animate-rise rounded-[24px] bg-card px-4 pb-2 pt-4 [animation-delay:120ms]">
      <button
        type="button"
        onClick={openChores}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="flex items-center gap-2">
          <span className="text-[15px] font-semibold">{copy.choresHomeTitle}</span>
          <span className="rounded-full bg-chore-soft px-2 py-0.5 text-[11px] font-bold tabular-nums text-chore-ink">
            {due.length}
          </span>
        </span>
        <span className="flex items-center gap-0.5 text-[13px] font-medium text-faint">
          {copy.choresHomeOpen}
          <ChevronRight className="size-4" />
        </span>
      </button>
      <ul>
        {due.map((chore) => (
          <li key={chore.id}>
            <ChoreRow
              chore={chore}
              today={chores.today}
              busy={chores.busy === `done:${chore.id}`}
              disabled={chores.busy !== null}
              onDone={() => void chores.markDone(chore)}
              onOpen={openChores}
              showLast={false}
            />
          </li>
        ))}
      </ul>
    </section>
  )
}

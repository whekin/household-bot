import { ArrowLeft, Plus, Sparkles } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n/context'
import { useBackButton } from '@/telegram/hooks'
import { ChoreRow } from './chore-row'
import { ChoreSheet } from './chore-sheet'
import type { Chore } from './chores-model'
import { useChores } from './use-chores'

/** Every chore of the house, soonest first, with who did it last. */
export function ChoresView({ onBack }: { onBack: () => void }) {
  const { copy } = useI18n()
  const chores = useChores()
  // `null` while closed; a fresh key remounts the sheet with that chore's values.
  const [editing, setEditing] = useState<{ chore: Chore | null; key: number } | null>(null)
  useBackButton(editing ? () => setEditing(null) : onBack)

  const open = (chore: Chore | null) => setEditing({ chore, key: Date.now() })

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <Button variant="ghost" className="-ml-3 min-h-11" onClick={onBack}>
          <ArrowLeft className="size-4" />
          {copy.choresBack}
        </Button>
        <div>
          <h1 className="font-display text-[28px] font-bold tracking-tight">{copy.choresTitle}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{copy.choresHint}</p>
        </div>
      </div>

      {chores.loading ? (
        <div className="space-y-2" role="status" aria-label={copy.choresLoading}>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : chores.loadFailed ? (
        <div
          role="alert"
          className="space-y-2 rounded-2xl bg-danger-soft p-4 text-sm text-danger-ink"
        >
          <p>{copy.choresLoadFailed}</p>
          <Button onClick={chores.retry}>{copy.choresRetry}</Button>
        </div>
      ) : chores.chores.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-[24px] bg-card px-6 py-10 text-center">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-chore-soft text-chore-ink">
            <Sparkles className="size-6" />
          </span>
          <p className="text-sm text-muted-foreground">{copy.choresEmpty}</p>
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-[24px] bg-card px-4">
          {chores.chores.map((chore) => (
            <li key={chore.id}>
              <ChoreRow
                chore={chore}
                today={chores.today}
                busy={chores.busy === `done:${chore.id}`}
                disabled={chores.busy !== null}
                onDone={() => void chores.markDone(chore)}
                onOpen={() => open(chore)}
              />
            </li>
          ))}
        </ul>
      )}

      <Button variant="primary" size="lg" className="w-full" onClick={() => open(null)}>
        <Plus className="size-4" />
        {copy.choresAdd}
      </Button>

      {editing ? (
        <ChoreSheet
          key={editing.key}
          open
          onOpenChange={(next) => {
            if (!next) setEditing(null)
          }}
          chore={editing.chore}
          today={chores.today}
          chores={chores}
        />
      ) : null}
    </div>
  )
}

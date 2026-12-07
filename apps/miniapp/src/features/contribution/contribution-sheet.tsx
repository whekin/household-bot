import { Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'

import { contributionAddCommand, type MiniAppContribution } from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useReadySession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { formatMoney } from '@/components/money'
import { AmountInput } from '@/components/ui/amount-input'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Segmented } from '@/components/ui/segmented'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n/context'
import { formatCyclePeriod, formatFriendlyDate } from '@/lib/dates'
import { minorToMajorString, parseMoneyInput } from '@/lib/money'
import {
  contributionPeers,
  contributionPreview,
  sortContributions,
  type ContributionPreview
} from './contribution-model'
import { useContributions } from './use-contributions'

type Currency = 'USD' | 'GEL'

function money(minor: bigint | string, currency: Currency): string {
  return formatMoney(
    minorToMajorString(typeof minor === 'string' ? BigInt(minor) : minor),
    currency
  )
}

/** "10.00 ₾", or "3.33–3.34 ₾" when the tetri do not split evenly. */
function eachLabel(preview: ContributionPreview, currency: Currency): string {
  if (preview.eachMinMinor === preview.eachMaxMinor) return money(preview.eachMinMinor, currency)
  return `${minorToMajorString(preview.eachMinMinor)}–${money(preview.eachMaxMinor, currency)}`
}

/**
 * Paying into a utilities bill above one's own share, with no refund, and the
 * contributions already made to the bills still open to them.
 */
export function ContributionSheet({
  open,
  onOpenChange
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { copy, locale } = useI18n()
  const session = useReadySession()
  const { dashboard } = useDashboard()
  const { contributions, periods, loading, loadFailed, retry, run } = useContributions(open)
  const [amount, setAmount] = useState('')
  const [chosenPeriod, setChosenPeriod] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  // One id per distinct submission, reused on retry so the server can drop duplicates.
  const attempt = useRef<{ key: string; id: string } | null>(null)

  const meId = session.member.id
  const currency = dashboard?.currency ?? 'GEL'
  const peers = dashboard ? contributionPeers(dashboard, meId) : []
  const amountMinor = parseMoneyInput(amount)
  const preview = contributionPreview(amountMinor, peers.length)
  const period =
    chosenPeriod && periods.includes(chosenPeriod) ? chosenPeriod : (periods[0] ?? null)
  const valid = amountMinor > 0n && peers.length > 0 && period !== null
  const monthName = (value: string) => formatCyclePeriod(value, locale)

  async function submit() {
    if (!valid || !period || busy) return
    const key = JSON.stringify({ amount, period, note })
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() }
    setBusy('add')
    const saved = await run(
      contributionAddCommand({ id: attempt.current.id, amount, period, note }),
      copy.contributionSaved
    )
    setBusy(null)
    if (saved) {
      attempt.current = null
      setAmount('')
      setNote('')
    }
  }

  async function remove(id: string) {
    if (busy) return
    setBusy(`delete:${id}`)
    await run({ action: 'delete', id }, copy.contributionDeleted)
    setBusy(null)
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={copy.contributionTitle}
      description={copy.contributionHint}
      footer={
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          loading={busy === 'add'}
          disabled={!valid || (busy !== null && busy !== 'add')}
          onClick={() => void submit()}
        >
          {copy.contributionSubmit}
        </Button>
      }
    >
      <div className="space-y-3">
        <AmountInput
          label={copy.formAmount}
          value={amount}
          currency={currency}
          autoFocus
          onChange={setAmount}
          footer={
            peers.length === 0 ? (
              <p className="text-xs text-faint">{copy.contributionNoOthers}</p>
            ) : preview ? (
              <div className="space-y-0.5">
                <p className="text-[13px] font-medium">
                  {copy.contributionPreview
                    .replace('{amount}', money(preview.amountMinor, currency))
                    .replace('{each}', eachLabel(preview, currency))}
                </p>
                <p className="text-xs text-faint">{copy.contributionRecount}</p>
              </div>
            ) : null
          }
        />

        <section className="rounded-[24px] bg-card p-4">
          <h3 className="mb-2 text-[13px] font-semibold text-muted-foreground">
            {copy.contributionBill}
          </h3>
          {periods.length > 1 && period ? (
            <Segmented
              value={period}
              onChange={setChosenPeriod}
              ariaLabel={copy.contributionBill}
              options={periods.map((value) => ({
                value,
                label: (
                  <span className="inline-block first-letter:uppercase">{monthName(value)}</span>
                )
              }))}
            />
          ) : period ? (
            <p className="text-base font-semibold first-letter:uppercase">{monthName(period)}</p>
          ) : loadFailed ? null : loading ? (
            <Skeleton className="h-11 w-full" />
          ) : (
            <p className="text-sm text-muted-foreground">{copy.contributionUnavailable}</p>
          )}
        </section>

        <Field label={copy.contributionNote}>
          <Input
            value={note}
            maxLength={120}
            placeholder={copy.contributionNotePlaceholder}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>

        <section className="rounded-[24px] bg-card p-4">
          <h3 className="mb-1 text-[13px] font-semibold text-muted-foreground">
            {copy.contributionListTitle}
          </h3>
          {loadFailed ? (
            <p className="flex items-center gap-2 py-2 text-sm text-danger" role="alert">
              {copy.contributionLoadFailed}
              <button type="button" className="font-semibold underline" onClick={retry}>
                {copy.contributionRetry}
              </button>
            </p>
          ) : loading ? (
            <Skeleton className="my-2 h-12 w-full" />
          ) : contributions.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">{copy.contributionEmpty}</p>
          ) : (
            <ul className="divide-y divide-border">
              {sortContributions(contributions).map((entry) => (
                <ContributionRow
                  key={entry.id}
                  entry={entry}
                  mine={entry.memberId === meId}
                  monthName={monthName(entry.period)}
                  deleting={busy === `delete:${entry.id}`}
                  disabled={busy !== null}
                  onDelete={() => void remove(entry.id)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>
    </Sheet>
  )
}

function ContributionRow({
  entry,
  mine,
  monthName,
  deleting,
  disabled,
  onDelete
}: {
  entry: MiniAppContribution
  mine: boolean
  monthName: string
  deleting: boolean
  disabled: boolean
  onDelete: () => void
}) {
  const { copy, locale } = useI18n()
  const [confirming, setConfirming] = useState(false)
  const shares = entry.shares
    .filter((share) => BigInt(share.amountMinor) > 0n)
    .map((share) => `${share.displayName} −${money(share.amountMinor, entry.currency)}`)
    .join(' · ')

  return (
    <li className="flex items-start gap-3 py-3">
      <Avatar name={entry.displayName} me={mine} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="min-w-0 truncate text-sm font-medium">
            {entry.displayName}
            {mine ? <span className="text-faint"> · {copy.youSuffix}</span> : null}
          </p>
          <span className="shrink-0 text-sm font-semibold tabular-nums">
            +{money(entry.amountMinor, entry.currency)}
          </span>
        </div>
        {entry.note ? <p className="text-[13px]">{entry.note}</p> : null}
        <p className="text-xs text-faint">
          {[
            copy.contributionInto.replace('{month}', monthName),
            formatFriendlyDate(entry.createdAt, locale)
          ].join(' · ')}
        </p>
        {shares ? <p className="text-xs text-faint">{shares}</p> : null}
        {entry.canDelete ? (
          <div className="mt-1.5 flex gap-2">
            {confirming ? (
              <>
                <Button size="sm" variant="destructive" loading={deleting} onClick={onDelete}>
                  {copy.contributionDeleteConfirm}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={deleting}
                  onClick={() => setConfirming(false)}
                >
                  {copy.settleCancel}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="-ml-3"
                disabled={disabled}
                onClick={() => setConfirming(true)}
              >
                <Trash2 className="size-3.5" />
                {copy.contributionDelete}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </li>
  )
}

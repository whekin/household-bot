import { HelpCircle } from 'lucide-react'
import { useEffect, useState } from 'react'

import type { MiniAppChipIn, MiniAppChipInAnswer, MiniAppChipInChoice } from '@/api'
import { useReadySession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { formatMoney } from '@/components/money'
import { AmountInput } from '@/components/ui/amount-input'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { Segmented } from '@/components/ui/segmented'
import { Skeleton } from '@/components/ui/skeleton'
import { Slider } from '@/components/ui/slider'
import type { Copy } from '@/i18n'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { majorStringToMinor, minorToMajorString, parseMoneyInput } from '@/lib/money'
import { haptics } from '@/telegram/webapp'
import {
  FRACTION_GLYPHS,
  askOptions,
  collectedRatio,
  currentAskKey,
  viewerState,
  type AskOption
} from './chip-in-model'
import { useChipIn } from './use-chip-in'

type Currency = MiniAppChipIn['currency']

function askLabel(chipIn: MiniAppChipIn, copy: Copy): string {
  if (chipIn.capMajor === null) return copy.chipInAskNoLimit
  const amount = formatMoney(chipIn.capMajor, chipIn.currency)
  return copy.chipInAsk.replace(
    '{ask}',
    chipIn.ask.kind === 'fraction'
      ? `${FRACTION_GLYPHS[chipIn.ask.denominator] ?? `1/${chipIn.ask.denominator}`} (${amount})`
      : amount
  )
}

/**
 * Chipping in on a purchase the payer bought without asking: how much is covered,
 * what joining costs now, and one place to answer. The payer sets the ask instead.
 */
export function ChipInSheet({ purchaseId, onClose }: { purchaseId: string; onClose: () => void }) {
  const { copy } = useI18n()
  const session = useReadySession()
  const { chipIn, loading, loadFailed, retry, run } = useChipIn(purchaseId)
  const [busy, setBusy] = useState<string | null>(null)

  async function act(key: string, action: () => Promise<boolean>) {
    if (busy) return
    setBusy(key)
    await action()
    setBusy(null)
  }

  const viewer = chipIn ? viewerState(chipIn, session.member.id) : null
  const description = chipIn
    ? copy.chipInPaidBy
        .replace('{amount}', formatMoney(chipIn.amountMajor, chipIn.currency))
        .replace('{name}', chipIn.payerDisplayName)
    : undefined

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={chipIn?.description ?? copy.chipInTitleFallback}
      description={description}
    >
      {loading ? (
        <div className="space-y-3" role="status">
          <Skeleton className="h-36 w-full rounded-[24px]" />
          <Skeleton className="h-48 w-full rounded-[24px]" />
        </div>
      ) : loadFailed ? (
        <div role="alert" className="space-y-3 py-4 text-center">
          <p className="font-semibold">{copy.chipInLoadFailed}</p>
          <Button variant="primary" onClick={retry}>
            {copy.reload}
          </Button>
        </div>
      ) : !chipIn || !viewer ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{copy.chipInGone}</p>
      ) : (
        <div className="space-y-3">
          <Progress chipIn={chipIn} />
          {!chipIn.open ? (
            <p className="rounded-2xl bg-elevated px-3 py-2.5 text-[13px] text-muted-foreground">
              {copy.chipInClosed}
            </p>
          ) : viewer.isPayer ? (
            <PayerControls
              chipIn={chipIn}
              busy={busy}
              onAsk={(ask, key) =>
                void act(key, () =>
                  run({ action: 'ask', purchaseId: chipIn.purchaseId, ask }, copy.chipInSaved)
                )
              }
              onStop={() =>
                void act('stop', async () => {
                  const done = await run(
                    { action: 'stop', purchaseId: chipIn.purchaseId },
                    copy.chipInStopped
                  )
                  if (done) onClose()
                  return done
                })
              }
            />
          ) : (
            <MemberControls
              key={`${viewer.answer}:${viewer.shareMajor}`}
              chipIn={chipIn}
              viewer={viewer}
              busy={busy}
              onChoose={(choice, key) =>
                void act(key, () =>
                  run(
                    {
                      action: 'choose',
                      purchaseId: chipIn.purchaseId,
                      choice,
                      currency: chipIn.currency,
                      expectedShareMajor:
                        choice?.kind === 'equal'
                          ? viewer.equalMajor
                          : choice?.kind === 'amount'
                            ? choice.amountMajor
                            : '0.00'
                    },
                    copy.chipInSaved
                  )
                )
              }
            />
          )}
          <Roster chipIn={chipIn} meId={session.member.id} />
        </div>
      )}
    </Sheet>
  )
}

function Progress({ chipIn }: { chipIn: MiniAppChipIn }) {
  const { copy } = useI18n()
  const ratio = collectedRatio(chipIn)
  const everyoneAnswered = chipIn.members.every((member) => member.answer !== 'pending')

  return (
    <section className="rounded-[24px] bg-card p-4">
      <p className="text-[13px] font-medium text-faint">{copy.chipInCollected}</p>
      <p className="mt-0.5 flex items-baseline gap-2">
        <span className="font-display text-[36px] font-bold leading-tight tabular-nums">
          {formatMoney(chipIn.collectedMajor, chipIn.currency)}
        </span>
        <span className="text-sm text-faint">
          {copy.chipInOf.replace('{total}', formatMoney(chipIn.amountMajor, chipIn.currency))}
        </span>
      </p>
      <div
        className="mt-3 h-2.5 overflow-hidden rounded-full bg-field"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
      >
        <div
          className="h-full rounded-full bg-buys transition-[width] duration-500"
          style={{ width: `${Math.max(ratio > 0 ? 3 : 0, ratio * 100)}%` }}
        />
      </div>
      <p className="mt-3 text-[13px] text-muted-foreground">{askLabel(chipIn, copy)}</p>
      {chipIn.open && !everyoneAnswered && chipIn.equalNextMajor !== chipIn.equalAllMajor ? (
        <p className="mt-1 text-xs text-faint">
          {copy.chipInLadder
            .replace('{next}', formatMoney(chipIn.equalNextMajor, chipIn.currency))
            .replace('{all}', formatMoney(chipIn.equalAllMajor, chipIn.currency))}
        </p>
      ) : null}
    </section>
  )
}

function MemberControls({
  chipIn,
  viewer,
  busy,
  onChoose
}: {
  chipIn: MiniAppChipIn
  viewer: ReturnType<typeof viewerState>
  busy: string | null
  onChoose: (choice: MiniAppChipInChoice, key: string) => void
}) {
  const { copy } = useI18n()
  const currency = chipIn.currency
  const [mode, setMode] = useState<'equal' | 'own'>(viewer.answer === 'amount' ? 'own' : 'equal')
  const [own, setOwn] = useState(
    viewer.answer === 'amount' ? viewer.shareMajor : wholeMajor(viewer.equalMajor)
  )
  // A decline is remembered; the "?" brings the choice back.
  const [reconsidering, setReconsidering] = useState(viewer.answer !== 'declined')

  const ownMinor = parseMoneyInput(own)
  const maxOwnMinor = majorStringToMinor(viewer.maxOwnMajor)
  const ownValid = ownMinor > 0n && ownMinor <= maxOwnMinor
  const amountMajor = mode === 'equal' ? viewer.equalMajor : minorToMajorString(ownMinor)
  const unchanged =
    mode === 'equal'
      ? viewer.answer === 'equal'
      : viewer.answer === 'amount' && majorStringToMinor(viewer.shareMajor) === ownMinor
  const joined = viewer.answer === 'equal' || viewer.answer === 'amount'

  if (!reconsidering) {
    return (
      <section className="rounded-[24px] bg-card p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[15px] font-semibold">{copy.chipInDeclined}</p>
          <button
            type="button"
            aria-label={copy.chipInMoreInfo}
            onClick={() => {
              haptics.selection()
              setReconsidering(true)
            }}
            className="flex size-9 items-center justify-center rounded-full bg-elevated text-muted-foreground active:scale-95"
          >
            <HelpCircle className="size-5" />
          </button>
        </div>
      </section>
    )
  }

  const sliderMax = Number(maxOwnMinor / 100n)
  const marks = [
    { value: Number(majorStringToMinor(viewer.equalMajor) / 100n), label: copy.chipInEqual },
    ...(chipIn.capMajor && chipIn.ask.kind === 'fraction'
      ? [
          {
            value: Number(majorStringToMinor(chipIn.capMajor) / 100n),
            label: FRACTION_GLYPHS[chipIn.ask.denominator] ?? ''
          }
        ]
      : [])
  ].filter(
    // Marks too close together would print over each other; the first one stays.
    (mark, index, all) =>
      all.findIndex((other) => Math.abs(other.value - mark.value) <= sliderMax * 0.12) === index
  )

  return (
    <section className="space-y-3">
      {viewer.answer === 'declined' ? (
        <p className="rounded-2xl bg-buys-soft px-3 py-2.5 text-[13px] text-buys-ink">
          {copy.chipInChangeMind.replace('{amount}', formatMoney(chipIn.equalNextMajor, currency))}
          {lowersOthers(chipIn) ? ` ${copy.chipInChangeMindRefund}` : ''}
        </p>
      ) : null}

      <Segmented
        value={mode}
        onChange={setMode}
        ariaLabel={copy.chipInOwn}
        options={[
          { value: 'equal', label: copy.chipInEqual },
          { value: 'own', label: copy.chipInOwn }
        ]}
      />

      {mode === 'equal' ? (
        <div className="rounded-[24px] bg-card px-4 py-5 text-center">
          <p className="font-display text-[44px] font-bold leading-tight tabular-nums">
            {formatMoney(viewer.equalMajor, currency)}
          </p>
          <p className="mt-1 text-[13px] text-faint">{copy.chipInEqualHint}</p>
        </div>
      ) : (
        <AmountInput
          label={copy.chipInOwn}
          value={own}
          onChange={setOwn}
          currency={currency}
          footer={
            sliderMax > 0 ? (
              <Slider
                value={Number(ownMinor / 100n)}
                min={0}
                max={sliderMax}
                onChange={(value) => setOwn(String(value))}
                marks={marks}
                ariaLabel={copy.chipInOwn}
              />
            ) : null
          }
        />
      )}

      <Button
        variant="primary"
        size="lg"
        className="w-full"
        loading={busy === 'choose'}
        disabled={
          unchanged || (mode === 'own' && !ownValid) || (busy !== null && busy !== 'choose')
        }
        onClick={() =>
          onChoose(
            mode === 'equal' ? { kind: 'equal' } : { kind: 'amount', amountMajor: amountMajor },
            'choose'
          )
        }
      >
        {unchanged
          ? copy.chipInYouAreIn.replace('{amount}', formatMoney(viewer.shareMajor, currency))
          : (joined ? copy.chipInUpdate : copy.chipInSubmit).replace(
              '{amount}',
              formatMoney(amountMajor, currency)
            )}
      </Button>
      {viewer.answer !== 'declined' ? (
        <Button
          variant="ghost"
          size="md"
          className="w-full"
          loading={busy === 'decline'}
          disabled={busy !== null && busy !== 'decline'}
          onClick={() => onChoose({ kind: 'declined' }, 'decline')}
        >
          {copy.chipInDecline}
        </Button>
      ) : null}
    </section>
  )
}

/** A suggested own amount in whole lari, so the slider and the field agree. */
function wholeMajor(major: string): string {
  return String(majorStringToMinor(major) / 100n)
}

function PayerControls({
  chipIn,
  busy,
  onAsk,
  onStop
}: {
  chipIn: MiniAppChipIn
  busy: string | null
  onAsk: (ask: MiniAppChipIn['ask'], key: string) => void
  onStop: () => void
}) {
  const { copy } = useI18n()
  const options = askOptions(chipIn)
  const current = currentAskKey(chipIn)
  const [picked, setPicked] = useState<AskOption['key']>(current)
  const [amount, setAmount] = useState(chipIn.ask.kind === 'amount' ? chipIn.ask.amountMajor : '')
  useEffect(() => setPicked(current), [current])

  const amountMinor = parseMoneyInput(amount)
  const capMinor = chipIn.capMajor === null ? null : majorStringToMinor(chipIn.capMajor)
  const amountValid =
    amountMinor > 0n &&
    amountMinor <= majorStringToMinor(chipIn.amountMajor) &&
    (capMinor === null || amountMinor < capMinor)
  const label = (key: AskOption['key']) =>
    key === 'none'
      ? copy.chipInAskNone
      : key === 'third'
        ? '⅓'
        : key === 'quarter'
          ? '¼'
          : copy.chipInAskAmount

  return (
    <section className="space-y-3 rounded-[24px] bg-card p-4">
      <div>
        <p className="text-[15px] font-semibold">{copy.chipInPayerTitle}</p>
        <p className="text-[13px] text-faint">{copy.chipInPayerHint}</p>
      </div>
      <div className="flex gap-1 rounded-[14px] bg-field p-1" role="group">
        {options.map((option) => {
          const active = option.key === picked
          return (
            <button
              key={option.key}
              type="button"
              aria-pressed={active}
              disabled={!option.allowed || busy !== null}
              onClick={() => {
                haptics.selection()
                setPicked(option.key)
                if (option.ask && option.key !== current) onAsk(option.ask, `ask:${option.key}`)
              }}
              className={cn(
                'h-9 flex-1 rounded-[10px] px-2 text-[13px] font-semibold transition-colors disabled:opacity-35',
                active ? 'bg-card text-foreground shadow-sm' : 'text-faint'
              )}
            >
              {label(option.key)}
            </button>
          )
        })}
      </div>
      {picked === 'amount' ? (
        <div className="space-y-2">
          <AmountInput
            label={copy.chipInAskAmount}
            value={amount}
            onChange={setAmount}
            currency={chipIn.currency}
          />
          <Button
            variant="primary"
            size="md"
            className="w-full"
            loading={busy === 'ask:amount'}
            disabled={!amountValid || busy !== null}
            onClick={() =>
              onAsk({ kind: 'amount', amountMajor: minorToMajorString(amountMinor) }, 'ask:amount')
            }
          >
            {copy.chipInAskSave.replace(
              '{amount}',
              formatMoney(minorToMajorString(amountMinor), chipIn.currency)
            )}
          </Button>
        </div>
      ) : null}
      <Button
        variant="ghost"
        size="md"
        className="w-full text-danger-ink"
        loading={busy === 'stop'}
        disabled={busy !== null && busy !== 'stop'}
        onClick={onStop}
      >
        {copy.chipInStop}
      </Button>
    </section>
  )
}

/** Whether one more on "equal" lowers what those already on it pay. */
function lowersOthers(chipIn: MiniAppChipIn): boolean {
  const next = majorStringToMinor(chipIn.equalNextMajor)
  return chipIn.members.some(
    (member) => member.answer === 'equal' && majorStringToMinor(member.shareMajor) > next
  )
}

function answerText(
  answer: MiniAppChipInAnswer,
  shareMajor: string,
  currency: Currency,
  copy: Copy
): string {
  if (answer === 'declined') return copy.chipInRosterDeclined
  if (answer === 'pending') return copy.chipInRosterPending
  return formatMoney(shareMajor, currency)
}

function Roster({ chipIn, meId }: { chipIn: MiniAppChipIn; meId: string }) {
  const { copy } = useI18n()
  return (
    <ul className="space-y-1 rounded-[24px] bg-card p-2">
      {chipIn.members.map((member) => {
        const joined = member.answer === 'equal' || member.answer === 'amount'
        return (
          <li key={member.memberId} className="flex items-center gap-3 rounded-2xl px-2 py-2">
            <Avatar name={member.displayName} me={member.memberId === meId} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{member.displayName}</span>
              {member.answer === 'payer' ? (
                <span className="block text-xs text-faint">{copy.chipInRosterPayer}</span>
              ) : null}
            </span>
            <span
              className={cn(
                'shrink-0 text-sm tabular-nums',
                joined ? 'font-semibold text-buys-ink' : 'text-faint'
              )}
            >
              {answerText(member.answer, member.shareMajor, chipIn.currency, copy)}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

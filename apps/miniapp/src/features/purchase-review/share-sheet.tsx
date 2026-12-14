import { useQuery } from '@tanstack/react-query'
import { Check } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import type { MiniAppPurchaseReviewItem, MiniAppShareOptions, SharePosition } from '@/api'
import { useReadySession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { formatMoney } from '@/components/money'
import { AmountInput } from '@/components/ui/amount-input'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { Segmented } from '@/components/ui/segmented'
import { Skeleton } from '@/components/ui/skeleton'
import { Slider } from '@/components/ui/slider'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { majorStringToMinor, minorToMajorString, parseMoneyInput } from '@/lib/money'
import { haptics } from '@/telegram/webapp'
import type { PurchaseReviewController } from './use-purchase-review'

type Choice = 'equal' | 'own' | 'out'

/** Names the split the numbers were worked out from: another one needs new numbers. */
const splitStamp = (item: MiniAppPurchaseReviewItem) =>
  [item.version, ...item.shares.map((share) => `${share.memberId}:${share.shareMajor}`)].join('|')

/**
 * One's own share of one purchase: an even part, an amount of one's own, or none. The
 * server works out every number, including what the others will pay, before anything is
 * saved, and saves only what was shown.
 */
export function ShareSheet({
  item,
  controller,
  onClose,
  onSaved
}: {
  item: MiniAppPurchaseReviewItem
  controller: PurchaseReviewController
  onClose: () => void
  onSaved: () => void
}) {
  const { copy } = useI18n()
  const { transport } = controller
  const query = useQuery({
    queryKey: ['miniapp', 'share-options', transport.source, item.purchaseId, splitStamp(item)],
    queryFn: () => transport.options(item.purchaseId),
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false
  })
  const options = query.data?.options

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={copy.reviewShareTitle}
      description={copy.reviewShareOf
        .replace('{title}', item.title ?? copy.kindBuys)
        .replace('{total}', formatMoney(item.amountMajor, item.currency))}
    >
      {query.isPending ? (
        <div className="space-y-2" role="status">
          <Skeleton className="h-16 w-full rounded-[20px]" />
          <Skeleton className="h-16 w-full rounded-[20px]" />
          <Skeleton className="h-16 w-full rounded-[20px]" />
        </div>
      ) : options ? (
        <ShareForm item={item} options={options} controller={controller} onSaved={onSaved} />
      ) : (
        <div role="alert" className="space-y-3 py-4 text-center">
          <p className="font-semibold">
            {query.data?.outcome === 'stale' ? copy.reviewStale : copy.reviewLoadFailed}
          </p>
          <Button
            variant="primary"
            onClick={() => {
              controller.retry()
              void query.refetch()
            }}
          >
            {copy.reload}
          </Button>
        </div>
      )}
    </Sheet>
  )
}

function ShareForm({
  item,
  options,
  controller,
  onSaved
}: {
  item: MiniAppPurchaseReviewItem
  options: MiniAppShareOptions
  controller: PurchaseReviewController
  onSaved: () => void
}) {
  const { copy } = useI18n()
  const { currency } = options
  const shareMinor = majorStringToMinor(options.shareMajor)
  const priceMinor = majorStringToMinor(options.priceMajor)
  const maxMinor = majorStringToMinor(options.maxMajor)
  const onEqual = options.equal !== null && options.equal.changes.length === 0

  // Opens on where the member stands now, so nothing changes until they choose.
  const [choice, setChoice] = useState<Choice>(
    shareMinor === 0n ? 'out' : onEqual ? 'equal' : 'own'
  )
  const [amount, setAmount] = useState(
    shareMinor > 0n ? options.shareMajor : (options.equal?.shareMajor ?? '')
  )
  const [unit, setUnit] = useState<'amount' | 'percent'>('amount')
  const [saving, setSaving] = useState(false)

  const amountMinor = parseMoneyInput(amount)
  const tooMuch = choice === 'own' && amountMinor > maxMinor
  const ready = choice !== 'own' || (amountMinor > 0n && !tooMuch)
  const amountMajor = minorToMajorString(amountMinor)
  const position = useMemo<SharePosition>(
    () => (choice === 'own' ? { kind: 'amount', amountMajor } : { kind: choice }),
    [choice, amountMajor]
  )
  const asked = useDebounced(position, choice === 'own' ? 250 : 0)

  // The two fixed answers came with the options; only a typed amount needs asking about.
  const known = asked.kind === 'equal' ? options.equal : asked.kind === 'out' ? options.out : null
  const preview = useQuery({
    queryKey: [
      'miniapp',
      'share-preview',
      controller.transport.source,
      item.purchaseId,
      splitStamp(item),
      asked
    ],
    queryFn: () =>
      controller.transport.preview({ purchaseId: item.purchaseId, position: asked, currency }),
    enabled: ready && asked === position && known === null,
    gcTime: 0,
    refetchOnWindowFocus: false
  })
  const effect = asked === position && ready ? (known ?? preview.data?.preview ?? null) : null

  async function save() {
    if (!effect || saving) return
    setSaving(true)
    const outcome = await controller.run({
      action: 'change',
      purchaseId: item.purchaseId,
      position,
      currency,
      revision: effect.revision
    })
    setSaving(false)
    if (outcome === 'saved') onSaved()
  }

  const sliderMax = Number(maxMinor / 100n)
  const percent = priceMinor > 0n ? Number((amountMinor * 100n) / priceMinor) : 0
  const maxPercent = priceMinor > 0n ? Number((maxMinor * 100n) / priceMinor) : 0

  return (
    <div className="space-y-2.5">
      <div role="radiogroup" aria-label={copy.reviewShareTitle} className="space-y-2">
        {options.equal ? (
          <Option
            selected={choice === 'equal'}
            onSelect={() => setChoice('equal')}
            title={copy.reviewShareEqual}
            amount={formatMoney(options.equal.shareMajor, currency)}
          />
        ) : null}
        <Option
          selected={choice === 'own'}
          onSelect={() => setChoice('own')}
          title={copy.reviewShareOwn}
          hint={copy.reviewShareMax.replace('{amount}', formatMoney(options.maxMajor, currency))}
          amount={choice === 'own' && amountMinor > 0n ? formatMoney(amountMajor, currency) : null}
        >
          {choice === 'own' ? (
            <AmountInput
              label={copy.reviewMyShare}
              value={amount}
              onChange={setAmount}
              currency={currency}
              footer={
                <div className="space-y-4">
                  {sliderMax > 0 ? (
                    unit === 'percent' ? (
                      <Slider
                        value={Math.min(percent, maxPercent)}
                        min={0}
                        max={maxPercent}
                        // Rounded down to a whole tetri, the way the server reads a percent.
                        onChange={(value) =>
                          setAmount(minorToMajorString((priceMinor * BigInt(value)) / 100n))
                        }
                        marks={[{ value: percent, label: `${percent}%` }]}
                        ariaLabel={copy.reviewShareAsPercent}
                      />
                    ) : (
                      <Slider
                        value={Math.min(Number(amountMinor / 100n), sliderMax)}
                        min={0}
                        max={sliderMax}
                        onChange={(value) => setAmount(String(value))}
                        ariaLabel={copy.reviewShareAsAmount}
                      />
                    )
                  ) : null}
                  <Segmented
                    value={unit}
                    onChange={setUnit}
                    className="h-9"
                    options={[
                      { value: 'amount', label: currency === 'USD' ? '$' : '₾' },
                      { value: 'percent', label: '%' }
                    ]}
                  />
                </div>
              }
            />
          ) : null}
        </Option>
        <Option
          selected={choice === 'out'}
          onSelect={() => setChoice('out')}
          title={copy.reviewShareOut}
          hint={copy.reviewShareOutHint}
          amount={null}
        />
      </div>

      <div aria-live="polite" className="min-h-24 rounded-[20px] bg-card px-4 py-3">
        {tooMuch ? (
          <p className="text-[13px] font-medium text-danger-ink">
            {copy.reviewShareTooMuch.replace('{amount}', formatMoney(options.maxMajor, currency))}
          </p>
        ) : effect ? (
          <Effects effect={effect} payerId={item.payerMemberId} currency={currency} />
        ) : (
          <p className="text-[13px] text-faint">{copy.reviewShareEffects}…</p>
        )}
      </div>

      <div className="sticky bottom-0 bg-background pt-1">
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          loading={saving}
          disabled={!effect}
          onClick={() => void save()}
        >
          {(effect && effect.changes.length === 0
            ? copy.reviewShareSame
            : choice === 'out'
              ? copy.reviewShareSaveOut
              : copy.reviewShareSave
          ).replace('{amount}', formatMoney(effect?.shareMajor ?? amountMajor, currency))}
        </Button>
      </div>
    </div>
  )
}

function Effects({
  effect,
  payerId,
  currency
}: {
  effect: NonNullable<MiniAppShareOptions['equal']>
  payerId: string | null
  currency: 'USD' | 'GEL'
}) {
  const { copy } = useI18n()
  const meId = useReadySession().member.id
  const others = effect.changes.filter((change) => change.memberId !== meId)
  if (others.length === 0)
    return <p className="text-[13px] text-muted-foreground">{copy.reviewShareNoEffects}</p>
  const rises = others.some((change) => majorStringToMinor(change.deltaMajor) > 0n)
  return (
    <>
      <p className="text-[13px] font-semibold text-muted-foreground">{copy.reviewShareEffects}</p>
      <ul className="mt-1">
        {others.map((change) => {
          const up = majorStringToMinor(change.deltaMajor) > 0n
          return (
            <li key={change.memberId} className="flex items-center gap-2.5 py-1.5 text-sm">
              <Avatar name={change.displayName} className="size-7 text-[10px]" />
              <span className="min-w-0 flex-1 truncate font-medium">
                {change.displayName}
                {change.memberId === payerId ? (
                  <span className="ml-1.5 text-xs font-medium text-faint">
                    {copy.reviewPayerTag}
                  </span>
                ) : null}
              </span>
              <span
                className={cn(
                  'shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums',
                  up ? 'bg-util-soft text-util-ink' : 'bg-buys-soft text-buys-ink'
                )}
              >
                {up ? '+' : '−'}
                {formatMoney(change.deltaMajor.replace('-', ''), currency)}
              </span>
              <span className="w-20 shrink-0 text-right font-semibold tabular-nums">
                {formatMoney(change.shareMajor, currency)}
              </span>
            </li>
          )
        })}
      </ul>
      {rises ? <p className="mt-1.5 text-xs text-faint">{copy.reviewShareAgain}</p> : null}
    </>
  )
}

function Option({
  selected,
  onSelect,
  title,
  hint,
  amount,
  children
}: {
  selected: boolean
  onSelect: () => void
  title: string
  hint?: string
  amount: string | null
  children?: ReactNode
}) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-[20px] bg-card ring-2 transition-shadow',
        selected ? 'ring-primary' : 'ring-transparent'
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        onClick={() => {
          if (!selected) haptics.selection()
          onSelect()
        }}
        className="flex min-h-15 w-full items-center gap-3 px-4 py-2.5 text-left outline-none focus-visible:bg-field"
      >
        <span
          aria-hidden
          className={cn(
            'flex size-6 shrink-0 items-center justify-center rounded-full border-2',
            selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border-hover'
          )}
        >
          {selected ? <Check className="size-3.5" strokeWidth={3.5} /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold">{title}</span>
          {hint ? <span className="block text-xs text-faint">{hint}</span> : null}
        </span>
        {amount ? (
          <span className="shrink-0 text-[15px] font-semibold tabular-nums">{amount}</span>
        ) : null}
      </button>
      {children}
    </div>
  )
}

/** The value after it has stopped changing for a moment; at once when `delay` is 0. */
function useDebounced<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return delay === 0 ? value : settled
}

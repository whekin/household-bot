import { Check, ChevronRight } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'

import { BillPaymentRefusedError, recordMiniAppUtilityVendorPayment } from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useReadySession, useSession } from '@/app/session-context'
import { formatMoney } from '@/components/money'
import { useToast } from '@/components/toast'
import { AmountInput } from '@/components/ui/amount-input'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { contributionPeers, contributionPreview } from '@/features/contribution/contribution-model'
import { buildMonthModel, type MonthBill } from '@/features/month/month-model'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatCyclePeriod, formatTodayParts } from '@/lib/dates'
import { majorStringToMinor, minorToMajorString, parseMoneyInput } from '@/lib/money'
import {
  billPaymentSplit,
  myPartMinor,
  payableBills,
  utilitiesOwedMinor
} from './bill-payment-model'

type Beyond = 'gift' | 'refund'

/**
 * Recording a payment made straight to a bill's provider: which bill, how much, and,
 * when it is more than the member still owes for the month, whether the rest is a
 * gift to the others or owed back. Opened on a bill, or from a list of the open ones.
 */
export function BillPaymentSheet({
  billId,
  onOpenChange
}: {
  /** The bill to pay; null starts with the list of open bills. */
  billId: string | null
  onOpenChange: (open: boolean) => void
}) {
  const { copy, locale } = useI18n()
  const session = useReadySession()
  const { initData, handleMiniAppRequestError } = useSession()
  const { dashboard, effectiveTodayOverride, refresh } = useDashboard()
  const { showToast } = useToast()
  const meId = session.member.id

  const bills = useMemo(() => {
    if (!dashboard) return []
    const today = effectiveTodayOverride ?? formatTodayParts(dashboard.timezone)
    return today
      ? payableBills(buildMonthModel({ dashboard, memberId: meId, today }).bills, meId)
      : []
  }, [dashboard, effectiveTodayOverride, meId])

  const [chosenId, setChosenId] = useState<string | null>(billId)
  const bill = bills.find((entry) => entry.id === chosenId) ?? null
  const [amount, setAmount] = useState(() => {
    const start = bills.find((entry) => entry.id === billId)
    const mine = start ? myPartMinor(start, meId) : 0n
    return mine > 0n ? minorToMajorString(mine) : ''
  })
  const [beyond, setBeyond] = useState<Beyond | null>(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  // One id per distinct submission, reused on retry so the server finds it saved.
  const attempt = useRef<{ key: string; id: string } | null>(null)

  if (!dashboard) return null
  const currency = dashboard.currency
  const money = (minor: bigint) => formatMoney(minorToMajorString(minor), currency)
  const paidMinor = parseMoneyInput(amount)
  const owedMinor = utilitiesOwedMinor(dashboard, meId)
  const split = bill
    ? billPaymentSplit({
        paidMinor,
        owedMinor,
        billLeftMinor: majorStringToMinor(bill.remainingMajor)
      })
    : null
  const peers = contributionPeers(dashboard, meId)
  // Gifts move utilities, so only a household that settles through them takes one.
  const giftAllowed = peers.length > 0 && dashboard.paymentBalanceAdjustmentPolicy === 'utilities'
  const giftPreview = split ? contributionPreview(split.beyondMinor, peers.length) : null
  const needsAnswer = Boolean(split && split.beyondMinor > 0n)
  const valid =
    bill !== null && split !== null && paidMinor > 0n && !split.overBill && (!needsAnswer || beyond)

  function choose(next: MonthBill) {
    setChosenId(next.id)
    const mine = myPartMinor(next, meId)
    setAmount(mine > 0n ? minorToMajorString(mine) : '')
    setBeyond(null)
    setNotice(null)
  }

  async function submit() {
    if (!valid || !bill || !split || saving || !initData) return
    const answer = needsAnswer ? beyond! : undefined
    const key = JSON.stringify({ bill: bill.id, paidMinor: paidMinor.toString(), answer })
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() }
    setSaving(true)
    setNotice(null)
    try {
      const { giftMinor } = await recordMiniAppUtilityVendorPayment(initData, {
        utilityBillId: bill.id,
        payerMemberId: meId,
        amountMajor: minorToMajorString(paidMinor),
        period: dashboard!.period,
        requestId: attempt.current.id,
        expectedBeyondMinor: split.beyondMinor,
        ...(answer ? { beyondShare: answer } : {})
      })
      await refresh()
      showToast(
        (giftMinor > 0n ? copy.billPaySavedGift : copy.billPaySaved)
          .replace('{bill}', bill.name)
          .replace('{amount}', money(paidMinor))
          .replace('{gift}', money(giftMinor)),
        'success'
      )
      onOpenChange(false)
    } catch (error) {
      if (error instanceof BillPaymentRefusedError) {
        attempt.current = null
        if (error.reason === 'plan_changed') {
          setBeyond(null)
          setNotice(copy.billPayPlanChanged)
          await refresh()
        } else if (error.reason === 'gift_too_big') {
          setNotice(copy.billPayGiftTooBig)
        } else if (error.reason === 'gift_unavailable') {
          setNotice(copy.billPayGiftOff)
        } else if (error.reason === 'too_much') {
          // Someone else paid this bill meanwhile.
          setNotice(copy.billPayPlanChanged)
          await refresh()
        } else {
          setNotice(copy.billPayFailed)
        }
      } else if (!handleMiniAppRequestError(error)) {
        setNotice(copy.billPayFailed)
      }
    } finally {
      setSaving(false)
    }
  }

  const title = bill
    ? `${bill.name} · ${formatCyclePeriod(dashboard.period, locale)}`
    : copy.billPayTitle

  return (
    <Sheet
      open
      onOpenChange={onOpenChange}
      title={title}
      description={copy.billPayHint}
      footer={
        bill ? (
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            loading={saving}
            disabled={!valid}
            onClick={() => void submit()}
          >
            <Check className="size-4" strokeWidth={2.5} />
            {copy.billPaySubmit.replace('{amount}', money(paidMinor))}
          </Button>
        ) : undefined
      }
    >
      {!bill ? (
        <section className="rounded-[24px] bg-card p-4">
          <h3 className="mb-1 text-[13px] font-semibold text-muted-foreground">
            {copy.billPayPick}
          </h3>
          {bills.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">{copy.billPayNothing}</p>
          ) : (
            <ul className="divide-y divide-border">
              {bills.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    onClick={() => choose(entry)}
                    className="flex w-full items-center gap-3 py-3 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-medium">
                        {entry.name}
                        {myPartMinor(entry, meId) > 0n ? (
                          <span className="ml-2 rounded-md bg-elevated px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                            {copy.billPayYours}
                          </span>
                        ) : null}
                      </span>
                      {entry.providerName ? (
                        <span className="block truncate text-xs text-faint">
                          {entry.providerName}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-right text-[13px] tabular-nums text-muted-foreground">
                      {copy.billPayLeft.replace(
                        '{amount}',
                        formatMoney(entry.remainingMajor, currency)
                      )}
                    </span>
                    <ChevronRight className="size-4 text-faint" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <div className="space-y-3">
          <AmountInput
            label={copy.billPayAmount}
            value={amount}
            currency={currency}
            autoFocus
            onChange={(next) => {
              setAmount(next)
              // An answer is for the rest it was given for: a new amount asks again.
              setBeyond(null)
              setNotice(null)
            }}
            footer={
              split && paidMinor > 0n ? (
                <div className="space-y-0.5 text-[13px]">
                  {split.overBill ? (
                    <p className="font-medium text-danger">
                      {copy.billPayOverBill.replace(
                        '{amount}',
                        money(majorStringToMinor(bill.remainingMajor))
                      )}
                    </p>
                  ) : (
                    <>
                      {split.towardShareMinor > 0n ? (
                        <p className="font-medium">
                          {copy.billPayTowardShare.replace(
                            '{amount}',
                            money(split.towardShareMinor)
                          )}
                        </p>
                      ) : null}
                      {owedMinor > 0n ? (
                        <p className="text-muted-foreground">
                          {split.owedAfterMinor > 0n
                            ? copy.billPayOwedAfter.replace('{amount}', money(split.owedAfterMinor))
                            : copy.billPayShareClosed}
                        </p>
                      ) : null}
                      <p className="text-faint">
                        {copy.billPayBillAfter.replace('{amount}', money(split.billLeftAfterMinor))}
                      </p>
                    </>
                  )}
                </div>
              ) : null
            }
          />

          {split && needsAnswer && !split.overBill ? (
            <section className="rounded-[24px] bg-card p-4" role="radiogroup">
              <h3 className="mb-2 text-[15px] font-semibold">
                {copy.billPayBeyondQuestion.replace('{amount}', money(split.beyondMinor))}
              </h3>
              <div className="space-y-2">
                {(['gift', 'refund'] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={beyond === option}
                    disabled={option === 'gift' && !giftAllowed}
                    onClick={() => {
                      setBeyond(option)
                      setNotice(null)
                    }}
                    className={cn(
                      'flex w-full items-start gap-3 rounded-2xl border px-3 py-2.5 text-left transition-colors disabled:opacity-50',
                      beyond === option ? 'border-foreground bg-elevated' : 'border-border'
                    )}
                  >
                    <span
                      className={cn(
                        'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                        beyond === option ? 'border-foreground' : 'border-faint'
                      )}
                    >
                      {beyond === option ? (
                        <span className="size-2 rounded-full bg-foreground" />
                      ) : null}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[15px] font-medium">
                        {option === 'gift' ? copy.billPayGift : copy.billPayRefund}
                      </span>
                      <span className="block text-xs text-faint">
                        {option === 'gift'
                          ? !giftAllowed
                            ? peers.length === 0
                              ? copy.contributionNoOthers
                              : copy.billPayGiftOff
                            : giftPreview
                              ? copy.billPayGiftHint.replace(
                                  '{each}',
                                  giftPreview.eachMinMinor === giftPreview.eachMaxMinor
                                    ? money(giftPreview.eachMinMinor)
                                    : `${minorToMajorString(giftPreview.eachMinMinor)}–${money(giftPreview.eachMaxMinor)}`
                                )
                              : copy.contributionNoOthers
                          : copy.billPayRefundHint.replace('{amount}', money(split.beyondMinor))}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          {notice ? (
            <p className="rounded-2xl bg-danger-soft px-3 py-2.5 text-[13px] text-danger-ink">
              {notice}
            </p>
          ) : null}

          {billId === null ? (
            <Button variant="ghost" size="sm" onClick={() => setChosenId(null)}>
              {copy.billPayOtherBill}
            </Button>
          ) : null}
        </div>
      )}
    </Sheet>
  )
}

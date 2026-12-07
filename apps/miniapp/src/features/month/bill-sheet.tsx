import { Check, Copy, ExternalLink, PenLine, Undo2, Wallet } from 'lucide-react'
import { useState } from 'react'

import { BillPaymentRefusedError, deleteMiniAppUtilityVendorPayment } from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useReadySession, useSession } from '@/app/session-context'
import { Avatar } from '@/components/avatar'
import { formatMoney } from '@/components/money'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Sheet } from '@/components/ui/dialog'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { formatFriendlyDate } from '@/lib/dates'
import { majorStringToMinor } from '@/lib/money'
import { getTelegramWebApp, haptics } from '@/telegram/webapp'
import type { MonthBill } from './month-model'

/**
 * One utility bill: who pays which part, the payments recorded against it, and the
 * ways to change that: record a payment, take back one's own, edit the bill.
 */
export function BillSheet({
  bill,
  planOpen,
  monthOpen,
  editable,
  onOpenChange,
  onEdit,
  onRecordPayment
}: {
  bill: MonthBill
  planOpen: boolean
  /** A closed month keeps its payments. */
  monthOpen: boolean
  /** Admins can fix a bill until utilities are settled. */
  editable: boolean
  onOpenChange: (open: boolean) => void
  onEdit: () => void
  onRecordPayment: () => void
}) {
  const { copy, locale } = useI18n()
  const session = useReadySession()
  const { initData, handleMiniAppRequestError } = useSession()
  const { dashboard, effectiveIsAdmin, refresh } = useDashboard()
  const { showToast } = useToast()
  const [busy, setBusy] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  // The payment whose removal is waiting for a yes.
  const [confirming, setConfirming] = useState<string | null>(null)
  if (!dashboard) return null
  const currency = dashboard.currency
  const meId = session.member.id
  const billLeftMinor = majorStringToMinor(bill.remainingMajor)
  // Admins see every mark; anyone else the ones they paid or recorded.
  const marks = bill.vendorPayments.filter(
    (payment) =>
      effectiveIsAdmin || payment.payerMemberId === meId || payment.recordedByMemberId === meId
  )

  async function run(key: string, action: () => Promise<void>, done = copy.billSheetSaved) {
    if (!initData || busy) return
    setBusy(key)
    try {
      await action()
      await refresh()
      showToast(done, 'success')
    } catch (error) {
      // A closed month or someone else's mark: the server says which.
      if (error instanceof BillPaymentRefusedError) showToast(error.message, 'error')
      else if (!handleMiniAppRequestError(error)) showToast(copy.monthActionFailed, 'error')
    } finally {
      setBusy(null)
    }
  }

  async function copyAccount() {
    try {
      await navigator.clipboard.writeText(bill.customerNumber ?? '')
      haptics.selection()
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      showToast(bill.customerNumber ?? '', 'info')
    }
  }

  return (
    <Sheet
      open
      onOpenChange={onOpenChange}
      title={bill.name}
      description={bill.providerName ?? undefined}
    >
      <div className="space-y-3">
        <section className="rounded-[24px] bg-card p-4">
          <p className="text-[13px] text-faint">{copy.billSheetTotal}</p>
          <p className="font-display text-[28px] font-bold tabular-nums">
            {formatMoney(bill.amountMajor, currency)}
          </p>
          {bill.customerNumber || bill.paymentLink ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {bill.customerNumber ? (
                <button
                  type="button"
                  onClick={() => void copyAccount()}
                  className="flex h-9 items-center gap-2 rounded-xl bg-elevated px-3 text-[13px] font-medium"
                >
                  <span className="text-faint">{copy.payAccount}</span>
                  <span className="tabular-nums">{bill.customerNumber}</span>
                  {copied ? (
                    <Check className="size-3.5 text-buys" strokeWidth={3} />
                  ) : (
                    <Copy className="size-3.5 text-faint" />
                  )}
                </button>
              ) : null}
              {bill.paymentLink ? (
                <button
                  type="button"
                  onClick={() => {
                    const url = bill.paymentLink ?? ''
                    const webApp = getTelegramWebApp()
                    if (webApp?.openLink) webApp.openLink(url)
                    else window.open(url, '_blank', 'noopener')
                  }}
                  className="flex h-9 items-center gap-1.5 rounded-xl bg-elevated px-3 text-[13px] font-medium"
                >
                  {copy.payOpenLink}
                  <ExternalLink className="size-3.5 text-faint" />
                </button>
              ) : null}
            </div>
          ) : null}
        </section>

        <section className="rounded-[24px] bg-card p-4">
          <h3 className="mb-1 text-[13px] font-semibold text-muted-foreground">
            {copy.billSheetWhoPays}
          </h3>
          {bill.assignees.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">{copy.billSheetUnassigned}</p>
          ) : (
            <ul className="divide-y divide-border">
              {bill.assignees.map((assignee) => {
                const left = majorStringToMinor(assignee.remainingMajor)
                return (
                  <li key={`${assignee.memberId}:${assignee.amountMajor}`} className="py-2.5">
                    <div className="flex items-center gap-3">
                      <Avatar name={assignee.displayName} me={assignee.memberId === meId} />
                      <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
                        {assignee.displayName}
                      </span>
                      <span className="text-right">
                        <span
                          className={cn(
                            'block text-[15px] font-semibold tabular-nums',
                            left === 0n && 'text-buys-ink'
                          )}
                        >
                          {formatMoney(assignee.amountMajor, currency)}
                        </span>
                        {left === 0n ? (
                          <span className="block text-xs text-faint">{copy.monthPaid}</span>
                        ) : left < majorStringToMinor(assignee.amountMajor) ? (
                          <span className="block text-xs text-faint">
                            {copy.billSheetLeft.replace(
                              '{amount}',
                              formatMoney(assignee.remainingMajor, currency)
                            )}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        {planOpen && billLeftMinor > 0n ? (
          <Button variant="secondary" className="w-full" onClick={onRecordPayment}>
            <Wallet className="size-4" />
            {copy.billPayOpen}
          </Button>
        ) : null}

        {marks.length > 0 ? (
          <section className="rounded-[24px] bg-card p-4">
            <h3 className="mb-1 text-[13px] font-semibold text-muted-foreground">
              {copy.billSheetMarks}
            </h3>
            <ul className="divide-y divide-border">
              {marks.map((payment) => {
                const key = `undo:${payment.id}`
                const giftMinor = majorStringToMinor(payment.giftMajor ?? '0.00')
                const gift = formatMoney(payment.giftMajor ?? '0.00', currency)
                return (
                  <li key={payment.id} className="py-2">
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0">
                        <span className="block text-sm font-medium tabular-nums">
                          {formatMoney(payment.amountMajor, currency)}
                          {giftMinor > 0n ? (
                            <span className="ml-2 text-xs font-normal text-faint">
                              {copy.billPayMarkGift.replace('{amount}', gift)}
                            </span>
                          ) : null}
                        </span>
                        <span className="block truncate text-xs text-faint">
                          {copy.billSheetMarkBy
                            .replace('{name}', payment.payerDisplayName)
                            .replace('{date}', formatFriendlyDate(payment.recordedAt, locale))}
                        </span>
                      </span>
                      {confirming !== payment.id &&
                      monthOpen &&
                      (effectiveIsAdmin || !payment.fromPaymentRecord) ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy !== null}
                          onClick={() => setConfirming(payment.id)}
                        >
                          <Undo2 className="size-3.5" />
                          {copy.billSheetUndo}
                        </Button>
                      ) : null}
                    </div>
                    {confirming === payment.id ? (
                      <div className="mt-2 rounded-2xl bg-elevated p-3">
                        <p className="text-[13px]">
                          {giftMinor > 0n
                            ? copy.billPayUndoConfirmGift.replace('{gift}', gift)
                            : copy.billPayUndoConfirm}
                        </p>
                        <div className="mt-2 flex gap-2">
                          <Button
                            size="sm"
                            variant="primary"
                            loading={busy === key}
                            onClick={() =>
                              void run(
                                key,
                                () => deleteMiniAppUtilityVendorPayment(initData ?? '', payment.id),
                                copy.billPayRemoved
                              ).then(() => setConfirming(null))
                            }
                          >
                            {copy.billPayUndo}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy === key}
                            onClick={() => setConfirming(null)}
                          >
                            {copy.billPayKeep}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </section>
        ) : null}

        {editable ? (
          <Button variant="secondary" className="w-full" onClick={onEdit}>
            <PenLine className="size-4" />
            {copy.billSheetEdit}
          </Button>
        ) : null}
      </div>
    </Sheet>
  )
}

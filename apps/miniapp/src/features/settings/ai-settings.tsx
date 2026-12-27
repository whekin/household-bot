import {
  AI_MAX_MONTHLY_LIMIT_MICRO_USD,
  AI_MIN_MONTHLY_LIMIT_MICRO_USD,
  AI_MODELS,
  formatMoneyDisplay,
  isAiModel,
  parseAiMonthlyLimit,
  type AiModel
} from '@household/domain'

import type { MiniAppAiBudget } from '@/api'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { useI18n } from '@/i18n/context'
import { cn } from '@/lib/cn'
import { microUsdToCents } from './helpers'

/** The admin's choice of AI model and monthly limit, with what this month has cost so far. */
export function AiSettings({
  budget,
  mainModel,
  monthlyLimitUsd,
  onChange
}: {
  budget: MiniAppAiBudget
  mainModel: AiModel
  monthlyLimitUsd: string
  onChange: (patch: { aiMainModel?: AiModel; aiMonthlyLimitUsd?: string }) => void
}) {
  const { copy, locale } = useI18n()
  const usd = (microUsd: bigint) => formatMoneyDisplay(microUsdToCents(microUsd), 'USD', locale)

  const spent = BigInt(budget.monthSpentMicroUsd)
  const limit = BigInt(budget.monthlyLimitMicroUsd)
  const percent = Math.min(100, Number((spent * 100n) / limit))
  const modeCopy = {
    main: copy.aiModeMain,
    economy: copy.aiModeEconomy,
    paused_day: copy.aiModePausedDay,
    paused_month: copy.aiModePausedMonth
  }[budget.mode]
  const modelLabels: Record<AiModel, string> = {
    'gpt-6-luna': copy.aiModelLuna,
    'gpt-6.1-terra': copy.aiModelTerra,
    'gpt-6.2-sol': copy.aiModelSol
  }

  return (
    <section className="space-y-3">
      <h3 className="text-[15px] font-semibold text-foreground">{copy.aiSettingsTitle}</h3>
      <div className="rounded-xl bg-elevated px-3 py-2.5">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-sm text-foreground">{copy.aiSpentLabel}</p>
          <p className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
            {copy.aiSpentValue.replace('{spent}', usd(spent)).replace('{limit}', usd(limit))}
          </p>
        </div>
        <div
          className="mt-2 h-1.5 overflow-hidden rounded-full bg-field"
          role="progressbar"
          aria-label={copy.aiSpentLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div
            className={cn('h-full rounded-full', budget.mode === 'main' ? 'bg-buys' : 'bg-util')}
            style={{ width: `${spent > 0n ? Math.max(3, percent) : 0}%` }}
          />
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{modeCopy}</p>
      </div>
      <Field label={copy.aiMainModelLabel} hint={copy.aiModelHint}>
        <Select
          value={mainModel}
          onChange={(event) => {
            if (isAiModel(event.target.value)) onChange({ aiMainModel: event.target.value })
          }}
        >
          {AI_MODELS.map((model) => (
            <option key={model} value={model}>
              {modelLabels[model]}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={copy.aiLimitLabel}
        hint={copy.aiLimitHint}
        error={
          parseAiMonthlyLimit(monthlyLimitUsd) === null
            ? copy.aiLimitInvalid
                .replace('{min}', usd(AI_MIN_MONTHLY_LIMIT_MICRO_USD))
                .replace('{max}', usd(AI_MAX_MONTHLY_LIMIT_MICRO_USD))
            : null
        }
      >
        <Input
          type="number"
          inputMode="decimal"
          step="0.5"
          value={monthlyLimitUsd}
          onChange={(event) => onChange({ aiMonthlyLimitUsd: event.target.value })}
        />
      </Field>
    </section>
  )
}

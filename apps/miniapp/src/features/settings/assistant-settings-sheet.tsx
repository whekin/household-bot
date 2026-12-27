import { parseAiMonthlyLimit, type AiModel } from '@household/domain'
import { Check, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  deleteMiniAppHouseholdFact,
  updateMiniAppBillingSettings,
  upsertMiniAppHouseholdFact,
  type MiniAppAdminSettingsPayload
} from '@/api'
import { useDashboard } from '@/app/dashboard-context'
import { useSession } from '@/app/session-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input, Textarea } from '@/components/ui/input'
import { Sheet } from '@/components/ui/dialog'
import { useI18n } from '@/i18n/context'
import { minorToMajorString } from '@/lib/money'

import { AiSettings } from './ai-settings'
import { factChanges, microUsdToCents, type FactDraft } from './helpers'

type AssistantFormState = {
  assistantContext: string
  assistantTone: string
  /** Absent when the bot runs without AI. */
  aiMainModel?: AiModel
  aiMonthlyLimitUsd?: string
}

function buildAssistantForm(settings: MiniAppAdminSettingsPayload | null): AssistantFormState {
  return {
    assistantContext: settings?.assistantConfig.assistantContext ?? '',
    assistantTone: settings?.assistantConfig.assistantTone ?? '',
    ...(settings?.aiBudget
      ? {
          aiMainModel: settings.aiBudget.mainModel,
          aiMonthlyLimitUsd: minorToMajorString(
            microUsdToCents(BigInt(settings.aiBudget.monthlyLimitMicroUsd))
          )
        }
      : {})
  }
}

function buildFactDrafts(settings: MiniAppAdminSettingsPayload | null): FactDraft[] {
  return (settings?.facts ?? []).map((fact) => ({
    key: fact.key,
    title: fact.title,
    body: fact.body
  }))
}

function SectionTitle({ children }: { children: string }) {
  return <h3 className="text-[15px] font-semibold text-foreground">{children}</h3>
}

/** Everything about the bot itself: its model and spending, its character, what it knows. */
export function AssistantSettingsSheet({
  open,
  onOpenChange
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { initData, handleMiniAppRequestError } = useSession()
  const { adminSettings, refresh } = useDashboard()
  const { copy } = useI18n()
  const { showToast } = useToast()

  const [form, setForm] = useState<AssistantFormState>(() => buildAssistantForm(adminSettings))
  const [facts, setFacts] = useState<FactDraft[]>(() => buildFactDrafts(adminSettings))
  const [openedFacts, setOpenedFacts] = useState(facts)
  const [saving, setSaving] = useState(false)

  const adminSettingsRef = useRef(adminSettings)
  adminSettingsRef.current = adminSettings

  useEffect(() => {
    if (!open) return
    // A fresh draft each time it opens; a background refresh leaves an open draft alone.
    setForm(buildAssistantForm(adminSettingsRef.current))
    const opened = buildFactDrafts(adminSettingsRef.current)
    setFacts(opened)
    setOpenedFacts(opened)
  }, [open])

  const aiLimitInvalid =
    form.aiMonthlyLimitUsd !== undefined && parseAiMonthlyLimit(form.aiMonthlyLimitUsd) === null

  function updateFact(index: number, patch: Partial<FactDraft>) {
    setFacts((prev) => {
      const next = [...prev]
      next[index] = { ...next[index]!, ...patch }
      return next
    })
  }

  /** Facts have their own endpoints, so only the changed ones are sent. */
  async function saveFacts(initDataValue: string) {
    const { removedKeys, changed } = factChanges(openedFacts, facts)
    for (const key of removedKeys) await deleteMiniAppHouseholdFact(initDataValue, key)
    for (const fact of changed) await upsertMiniAppHouseholdFact(initDataValue, fact)
  }

  async function handleSave() {
    if (!initData || !adminSettingsRef.current || saving) return
    setSaving(true)
    try {
      await updateMiniAppBillingSettings(initData, form)
      try {
        await saveFacts(initData)
      } catch (error) {
        if (!handleMiniAppRequestError(error)) {
          showToast(copy.householdFactsSaveError, 'error')
        }
        await refresh()
        return
      }
      await refresh()
      onOpenChange(false)
    } catch (error) {
      if (!handleMiniAppRequestError(error)) {
        showToast(copy.settingsSaveFailed, 'error')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={copy.manageAssistantAction}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <X className="size-4" aria-hidden />
            {copy.closeEditorAction}
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={aiLimitInvalid}
            onClick={() => void handleSave()}
          >
            <Check className="size-4" aria-hidden />
            {saving ? copy.savingSettings : copy.saveSettingsAction}
          </Button>
        </div>
      }
    >
      <div className="space-y-6">
        {adminSettings?.aiBudget && form.aiMainModel && form.aiMonthlyLimitUsd !== undefined ? (
          <AiSettings
            budget={adminSettings.aiBudget}
            mainModel={form.aiMainModel}
            monthlyLimitUsd={form.aiMonthlyLimitUsd}
            onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
          />
        ) : null}

        <section className="space-y-3">
          <SectionTitle>{copy.assistantSettingsTitle}</SectionTitle>
          <p className="text-xs text-faint">{copy.assistantSettingsBody}</p>
          <Field label={copy.assistantToneLabel} hint={copy.assistantToneDefault}>
            <Textarea
              value={form.assistantTone}
              maxLength={1200}
              placeholder={copy.assistantTonePlaceholder}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, assistantTone: event.target.value }))
              }
            />
          </Field>
          <Field label={copy.assistantContextLabel}>
            <Textarea
              value={form.assistantContext}
              placeholder={copy.assistantContextPlaceholder}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, assistantContext: event.target.value }))
              }
            />
          </Field>
        </section>

        <section className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <SectionTitle>{copy.householdFactsTitle}</SectionTitle>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setFacts((prev) => [...prev, { key: '', title: '', body: '' }])}
            >
              <Plus className="size-3.5" aria-hidden />
              {copy.householdFactAddAction}
            </Button>
          </div>
          <p className="text-xs text-faint">{copy.householdFactsBody}</p>

          {facts.length === 0 ? (
            <p className="text-sm text-muted-foreground">{copy.householdFactsEmpty}</p>
          ) : (
            <div className="space-y-3">
              {facts.map((fact, index) => (
                <div key={index} className="space-y-3 rounded-xl bg-elevated p-3">
                  <div className="flex items-center justify-between gap-3">
                    <p className="truncate text-sm font-semibold text-foreground">
                      {fact.title || copy.householdFactAddAction}
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setFacts((prev) => prev.filter((_, currentIndex) => currentIndex !== index))
                      }
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                      {copy.householdFactRemoveAction}
                    </Button>
                  </div>
                  <div className="grid grid-cols-2 items-end gap-3">
                    <Field label={copy.householdFactKeyLabel} hint={copy.householdFactKeyHint}>
                      <Input
                        value={fact.key}
                        onChange={(event) => updateFact(index, { key: event.target.value })}
                      />
                    </Field>
                    <Field label={copy.householdFactTitleLabel}>
                      <Input
                        value={fact.title}
                        onChange={(event) => updateFact(index, { title: event.target.value })}
                      />
                    </Field>
                  </div>
                  <Field label={copy.householdFactBodyLabel}>
                    <Textarea
                      value={fact.body}
                      maxLength={2000}
                      onChange={(event) => updateFact(index, { body: event.target.value })}
                    />
                  </Field>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </Sheet>
  )
}

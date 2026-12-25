/** Per-workspace scheduling editor using native DSH form controls. */
import { useCallback, useState, type ChangeEvent, type SyntheticEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ZeSchedulerPolicy, ZeSchedulerSettings, ZeSchedulerSettingsRequest } from '@deepseek-ai/dsh-ctf/client'
import type { ContestPlatformPageProps } from './ContestPlatformPage.tsx'
import css from './ContestPlatformPage.module.css'

const fields = [
  { key: 'concurrency', min: 1, max: 32, scale: 1 },
  { key: 'phaseMs', min: 1, max: Number.MAX_SAFE_INTEGER, scale: 60000 },
  { key: 'initialSteps', min: 1, max: Number.MAX_SAFE_INTEGER, scale: 1 },
  { key: 'minSteps', min: 1, max: Number.MAX_SAFE_INTEGER, scale: 1 },
  { key: 'maxSteps', min: 1, max: Number.MAX_SAFE_INTEGER, scale: 1 },
  { key: 'noProgressMs', min: 1, max: Number.MAX_SAFE_INTEGER, scale: 60000 },
  { key: 'circuitMs', min: 1, max: 30, scale: 60000 },
  { key: 'reviewCooldownMs', min: 1, max: Number.MAX_SAFE_INTEGER, scale: 1000 },
  { key: 'reviewTimeoutMs', min: 1, max: 300, scale: 1000 },
  { key: 'reviewMaxCalls', min: 1, max: 20, scale: 1 },
  { key: 'reviewRetries', min: 0, max: 3, scale: 1 },
  { key: 'maxQuestionCalls', min: 0, max: Number.MAX_SAFE_INTEGER, scale: 1 },
  { key: 'maxContestCalls', min: 0, max: Number.MAX_SAFE_INTEGER, scale: 1 },
  { key: 'coordinatorCalls', min: 0, max: Number.MAX_SAFE_INTEGER, scale: 1 },
  { key: 'maxQuestionMs', min: 0, max: Number.MAX_SAFE_INTEGER, scale: 60000 },
  { key: 'maxChildren', min: 0, max: 32, scale: 1 },
  { key: 'maxChildSpawns', min: 0, max: 1000, scale: 1 },
] as const satisfies readonly { key: keyof ZeSchedulerPolicy; min: number; max: number; scale: number }[]

/**
 * Render the per-workspace time, step, review, and emergency-limit editor.
 */
export function SchedulerSettings({ settings, saved, busy, save, t }: {
  readonly settings: ZeSchedulerSettings
  readonly saved: boolean
  readonly busy: boolean
  readonly save: (request: ZeSchedulerSettingsRequest) => Promise<void>
  readonly t: ContestPlatformPageProps['t']
}) {
  const [draft, setDraft] = useState(() => Object.fromEntries(fields.map(f => [f.key, String(settings.policy[f.key] / f.scale)])))
  const [invalid, setInvalid] = useState(false)
  const change = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const { name, value } = event.target
    setDraft(current => ({ ...current, [name]: value }))
  }, [])
  const dirty = fields.some(f => Number(draft[f.key]) * f.scale !== settings.policy[f.key])
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault()
    const policy = { ...settings.policy }
    for (const f of fields) {
      const value = Number(draft[f.key])
      if (draft[f.key]?.trim() === '' || !Number.isSafeInteger(value) || value < f.min || value > f.max || !Number.isSafeInteger(value * f.scale)) {
        setInvalid(true); return
      }
      policy[f.key] = value * f.scale
    }
    if (policy.minSteps > policy.initialSteps || policy.initialSteps > policy.maxSteps) { setInvalid(true); return }
    setInvalid(false)
    void save({ workspace: settings.workspace, policy })
  }
  return (
    <form onSubmit={submit} noValidate>
      <p className={css.connectionHint}>{settings.platformConcurrencyLimit === undefined
        ? t('concurrencyEffective', { requested: settings.policy.concurrency,
          effective: settings.effectiveConcurrency ?? settings.policy.concurrency })
        : t('concurrencyLimited', { requested: settings.policy.concurrency,
          limit: settings.platformConcurrencyLimit, effective: settings.effectiveConcurrency ?? settings.policy.concurrency })}</p>
      {fields.map(f => (
        <label className={css.field} key={f.key}>
          <span>{t(`policy_${f.key}`)}</span>
          <Input name={f.key} type="number" min={f.min} max={f.max} step={1} value={draft[f.key] ?? ''}
            aria-label={t(`policy_${f.key}`)} disabled={busy} aria-invalid={invalid}
            onChange={change} />
        </label>
      ))}
      {invalid ? <p className={css.rowError} role="alert">{t('settingsInvalid')}</p> : null}
      <div className={css.formActions}>
        {saved && !dirty && !busy ? <span role="status">{t('settingsSaved')}</span> : null}
        <Button type="submit" size="sm" disabled={busy || !dirty}>{t('saveSettings')}</Button>
      </div>
    </form>
  )
}

/** Native DSH contest platform discovery, launch, and live dashboard. */
import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type ReactNode, type SyntheticEvent } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconPlayOutlineRegular,
  IconRefreshOutlineRegular, Input, Menu, StateDot, type MenuEntry, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ZeContestPlatformOption, ZeContestPlatformPreview, ZeContestPlatformQuestion,
  ZeContestSummary, ZePlatformConnection, ZePlatformConnectionField,
} from '@deepseek-ai/dsh-ctf/client'
import type { ContestPlatformInjected } from './contest-source.ts'
import type { createContestFormStore } from './form-store.ts'
import type { ContestCatalogInjected } from './contest-catalog.ts'
import { NS } from './locales.ts'
import css from './ContestPlatformPage.module.css'

/**
 * Native runtime, locale, store, and Host operations for the contest page.
 */
export type ContestPlatformPageProps =
  PropsRuntime<'main'>
  & PropsLocale<typeof NS>
  & InjectFace<ContestPlatformInjected>
  & InjectFace<ContestCatalogInjected>
  & PropsStore<ReturnType<typeof createContestFormStore>>

function PlatformPicker({ options, value, disabled, onChange, t }: {
  readonly options: readonly ZeContestPlatformOption[]
  readonly value: string
  readonly disabled: boolean
  readonly onChange: (id: string) => void
  readonly t: ContestPlatformPageProps['t']
}) {
  const [open, setOpen] = useState(false)
  const selected = options.find(option => option.id === value)
  const items = useMemo<readonly MenuEntry[]>(() => options.map(option => ({
    id: option.id,
    label: option.name,
  })), [options])
  const toggle = useCallback((): void => { setOpen(current => !current) }, [])
  const close = useCallback((): void => { setOpen(false) }, [])
  const select = useCallback((id: string): void => {
    onChange(id)
    setOpen(false)
  }, [onChange])
  return (
    <Menu open={open} items={items} selectedId={value} onSelect={select} onClose={close}
      portal minWidthFromAnchor anchor={(
        <button type="button" className={css.platformTrigger} disabled={disabled} onClick={toggle}
          aria-haspopup="menu" aria-expanded={open} aria-label={t('platform')}>
          <span>{selected?.name ?? t('platformPlaceholder')}</span>
          <IconChevronDownOutlineRegular size={14} aria-hidden="true" />
        </button>
      )} />
  )
}

function ConnectionField({ field, value, disabled, invalid, onChange }: {
  readonly field: ZePlatformConnectionField
  readonly value: string
  readonly disabled: boolean
  readonly invalid: boolean
  readonly onChange: (key: string, value: string) => void
}) {
  const update = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    onChange(field.key, event.target.value)
  }, [field.key, onChange])
  return (
    <label className={css.field}>
      <span>{field.label}</span>
      <Input value={value} onChange={update} disabled={disabled} spellCheck={false}
        type={field.secret ? 'password' : 'text'} autoComplete={field.secret ? 'new-password' : 'url'}
        aria-label={field.label} aria-invalid={invalid}
        placeholder={field.placeholder} />
    </label>
  )
}

function previewStatus(question: ZeContestPlatformQuestion): StateDotState {
  if (question.completed) return 'done'
  if (question.containerStatus === 'pending' || question.containerStatus === 'starting') return 'ongoing'
  return 'idle'
}

function PreviewQuestion({ question, t }: {
  readonly question: ZeContestPlatformQuestion
  readonly t: ContestPlatformPageProps['t']
}) {
  return (
    <li className={css.previewQuestion}>
      <div className={css.previewQuestionHeading}>
        <div><StateDot state={previewStatus(question)} /><h4>{question.title}</h4></div>
        <strong>{t('points', { count: question.points })}</strong>
      </div>
      <p className={css.previewDescription}>{question.description}</p>
      <div className={css.previewMetadata}>
        <span>{question.id}</span>
        <span>{t('flagProgress', { solved: question.correctFlagCount, total: question.flagCount })}</span>
        {question.difficulty === undefined ? null : <span>{question.difficulty}</span>}
        {question.containerStatus === undefined ? null : <span>{question.containerStatus}</span>}
      </div>
      <p className={css.path}>{question.workspace}</p>
    </li>
  )
}

function PlatformPreview({ preview, t }: {
  readonly preview: ZeContestPlatformPreview
  readonly t: ContestPlatformPageProps['t']
}) {
  return (
    <section className={css.preview} aria-labelledby="ze-contest-preview">
      <div className={css.previewHeader}>
        <div>
          <span className={css.eyebrow}>{preview.platformName}</span>
          <h3 id="ze-contest-preview">{preview.title}</h3>
        </div>
        <div className={css.previewTotals}>
          <strong>{preview.questions.length}</strong><span>{t('challengeCount')}</span>
          <strong>{preview.totalPoints}</strong><span>{t('totalPoints')}</span>
        </div>
      </div>
      <div className={css.attemptMetadata}>
        {preview.participant === undefined ? null : <span>{t('participant', { value: preview.participant })}</span>}
        {preview.attemptId === undefined ? null : <span>{t('attempt', { value: preview.attemptId })}</span>}
        {preview.expiresAt === undefined ? null : <span>{t('expiresAt', { value: preview.expiresAt })}</span>}
        {preview.environmentLimit === undefined ? null : <span>{t('environmentLimit', { count: preview.environmentLimit })}</span>}
      </div>
      <ul className={css.previewQuestions}>
        {preview.questions.map(question => <PreviewQuestion key={question.id} question={question} t={t} />)}
      </ul>
    </section>
  )
}

type Validation = 'workspace' | 'platform' | 'connection' | 'sync' | 'load'

function ContestListRow({ contest, openContest, t }: {
  readonly contest: ZeContestSummary
  readonly openContest: ContestCatalogInjected['openContest']
  readonly t: ContestPlatformPageProps['t']
}) {
  const open = useCallback((): void => { openContest(contest) }, [contest, openContest])
  return <li className={css.question}>
    <div className={css.questionMain}>
      <span className={css.eyebrow}>{contest.platformName}</span>
      <h3 className={css.contestTitle}>{contest.title}</h3>
      <p className={css.path}>{contest.workspace}</p>
      <p className={css.meta}>{t('contestProgress', { completed: contest.completedCount, total: contest.questionCount })}</p>
    </div>
    <Button size="sm" variant="ghost" onClick={open}>{t('openContest')}</Button>
  </li>
}

/** Render the dedicated contest platform main page. */
export function ContestPlatformPage({
  useContest, useContests, loadContests, openContest, loadPlatforms, discoverContest, startContest, loadContest,
  useStore, actions, t,
}: ContestPlatformPageProps) {
  const snapshot = useContest(value => value)
  const form = useStore(value => value)
  const catalog = useContests(value => value)
  const [validation, setValidation] = useState<Validation | null>(null)
  const [syncedConnection, setSyncedConnection] = useState<ZePlatformConnection | undefined>()
  const busy = snapshot.status === 'loading'
  const selectedPlatform = snapshot.platforms.find(option => option.id === form.platformId)
  const connectionFields = selectedPlatform?.configured === false ? selectedPlatform.connectionFields ?? [] : []
  const connection = useMemo<ZePlatformConnection | undefined>(() => {
    if (connectionFields.length === 0) return undefined
    const values: Record<string, string> = {}
    for (const field of connectionFields) {
      const value = form.connection[field.key]?.trim()
      if (value !== undefined && value !== '') values[field.key] = value
    }
    return values
  }, [connectionFields, form.connection])
  const connectionReady = connectionFields.length > 0
    && connectionFields.every(field => !field.required || connection?.[field.key] !== undefined)
  const previewMatches = snapshot.preview?.platformId === form.platformId
    && snapshot.preview.coordinatorWorkspace === form.workspace.trim()
    && syncedConnection === connection
  useEffect(() => {
    if (form.platformId === '' && snapshot.platforms[0] !== undefined) actions.platformSet(snapshot.platforms[0].id)
  }, [actions, form.platformId, snapshot.platforms])
  const onWorkspace = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    actions.workspaceSet(event.target.value)
    setValidation(null)
  }, [actions])
  const onPlatform = useCallback((id: string): void => {
    actions.platformSet(id)
    setValidation(null)
  }, [actions])
  const onConnection = useCallback((key: string, value: string): void => {
    actions.connectionSet(key, value)
    setValidation(null)
  }, [actions])
  const sync = useCallback((): void => {
    if (form.workspace.trim() === '') { setValidation('workspace'); return }
    if (form.platformId === '') { setValidation('platform'); return }
    if (selectedPlatform?.configured !== true && !connectionReady) { setValidation('connection'); return }
    setValidation(null)
    setSyncedConnection(connection)
    void discoverContest({
      workspace: form.workspace.trim(),
      platformId: form.platformId,
      ...connection === undefined ? {} : { connection },
    })
  }, [connection, connectionReady, discoverContest, form.platformId, form.workspace, selectedPlatform?.configured])
  const submit = useCallback((event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (form.workspace.trim() === '') { setValidation('workspace'); return }
    if (form.platformId === '') { setValidation('platform'); return }
    if (selectedPlatform?.configured !== true && !connectionReady) { setValidation('connection'); return }
    if (!previewMatches) { setValidation('sync'); return }
    setValidation(null)
    void startContest({
      workspace: form.workspace.trim(),
      source: {
        kind: 'platform',
        platformId: form.platformId,
        ...connection === undefined ? {} : { connection },
      },
    })
  }, [connection, connectionReady, form.platformId, form.workspace, previewMatches, selectedPlatform?.configured, startContest])
  const load = useCallback((): void => {
    if (form.workspace.trim() === '') { setValidation('load'); return }
    setValidation(null)
    void loadContest({ workspace: form.workspace.trim() })
  }, [form.workspace, loadContest])
  const retryPlatforms = useCallback((): void => { void loadPlatforms() }, [loadPlatforms])
  const refreshContests = useCallback((): void => { void loadContests() }, [loadContests])
  let failure: string | null = null
  if (validation === 'workspace' || validation === 'load') failure = t('workspaceRequired')
  else if (validation === 'platform') failure = t('platformRequired')
  else if (validation === 'connection') failure = t('connectionRequired')
  else if (validation === 'sync') failure = t('syncRequired')
  else if (snapshot.status === 'error') {
    if (snapshot.failure === 'platforms') failure = t('platformsFailed')
    else if (snapshot.failure === 'discover') failure = t('syncFailed')
    else failure = t(snapshot.failure === 'review' ? 'reviewFailed' : snapshot.failure === 'start' ? 'startFailed'
      : snapshot.failure === 'settings' || snapshot.failure === 'save-settings' ? 'settingsFailed' : 'loadFailed')
  } else if (snapshot.status === 'empty') failure = t('notFound')
  const missingEnvironment = selectedPlatform?.missingEnvironment.join(', ')
  const platformReady = selectedPlatform?.configured === true || connectionReady
  let startLabel = t('start')
  if (snapshot.action === 'start') startLabel = t('starting')
  let syncLabel = t('sync')
  if (snapshot.action === 'discover') syncLabel = t('syncing')
  const feedbackDot: StateDotState = snapshot.status === 'empty' ? 'warning' : 'error'
  let feedback: ReactNode = null
  if (snapshot.failure === 'platforms' && failure !== null) {
    feedback = <div className={css.feedbackWithAction} role="alert">
      <span><StateDot state="error" />{failure}</span>
      <Button type="button" size="sm" variant="ghost" onClick={retryPlatforms}>{t('retry')}</Button>
    </div>
  } else if (failure !== null) {
    feedback = <p className={css.feedback} role="alert"><StateDot state={feedbackDot} />{failure}</p>
  }
  return (
    <main className={css.page} aria-label={t('title')} data-testid="contest-platform-page">
      <div className={css.content}>
        <header className={css.header}>
          <h1>{t('title')}</h1>
          <p>{t('intro')}</p>
        </header>
        <section className={css.setup} aria-labelledby="ze-contest-setup">
          <h2 id="ze-contest-setup">{t('setupTitle')}</h2>
          <form onSubmit={submit}>
            <label className={css.fieldWide}>
              <span>{t('workspace')}</span>
              <Input value={form.workspace} onChange={onWorkspace} disabled={busy} spellCheck={false} autoComplete="off"
                aria-label={t('workspace')} aria-invalid={validation !== null && form.workspace.trim() === ''}
                placeholder={t('workspacePlaceholder')} />
              <small>{t('workspaceHint')}</small>
            </label>
            <div className={css.fieldWide}>
              <span>{t('platform')}</span>
              <PlatformPicker options={snapshot.platforms} value={form.platformId} disabled={busy}
                onChange={onPlatform} t={t} />
              {selectedPlatform === undefined ? <small>{t('platformHint')}</small> : null}
              {selectedPlatform?.configured === false
                ? <small className={css.configurationWarning}>{missingEnvironment === ''
                  ? t('platformRemoteConnection') : t('platformMissingEnvironment', { value: missingEnvironment ?? '' })}</small>
                : null}
              {selectedPlatform?.configured === true ? <small>{t('platformEnvironmentReady')}</small> : null}
            </div>
            {connectionFields.length === 0 ? null : (
              <div className={css.connectionFields}>
                {connectionFields.map(field => (
                  <ConnectionField key={field.key} field={field} value={form.connection[field.key] ?? ''}
                    disabled={busy} invalid={validation === 'connection' && field.required
                      && connection?.[field.key] === undefined} onChange={onConnection} />
                ))}
                <small className={css.connectionHint}>{t('platformManualConnection')}</small>
              </div>
            )}
            {snapshot.preview === undefined || !previewMatches ? null : <PlatformPreview preview={snapshot.preview} t={t} />}
            <div className={css.formActions}>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={load}>{t('load')}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy || !platformReady}
                icon={<IconRefreshOutlineRegular size={14} />} onClick={sync}>{syncLabel}</Button>
              <Button type="submit" size="sm" variant="primary" disabled={busy || !platformReady || !previewMatches}
                icon={snapshot.action === 'start' ? <StateDot state="ongoing" /> : <IconPlayOutlineRegular size={14} />}>
                {startLabel}
              </Button>
            </div>
          </form>
          {feedback}
          {snapshot.status !== 'error' || snapshot.failureDetail === undefined || validation !== null ? null
            : <p className={css.rowError}>{t('errorDetail', { message: snapshot.failureDetail })}</p>}
        </section>
        <section className={css.setup} aria-label={t('myContests')}>
          <div className={css.sectionHeading}>
            <h2>{t('myContests')}</h2>
            <Button size="sm" variant="ghost" disabled={catalog.loading} onClick={refreshContests}>{t('refresh')}</Button>
          </div>
          {catalog.error === undefined ? null : <p className={css.rowError} role="alert">{t('catalogFailed')}</p>}
          {catalog.loading && catalog.contests.length === 0 ? <StateDot state="ongoing" /> : null}
          {!catalog.loading && catalog.contests.length === 0 ? <p className={css.meta}>{t('noContests')}</p> : null}
          <ul className={css.questions}>
            {catalog.contests.map(contest => <ContestListRow key={contest.workspace} contest={contest} openContest={openContest} t={t} />)}
          </ul>
        </section>
      </div>
    </main>
  )
}

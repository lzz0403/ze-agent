/** Native DSH contest platform discovery, launch, and live dashboard. */
import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type ReactNode, type SyntheticEvent } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconFolderOpenOutlineRegular, IconPlayOutlineRegular,
  IconRefreshOutlineRegular, Input, Menu, StateDot, type MenuEntry, type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ZeContestDashboard, ZeContestPlatformOption, ZeContestPlatformPreview, ZeContestPlatformQuestion,
  ZeContestQuestionStatus, ZeContestState, ZePlatformConnection, ZePlatformConnectionField,
} from '@deepseek-ai/dsh-ctf/client'
import type { ContestPlatformInjected } from './contest-source.ts'
import type { createContestFormStore } from './form-store.ts'
import { SchedulerSettings } from './SchedulerSettings.tsx'
import { NS, type ContestLocaleKey } from './locales.ts'
import css from './ContestPlatformPage.module.css'

/**
 * Native runtime, locale, store, and Host operations for the contest page.
 */
export type ContestPlatformPageProps =
  PropsRuntime<'main'>
  & PropsLocale<typeof NS>
  & InjectFace<ContestPlatformInjected>
  & PropsStore<ReturnType<typeof createContestFormStore>>

const CONTEST_STATUS: Record<ZeContestState['status'], { readonly key: ContestLocaleKey; readonly dot: StateDotState }> = {
  paused: { key: 'statusPaused', dot: 'warning' },
  completed: { key: 'statusCompleted', dot: 'done' },
  ready: { key: 'statusReady', dot: 'idle' },
  launching: { key: 'statusLaunching', dot: 'ongoing' },
  running: { key: 'statusRunning', dot: 'done' },
  partial: { key: 'statusPartial', dot: 'warning' },
  failed: { key: 'statusFailed', dot: 'error' },
}

const QUESTION_STATUS: Record<ZeContestQuestionStatus['status'], { readonly key: ContestLocaleKey; readonly dot: StateDotState }> = {
  reviewing: { key: 'statusReviewing', dot: 'ongoing' },
  review_failed: { key: 'statusReviewFailed', dot: 'warning' },
  pending: { key: 'statusPending', dot: 'idle' },
  paused: { key: 'statusPaused', dot: 'warning' },
  running: { key: 'statusRunning', dot: 'ongoing' },
  completed: { key: 'statusCompleted', dot: 'done' },
  failed: { key: 'statusFailed', dot: 'error' },
}

function Status({ status, t }: {
  readonly status: { readonly key: ContestLocaleKey; readonly dot: StateDotState }
  readonly t: ContestPlatformPageProps['t']
}) {
  return <span className={css.status}><StateDot state={status.dot} />{t(status.key)}</span>
}

function QuestionRow({ question, openSession, review, busy, t }: {
  readonly question: ZeContestQuestionStatus
  readonly openSession: ContestPlatformInjected['openSession']
  readonly review: (questionId: string, action: 'retry' | 'pause') => void
  readonly busy: boolean
  readonly t: ContestPlatformPageProps['t']
}) {
  const openExpert = useCallback((): void => {
    if (question.sessionId !== undefined) openSession(question.sessionId)
  }, [openSession, question.sessionId])
  const retryReview = useCallback((): void => { review(question.questionId, 'retry') }, [question.questionId, review])
  const pauseReview = useCallback((): void => { review(question.questionId, 'pause') }, [question.questionId, review])
  return (
    <li className={css.question}>
      <div className={css.questionMain}>
        <div className={css.questionHeading}>
          <h3>{question.title}</h3>
          <Status status={QUESTION_STATUS[question.status]} t={t} />
        </div>
        <p className={css.path}>{question.workspace}</p>
        <p className={css.meta}>{question.questionId} · {t('flags', { count: question.submittedFlags })}</p>
        {question.budget === undefined ? null : <p className={css.meta}>{t('budget', {
          used: question.budget.calls, steps: question.budget.steps, limit: question.budget.nextStepReview,
          remaining: question.budget.remainingPhaseSeconds,
          seconds: question.budget.elapsedSeconds, progress: question.budget.progress,
          generation: question.budget.generation,
        })}</p>}
        {question.budget === undefined ? null : <p className={css.summary}>{t('decision', { reason: question.budget.reason })}</p>}
        {question.budget === undefined || question.budget.reviewStatus === 'none' ? null : <p className={css.meta}>{t('reviewState', {
          state: t(`reviewStage_${question.budget.reviewStatus}`), reason: question.budget.reviewReason ?? '',
        })}</p>}
        {question.budget?.reviewError === undefined ? null : <p className={css.rowError}>{t('errorDetail', { message: question.budget.reviewError })}</p>}
        {question.summary === undefined ? null : <p className={css.summary}>{t('summary', { message: question.summary })}</p>}
        {question.error === undefined ? null : <p className={css.rowError}>{t('errorDetail', { message: question.error })}</p>}
      </div>
      <div className={css.coordinatorActions}>
        {question.status === 'review_failed' || question.status === 'paused'
          ? <Button size="sm" variant="ghost" disabled={busy} onClick={retryReview}>{t('retryReview')}</Button> : null}
        {question.status === 'review_failed'
          ? <Button size="sm" variant="ghost" disabled={busy} onClick={pauseReview}>{t('pauseReview')}</Button> : null}
        {question.sessionId === undefined
          ? <span className={css.noSession}>{t('noSession')}</span>
          : <Button size="sm" variant="ghost" icon={<IconFolderOpenOutlineRegular size={14} />}
            onClick={openExpert}>{t('openExpert')}</Button>}
      </div>
    </li>
  )
}

function Dashboard({ dashboard, busy, loadContest, openSession, reviewQuestion, t }: {
  readonly dashboard: ZeContestDashboard
  readonly busy: boolean
  readonly loadContest: ContestPlatformInjected['loadContest']
  readonly openSession: ContestPlatformInjected['openSession']
  readonly reviewQuestion: ContestPlatformInjected['reviewQuestion']
  readonly t: ContestPlatformPageProps['t']
}) {
  const refresh = useCallback((): void => {
    void loadContest({ workspace: dashboard.workspace })
  }, [dashboard.workspace, loadContest])
  const openCoordinator = useCallback((): void => {
    openSession(dashboard.coordinatorSessionId)
  }, [dashboard.coordinatorSessionId, openSession])
  const review = useCallback((questionId: string, action: 'retry' | 'pause'): void => {
    void reviewQuestion({ workspace: dashboard.workspace, questionId, action })
  }, [dashboard.workspace, reviewQuestion])
  return (
    <section className={css.dashboard} aria-labelledby="ze-contest-overview">
      <div className={css.sectionHeading}>
        <div>
          <h2 id="ze-contest-overview">{t('overview')}</h2>
          <p>{dashboard.title}</p>
        </div>
        <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} disabled={busy}
          onClick={refresh}>{t('refresh')}</Button>
      </div>
      <div className={css.coordinator}>
        <div>
          <span className={css.eyebrow}>{t('coordinator')}</span>
          <strong>{dashboard.contestId}</strong>
          <span className={css.meta}>{dashboard.platformId}</span>
          <span className={css.path}>{dashboard.workspace}</span>
        </div>
        <div className={css.coordinatorActions}>
          <Status status={CONTEST_STATUS[dashboard.status]} t={t} />
          <Button size="sm" variant="ghost" icon={<IconFolderOpenOutlineRegular size={14} />}
            onClick={openCoordinator}>{t('openCoordinator')}</Button>
        </div>
      </div>
      <div className={css.questionsHeading}>
        <h2>{t('questions')}</h2>
        <span>{dashboard.questions.length}</span>
      </div>
      <ul className={css.questions}>
        {dashboard.questions.map(question => (
          <QuestionRow key={question.questionId} question={question} openSession={openSession} review={review} busy={busy} t={t} />
        ))}
      </ul>
    </section>
  )
}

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

/** Render the dedicated contest platform main page. */
export function ContestPlatformPage({
  useContest, loadPlatforms, discoverContest, startContest, loadContest, loadScheduler, saveScheduler,
  reviewQuestion, openSession, useStore, actions, t,
}: ContestPlatformPageProps) {
  const snapshot = useContest(value => value)
  const form = useStore(value => value)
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
  const dashboardMatches = snapshot.dashboard?.platformId === form.platformId
    && snapshot.dashboard.workspace === form.workspace.trim()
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
  const loadSettings = useCallback((): void => {
    void loadScheduler({ workspace: form.workspace.trim() })
  }, [loadScheduler, form.workspace])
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
        <section className={css.setup} aria-label={t('schedulerTitle')}>
          <h2>{t('schedulerTitle')}</h2>
          <p className={css.connectionHint}>{t('schedulerHint')}</p>
          <Button size="sm" variant="ghost" disabled={busy || form.workspace.trim() === ''}
            onClick={loadSettings}>{t('loadSettings')}</Button>
          {snapshot.settings?.workspace !== form.workspace.trim() ? null : (
            <SchedulerSettings key={`${snapshot.settings.workspace}:${JSON.stringify(snapshot.settings.policy)}`}
              settings={snapshot.settings} saved={snapshot.settingsSaved === true} busy={busy} save={saveScheduler} t={t} />
          )}
          {snapshot.failure === 'settings' || snapshot.failure === 'save-settings'
            ? <p className={css.rowError} role="alert">{t('settingsFailed')}</p> : null}
        </section>
        {snapshot.dashboard === undefined || !dashboardMatches ? null : (
          <Dashboard dashboard={snapshot.dashboard} busy={busy} loadContest={loadContest} openSession={openSession}
            reviewQuestion={reviewQuestion} t={t} />
        )}
      </div>
    </main>
  )
}

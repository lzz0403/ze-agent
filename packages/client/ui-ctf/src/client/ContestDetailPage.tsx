/** One fixed coordinator workspace per native competition dashboard page. */
import { useCallback } from 'react'
import { Button, IconFolderOpenOutlineRegular, IconRefreshOutlineRegular, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ZeContestDashboard, ZeContestQuestionStatus, ZeContestState } from '@deepseek-ai/dsh-ctf/client'
import type { ContestPlatformInjected } from './contest-source.ts'
import { SchedulerSettings } from './SchedulerSettings.tsx'
import { NS, type ContestLocaleKey } from './locales.ts'
import css from './ContestPlatformPage.module.css'

/** A detail page owns its fixed coordinator identity and receives native Host actions. */
export type ContestDetailPageProps = PropsRuntime<'main'> & PropsLocale<typeof NS>
  & InjectFace<ContestPlatformInjected> & {
    readonly workspace: string
    readonly platformName: string
    readonly openPlatforms: () => void
  }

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
  stopping: { key: 'statusStopping', dot: 'ongoing' },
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
  readonly t: ContestDetailPageProps['t']
}) {
  return <span className={css.status}><StateDot state={status.dot} />{t(status.key)}</span>
}

function QuestionRow({ question, openSession, review, busy, active, t }: {
  readonly question: ZeContestQuestionStatus
  readonly openSession: ContestPlatformInjected['openSession']
  readonly review: (questionId: string, action: 'retry' | 'pause') => void
  readonly busy: boolean
  readonly active: boolean
  readonly t: ContestDetailPageProps['t']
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
          <Status status={!active && question.status === 'running'
            ? { key: 'statusAwaitingResume', dot: 'warning' } : QUESTION_STATUS[question.status]} t={t} />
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
        {question.environment === undefined ? null : <div className={css.environment}>
          <p className={css.meta}>{t('environmentStatus', { value: question.environment.status })}</p>
          {question.environment.targets.map(target => <code key={target} className={css.target}>{target}</code>)}
          {question.environment.error === undefined ? null : <p className={css.rowError} role="alert">{question.environment.error}</p>}
        </div>}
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
  readonly t: ContestDetailPageProps['t']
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
          <Status status={dashboard.schedulerActive === false && dashboard.status === 'running'
            ? { key: 'statusAwaitingResume', dot: 'warning' } : CONTEST_STATUS[dashboard.status]} t={t} />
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
          <QuestionRow key={question.questionId} question={question} openSession={openSession} review={review}
            active={dashboard.schedulerActive !== false} busy={busy} t={t} />
        ))}
      </ul>
    </section>
  )
}

/** Render live scheduling and environment state separately from competition setup. */
export function ContestDetailPage({ useContest, loadContest, loadScheduler, saveScheduler, reviewQuestion,
  openSession, workspace, platformName, openPlatforms, t }: ContestDetailPageProps) {
  const snapshot = useContest(value => value)
  const dashboard = snapshot.dashboard?.workspace === workspace ? snapshot.dashboard : undefined
  const busy = snapshot.action !== null
  const refresh = useCallback((): void => { void loadContest({ workspace }) }, [loadContest, workspace])
  const loadSettings = useCallback((): void => { void loadScheduler({ workspace }) }, [loadScheduler, workspace])
  return <main className={css.page} aria-label={dashboard?.title ?? platformName} data-testid="contest-detail-page">
    <div className={css.content}>
      <header className={css.header}>
        <Button size="sm" variant="ghost" onClick={openPlatforms}>{t('backToPlatforms')}</Button>
        <p>{platformName}</p>
        <h1>{dashboard?.title ?? t('overview')}</h1>
        <p className={css.path}>{workspace}</p>
      </header>
      {dashboard?.schedulerActive === false ? <p className={css.feedback} role="status">
        <StateDot state="warning" />{t('resumeRequired')}
      </p> : null}
      {snapshot.status === 'error' ? <div className={css.feedbackWithAction} role="alert">
        <span>{t('loadFailed')}{snapshot.failureDetail === undefined ? null : ` ${snapshot.failureDetail}`}</span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={refresh}>{t('retry')}</Button>
      </div> : null}
      {dashboard === undefined ? <section className={css.setup}>
        {snapshot.status === 'loading' || snapshot.status === 'idle' ? <StateDot state="ongoing" /> : <p>{t('notFound')}</p>}
      </section> : <Dashboard dashboard={dashboard} busy={busy} loadContest={loadContest} openSession={openSession}
        reviewQuestion={reviewQuestion} t={t} />}
      <section className={css.setup} aria-label={t('schedulerTitle')}>
        <h2>{t('schedulerTitle')}</h2>
        <p className={css.connectionHint}>{t('schedulerHint')}</p>
        <Button size="sm" variant="ghost" disabled={busy} onClick={loadSettings}>{t('loadSettings')}</Button>
        {snapshot.settings?.workspace !== workspace ? null : <SchedulerSettings
          key={`${workspace}:${JSON.stringify(snapshot.settings.policy)}`} settings={snapshot.settings}
          saved={snapshot.settingsSaved === true} busy={busy} save={saveScheduler} t={t} />}
        {snapshot.failure === 'settings' || snapshot.failure === 'save-settings'
          ? <p className={css.rowError} role="alert">{t('settingsFailed')}</p> : null}
      </section>
    </div>
  </main>
}

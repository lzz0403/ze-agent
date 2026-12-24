/** Host-owned shared accounting and coordinator review leases. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { ZeCtfError } from './error.ts'
import { schedulerPolicySchema, type SchedulerPolicy } from './policy.ts'
import { progressReportSchema, reviewAbortError, reviewDecisionSchema, schedulerStateSchema,
  type ProgressReport, type ReviewDecision, type ReviewReason, type ScheduledQuestion, type SchedulerState } from './review-state.ts'
import { migrateSchedulerJournal } from './scheduler-migration.ts'
import type { ZeContestState, ZeQuestionDefinition } from './types.ts'

export { schedulerPolicySchema, type SchedulerPolicy } from './policy.ts'
export type { ProgressReport, ScheduledQuestion, ReviewDecision } from './review-state.ts'

/** Owned effects execute outside serialized journal writes. */
export interface SchedulerRuntime {
  create(this: void, question: ScheduledQuestion): Promise<string>
  run(this: void, question: ScheduledQuestion): Promise<void>
  resume(this: void, question: ScheduledQuestion, decision: ReviewDecision): Promise<void>
  review(this: void, question: ScheduledQuestion, queued: number, signal: AbortSignal): Promise<ReviewDecision>
  stop(this: void, question: ScheduledQuestion): Promise<void>
  checkpoint(this: void, question: ScheduledQuestion): Promise<void>
  completed(this: void, question: ScheduledQuestion): Promise<boolean>
  idle(this: void, question: ScheduledQuestion): boolean
  log(this: void, event: string, question: ScheduledQuestion | undefined, calls: number): void
}

/**
 * Initial priority hint.
 * @param question - platform metadata.
 * @returns larger values run first.
 */
export function questionPriority(question: ZeQuestionDefinition): number {
  const label = question.metadata?.difficulty ?? question.metadata?.level
  const difficulty = typeof label === 'string' ? label.toLowerCase() : typeof label === 'number' ? String(label) : ''
  if (/easy|beginner|简单|入门|^1$/u.test(difficulty)) return 3
  if (/hard|expert|困难|高级|^3$/u.test(difficulty)) return 1
  return 2
}

/**
 * New row.
 * @param definition - canonical question.
 * @param policy - deployment defaults.
 * @returns unstarted accounting.
 */
export function initialScheduledQuestion(definition: ZeQuestionDefinition, policy: SchedulerPolicy): ScheduledQuestion {
  return {
    id: definition.id, workspace: definition.workspace as string, priority: questionPriority(definition),
    status: definition.metadata?.completed === true ? 'completed' : 'queued',
    calls: 0, steps: 0, allowance: policy.initialSteps, extensions: 0, elapsedMs: 0, startedAt: null,
    phaseUntil: 0, phaseRemainingMs: policy.phaseMs, phaseStartSteps: 0, phaseActiveMs: 0,
    nextStepReview: policy.initialSteps, nextDeepReviewMs: policy.circuitMs,
    lastReviewAt: null, reviewSequence: 0, review: null, lastDecision: null,
    generation: 0, reassignments: 0, childSpawns: 0, root: null, sessions: {}, positions: {},
    progress: 0, lastProgressAt: 0, reports: [], fingerprints: [], reason: 'awaiting assessment', nextStatus: null,
  }
}
function occupied(q: ScheduledQuestion): boolean { return ['running', 'reviewing', 'review_failed', 'stopping'].includes(q.status) }
function capped(used: number, limit: number): boolean { return limit > 0 && used >= limit }

/** One queue and one review at a time; waiting experts retain their Session and target. */
export class ContestScheduler {
  private serial: Promise<unknown> = Promise.resolve()
  private pumping: Promise<void> | undefined
  private reviewing: {
    readonly id: string
    readonly abort: AbortController
    readonly task: Promise<void>
  } | undefined
  private closing: Promise<void> | undefined
  private failure: Error | undefined
  private closed = false
  private revision = 0
  private readonly listeners = new Set<() => void>()
  private constructor(public policy: SchedulerPolicy, private state: SchedulerState,
    private readonly persist: (state: SchedulerState) => Promise<void>, private readonly runtime: SchedulerRuntime,
    private readonly now: () => number) {}

  /**
   * Open or migrate without refilling accounting or reviving paused work.
   * @param workspace - coordinator root.
   * @param contest - canonical manifest and coordinator.
   * @param policy - validated limits.
   * @param runtime - owned Session and platform effects.
   * @param now - durable wall clock.
   * @returns scheduler whose interrupted work awaits review.
   */
  static async open(workspace: string, contest: ZeContestState, policy: SchedulerPolicy,
    runtime: SchedulerRuntime, now: () => number = Date.now): Promise<ContestScheduler> {
    const path = join(workspace, '.ze-scheduler.json')
    let state: SchedulerState
    try { state = migrateSchedulerJournal(JSON.parse(await readFile(path, 'utf8')), policy, now()) } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw new ZeCtfError('Cannot read contest review journal; refusing to reset accounting', 'ZE_CTF_STATE_CORRUPT', { cause: error })
      }
      state = { version: 2, contestId: contest.manifest.contest.id, coordinator: contest.coordinatorSessionId,
        calls: 0, coordinatorCalls: 0, questions: contest.manifest.questions.map(d => initialScheduledQuestion(d, policy)) }
      for (const q of state.questions) {
        const launch = contest.launches.find(item => item.questionId === q.id)
        if (launch?.expertSessionId === undefined || q.status === 'completed') continue
        q.root = launch.expertSessionId; q.generation = 1; q.sessions[q.root] = 1; q.status = 'running'
      }
    }
    if (state.contestId !== contest.manifest.contest.id || state.coordinator !== contest.coordinatorSessionId
      || state.questions.length !== contest.manifest.questions.length
      || state.questions.some(q => !contest.manifest.questions.some(d => d.id === q.id && d.workspace === q.workspace))) {
      throw new ZeCtfError('Contest does not match its review journal', 'ZE_CTF_STATE_CORRUPT')
    }
    const persist = async (value: SchedulerState): Promise<void> => {
      try { await writeFileAtomic(path, `${JSON.stringify(schedulerStateSchema.parse(value), null, 2)}\n`, { mode: 0o600 }) } catch (error) {
        throw new ZeCtfError('Cannot save contest review journal; admission stopped', 'ZE_CTF_STATE_IO', { cause: error })
      }
    }
    const scheduler = new ContestScheduler(policy, state, persist, runtime, now)
    await scheduler.change((draft) => {
      for (const q of draft.questions) if (q.status === 'running' || q.status === 'reviewing') scheduler.requestReview(q, ['restart'])
    }, () => persist(state))
    return scheduler
  }
  /**
   * Detached journal.
   * @returns counters, leases and outcomes.
   */
  snapshot(): Readonly<SchedulerState> { return structuredClone(this.state) }
  /**
   * Resolve lineage.
   * @param sessionId - candidate.
   * @returns whether this queue owns it.
   */
  owns(sessionId: string): boolean {
    return sessionId === this.state.coordinator || this.state.questions.some(q => q.sessions[sessionId] !== undefined)
  }
  /**
   * Generation fence.
   * @param sessionId - candidate.
   * @returns whether work may resume after review.
   */
  allowed(sessionId: string): boolean {
    return !this.closed && this.failure === undefined && (sessionId === this.state.coordinator
      || this.state.questions.some(q => q.sessions[sessionId] === q.generation && occupied(q) && q.status !== 'stopping'))
  }
  /**
   * Reserve a native step; wait for inspection without cancelling the active turn.
   * @param sessionId - parent or child.
   * @param position - native turn/step identity, shared by request retries.
   * @param signal - activity cancellation.
   * @returns false after a stop decision or generation fence.
   */
  async beforeStep(sessionId: string, position: { readonly turn: number; readonly step: number }, signal: AbortSignal): Promise<boolean> {
    if (sessionId === this.state.coordinator) return this.allowed(sessionId) && position.step <= this.policy.reviewMaxCalls
    for (;;) {
      signal.throwIfAborted()
      if (this.isClosed()) return false
      const revision = this.revision
      let result: 'allow' | 'wait' | 'stop'
      try { result = await this.change<'allow' | 'wait' | 'stop'>((state) => {
        const q = state.questions.find(item => item.sessions[sessionId] === item.generation)
        if (q === undefined || !occupied(q) || q.status === 'stopping') return 'stop'
        const key = `${position.turn}:${position.step}`
        if (q.status === 'running') {
          if (this.hardLimit(state, q)) return 'stop'
          if (q.positions[sessionId] === key) return 'allow'
          const reasons = this.thresholds(q)
          if (reasons.length > 0) this.requestReview(q, reasons)
        }
        if (q.status !== 'running') return 'wait'
        if (q.positions[sessionId] !== key) { q.steps++; q.positions[sessionId] = key }
        return 'allow'
      }) } catch (error) { if (this.isClosed()) return false; throw error }
      if (result === 'allow') return true
      void this.tick().catch(() => { /* The heartbeat reports queue failures. */ })
      if (result === 'stop') return false
      await this.waitForChange(revision, signal)
    }
  }
  /**
   * Count dispatches independently.
   * @param sessionId - caller.
   * @param reviewId - active coordinator lease.
   */
  async admit(sessionId: string, reviewId?: string): Promise<void> {
    const accepted = await this.change((state) => {
      if (sessionId === state.coordinator) {
        const q = state.questions.find(item => item.status === 'reviewing' && item.review?.id === reviewId && reviewId !== undefined)
        if (q !== undefined && q.review !== null) {
          if (q.review.calls >= this.policy.reviewMaxCalls) return false
          q.review.calls++
        } else if (capped(state.coordinatorCalls, this.policy.coordinatorCalls)) return false
        state.coordinatorCalls++
      } else {
        const q = state.questions.find(item => item.sessions[sessionId] === item.generation)
        if (q === undefined || !['running', 'reviewing'].includes(q.status) || this.hardLimit(state, q)) return false
        q.calls++
      }
      state.calls++; return true
    })
    if (!accepted) throw new ZeCtfError('Review or emergency request allowance exhausted', 'ZE_CTF_BUDGET_EXHAUSTED')
  }
  /**
   * Shared child admission.
   * @param parent - owner.
   * @param child - descendant.
   * @param liveSessions - live identities.
   */
  async bindChild(parent: string, child: string, liveSessions: readonly string[] = []): Promise<void> {
    await this.change((state) => {
      const q = state.questions.find(item => item.sessions[parent] === item.generation)
      if (q === undefined || q.status !== 'running') throw new ZeCtfError('Question is not accepting children during review', 'ZE_CTF_BUDGET_EXHAUSTED')
      if (q.sessions[child] !== undefined) return
      const live = liveSessions.filter(id => id !== q.root && id !== child && q.sessions[id] === q.generation).length
      if (live >= this.policy.maxChildren || q.childSpawns >= this.policy.maxChildSpawns) {
        throw new ZeCtfError('Question shared child allocation exhausted', 'ZE_CTF_BUDGET_EXHAUSTED')
      }
      q.childSpawns++; q.sessions[child] = q.generation
    })
  }
  /**
   * Retain evidence during work or inspection.
   * @param sessionId - current lineage.
   * @param report - verified milestone.
   */
  async report(sessionId: string, report: Omit<ProgressReport, 'at'>): Promise<void> {
    await this.change((state) => {
      const q = state.questions.find(item => item.sessions[sessionId] === item.generation && ['running', 'reviewing'].includes(item.status))
      if (q === undefined) throw new ZeCtfError('Question is not accepting progress', 'ZE_CTF_BUDGET_EXHAUSTED')
      q.reports = [...q.reports, progressReportSchema.parse({ ...report, at: this.now() })].slice(-20)
      if (!q.fingerprints.includes(report.fingerprint) && q.fingerprints.length < 200) {
        q.fingerprints.push(report.fingerprint); q.progress++; q.lastProgressAt = this.now()
      }
    })
  }
  /**
   * Record a verified solve.
   * @param sessionId - current expert.
   */
  async complete(sessionId: string): Promise<void> {
    const id = await this.change((state) => {
      const q = state.questions.find(item => item.sessions[sessionId] === item.generation)
      if (q !== undefined) { this.halt(q, 'platform completion recorded', 'completed'); return q.id }
      return undefined
    })
    if (id !== undefined && this.reviewing?.id === id) this.reviewing.abort.abort(new Error('Question completed'))
  }
  /**
   * Operator recovery.
   * @param questionId - journal identity.
   * @param action - retry review or pause and release.
   */
  async operatorReview(questionId: string, action: 'retry' | 'pause'): Promise<void> {
    await this.change((state) => {
      const q = this.question(state, questionId)
      if (!['review_failed', 'paused'].includes(q.status)) throw new ZeCtfError('Question is not awaiting operator recovery', 'ZE_CTF_INVALID_INPUT')
      if (action === 'pause') this.halt(q, 'operator paused question', 'paused')
      else { this.requestReview(q, ['operator']); if (q.review !== null) q.review.notBefore = this.now() }
    })
    await this.tick()
  }
  /**
   * Apply settings without refilling counters.
   * @param policy - validated limits.
   * @param save - atomic settings write.
   */
  async configure(policy: SchedulerPolicy, save: () => Promise<void>): Promise<void> {
    const parsed = schedulerPolicySchema.parse(policy)
    const previous = this.policy
    await this.change((state) => {
      for (const q of state.questions.filter(occupied).slice(parsed.concurrency)) if (q.status === 'running') this.requestReview(q, ['operator'])
      for (const q of state.questions) {
        q.allowance = Math.max(parsed.minSteps, Math.min(parsed.maxSteps, q.allowance))
        if (occupied(q)) {
          const active = q.phaseActiveMs + (q.startedAt === null ? 0 : Math.max(0, this.now() - q.startedAt))
          q.phaseRemainingMs = Math.max(0, parsed.phaseMs - active)
          if (q.startedAt !== null) q.phaseUntil = this.now() + q.phaseRemainingMs
          q.nextDeepReviewMs = Math.max(1, q.nextDeepReviewMs - previous.circuitMs + parsed.circuitMs)
        }
      }
    }, async () => { await save(); this.policy = parsed })
    await this.tick()
  }
  /**
   * Coalesce lifecycle and heartbeat work.
   * @returns current queue maintenance.
   */
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.pumping !== undefined) return this.pumping
    const task = this.pump(); this.pumping = task
    void task.finally(() => { this.pumping = undefined }).catch(() => { /* The caller and heartbeat report failures. */ })
    return task
  }
  private async pump(): Promise<void> {
    if (this.failure !== undefined) throw this.failure
    for (const q of this.snapshot().questions.filter(occupied)) {
      const done = await this.runtime.completed(q)
      await this.change((state) => {
        const current = this.question(state, q.id)
        if (done) this.halt(current, 'platform completion recorded', 'completed')
        else if (current.status === 'running' && !this.hardLimit(state, current)) {
          const reasons = this.thresholds(current)
          if (this.runtime.idle(current)) reasons.push('idle')
          if (reasons.length > 0) this.requestReview(current, reasons)
        }
      })
    }
    const failures: unknown[] = []
    for (const q of this.snapshot().questions.filter(item => item.status === 'stopping')) {
      if (this.reviewing?.id === q.id) this.reviewing.abort.abort(new Error('Question stopped'))
      try {
        await this.runtime.checkpoint(q); await this.runtime.stop(q); await this.runtime.checkpoint(q)
        await this.change((state) => {
          const current = this.question(state, q.id)
          current.status = current.nextStatus ?? 'paused'; current.nextStatus = null; current.startedAt = null
        })
        this.runtime.log('stopped', q, this.state.calls)
      } catch (error) { failures.push(error) }
    }
    await this.dispatchReview()
    while (!this.closed) {
      const selected = await this.change((state) => {
        if (state.questions.filter(occupied).length >= this.policy.concurrency) return undefined
        const q = state.questions.filter(item => item.status === 'queued')
          .sort((a, b) => Number(a.generation > 0) - Number(b.generation > 0) || b.priority - a.priority || b.progress - a.progress)[0]
        if (q === undefined) return undefined
        if (this.hardLimit(state, q)) { q.status = 'paused'; q.nextStatus = null; return 'skip' as const }
        q.generation++; q.status = 'running'; q.startedAt = this.now(); q.phaseUntil = this.now() + this.policy.phaseMs
        q.phaseRemainingMs = this.policy.phaseMs; q.phaseStartSteps = q.steps; q.phaseActiveMs = 0
        q.nextStepReview = q.steps + q.allowance; q.lastProgressAt = this.now(); q.review = null; q.reason = 'scheduled'
        return structuredClone(q)
      })
      if (selected === undefined) break
      if (selected === 'skip') continue
      try {
        const root = await this.runtime.create(selected)
        await this.change((state) => { const q = this.question(state, selected.id); q.root = root; q.sessions[root] = q.generation })
        await this.runtime.run(this.question(this.snapshot(), selected.id))
        this.runtime.log('started', selected, this.state.calls)
      } catch (error) {
        await this.change((state) =>{  this.halt(this.question(state, selected.id), 'launch failed', 'failed') }); failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Question handoff failed; affected slots remain occupied')
  }
  private thresholds(q: ScheduledQuestion): ReviewReason[] {
    const reasons: ReviewReason[] = []
    const active = q.startedAt === null ? 0 : Math.max(0, this.now() - q.startedAt)
    if (this.now() >= q.phaseUntil) reasons.push('time')
    if (q.steps >= q.nextStepReview) reasons.push('steps')
    if (this.now() - q.lastProgressAt >= this.policy.noProgressMs) reasons.push('no-progress')
    if (q.elapsedMs + active >= q.nextDeepReviewMs) reasons.push('deep-review')
    return reasons
  }
  private requestReview(q: ScheduledQuestion, reasons: ReviewReason[]): void {
    const active = q.startedAt === null ? 0 : Math.max(0, this.now() - q.startedAt)
    q.elapsedMs += active; q.phaseActiveMs += active; q.startedAt = null
    q.phaseRemainingMs = Math.max(0, q.phaseUntil - this.now())
    q.status = 'reviewing'; q.reviewSequence++
    q.review = { id: `${q.id}:${q.generation}:${q.reviewSequence}`, reasons: [...new Set(reasons)], requestedAt: this.now(),
      notBefore: q.lastReviewAt === null ? this.now() : Math.max(this.now(), q.lastReviewAt + this.policy.reviewCooldownMs),
      deadline: null, calls: 0, attempts: 0 }
    q.reason = `awaiting coordinator review: ${reasons.join(', ')}`
  }
  private async dispatchReview(): Promise<void> {
    if (this.reviewing !== undefined || this.closed) return
    const selected = await this.change((state) => {
      const q = state.questions.filter(item => item.status === 'reviewing' && item.review !== null && item.review.notBefore <= this.now())
        .sort((a, b) => (a.review?.requestedAt ?? 0) - (b.review?.requestedAt ?? 0))[0]
      if (q?.review === undefined || q.review === null) return undefined
      q.review.attempts++; q.review.calls = 0; q.review.deadline = this.now() + this.policy.reviewTimeoutMs
      return structuredClone(q)
    })
    if (selected?.review === undefined || selected.review === null) return
    const abort = new AbortController()
    const task = this.performReview(selected, abort)
    this.reviewing = { id: selected.id, abort, task }
    void task.finally(() => {
      this.reviewing = undefined
      void this.tick().catch(() => { /* The heartbeat reports queue failures. */ })
    }).catch(() => { /* performReview records the failure in its journal. */ })
  }
  private async performReview(q: ScheduledQuestion, abort: AbortController): Promise<void> {
    const lease = q.review
    if (lease === null) return
    const timer = setTimeout(() =>{  abort.abort(new ZeCtfError('Coordinator review timed out', 'ZE_CTF_REVIEW_FAILED')) }, this.policy.reviewTimeoutMs)
    timer.unref()
    let abortListener: (() => void) | undefined
    try {
      const decision = reviewDecisionSchema.parse(await Promise.race([
        this.runtime.review(q, this.state.questions.filter(item => item.status === 'queued').length, abort.signal),
        new Promise<never>((_resolve, reject) => {
          abortListener = () =>{  reject(reviewAbortError(abort.signal)) }
          if (abort.signal.aborted) abortListener()
          else abort.signal.addEventListener('abort', abortListener, { once: true })
        }),
      ]))
      if (decision.stepAllowance !== undefined
        && (decision.stepAllowance < this.policy.minSteps || decision.stepAllowance > this.policy.maxSteps)) {
        throw new ZeCtfError('Review step allowance is outside configured limits', 'ZE_CTF_INVALID_INPUT')
      }
      clearTimeout(timer)
      const resumed = await this.change((state) => {
        const current = this.question(state, q.id)
        if (current.status !== 'reviewing' || current.review?.id !== lease.id) return undefined
        current.review.decision = decision; current.lastDecision = decision
        current.review.deadline = null; current.lastReviewAt = this.now(); current.reason = decision.reason
        if (decision.action !== 'continue') {
          if (decision.action === 'reassign') current.reassignments++
          this.halt(current, decision.reason, decision.action === 'pause' ? 'paused' : 'queued'); return undefined
        }
        const remaining = lease.reasons.includes('time') || current.phaseRemainingMs === 0 ? this.policy.phaseMs : current.phaseRemainingMs
        const pace = Math.ceil((current.steps - q.phaseStartSteps) * this.policy.phaseMs / Math.max(60_000, q.phaseActiveMs))
        current.allowance = decision.stepAllowance ?? Math.max(this.policy.minSteps,
          Math.min(this.policy.maxSteps, Math.ceil((q.allowance + pace) / 2)))
        if (remaining === this.policy.phaseMs) { current.extensions++; current.phaseStartSteps = current.steps; current.phaseActiveMs = 0 }
        current.nextStepReview = current.steps + current.allowance
        current.phaseUntil = this.now() + remaining; current.phaseRemainingMs = remaining
        if (lease.reasons.includes('deep-review')) current.nextDeepReviewMs = current.elapsedMs + this.policy.circuitMs
        current.lastProgressAt = this.now()
        if (current.root === null) { current.status = 'queued'; return undefined }
        return structuredClone(current)
      })
      if (resumed !== undefined) {
        await this.runtime.resume(resumed, decision)
        await this.change((state) => {
          const current = this.question(state, q.id)
          if (current.status !== 'reviewing' || current.review?.id !== lease.id) return
          current.startedAt = this.now(); current.phaseUntil = this.now() + current.phaseRemainingMs; current.status = 'running'
        })
      }
      this.runtime.log(`review-${decision.action}`, this.question(this.snapshot(), q.id), this.state.calls)
    } catch (error) {
      if (this.closed) return
      await this.change((state) => {
        const current = this.question(state, q.id)
        if (current.status !== 'reviewing' || current.review?.id !== lease.id) return
        current.review.error = (error instanceof Error ? error.message : 'Coordinator review failed').slice(0, 2_000)
        current.review.deadline = null
        current.status = current.review.attempts <= this.policy.reviewRetries ? 'reviewing' : 'review_failed'
        current.review.notBefore = this.now() + this.policy.reviewCooldownMs
        current.reason = 'review failed; expert and target retained'
      })
      const failed = this.question(this.snapshot(), q.id)
      if (failed.status === 'review_failed' || failed.status === 'reviewing') this.runtime.log('review-failed', failed, this.state.calls)
    } finally {
      clearTimeout(timer)
      if (abortListener !== undefined) abort.signal.removeEventListener('abort', abortListener)
      abort.abort(new Error('Review scope ended'))
    }
  }
  private hardLimit(state: SchedulerState, q: ScheduledQuestion): boolean {
    const active = q.startedAt === null ? 0 : Math.max(0, this.now() - q.startedAt)
    if (!capped(state.calls, this.policy.maxContestCalls) && !capped(q.calls, this.policy.maxQuestionCalls)
      && !capped(q.elapsedMs + active, this.policy.maxQuestionMs)) return false
    this.halt(q, 'configured emergency hard limit reached', 'paused'); return true
  }
  private halt(q: ScheduledQuestion, reason: string, nextStatus: NonNullable<ScheduledQuestion['nextStatus']>): void {
    if (q.startedAt !== null) q.elapsedMs += Math.max(0, this.now() - q.startedAt)
    q.startedAt = null; q.status = 'stopping'; q.reason = reason; q.nextStatus = nextStatus
  }
  private question(state: Readonly<SchedulerState>, id: string): ScheduledQuestion {
    const q = state.questions.find(item => item.id === id)
    if (q === undefined) throw new ZeCtfError(`Missing scheduled question ${id}`, 'ZE_CTF_STATE_CORRUPT')
    return q
  }
  private changed(): void { this.revision++; for (const notify of [...this.listeners]) notify() }
  private isClosed(): boolean { return this.closed }
  private waitForChange(revision: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const dispose = (): void => { this.listeners.delete(notify); signal.removeEventListener('abort', cancel) }
      const notify = (): void => { dispose(); resolve() }
      const cancel = (): void => { dispose(); reject(reviewAbortError(signal)) }
      if (this.revision !== revision || this.closed || this.failure !== undefined) { resolve(); return }
      this.listeners.add(notify); signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
    })
  }
  private change<T>(operation: (state: SchedulerState) => T, before?: () => Promise<void>): Promise<T> {
    const result = this.serial.then(async () => {
      if (this.failure !== undefined) throw this.failure
      if (this.closed) throw new ZeCtfError('Contest scheduler closed', 'ZE_CTF_BUDGET_EXHAUSTED')
      await before?.()
      const draft = structuredClone(this.state)
      const value = operation(draft)
      if (!isDeepStrictEqual(this.state, draft)) {
        try { await this.persist(draft) } catch (error) {
          this.failure = error instanceof Error ? error : new ZeCtfError('Review journal save failed', 'ZE_CTF_STATE_IO', { cause: error })
          this.changed(); throw this.failure
        }
        this.state = draft; this.changed()
      }
      return value
    })
    this.serial = result.catch(() => { /* The operation caller owns its rejection. */ })
    return result
  }
  /** Abort reviews, release waiting gates, and settle all owned lineages. */
  close(): Promise<void> {
    this.closing ??= this.shutdown()
    return this.closing
  }
  private async shutdown(): Promise<void> {
    this.closed = true; this.changed(); this.reviewing?.abort.abort(new Error('Contest scheduler shutting down'))
    await this.serial
    await Promise.allSettled([this.pumping, this.reviewing?.task].filter((task): task is Promise<void> => task !== undefined))
    const outcomes = await Promise.allSettled(this.state.questions.filter(occupied).map(q => this.runtime.stop(structuredClone(q))))
    const failures: unknown[] = []
    for (const result of outcomes) if (result.status === 'rejected') {
      const reason: unknown = result.reason
      failures.push(reason)
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Contest shutdown did not settle every question')
  }
}

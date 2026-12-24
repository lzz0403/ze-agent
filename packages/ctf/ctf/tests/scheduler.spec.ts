import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContestScheduler, schedulerPolicySchema, type SchedulerPolicy, type SchedulerRuntime, type ReviewDecision } from '../src/scheduler.ts'
import type { ScheduledQuestion } from '../src/review-state.ts'
import type { ZeContestState } from '../src/types.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const continued: ReviewDecision = { action: 'continue', reason: 'Evidence supports the next verification', nextStep: 'Verify the remaining condition', evidence: ['evidence.txt'] }

async function fixture(overrides: Partial<SchedulerPolicy> = {}, count = 1, solved: readonly string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'ze-review-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  let now = 1_000
  const completed = new Set<string>()
  const idle = new Set<string>()
  const reviews: Array<{
    question: ScheduledQuestion
    signal: AbortSignal
    resolve: (d: ReviewDecision) => void
    reject: (e: Error) => void
  }> = []
  const events: string[] = []
  const runtime: SchedulerRuntime = {
    create: vi.fn<SchedulerRuntime['create']>(q => Promise.resolve(`${q.id}-g${q.generation}`)), run: vi.fn<SchedulerRuntime['run']>(() => Promise.resolve()),
    resume: vi.fn<SchedulerRuntime['resume']>((q) => { idle.delete(q.id); return Promise.resolve() }),
    review: vi.fn<SchedulerRuntime['review']>((q, _queued, signal) => new Promise<ReviewDecision>((resolve, reject) => { reviews.push({ question: q, signal, resolve, reject }) })),
    stop: vi.fn<SchedulerRuntime['stop']>((q) => { events.push(`stop:${q.id}`); return Promise.resolve() }),
    checkpoint: vi.fn<SchedulerRuntime['checkpoint']>((q) => { events.push(`save:${q.id}`); return Promise.resolve() }),
    completed: q => Promise.resolve(completed.has(q.id)), idle: q => idle.has(q.id), log: vi.fn(),
  }
  const contest: ZeContestState = {
    version: 1, kind: 'ze-contest', coordinatorSessionId: 'coordinator', manifestPath: join(root, 'manifest.json'),
    manifest: { contest: { id: 'contest', title: 'Contest' }, questions: Array.from({ length: count }, (_, i) => ({ id: `q${i}`, title: `Question ${i}`,
      description: 'Fixture', workspace: join(root, `q${i}`),
      metadata: { difficulty: i === 1 ? 'easy' : 'hard', completed: solved.includes(`q${i}`) } })) },
    status: 'ready', launches: [], createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }
  const policy = schedulerPolicySchema.parse({
    minSteps: 1, initialSteps: 3, maxSteps: 20, reviewCooldownMs: 1_000, reviewRetries: 0, ...overrides,
  })
  const open = async () => {
    const scheduler = await ContestScheduler.open(root, contest, policy, runtime, () => now)
    cleanups.push(() => scheduler.close())
    return scheduler
  }
  const scheduler = await open()
  const q = (id = 'q0') => scheduler.snapshot().questions.find(item => item.id === id)!
  const step = (n: number, sessionId = q().root!) => scheduler.beforeStep(sessionId, { turn: 1, step: n }, new AbortController().signal)
  const finish = async (decision = continued, index = reviews.length - 1) => {
    reviews[index]!.resolve(decision)
    await vi.waitFor(() =>{  expect(q(reviews[index]!.question.id).lastDecision).toEqual(decision) })
    await scheduler.tick()
  }
  return { root, scheduler, open, runtime, reviews, completed, idle, events, q, step, finish, advance: (ms: number) => { now += ms } }
}

describe('coordinator-reviewed question budgets', () => {
  it('defaults to five-minute phases and soft steps with separate disabled emergency caps', () => {
    expect(schedulerPolicySchema.parse({})).toMatchObject({ phaseMs: 300_000, initialSteps: 60, minSteps: 40, maxSteps: 120,
      reviewCooldownMs: 60_000, reviewTimeoutMs: 60_000, maxQuestionCalls: 0, maxContestCalls: 0, coordinatorCalls: 0 })
    expect(() => schedulerPolicySchema.parse({ minSteps: 61, initialSteps: 60 })).toThrow()
    expect(() => schedulerPolicySchema.parse({ circuitMs: 1_800_001 })).toThrow()
    expect(() => schedulerPolicySchema.parse({ concurrency: 1.5 })).toThrow()
  })

  it('keeps a fast expert alive past twelve requests and deduplicates native positions', async () => {
    const f = await fixture({ initialSteps: 60, maxSteps: 120 })
    await f.scheduler.tick()
    for (let i = 1; i <= 20; i++) { expect(await f.step(i)).toBe(true); await f.scheduler.admit(f.q().root!) }
    await f.step(20)
    await f.scheduler.admit(f.q().root!)
    expect(f.q()).toMatchObject({ status: 'running', steps: 20, calls: 21 })
    expect(f.runtime.stop).not.toHaveBeenCalled()
  })

  it('requests time review without closing, cancelling or replacing the expert', async () => {
    const f = await fixture()
    await f.scheduler.tick()
    const root = f.q().root
    f.advance(300_000)
    await f.scheduler.tick()
    expect(f.q()).toMatchObject({ status: 'reviewing', root, elapsedMs: 300_000 })
    expect(f.reviews[0]?.question.review?.reasons).toContain('time')
    expect(f.runtime.stop).not.toHaveBeenCalled()
    expect(f.runtime.create).toHaveBeenCalledOnce()
    await f.finish()
    await vi.waitFor(() =>{  expect(f.q().status).toBe('running') })
    expect(f.q().root).toBe(root)
    expect(f.q().phaseRemainingMs).toBe(300_000)
    expect(f.runtime.stop).not.toHaveBeenCalled()
  })

  it('freezes new steps across the parent and children until an early step review is approved', async () => {
    const f = await fixture()
    await f.scheduler.tick()
    const root = f.q().root!
    await f.scheduler.bindChild(root, 'child')
    await f.step(1); await f.step(1, 'child'); await f.step(2)
    f.advance(60_000)
    const waiting = f.step(2, 'child')
    let entered = false
    void waiting.then((value) => { entered = value })
    await vi.waitFor(() =>{  expect(f.reviews).toHaveLength(1) })
    expect(entered).toBe(false)
    expect(f.q()).toMatchObject({ steps: 3, status: 'reviewing', phaseRemainingMs: 240_000 })
    f.advance(20_000)
    await f.finish({ ...continued, stepAllowance: 10 })
    expect(await waiting).toBe(true)
    expect(f.q()).toMatchObject({ steps: 4, elapsedMs: 60_000, phaseRemainingMs: 240_000, allowance: 10, extensions: 0 })
    expect(f.runtime.stop).not.toHaveBeenCalled()
  })

  it('reviews a long low-step phase when time expires', async () => {
    const f = await fixture()
    await f.scheduler.tick(); await f.step(1)
    f.advance(300_000); await f.scheduler.tick()
    expect(f.q().review?.reasons).toContain('time')
    expect(f.q().review?.reasons).not.toContain('steps')
  })

  it('treats expert idleness as a review request and resumes the same expert', async () => {
    const f = await fixture()
    await f.scheduler.tick(); f.idle.add('q0'); f.advance(10_000)
    await f.scheduler.tick()
    expect(f.q().review?.reasons).toEqual(['idle'])
    expect(f.runtime.stop).not.toHaveBeenCalled()
    await f.finish()
    expect(f.runtime.resume).toHaveBeenCalledOnce()
    expect(f.runtime.create).toHaveBeenCalledOnce()
  })

  it('merges threshold triggers into one review and serializes coordinator inspections', async () => {
    const f = await fixture({ concurrency: 2 }, 2)
    await f.scheduler.tick(); f.advance(300_000)
    await Promise.all([f.scheduler.tick(), f.scheduler.tick(), f.scheduler.tick()])
    expect(f.reviews).toHaveLength(1)
    expect(f.scheduler.snapshot().questions.every(q => q.status === 'reviewing')).toBe(true)
    expect(f.scheduler.snapshot().questions[0]?.review?.id).not.toBe(f.scheduler.snapshot().questions[1]?.review?.id)
    await f.finish()
    await vi.waitFor(() =>{  expect(f.reviews).toHaveLength(2) })
  })

  it('keeps targets and the queue slot on a failed review, and supports explicit retry', async () => {
    const f = await fixture({ concurrency: 1 }, 2)
    await f.scheduler.tick(); f.advance(300_000); await f.scheduler.tick()
    const id = f.reviews[0]!.question.id
    f.reviews[0]!.reject(new Error('review provider unavailable'))
    await vi.waitFor(() =>{  expect(f.q(id).status).toBe('review_failed') })
    expect(f.runtime.stop).not.toHaveBeenCalled()
    expect(f.runtime.create).toHaveBeenCalledOnce()
    const lease = f.q(id).review?.id
    await f.scheduler.operatorReview(id, 'retry')
    await vi.waitFor(() =>{  expect(f.reviews).toHaveLength(2) })
    expect(f.q(id).review?.id).not.toBe(lease)
  })

  it('releases the slot only after an explicit pause decision and settles cleanup before starting another', async () => {
    const f = await fixture({ concurrency: 1 }, 2)
    await f.scheduler.tick(); f.advance(300_000); await f.scheduler.tick()
    const first = f.reviews[0]!.question.id
    await f.finish({ ...continued, action: 'pause', reason: 'Long blocked investigation; prioritize another question' })
    await vi.waitFor(() =>{  expect(f.q(first).status).toBe('paused') })
    await f.scheduler.tick()
    expect(f.events).toEqual([`save:${first}`, `stop:${first}`, `save:${first}`])
    expect(f.runtime.create).toHaveBeenCalledTimes(2)
  })

  it('does not refill usage when the coordinator chooses a fresh expert', async () => {
    const f = await fixture()
    await f.scheduler.tick(); await f.step(1); await f.scheduler.admit(f.q().root!)
    const old = f.q().root!
    f.advance(300_000); await f.scheduler.tick()
    await f.finish({ ...continued, action: 'reassign' })
    await vi.waitFor(() =>{  expect(f.q().generation).toBe(2) })
    expect(f.q()).toMatchObject({ calls: 1, steps: 1, reassignments: 1, elapsedMs: 300_000 })
    expect(f.q().root).not.toBe(old)
    expect(await f.step(2, old)).toBe(false)
  })

  it('allows more than three evidence-backed phase extensions', async () => {
    const f = await fixture()
    await f.scheduler.tick()
    for (let i = 0; i < 5; i++) {
      f.advance(300_000); await f.scheduler.tick()
      await vi.waitFor(() =>{  expect(f.reviews).toHaveLength(i + 1) })
      await f.finish()
      await vi.waitFor(() =>{  expect(f.q().status).toBe('running') })
    }
    expect(f.q().extensions).toBe(5)
    expect(f.runtime.stop).not.toHaveBeenCalled()
  })

  it('turns thirty minutes into deep review and retains the expert if continuation is approved', async () => {
    const f = await fixture()
    await f.scheduler.tick(); f.advance(1_800_000); await f.scheduler.tick()
    expect(f.q().review?.reasons).toContain('deep-review')
    await f.finish()
    expect(f.runtime.create).toHaveBeenCalledOnce()
    expect(f.runtime.stop).not.toHaveBeenCalled()
  })

  it('allows review requests beyond the old coordinator total while bounding each inspection', async () => {
    const f = await fixture({ reviewMaxCalls: 2 })
    await f.scheduler.tick()
    for (let i = 0; i < 20; i++) await f.scheduler.admit('coordinator')
    f.advance(300_000); await f.scheduler.tick()
    const lease = f.q().review!.id
    await f.scheduler.admit('coordinator', lease); await f.scheduler.admit('coordinator', lease)
    await expect(f.scheduler.admit('coordinator', lease)).rejects.toMatchObject({ code: 'ZE_CTF_BUDGET_EXHAUSTED' })
    expect(await f.scheduler.beforeStep('coordinator', { turn: 2, step: 3 }, new AbortController().signal)).toBe(false)
  })

  it('honors a configured emergency cap independently of review thresholds', async () => {
    const f = await fixture({ maxQuestionCalls: 1 })
    await f.scheduler.tick(); await f.step(1); await f.scheduler.admit(f.q().root!)
    expect(await f.step(2)).toBe(false)
    await f.scheduler.tick()
    expect(f.q().reason).toBe('configured emergency hard limit reached')
    expect(f.q().status).toBe('paused')
  })

  it('retains cumulative counters through settings changes and requests review when concurrency is lowered', async () => {
    const f = await fixture({ concurrency: 2 }, 2)
    await f.scheduler.tick()
    const root = f.q().root!
    await f.step(1, root); await f.scheduler.admit(root)
    await f.scheduler.configure({ ...f.scheduler.policy, concurrency: 1 }, async () => {})
    expect(f.scheduler.snapshot().calls).toBe(1)
    expect(f.scheduler.snapshot().questions.filter(q => q.status === 'reviewing')).toHaveLength(1)
    expect(f.runtime.stop).not.toHaveBeenCalled()
  })

  it('applies a changed time window against already spent phase time without resetting usage', async () => {
    const f = await fixture()
    await f.scheduler.tick(); await f.step(1); f.advance(120_000)
    await f.scheduler.configure({ ...f.scheduler.policy, phaseMs: 60_000 }, async () => {})
    expect(f.q()).toMatchObject({ status: 'reviewing', steps: 1, elapsedMs: 120_000, phaseRemainingMs: 0 })
    expect(f.q().review?.reasons).toContain('time')
  })

  it('preserves accounting on restart and requires a new review lease before continuing', async () => {
    const f = await fixture()
    await f.scheduler.tick(); await f.step(1); await f.scheduler.admit(f.q().root!)
    f.advance(10_000)
    await f.scheduler.close()
    const reopened = await f.open()
    expect(reopened.snapshot().questions[0]).toMatchObject({ calls: 1, steps: 1, status: 'reviewing', elapsedMs: 10_000 })
    expect(reopened.snapshot().questions[0]?.review?.reasons).toEqual(['restart'])
  })

  it('does not allocate experts for already solved questions', async () => {
    const f = await fixture({}, 2, ['q1'])
    await f.scheduler.tick()
    expect(f.q('q1')).toMatchObject({ status: 'completed', root: null, calls: 0 })
    expect(f.runtime.create).toHaveBeenCalledOnce()
  })

  it('records bounded distinct evidence and ignores repeated fingerprints', async () => {
    const f = await fixture()
    await f.scheduler.tick()
    const report = { summary: 'New observation', nextStep: 'Verify', evidence: ['evidence.txt'], fingerprint: 'one' }
    await f.scheduler.report(f.q().root!, report); await f.scheduler.report(f.q().root!, report)
    expect(f.q().progress).toBe(1)
    expect(f.q().reports).toHaveLength(2)
  })

  it('aborts pending review and admission waiters on shutdown without leaving requests running', async () => {
    const f = await fixture()
    await f.scheduler.tick(); f.advance(300_000); await f.scheduler.tick()
    const waiting = f.step(1)
    await f.scheduler.close()
    expect(await waiting).toBe(false)
    expect(f.reviews[0]?.signal.aborted).toBe(true)
    expect(f.runtime.stop).toHaveBeenCalledOnce()
  })

  it('rejects corrupt or mismatched journals without resetting counters', async () => {
    const f = await fixture()
    await writeFile(join(f.root, '.ze-scheduler.json'), '{broken')
    await expect(f.open()).rejects.toMatchObject({ code: 'ZE_CTF_STATE_CORRUPT' })
    await writeFile(join(f.root, '.ze-scheduler.json'), JSON.stringify({ ...f.scheduler.snapshot(), contestId: 'other' }))
    await expect(f.open()).rejects.toMatchObject({ code: 'ZE_CTF_STATE_CORRUPT' })
  })

  it('writes versioned durable counters rather than using the model as the accounting owner', async () => {
    const f = await fixture()
    await f.scheduler.tick(); await f.step(1)
    const stored: unknown = JSON.parse(await readFile(join(f.root, '.ze-scheduler.json'), 'utf8'))
    expect(stored).toMatchObject({ version: 2, questions: [{ steps: 1, calls: 0, generation: 1 }] })
  })
})

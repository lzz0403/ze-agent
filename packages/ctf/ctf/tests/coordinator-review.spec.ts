import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CoordinatorReviewBroker, coordinatorReviewPrompt } from '../src/coordinator-review.ts'
import { initialScheduledQuestion } from '../src/scheduler.ts'
import { schedulerPolicySchema } from '../src/policy.ts'
import type { ReviewDecision } from '../src/review-state.ts'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const decision: ReviewDecision = { action: 'continue', reason: 'Verified progress', nextStep: 'Check the final result', evidence: ['evidence.txt'] }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ze-review-broker-'))
  roots.push(root)
  await writeFile(join(root, 'evidence.txt'), 'Verified local observation')
  const policy = schedulerPolicySchema.parse({})
  const question = initialScheduledQuestion({ id: 'q', title: 'Q', description: 'Fixture', workspace: root }, policy)
  question.review = { id: 'q:1:1', reasons: ['time'], requestedAt: 1, notBefore: 1, deadline: 60_001, calls: 0, attempts: 1 }
  question.reports.push({ summary: 'A specific new observation', nextStep: 'Verify the last condition', evidence: ['evidence.txt'], at: 1, fingerprint: 'hash' })
  const agent = { id: brandString<Agent['id']>('coordinator'), whenIdle: vi.fn(() => Promise.resolve()),
    followup: vi.fn(), cancel: vi.fn() }
  const controller = new AbortController()
  const broker = new CoordinatorReviewBroker()
  const promise = broker.review(agent, question, policy, 2, controller.signal)
  await vi.waitFor(() =>{  expect(agent.followup).toHaveBeenCalledOnce() })
  return { root, agent, question, policy, controller, broker, promise }
}

describe('coordinator review lease', () => {
  it('requires an explicit decision from the exact owning coordinator and lease', async () => {
    const f = await fixture()
    let settled = false
    void f.promise.then(() => { settled = true })
    expect(settled).toBe(false)
    expect(() =>{  f.broker.decide('child', 'q', 'q:1:1', decision) }).toThrow()
    expect(() =>{  f.broker.decide('coordinator', 'other', 'q:1:1', decision) }).toThrow()
    expect(() =>{  f.broker.decide('coordinator', 'q', 'q:1:0', decision) }).toThrow()
    f.broker.decide('coordinator', 'q', 'q:1:1', decision)
    await expect(f.promise).resolves.toEqual(decision)
    expect(() =>{  f.broker.decide('coordinator', 'q', 'q:1:1', decision) }).toThrow()
    expect(f.agent.cancel).not.toHaveBeenCalled()
  })

  it('reads only a bounded excerpt of reported files inside the current workspace', async () => {
    const f = await fixture()
    expect(await f.broker.inspect('coordinator', 'q', 'q:1:1', 'evidence.txt')).toContain('Verified local observation')
    await expect(f.broker.inspect('coordinator', 'q', 'q:1:1', '../secret.txt')).rejects.toMatchObject({ code: 'ZE_CTF_INVALID_INPUT' })
    await writeFile(join(f.root, 'evidence.txt'), 'x'.repeat(10_000))
    expect(await f.broker.inspect('coordinator', 'q', 'q:1:1', 'evidence.txt')).toContain('"truncated":true')
    f.broker.decide('coordinator', 'q', 'q:1:1', decision)
    await f.promise
  })

  it('cancels an abandoned coordinator interval and clears the lease on timeout', async () => {
    const f = await fixture()
    const rejected = expect(f.promise).rejects.toThrow('Review deadline')
    f.controller.abort(new Error('Review deadline'))
    await rejected
    expect(f.agent.cancel).toHaveBeenCalledOnce()
    expect(f.broker.activeReviewId('coordinator')).toBeUndefined()
    expect(() =>{  f.broker.decide('coordinator', 'q', 'q:1:1', decision) }).toThrow()
  })

  it('caps review input to recent milestones and never copies expert history', async () => {
    const f = await fixture()
    f.question.reports = Array.from({ length: 20 }, (_, i) => ({ summary: `milestone-${i}`, nextStep: 'next', evidence: ['evidence.txt'], at: i, fingerprint: String(i) }))
    const prompt = coordinatorReviewPrompt(f.question, f.policy, 7)
    expect(prompt).not.toContain('milestone-0"')
    expect(prompt).toContain('milestone-19')
    expect(prompt).toMatchSnapshot()
    f.broker.decide('coordinator', 'q', 'q:1:1', decision)
    await f.promise
  })
})

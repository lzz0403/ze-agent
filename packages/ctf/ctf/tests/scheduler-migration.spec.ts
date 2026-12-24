import { describe, expect, it } from 'vitest'
import { schedulerPolicySchema } from '../src/policy.ts'
import { initialScheduledQuestion } from '../src/scheduler.ts'
import { migrateSchedulerJournal, migrateSchedulerPolicy } from '../src/scheduler-migration.ts'

const policy = schedulerPolicySchema.parse({})
const previousPolicy = { concurrency: 2, initialCalls: 12, extensionCalls: 16, maxQuestionCalls: 60,
  maxContestCalls: 600, coordinatorCalls: 12, phaseMs: 300000, noProgressMs: 300000, circuitMs: 1800000,
  maxQuestionMs: 3600000, maxExtensions: 3, maxReassignments: 1, maxChildren: 2, maxChildSpawns: 3 }

describe('review-budget migration', () => {
  it('removes old automatic stop allowances while retaining deployment and child concurrency', () => {
    expect(migrateSchedulerPolicy(previousPolicy, policy)).toMatchObject({ concurrency: 2, initialSteps: 60, phaseMs: 300000,
      maxQuestionCalls: 0, maxContestCalls: 0, coordinatorCalls: 0, maxQuestionMs: 0, maxChildren: 2 })
    expect(() => migrateSchedulerPolicy({ ...previousPolicy, maxContestCalls: -1 }, policy)).toThrow()
  })

  it('retains legacy provider calls and generations without pretending they were native steps', () => {
    const row = initialScheduledQuestion({ id: 'q', title: 'Q', description: 'Fixture', workspace: 'fixture' }, policy)
    const added = new Set(['steps', 'positions', 'phaseRemainingMs', 'phaseStartSteps', 'phaseActiveMs', 'nextStepReview',
      'nextDeepReviewMs', 'lastReviewAt', 'reviewSequence', 'review', 'lastDecision'])
    const old = { ...Object.fromEntries(Object.entries(row).filter(([key]) => !added.has(key))),
      reviewedProgress: 0, status: 'running', calls: 17, allowance: 28, root: 'expert', generation: 2,
      sessions: { expert: 2 }, elapsedMs: 5000, startedAt: 1000 }
    const migrated = migrateSchedulerJournal({ version: 1, contestId: 'contest', coordinator: 'coordinator', calls: 20,
      coordinatorCalls: 3, questions: [old] }, policy, 31000)
    expect(migrated).toMatchObject({ version: 2, calls: 20, coordinatorCalls: 3,
      questions: [{ calls: 17, steps: 0, elapsedMs: 35000, generation: 2, root: 'expert', sessions: { expert: 2 } }] })
    expect(migrated.questions[0]?.allowance).toBe(60)
  })

  it('keeps version-two leases unchanged and refuses unrecognized or incomplete journals', () => {
    const state = { version: 2, contestId: 'contest', coordinator: 'main', calls: 0, coordinatorCalls: 0,
      questions: [initialScheduledQuestion({ id: 'q', title: 'Q', description: 'Fixture', workspace: 'fixture' }, policy)] }
    expect(migrateSchedulerJournal(state, policy, 12345)).toEqual(state)
    expect(() => migrateSchedulerJournal({ ...state, version: 99 }, policy, 12345)).toThrow()
    expect(() => migrateSchedulerJournal({ version: 1, questions: [] }, policy, 12345)).toThrow()
  })
})

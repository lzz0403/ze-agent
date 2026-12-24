/** Explicit conversion of pre-review accounting; malformed state never resets counters. */
import { z } from 'zod'
import { schedulerPolicySchema, type SchedulerPolicy } from './policy.ts'
import { progressReportSchema, schedulerStateSchema, type SchedulerState } from './review-state.ts'

const count = z.number().int().nonnegative()
const legacyQuestion = z.object({
  id: z.string(), workspace: z.string(), priority: z.number(),
  status: z.enum(['queued', 'running', 'stopping', 'paused', 'completed', 'failed']),
  calls: count, allowance: z.number().positive(), extensions: count,
  elapsedMs: z.number().nonnegative(), startedAt: z.number().nullable(), phaseUntil: z.number(),
  generation: count, reassignments: count, childSpawns: count, root: z.string().nullable(),
  sessions: z.record(z.string(), z.number()), progress: count, reviewedProgress: count, lastProgressAt: z.number(),
  reports: z.array(progressReportSchema).max(20), fingerprints: z.array(z.string()).max(200),
  reason: z.string(), nextStatus: z.enum(['queued', 'paused', 'completed', 'failed']).nullable(),
}).strict()
const legacyState = z.object({ version: z.literal(1), contestId: z.string(), coordinator: z.string(),
  calls: count, coordinatorCalls: count, questions: z.array(legacyQuestion) }).strict()

/**
 * Keep legacy dispatch accounting; historical native steps were not recorded and start at zero.
 * @param raw - JSON journal.
 * @param policy - new review defaults.
 * @param now - migration clock.
 * @returns version-two journal, preserving paused work and lineage fences.
 */
export function migrateSchedulerJournal(raw: unknown, policy: SchedulerPolicy, now: number): SchedulerState {
  const current = schedulerStateSchema.safeParse(raw)
  if (current.success) return current.data
  const previous = legacyState.parse(raw)
  return schedulerStateSchema.parse({
    ...previous, version: 2,
    questions: previous.questions.map((old) => {
      const { reviewedProgress: _reviewed, ...q } = old
      return { ...q, steps: 0, positions: {}, allowance: policy.initialSteps,
        phaseRemainingMs: policy.phaseMs, phaseStartSteps: 0, phaseActiveMs: 0,
        nextStepReview: policy.initialSteps, nextDeepReviewMs: q.elapsedMs + policy.circuitMs,
        lastReviewAt: null, reviewSequence: 0, review: null, lastDecision: null,
        elapsedMs: q.elapsedMs + (q.startedAt === null ? 0 : Math.max(0, now - q.startedAt)), startedAt: q.startedAt === null ? null : now }
    }),
  })
}

const legacyPolicy = z.object({
  concurrency: z.number().int().positive(), initialCalls: z.number().int().positive(), extensionCalls: z.number().int().positive(),
  maxQuestionCalls: z.number().int().positive(), maxContestCalls: z.number().int().positive(),
  coordinatorCalls: z.number().int().positive(),
  phaseMs: z.number().int().positive(), noProgressMs: z.number().int().positive(), circuitMs: z.number().int().positive(),
  maxQuestionMs: z.number().int().positive(), maxExtensions: count, maxReassignments: count, maxChildren: count, maxChildSpawns: count,
}).strict()

/**
 * Adopt review settings without inheriting the old small automatic-stop allowances.
 * @param raw - current or pre-review settings.
 * @param defaults - deployment defaults for new fields.
 * @returns validated review policy.
 */
export function migrateSchedulerPolicy(raw: unknown, defaults: SchedulerPolicy): SchedulerPolicy {
  const current = schedulerPolicySchema.safeParse(raw)
  if (current.success) return current.data
  const old = legacyPolicy.parse(raw)
  return schedulerPolicySchema.parse({ ...defaults, concurrency: old.concurrency,
    phaseMs: Math.max(defaults.phaseMs, old.phaseMs), noProgressMs: Math.max(defaults.phaseMs, old.noProgressMs),
    circuitMs: old.circuitMs, maxChildren: old.maxChildren, maxChildSpawns: old.maxChildSpawns })
}

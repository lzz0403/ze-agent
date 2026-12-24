/** Durable review leases and bounded coordinator decisions. */
import { z } from 'zod'

/** A bounded expert milestone; files are verified by the Host before registration. */
export const progressReportSchema = z.object({
  summary: z.string().max(2_000), nextStep: z.string().max(1_000),
  evidence: z.array(z.string()).max(8), fingerprint: z.string(), at: z.number(),
}).strict()
/** Latest expert assessment retained with a question. */
export type ProgressReport = z.infer<typeof progressReportSchema>

/** Reasons that request coordinator inspection without releasing a target. */
export const reviewReasonSchema = z.enum(['time', 'steps', 'idle', 'no-progress', 'deep-review', 'restart', 'operator'])
/** One threshold or lifecycle condition requesting review. */
export type ReviewReason = z.infer<typeof reviewReasonSchema>

/** A coordinator decision with a verifiable next action and optional step adjustment. */
export const reviewDecisionSchema = z.object({
  action: z.enum(['continue', 'pause', 'reassign']),
  reason: z.string().trim().min(1).max(2_000),
  nextStep: z.string().trim().min(1).max(1_000),
  evidence: z.array(z.string().max(500)).max(8),
  stepAllowance: z.number().int().positive().optional(),
}).strict()
/** Decision returned only by the owning coordinator for the current lease. */
export type ReviewDecision = z.infer<typeof reviewDecisionSchema>

/** Persisted review admission and outcome; old lease IDs cannot affect a later review. */
export const reviewLeaseSchema = z.object({
  id: z.string(), reasons: z.array(reviewReasonSchema).min(1), requestedAt: z.number(),
  notBefore: z.number(), deadline: z.number().nullable(), attempts: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(), error: z.string().max(2_000).optional(),
  decision: reviewDecisionSchema.optional(),
}).strict()

/** Question accounting; all descendants and generations share counters. */
export const scheduledQuestionSchema = z.object({
  id: z.string(), workspace: z.string(), priority: z.number(),
  status: z.enum(['queued', 'running', 'reviewing', 'review_failed', 'stopping', 'paused', 'completed', 'failed']),
  calls: z.number().int().nonnegative(), steps: z.number().int().nonnegative(),
  allowance: z.number().int().positive(), extensions: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(), startedAt: z.number().nullable(), phaseUntil: z.number(),
  phaseRemainingMs: z.number().nonnegative(), phaseStartSteps: z.number().int().nonnegative(),
  phaseActiveMs: z.number().nonnegative(), nextStepReview: z.number().int().positive(),
  nextDeepReviewMs: z.number().positive(), lastReviewAt: z.number().nullable(), reviewSequence: z.number().int().nonnegative(),
  review: reviewLeaseSchema.nullable(),
  lastDecision: reviewDecisionSchema.nullable(),
  generation: z.number().int().nonnegative(), reassignments: z.number().int().nonnegative(),
  childSpawns: z.number().int().nonnegative(), root: z.string().nullable(),
  sessions: z.record(z.string(), z.number()), positions: z.record(z.string(), z.string()),
  progress: z.number().int().nonnegative(), lastProgressAt: z.number(),
  reports: z.array(progressReportSchema).max(20), fingerprints: z.array(z.string()).max(200),
  reason: z.string(), nextStatus: z.enum(['queued', 'paused', 'completed', 'failed']).nullable(),
}).strict()
/** Detached question state supplied to runtime effects. */
export type ScheduledQuestion = z.infer<typeof scheduledQuestionSchema>

/** Versioned scheduler file; model decisions never write counters directly. */
export const schedulerStateSchema = z.object({
  version: z.literal(2), contestId: z.string(), coordinator: z.string(),
  calls: z.number().int().nonnegative(), coordinatorCalls: z.number().int().nonnegative(),
  questions: z.array(scheduledQuestionSchema),
}).strict()
/** Entire durable queue. */
export type SchedulerState = z.infer<typeof schedulerStateSchema>

/**
 * Cancellation error.
 * @param signal - cancelled activity.
 * @returns typed cancellation.
 */
export function reviewAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('Review activity aborted', 'AbortError')
}

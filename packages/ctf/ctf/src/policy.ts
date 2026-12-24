/** Validated contest scheduling policy shared by Host settings and admission. */
import { z } from 'zod'

const positive = z.number().int().positive()
const optionalCap = z.number().int().nonnegative()
/** Time and step thresholds request review; zero disables an emergency hard cap. */
export const schedulerPolicySchema = z.object({
  concurrency: positive.max(32).default(3),
  initialSteps: positive.default(60),
  minSteps: positive.default(40),
  maxSteps: positive.default(120),
  phaseMs: positive.default(300_000),
  noProgressMs: positive.default(300_000),
  circuitMs: positive.max(1_800_000).default(1_800_000),
  reviewCooldownMs: positive.default(60_000),
  reviewTimeoutMs: positive.min(1_000).max(300_000).default(60_000),
  reviewMaxCalls: positive.max(20).default(4),
  reviewRetries: optionalCap.max(3).default(1),
  maxQuestionCalls: optionalCap.default(0),
  maxContestCalls: optionalCap.default(0),
  coordinatorCalls: optionalCap.default(0),
  maxQuestionMs: optionalCap.default(0),
  maxChildren: z.number().int().min(0).max(32).default(2),
  maxChildSpawns: z.number().int().min(0).max(1000).default(20),
}).strict().refine(value => value.minSteps <= value.initialSteps && value.initialSteps <= value.maxSteps, {
  message: 'minSteps <= initialSteps <= maxSteps is required',
})
/** Fully resolved scheduler policy. */
export type SchedulerPolicy = z.infer<typeof schedulerPolicySchema>

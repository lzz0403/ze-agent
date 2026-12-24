/** CTF² Agent Open API fields consumed by the remote competition adapter. */
import { z } from 'zod'

const id = z.uuid()
const count = z.number().int().nonnegative()
const status = z.enum(['running', 'upcoming', 'ended'])

/** Deployment limits for requests, environment readiness, and attachment downloads. */
export const ctf2OptionsSchema = z.object({
  requestTimeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
  environmentWaitMs: z.number().int().min(1_000).max(300_000).default(90_000),
  pollIntervalMs: z.number().int().min(100).max(30_000).default(2_000),
  renewBeforeSeconds: count.default(300),
  maxAttachmentBytes: z.number().int().positive().default(134_217_728),
}).strict()

/** Fully resolved CTF² transport limits. */
export type Ctf2Options = z.output<typeof ctf2OptionsSchema>

/** Identity and account-wide environment quota returned by agent/me. */
export const identitySchema = z.object({
  agent: z.object({ id, name: z.string(), status: z.string() }),
  competition_enabled: z.boolean(),
  quotas: z.object({
    max_environments: count,
    active_environments: count,
    active_environment_items: z.array(z.object({
      challenge_id: z.string(), competition_id: z.string().optional(), stage_id: z.string().optional(),
    })).optional(),
  }),
})

/** Competition entry and stages exposed to Agent credentials. */
export const competitionSchema = z.object({
  id, name: z.string(), description: z.string().optional(), status,
  is_paused: z.boolean().optional(), end_time: z.string().optional(),
  requires_invite_code: z.boolean().optional(),
  entry: z.object({ entered: z.boolean() }),
  stages: z.array(z.object({
    id, name: z.string(), status, audience: z.enum(['agent', 'mixed']),
    is_paused: z.boolean().optional(), max_targets: count.optional(),
  })),
})

/** Paginated competitions available to this Agent. */
export const competitionsSchema = z.object({
  total: count,
  items: z.array(z.object({ id, name: z.string(), status, is_paused: z.boolean().optional(), opted_out: z.boolean().optional() })),
})

/** Challenge statement, participant-specific options, sub-flags, and files. */
export const ctf2ChallengeSchema = z.object({
  id, competition_id: id, stage_id: id, name: z.string(), is_solved: z.boolean(),
  description: z.string().optional(), category: z.string().optional(), difficulty: z.string().optional(),
  points: z.number().optional(), has_container: z.boolean().optional(),
  submission_type: z.enum(['flag', 'choice', 'scored_file', 'ops_check']).optional(),
  window_state: z.enum(['not_open', 'open', 'closed']).optional(),
  flag_completion_mode: z.literal('all').optional(),
  solved_sub_flag_count: count.optional(), total_sub_flag_count: count.optional(),
  personal_files_status: z.enum(['none', 'join_required', 'pending', 'failed', 'ready']).optional(),
  sub_flags: z.array(z.object({ id, index: count, description: z.string().optional(), points: count, is_solved: z.boolean() })).optional(),
  choice: z.object({
    question_type: z.enum(['single_choice', 'multiple_choice', 'true_false']),
    options: z.array(z.object({ label: z.string(), text: z.string() })),
    attempts_left: count, locked: z.boolean(),
  }).optional(),
  files: z.array(z.object({
    file_id: id, file_name: z.string().optional(), size: count.optional(), mime_type: z.string().optional(),
  })).optional(),
})

/** Validated challenge fields used by the mapper and operations. */
export type Ctf2Challenge = z.output<typeof ctf2ChallengeSchema>

/** A complete stage listing; totals are checked before creating the local queue. */
export const challengesSchema = z.object({ items: z.array(ctf2ChallengeSchema), total: count })

/** Environment readiness returned by start, read, and extend. */
export const environmentSchema = z.object({
  status: z.string().min(1), access_ready: z.boolean(), lifecycle_failed: z.boolean().optional(),
  access_url: z.string().optional(), web_url: z.string().optional(),
  remaining_seconds: count.nullable().optional(),
  access_urls: z.array(z.object({ url: z.string(), type: z.string(), web_url: z.string().optional() })).optional(),
})

/** Flag and choice judging results. */
export const submissionSchema = z.object({
  accepted: z.boolean(), points: z.number(), is_solved: z.boolean().optional(),
  solved_sub_flag_count: count.optional(), total_sub_flag_count: count.optional(),
})

/** Structured model input for suites and participant-specific choices. */
export const answerSchema = z.union([
  z.object({ flag: z.string().min(1).max(4096), sub_flag_id: id }).strict(),
  z.object({ choice: z.array(z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'])).min(1).max(8) }).strict(),
])

/** Signed attachment location; the Agent token is never forwarded to this URL. */
export const attachmentSchema = z.object({ file_id: id, url: z.string(), mime_type: z.string().optional() })

/** API error identity; arbitrary server parameters are excluded from diagnostics. */
export const failureSchema = z.object({ success: z.literal(false), error: z.object({ code: z.string() }) })

/** Credential-free remote identity retained in question metadata. */
export const questionBindingSchema = z.object({
  coordinatorWorkspace: z.string().min(1), competitionId: id, stageId: id, challengeId: id, agentId: id,
})

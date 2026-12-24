/** Runtime validation for Ze CTF manifests and state files. */

import { z } from 'zod'

const nonEmpty = z.string().trim().min(1)

/** Runtime schema for a challenge definition. */
export const questionDefinitionSchema = z.object({
  id: nonEmpty,
  title: nonEmpty,
  description: nonEmpty,
  workspace: nonEmpty.optional(),
  remoteId: nonEmpty.optional(),
  category: nonEmpty.optional(),
  target: nonEmpty.optional(),
  platform: nonEmpty.optional(),
  metadata: z.record(z.string(), z.json()).optional(),
}).strict()

/** Runtime schema for a contest manifest. */
export const contestManifestSchema = z.object({
  contest: z.object({ id: nonEmpty, title: nonEmpty }).strict(),
  platform: nonEmpty.optional(),
  questions: z.array(questionDefinitionSchema).min(1),
}).strict()

const flagSubmissionSchema = z.object({
  flag: nonEmpty,
  kind: z.enum(['flag', 'text', 'file_ref']).optional(),
  submittedAt: z.iso.datetime(),
  accepted: z.boolean(),
  message: nonEmpty,
}).strict()

/** Runtime schema for one question state file. */
export const questionStateSchema = z.object({
  version: z.literal(1),
  kind: z.literal('ze-question'),
  question: questionDefinitionSchema.extend({ workspace: nonEmpty, platform: nonEmpty }),
  expertSessionId: nonEmpty,
  coordinatorSessionId: nonEmpty.optional(),
  status: z.enum(['running', 'completed', 'failed', 'paused']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  flags: z.array(flagSubmissionSchema),
  summary: nonEmpty.optional(),
  error: nonEmpty.optional(),
}).strict()

const launchSchema = z.object({
  questionId: nonEmpty,
  workspace: nonEmpty,
  status: z.enum(['pending', 'running', 'failed', 'paused']),
  expertSessionId: nonEmpty.optional(),
  error: nonEmpty.optional(),
}).strict()

/** Runtime schema for one contest coordinator state file. */
export const contestStateSchema = z.object({
  version: z.literal(1),
  kind: z.literal('ze-contest'),
  manifestPath: nonEmpty,
  manifest: contestManifestSchema,
  coordinatorSessionId: nonEmpty,
  status: z.enum(['ready', 'launching', 'running', 'partial', 'failed', 'paused', 'completed']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  launches: z.array(launchSchema),
}).strict()

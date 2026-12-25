/**
 * Ze CTF orchestration over native DSH Workspaces, Sessions, Agent Teams, and tools.
 * @module @deepseek-ai/dsh-ctf
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { format, isDeepStrictEqual } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-team'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type ToolResultMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'
import Schema from '@deepseek-ai/schemastery'
import type { ZodType } from 'zod'
import { ZeCtfError } from './error.ts'
import { CyberArenaPlatform } from './cyber-arena.ts'
import { Ctf2Platform } from './ctf2.ts'
import { CoordinatorReviewBroker } from './coordinator-review.ts'
import type { Ctf2Options } from './ctf2-protocol.ts'
import { attackExpertPrompt, contestCoordinatorPrompt } from './prompts.ts'
import { contestManifestSchema, questionDefinitionSchema } from './schemas.ts'
import { readSchedulerSettings, writeSchedulerSettings } from './settings.ts'
import type { ZeSchedulerSettings, ZeSchedulerSettingsRequest } from './types.ts'
import { TSecBenchPlatform } from './tsecbench.ts'
import { ContestScheduler, schedulerPolicySchema, type SchedulerPolicy, type ScheduledQuestion } from './scheduler.ts'
import {
  maybeReadContestState,
  maybeReadQuestionState,
  contestManifestPath,
  readContestState,
  readQuestionState,
  updateContestState,
  updateQuestionState,
  writeContestManifest,
  writeContestState,
  writeQuestionState,
} from './state.ts'
import type {
  ZeContestManifest,
  ZeChallengeFile,
  ZeChallengeStartResult,
  ZeContestDiscoverRequest,
  ZeContestDashboard,
  ZeContestPlatform,
  ZeContestPlatformOption,
  ZeContestPlatformPreview,
  ZeContestReadRequest,
  ZeContestReviewRequest,
  ZeContestQuestionLaunch,
  ZeContestQuestionStatus,
  ZeContestState,
  ZeContestStatusView,
  ZeContestStartRequest,
  ZeContestSummary,
  ZeFlagResult,
  ZePlatformConnection,
  ZeQuestionDefinition,
  ZeQuestionState,
  ZeQuestionSubmission,
  ZeQuestionSubmissionKind,
  ZeQuestionStatusView,
  ZeQuestionBudget,
} from './types.ts'

export type * from './client.ts'
export { ZeCtfError, type ZeCtfErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Ze CTF question and contest orchestration. */
    zeCtf: ZeCtfService
  }
}

const QUESTION_TOOL_NAMES = ['question_status', 'submit_flag', 'complete_question'] as const
const CONTEST_TOOL_NAMES = ['contest_start', 'contest_status'] as const
const ATTACK_EXPERT_PRESET = 'ze-attack-expert'

/** Deployment-owned automatic contest startup options. */
export interface Config {
  /** Registered platform id; empty disables automatic startup. */
  autoStartPlatform?: string
  /** Absolute coordinator workspace paired with autoStartPlatform. */
  autoStartWorkspace?: string
  /** Treat background automatic-start failures as required deployment errors in diagnostics. */
  autoStartRequired?: boolean
  /** Overall deadline for platform discovery and Session allocation. */
  autoStartTimeoutMs?: number
  /** Comma- or whitespace-separated model tool names removed from every Agent. */
  disabledTools?: string
  /** Emit privacy-safe Agent, model-call, tool, retry, and terminal diagnostics. */
  runtimeDiagnostics?: boolean
  /** Contest-wide scheduling policy; descendants share their question's counters. */
  scheduler?: Partial<SchedulerPolicy>
  /** Remote CTF² transport and attachment limits. */
  ctf2?: Partial<Ctf2Options>
}

const Config = Schema.object({
  autoStartPlatform: Schema.string().default(''),
  autoStartWorkspace: Schema.string().default(''),
  autoStartRequired: Schema.boolean().default(false),
  autoStartTimeoutMs: Schema.number().min(1_000).max(900_000).default(900_000),
  disabledTools: Schema.string().default(''),
  runtimeDiagnostics: Schema.boolean().default(false),
  ctf2: Schema.object({
    requestTimeoutMs: Schema.number().min(1_000).max(300_000).default(30_000),
    environmentWaitMs: Schema.number().min(1_000).max(300_000).default(90_000),
    pollIntervalMs: Schema.number().min(100).max(30_000).default(2_000),
    renewBeforeSeconds: Schema.number().min(0).default(300),
    maxAttachmentBytes: Schema.number().min(1).default(134_217_728),
  }).default({}),
  scheduler: Schema.object({
    concurrency: Schema.number().min(1).max(32).default(3),
    initialSteps: Schema.number().min(1).default(60),
    minSteps: Schema.number().min(1).default(40),
    maxSteps: Schema.number().min(1).default(120),
    phaseMs: Schema.number().min(1).default(300_000),
    noProgressMs: Schema.number().min(1).default(300_000),
    circuitMs: Schema.number().min(1).max(1800000).default(1_800_000),
    reviewCooldownMs: Schema.number().min(1).default(60_000),
    reviewTimeoutMs: Schema.number().min(1000).max(300000).default(60_000),
    reviewMaxCalls: Schema.number().min(1).max(20).default(4),
    reviewRetries: Schema.number().min(0).max(3).default(1),
    maxQuestionCalls: Schema.number().min(0).default(0),
    maxContestCalls: Schema.number().min(0).default(0),
    coordinatorCalls: Schema.number().min(0).default(0),
    maxQuestionMs: Schema.number().min(0).default(0),
    maxChildren: Schema.number().min(0).max(32).default(2),
    maxChildSpawns: Schema.number().min(0).max(1000).default(20),
  }).default({}),
})

/** Fully validated automatic-start instruction retained by the Host only. */
export interface ZeCtfAutoStart {
  readonly request: ZeContestStartRequest
  readonly required: boolean
  readonly timeoutMs: number
}

/**
 * Validate a complete platform/workspace pair without reading process environment.
 * @param config - Deployment configuration including environment overrides.
 * @returns Automatic contest startup request when configured.
 */
export function resolveAutoStart(config: Config): ZeCtfAutoStart | undefined {
  const resolved = Config(config)
  const platformId = resolved.autoStartPlatform.trim()
  const workspace = resolved.autoStartWorkspace.trim()
  if (platformId === '' && workspace === '') return undefined
  if (platformId === '' || workspace === '') {
    throw new Error('ze-ctf: autoStartPlatform and autoStartWorkspace must be configured together')
  }
  if (!isAbsolute(workspace)) {
    throw new Error('ze-ctf: autoStartWorkspace must be an absolute path')
  }
  return {
    request: { workspace, source: { kind: 'platform', platformId } },
    required: resolved.autoStartRequired,
    timeoutMs: resolved.autoStartTimeoutMs,
  }
}

/**
 * Start deployment orchestration after plugin activation and consume every rejection.
 * @param operation - Detached startup operation.
 * @param onFailure - Observer for a failed startup.
 */
export function scheduleAutoStart(
  operation: () => Promise<void>,
  onFailure: (error: unknown) => void,
): void {
  setTimeout(() => {
    void operation().catch(onFailure)
  }, 0)
}

/**
 * Parse the deployment tool deny-list without depending on process environment.
 * @param value - Input to normalize for model-safe configuration or diagnostics.
 * @returns Normalized distinct tool names excluded before model requests.
 */
export function resolveDisabledTools(value: string | undefined): readonly string[] {
  const names = [...new Set((value ?? '').split(/[\s,]+/u).map(name => name.trim()).filter(Boolean))]
  if (names.includes('run_code')) {
    throw new Error('ze-ctf: disabledTools cannot contain reserved PTC program entry "run_code"; disable the tools it can call instead')
  }
  return names
}

/**
 * Render bounded diagnostics while redacting common credential shapes and fields.
 * @param value - Input to normalize for model-safe configuration or diagnostics.
 * @param maxLength - Maximum diagnostic character count.
 * @returns Bounded single-line diagnostic text.
 */
export function diagnosticValue(value: unknown, maxLength = 1_200): string {
  let rendered: string
  try {
    if (value === undefined || ['string', 'function', 'symbol'].includes(typeof value)) {
      rendered = String(value)
    } else {
      const seen = new WeakSet<object>()
      rendered = JSON.stringify(value, (key, item: unknown) => {
        if (/(?:api.?key|authorization|cookie|secret|credential|password|benchmark.?token|access.?token|refresh.?token)/iu.test(key)) {
          return '[redacted]'
        }
        if (typeof item === 'object' && item !== null) {
          if (seen.has(item)) return '[circular]'
          seen.add(item)
        }
        if (item instanceof Error) {
          const code: unknown = Reflect.get(item, 'code')
          const cause: unknown = Reflect.get(item, 'cause')
          const failure: unknown = Reflect.get(item, 'failure')
          const errors: unknown = Reflect.get(item, 'errors')
          return {
            name: item.name,
            message: item.message,
            ...typeof code === 'string' || typeof code === 'number' ? { code } : {},
            ...cause === undefined ? {} : { cause },
            ...failure === undefined ? {} : { failure },
            ...errors === undefined ? {} : { errors },
          }
        }
        return item
      })
    }
  } catch {
    rendered = String(value)
  }
  const redacted = rendered
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, 'sk-[redacted]')
    .replace(/\bBearer\s+[^\s,;]+/giu, 'Bearer [redacted]')
    .replace(/[\r\n]+/gu, ' ')
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}…`
}

type AgentRole = 'question' | 'contest' | 'none'

interface ContestLaunchResult {
  readonly contestId: string
  readonly launched: number
  readonly failed: number
  readonly sessions: {
    readonly questionId: string
    readonly status: 'pending' | 'running' | 'failed' | 'paused'
    readonly sessionId?: string
    readonly error?: string
  }[]
}

/** Return a compact JSON tool result. */
function jsonOutput<const T extends object>(schema: T): {
  readonly schema: T
  readonly render: (_args: unknown, value: unknown) => Array<{ readonly type: 'text'; readonly text: string }>
} {
  return {
    schema,
    render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

const FLAG_RESULT_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    accepted: { type: 'boolean', required: true },
    message: { type: 'string', required: true },
    submissions: { type: 'integer', required: true },
    completed: { type: 'boolean' },
    awarded: { type: 'number' },
    correctFlagCount: { type: 'integer' },
    totalFlagCount: { type: 'integer' },
    cumulativeScore: { type: 'number' },
  },
} as const)

const CHALLENGE_START_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    containerStatus: { type: 'string', required: true },
    ready: { type: 'boolean', required: true },
    message: { type: 'string', required: true },
    target: { type: 'string' },
    targets: { type: 'array', items: { type: 'string' } },
  },
} as const)

const CHALLENGE_HINT_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string', required: true },
    hint: { type: 'string' },
  },
} as const)

const MESSAGE_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: { message: { type: 'string', required: true } },
} as const)

const CHALLENGE_FILES_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    files: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          name: { type: 'string', required: true },
          size: { type: 'integer' },
          contentType: { type: 'string' },
        },
      },
    },
  },
} as const)

const CHALLENGE_FILE_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    platformPath: { type: 'string', required: true },
    workspacePath: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
  },
} as const)

const CONTEST_REFRESH_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    contestId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    totalPoints: { type: 'number', required: true },
    questions: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          points: { type: 'number', required: true },
          flagCount: { type: 'integer', required: true },
          correctFlagCount: { type: 'integer', required: true },
          completed: { type: 'boolean', required: true },
          containerStatus: { type: 'string' },
        },
      },
    },
  },
} as const)

const BUDGET_OUTPUT = {
  type: 'object', additionalProperties: false,
  properties: {
    steps: { type: 'integer', required: true }, nextStepReview: { type: 'integer', required: true },
    remainingPhaseSeconds: { type: 'integer', required: true }, reviewStatus: { type: 'string', required: true },
    reviewId: { type: 'string' }, reviewReason: { type: 'string' }, reviewError: { type: 'string' },
    calls: { type: 'integer', required: true }, allowance: { type: 'integer', required: true },
    maxCalls: { type: 'integer', required: true }, elapsedSeconds: { type: 'integer', required: true },
    extensions: { type: 'integer', required: true }, progress: { type: 'integer', required: true },
    generation: { type: 'integer', required: true }, reason: { type: 'string', required: true },
  },
} as const

const QUESTION_STATUS_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    questionId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['running', 'completed', 'failed', 'paused'] },
    submittedFlags: { type: 'integer', required: true },
    budget: BUDGET_OUTPUT,
    summary: { type: 'string' },
    error: { type: 'string' },
  },
} as const)

const COMPLETE_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    questionId: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['completed'] },
    summary: { type: 'string', required: true },
  },
} as const)

const CONTEST_LAUNCH_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    contestId: { type: 'string', required: true },
    launched: { type: 'integer', required: true },
    failed: { type: 'integer', required: true },
    sessions: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          questionId: { type: 'string', required: true },
          status: { type: 'string', required: true, enum: ['pending', 'running', 'failed', 'paused'] },
          sessionId: { type: 'string' },
          error: { type: 'string' },
        },
      },
    },
  },
} as const)

const CONTEST_STATUS_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    contestId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['ready', 'launching', 'running', 'partial', 'failed', 'paused', 'completed'] },
    questions: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          questionId: { type: 'string', required: true },
          title: { type: 'string', required: true },
          workspace: { type: 'string', required: true },
          sessionId: { type: 'string' },
          status: { type: 'string', required: true, enum: ['pending', 'running', 'completed', 'failed', 'paused', 'reviewing', 'review_failed', 'stopping'] },
          submittedFlags: { type: 'integer', required: true },
          budget: BUDGET_OUTPUT,
          environment: {
            type: 'object', additionalProperties: false,
            properties: {
              status: { type: 'string', required: true },
              targets: { type: 'array', required: true, items: { type: 'string' } },
              error: { type: 'string' },
            },
          },
          summary: { type: 'string' },
          error: { type: 'string' },
        },
      },
    },
  },
} as const)

/** Resolve environment readiness or a complete, allowlisted local connection. */
function platformConnection(
  platform: ZeContestPlatform,
  supplied: ZePlatformConnection | undefined,
): ZePlatformConnection | undefined {
  const readiness = platform.readiness()
  if (readiness.configured) return undefined
  const fields = platform.connectionFields ?? []
  const connection: Record<string, string> = {}
  for (const field of fields) {
    const value = supplied?.[field.key]?.trim()
    if (value !== undefined && value !== '') connection[field.key] = value
  }
  const missingFields = fields.filter(field => field.required && connection[field.key] === undefined)
  if (missingFields.length > 0 || fields.length === 0) {
    const missing = readiness.missingEnvironment.join(' and ')
    throw new ZeCtfError(
      `CTF platform "${platform.id}" requires injected ${missing} or complete local connection values`,
      'ZE_CTF_PLATFORM_UNCONFIGURED',
    )
  }
  return connection
}

/** Compare canonical Windows paths case-insensitively. */
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/** Map an untrusted platform path into this question's shared workspace. */
function challengeFilePath(workspace: string, platformPath: string): string {
  const segments = platformPath.split(/[\\/]+/).filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.some(segment => segment === '..')) {
    throw new ZeCtfError('Challenge file path is invalid', 'ZE_CTF_INVALID_INPUT')
  }
  const safe = segments.map(segment => segment.replace(/[<>:"|?*\u0000-\u001F]/g, '_'))
  if (safe.some(segment => segment === '')) {
    throw new ZeCtfError('Challenge file path has no usable filename', 'ZE_CTF_INVALID_INPUT')
  }
  return join(workspace, 'challenge-files', ...safe)
}

/** Read and validate one user-owned JSON document. */
async function readJson<T>(filename: string, schema: ZodType<T>, label: string): Promise<T> {
  let text: string
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    throw new ZeCtfError(`Cannot read ${label} at ${filename}`, 'ZE_CTF_INVALID_INPUT', { cause: error })
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new ZeCtfError(`${label} at ${filename} is not valid JSON`, 'ZE_CTF_INVALID_INPUT', { cause: error })
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ZeCtfError(`${label} at ${filename} is invalid: ${parsed.error.message}`, 'ZE_CTF_INVALID_INPUT')
  }
  return parsed.data
}

/** Resolve a command path from the receiving Session's workspace. */
function commandPath(cwd: string, rawInput: string, usage: string): string {
  const value = rawInput.trim()
  if (value.length === 0) throw new ZeCtfError(usage, 'ZE_CTF_INVALID_INPUT')
  return resolve(cwd, value)
}

/** Require an Agent-backed model tool invocation. */
function callingAgent(agent: Agent | undefined, name: string): Agent {
  if (agent === undefined) throw new ToolContextUnavailableError(`${name} requires a calling Agent`)
  return agent
}

/** Ze CTF domain service. */
export class ZeCtfService extends TypertRemoteService {
  static inject = [
    'agents',
    'agentTeams',
    'commands',
    'sessionController',
    'subagents',
    'llm',
    'tools',
    'workingDirectory',
    'workspaceRegistry',
  ]
  static Config = Config

  private readonly agentTools = new AgentToolRegistry()
  private readonly platforms = new Map<string, ZeContestPlatform>()
  private readonly autoStart: ZeCtfAutoStart | undefined
  private readonly disabledTools: readonly string[]
  private readonly runtimeDiagnostics: boolean
  private readonly restrictedAgents = new WeakSet<Agent>()
  private readonly sessionModelCalls = new Map<string, number>()
  private readonly terminalReasons = new Map<string, string>()
  private readonly pendingToolCalls = new Map<string, string>()
  private totalModelCalls = 0
  private readonly autoStartLifetime = new AbortController()
  private readonly schedulerPolicy: SchedulerPolicy
  private readonly ctf2Options: Partial<Ctf2Options>
  private readonly schedulers = new Map<string, Promise<ContestScheduler>>()
  private readonly reviewBroker = new CoordinatorReviewBroker()
  private readonly reviewInstructions = new Map<string, string>()

  /**
   * @param ctx - composed DSH Host context.
   * @param config - deployment-owned startup policy.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'zeCtf')
    const resolved = Config(config)
    this.autoStart = resolveAutoStart(resolved)
    this.disabledTools = resolveDisabledTools(resolved.disabledTools)
    this.runtimeDiagnostics = resolved.runtimeDiagnostics
    this.schedulerPolicy = schedulerPolicySchema.parse(resolved.scheduler)
    this.ctf2Options = resolved.ctf2
  }

  protected async [Service.init](): Promise<void> {
    this.registerPlatform({
      id: 'manifest',
      name: 'Local manifest',
      submissionKinds: ['flag', 'text', 'file_ref'] satisfies readonly ZeQuestionSubmissionKind[],
      readiness: () => ({ configured: true, missingEnvironment: [] }),
      submit: (_question, _submission, signal): Promise<ZeFlagResult> => {
        signal.throwIfAborted()
        return Promise.resolve({
          accepted: true,
          message: 'Recorded locally. This manifest adapter does not verify the flag against a remote platform.',
        })
      },
    })
    this.registerPlatform(new CyberArenaPlatform())
    this.registerPlatform(new TSecBenchPlatform())
    this.registerPlatform(new Ctf2Platform(this.ctf2Options))

    this.registerCommands()
    this.registerTools()
    this.ctx.tools.include(this.agentTools)
    this.registerSchedulerHooks()
    if (this.runtimeDiagnostics) this.registerRuntimeDiagnostics()
    this.ctx.on('agent/created', async ({ agent, source }) => {
      const parent = agent.session.header.parentSession
      if (parent !== undefined) {
        const scheduler = await this.schedulerFor(parent)
        if (scheduler !== undefined) {
          await scheduler.bindChild(parent, agent.id, this.ctx.agents.list().map(item => item.id))
          agent.ctx.tools.restrict({ deny: ['subagent', 'subagent_fork'] })
        }
      }
      this.restrictTools(agent)
      if (this.runtimeDiagnostics) {
        const header = agent.session.header
        this.runtimeLog(
          'ze-ctf runtime: agent=%s created preset=%s origin=%s parent=%s depth=%s source=%s',
          agent.id,
          header.agentPreset ?? '-',
          header.origin ?? 'top-level',
          header.parentSession ?? '-',
          header.delegationDepth ?? 0,
          diagnosticValue(source),
        )
      }
      await this.syncAgentTools(agent)
    })
    for (const agent of this.ctx.agents.list()) {
      this.restrictTools(agent)
      await this.syncAgentTools(agent)
    }
    if (this.runtimeDiagnostics) {
      this.runtimeLog(
        'ze-ctf runtime: configured disabledTools=%s diagnostics=enabled',
        this.disabledTools.join(',') || '(none)',
      )
    }
    if (this.autoStart !== undefined) {
      this.ctx.effect(() => () => {
        this.autoStartLifetime.abort()
      }, 'zeCtf.autoStartLifetime')
      const autoStart = this.autoStart
      scheduleAutoStart(
        () => this.startConfiguredContest(autoStart),
        (error: unknown) =>{  this.reportConfiguredContestFailure(autoStart, error) },
      )
      if (this.runtimeDiagnostics) {
        const source = autoStart.request.source
        this.runtimeLog(
          'ze-ctf runtime: automatic startup scheduled platform=%s timeoutMs=%s service=active',
          source.kind === 'platform' ? source.platformId : source.kind,
          autoStart.timeoutMs,
        )
      }
    }
  }

  /** Remove deployment-denied tools before the Agent can construct a model request. */
  private restrictTools(agent: Agent): void {
    if (this.disabledTools.length === 0 || this.restrictedAgents.has(agent)) return
    agent.ctx.tools.restrict({ deny: this.disabledTools })
    this.restrictedAgents.add(agent)
  }

  /** Write a redacted single-line diagnostic directly to the container log stream. */
  private runtimeLog(message: string, ...values: unknown[]): void {
    process.stdout.write(`${diagnosticValue(format(message, ...values), 4_000)}\n`)
  }

  /** Emit bounded lifecycle diagnostics without logging prompts, tool arguments, or tool output. */
  private registerRuntimeDiagnostics(): void {
    this.ctx.on('agent/status', ({ agent, status }) => {
      const id = String(agent.id)
      const suffix = status === 'idle'
        ? ` modelCalls=${this.sessionModelCalls.get(id) ?? 0} terminal=${this.terminalReasons.get(id) ?? '(none)'}`
        : ''
      this.runtimeLog('ze-ctf runtime: agent=%s status=%s%s', id, status, suffix)
    }, { global: true })
    this.ctx.on('agent/error', ({ agent, error }) => {
      this.runtimeLog('ze-ctf runtime: agent=%s error=%s', agent.id, diagnosticValue(error))
    }, { global: true })
    this.ctx.on('agent/disposed', ({ agent }) => {
      const id = String(agent.id)
      this.runtimeLog(
        'ze-ctf runtime: agent=%s disposed modelCalls=%s terminal=%s',
        id,
        this.sessionModelCalls.get(id) ?? 0,
        this.terminalReasons.get(id) ?? '(none)',
      )
      this.sessionModelCalls.delete(id)
      this.terminalReasons.delete(id)
      for (const key of this.pendingToolCalls.keys()) {
        if (key.startsWith(`${id}:`)) this.pendingToolCalls.delete(key)
      }
    }, { global: true })
    this.ctx.on('session/event', (session, event) => {
      const id = String(session.id)
      const data = event.data as unknown as Record<string, unknown>
      switch (event.type as string) {
        case 'turn/start':
          this.runtimeLog('ze-ctf runtime: session=%s turn=%s started', id, data['turn'])
          break
        case 'step/start': {
          const sessionCall = (this.sessionModelCalls.get(id) ?? 0) + 1
          this.sessionModelCalls.set(id, sessionCall)
          this.totalModelCalls += 1
          this.runtimeLog(
            'ze-ctf runtime: model-call global=%s session=%s call=%s turn=%s step=%s started',
            this.totalModelCalls,
            id,
            sessionCall,
            data['turn'],
            data['step'],
          )
          break
        }
        case 'assistant/message':
          if (data['usage'] !== undefined) {
            this.runtimeLog(
              'ze-ctf runtime: session=%s turn=%s step=%s usage=%s',
              id,
              data['turn'],
              data['step'],
              diagnosticValue(data['usage']),
            )
          }
          break
        case 'tool/call':
          this.pendingToolCalls.set(`${id}:${String(data['callId'])}`, String(data['name']))
          this.runtimeLog(
            'ze-ctf runtime: session=%s turn=%s step=%s tool=%s called',
            id,
            data['turn'],
            data['step'],
            data['name'],
          )
          break
        case 'tool/result': {
          const message = data['message'] as ToolResultMessage | undefined
          const error = data['error']
          const callId = message?.toolCallId
          const callKey = callId === undefined ? undefined : `${id}:${String(callId)}`
          const toolName = callKey === undefined ? '(unknown)' : this.pendingToolCalls.get(callKey) ?? '(unknown)'
          if (callKey !== undefined) this.pendingToolCalls.delete(callKey)
          this.runtimeLog(
            'ze-ctf runtime: session=%s turn=%s step=%s tool=%s result=%s%s',
            id,
            data['turn'],
            data['step'],
            toolName,
            message?.isError === true || error !== undefined ? 'error' : 'ok',
            error === undefined ? '' : ` detail=${diagnosticValue(error)}`,
          )
          break
        }
        case 'llm/retry':
          this.runtimeLog(
            'ze-ctf runtime: session=%s turn=%s step=%s retry=%s delayMs=%s failure=%s',
            id,
            data['turn'],
            data['step'],
            data['retry'],
            data['delayMs'],
            diagnosticValue(data['failure']),
          )
          break
        case 'llm/retry-started':
          this.sessionModelCalls.set(id, (this.sessionModelCalls.get(id) ?? 0) + 1)
          this.totalModelCalls += 1
          this.runtimeLog(
            'ze-ctf runtime: model-call global=%s session=%s call=%s turn=%s step=%s retry=%s started',
            this.totalModelCalls,
            id,
            this.sessionModelCalls.get(id),
            data['turn'],
            data['step'],
            data['retry'],
          )
          break
        case 'step/end':
          this.runtimeLog(
            'ze-ctf runtime: session=%s turn=%s step=%s finished',
            id,
            data['turn'],
            data['step'],
          )
          break
        case 'turn/end': {
          const reason = diagnosticValue(data['reason'])
          this.terminalReasons.set(id, reason)
          this.runtimeLog('ze-ctf runtime: session=%s turn=%s ended reason=%s', id, data['turn'], reason)
          break
        }
      }
    }, { global: true })
  }

  /** Run one deployment-requested contest after every injected service is ready. */
  private async startConfiguredContest(autoStart: ZeCtfAutoStart): Promise<void> {
    const signal = AbortSignal.any([
      this.autoStartLifetime.signal,
      AbortSignal.timeout(autoStart.timeoutMs),
    ])
    const dashboard = await this.remoteStartContest(autoStart.request, signal)
    if (this.runtimeDiagnostics) {
      this.runtimeLog(
        'ze-ctf runtime: automatically started platform=%s contest=%s workspace=%s',
        dashboard.platformId,
        dashboard.contestId,
        dashboard.workspace,
      )
    } else {
      this.ctx.logger.info(
        'ze-ctf: automatically started platform %s contest %s in %s',
        dashboard.platformId,
        dashboard.contestId,
        dashboard.workspace,
      )
    }
  }

  /** Report a detached startup failure without deactivating platform tools or running Agents. */
  private reportConfiguredContestFailure(autoStart: ZeCtfAutoStart, error: unknown): void {
    if (this.autoStartLifetime.signal.aborted) return
    const requirement = autoStart.required ? 'required' : 'optional'
    if (this.runtimeDiagnostics) {
      this.runtimeLog(
        'ze-ctf runtime: %s automatic contest startup failed; service remains active error=%s',
        requirement,
        diagnosticValue(error),
      )
      return
    }
    const message = `ze-ctf: ${requirement} automatic contest startup failed; service remains active`
    if (autoStart.required) this.ctx.logger.error(message)
    else this.ctx.logger.warn(message)
    this.ctx.logger.error(error)
  }

  /**
   * Register one contest platform for this effect lifetime.
   * @param platform - unique platform adapter.
   * @returns disposer that removes this exact registration.
   */
  registerPlatform(platform: ZeContestPlatform): () => Promise<void> {
    return this.ctx.effect(() => {
      if (this.platforms.has(platform.id)) {
        throw new ZeCtfError(`CTF platform "${platform.id}" is already registered`, 'ZE_CTF_DUPLICATE_PLATFORM')
      }
      this.platforms.set(platform.id, platform)
      return () => {
        if (this.platforms.get(platform.id) === platform) this.platforms.delete(platform.id)
      }
    }, `zeCtf.registerPlatform(${platform.id})`)
  }

  /** Require one registered platform adapter. */
  private platform(id: string): ZeContestPlatform {
    const platform = this.platforms.get(id)
    if (platform === undefined) {
      throw new ZeCtfError(`CTF platform "${id}" is not registered`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return platform
  }

  /**
   * Configure the receiving Session as the attack expert for one question.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param definitionFile - Path to the standalone question definition.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated retained state for the configured role.
   */
  async configureQuestion(agent: Agent, definitionFile: string, signal?: AbortSignal): Promise<ZeQuestionState> {
    signal?.throwIfAborted()
    const cwd = await realpath(this.ctx.workingDirectory.get(agent.session))
    const contest = await maybeReadContestState(cwd)
    if (contest !== undefined && contest.coordinatorSessionId === agent.id) {
      throw new ZeCtfError('This Session is already the contest coordinator; start the question in its own workspace Session', 'ZE_CTF_INVALID_INPUT')
    }
    const definition = await readJson(definitionFile, questionDefinitionSchema, 'question definition')
    const workspace = await this.normalizeSingleWorkspace(definition, definitionFile, cwd)
    const existing = await maybeReadQuestionState(workspace)
    if (existing !== undefined) {
      if (existing.expertSessionId !== agent.id || existing.question.id !== definition.id) {
        throw new ZeCtfError(`Workspace ${workspace} is already owned by another question Session`, 'ZE_CTF_INVALID_INPUT')
      }
      await this.ctx.agentTeams.setEnabled(agent, true, signal)
      await this.syncAgentTools(agent)
      return existing
    }
    const now = new Date().toISOString()
    const state: ZeQuestionState = {
      version: 1,
      kind: 'ze-question',
      question: {
        ...definition,
        workspace,
        platform: definition.platform ?? 'manifest',
      },
      expertSessionId: agent.id,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      flags: [],
    }
    await writeQuestionState(workspace, state)
    await this.ctx.agentTeams.setEnabled(agent, true, signal)
    await this.syncAgentTools(agent)
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: attackExpertPrompt(state) }],
      source: { kind: 'user' },
    }))
    return state
  }

  /**
   * Configure the receiving Session as the coordinator for one contest manifest.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param manifestFile - Path to the contest manifest.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated retained state for the configured role.
   */
  async configureContest(agent: Agent, manifestFile: string, signal?: AbortSignal): Promise<ZeContestState> {
    signal?.throwIfAborted()
    const cwd = await realpath(this.ctx.workingDirectory.get(agent.session))
    const question = await maybeReadQuestionState(cwd)
    if (question !== undefined && question.expertSessionId === agent.id) {
      throw new ZeCtfError('This Session is already a question attack expert; use a separate Session for the contest coordinator', 'ZE_CTF_INVALID_INPUT')
    }
    const existing = await maybeReadContestState(cwd)
    if (existing !== undefined) {
      if (existing.coordinatorSessionId !== agent.id) {
        throw new ZeCtfError('This workspace is already owned by another contest coordinator Session', 'ZE_CTF_INVALID_INPUT')
      }
      if (pathKey(existing.manifestPath) !== pathKey(manifestFile)) {
        throw new ZeCtfError('This coordinator Session is already bound to a different contest manifest', 'ZE_CTF_INVALID_INPUT')
      }
      await this.syncAgentTools(agent)
      return existing
    }
    const manifest = await this.normalizeContestManifest(manifestFile)
    const now = new Date().toISOString()
    const state: ZeContestState = {
      version: 1,
      kind: 'ze-contest',
      manifestPath: manifestFile,
      manifest,
      coordinatorSessionId: agent.id,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
      launches: manifest.questions.map(questionDefinition => ({
        questionId: questionDefinition.id,
        workspace: questionDefinition.workspace as string,
        status: 'pending',
      })),
    }
    await writeContestState(cwd, state)
    await this.syncAgentTools(agent)
    return state
  }

  /**
   * Start the durable queue without refilling budgets or reviving paused work.
   * @param agent - owning coordinator.
   * @param signal - caller cancellation before scheduling starts.
   * @returns active, pending and paused question identities.
   */
  async startContest(agent: Agent, signal?: AbortSignal): Promise<ContestLaunchResult> {
    signal?.throwIfAborted()
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const contest = await this.requireContest(agent, cwd)
    let pending = this.schedulers.get(contest.coordinatorSessionId)
    if (pending === undefined) {
      pending = this.openScheduler(cwd, contest)
      this.schedulers.set(contest.coordinatorSessionId, pending)
    }
    const scheduler = await pending
    await scheduler.tick()
    await updateContestState(cwd, current => ({
      ...current,
      status: 'running',
      updatedAt: new Date().toISOString(),
    }), signal)
    const sessions: ContestLaunchResult['sessions'] = scheduler.snapshot().questions.map(q => ({
      questionId: q.id,
      status: q.status === 'queued' ? 'pending' : q.status === 'running' ? 'running' : q.status === 'failed' ? 'failed' : 'paused',
      ...q.root === null ? {} : { sessionId: q.root },
    }))
    return {
      contestId: contest.manifest.contest.id,
      launched: sessions.filter(item => item.status === 'running').length,
      failed: sessions.filter(item => item.status === 'failed').length,
      sessions,
    }
  }

  /** Register provider admission and a Host timer with the plugin's lifetime. */
  private registerSchedulerHooks(): void {
    this.ctx.on('llm/stream', (options, next) => {
      const reserve = async (): Promise<void> => {
        if (options.sessionId === undefined) return
        const scheduler = await this.schedulerFor(options.sessionId)
        if (scheduler !== undefined) await scheduler.admit(options.sessionId, this.reviewBroker.activeReviewId(options.sessionId))
      }
      return (async function* (): AsyncGenerator<StreamChunk> {
        try {
          await reserve()
        } catch (error) {
          if (!(error instanceof ZeCtfError) || error.code !== 'ZE_CTF_BUDGET_EXHAUSTED') throw error
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: error.message } } }
          return
        }
        yield* next()
      })()
    })
    this.ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
      const scheduler = await this.schedulerFor(agent.id)
      if (scheduler === undefined) return await next()
      if (!await scheduler.beforeStep(agent.id, { turn, step }, signal)) return { kind: 'reject' as const }
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const q = scheduler.snapshot().questions.find(item => item.sessions[agent.id] === item.generation)
      if (q === undefined) return decision
      const review = q.review?.decision
      const warning = q.nextStepReview - q.steps <= Math.max(1, Math.floor(q.allowance / 5))
        || q.phaseUntil - Date.now() <= scheduler.policy.phaseMs / 5
      const key = `${q.generation}:${q.reviewSequence}:${review === undefined ? 'work' : 'decision'}:${warning}`
      if (this.reviewInstructions.get(agent.id) === key) return decision
      this.reviewInstructions.set(agent.id, key)
      const text = review === undefined
        ? 'Shared time and decision-step thresholds request coordinator review; do not close the challenge merely because a threshold is near.'
        : `Coordinator review: ${review.reason}\nNext action: ${review.nextStep}\nContinue in the same shared workspace and environment.`
      return { ...decision, messages: [...decision.messages, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text:
        `${text}${warning ? '\nA review is approaching. Save a report_progress milestone with evidence, remaining work, blockers and estimated minutes; include the latest state before ending your turn.' : ''}` }] })] }
    })
    this.ctx.effect(() => {
      let heartbeat = 0
      const timer = setInterval(() => {
        heartbeat++
        for (const pending of this.schedulers.values()) {
          void pending.then(async (scheduler) => {
            await scheduler.tick()
            if (heartbeat % 30 === 0) {
              for (const q of scheduler.snapshot().questions.filter(item => item.status === 'running' || item.status === 'stopping')) {
                this.runtimeLog('ze-ctf scheduler: heartbeat question=%s budget=%s', q.id, diagnosticValue(this.budgetView(q, scheduler.policy)))
              }
            }
          }).catch((error: unknown) => {
            this.runtimeLog('ze-ctf scheduler: tick failed; admission blocked for affected work: %s', diagnosticValue(error))
          })
        }
      }, 1_000)
      timer.unref()
      return async () => {
        clearInterval(timer)
        const outcomes = await Promise.allSettled([...this.schedulers.values()].map(async pending => (await pending).close()))
        for (const result of outcomes) {
          if (result.status === 'rejected') this.runtimeLog('ze-ctf scheduler: shutdown failed: %s', diagnosticValue(result.reason))
        }
      }
    }, 'zeCtf.scheduler')
  }

  private async schedulerFor(sessionId: string): Promise<ContestScheduler | undefined> {
    for (const pending of this.schedulers.values()) {
      const scheduler = await pending
      if (scheduler.owns(sessionId)) return scheduler
    }
    return undefined
  }

  private platformConcurrencyLimit(workspace: string, contest: ZeContestState): number | undefined {
    const retained = contest.manifest.questions.map(question => question.metadata?.environmentLimit)
      .filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
    return this.platform(contest.manifest.platform ?? 'manifest').concurrencyLimit?.(workspace)
      ?? (retained.length === 0 ? undefined : Math.min(...retained))
  }

  private platformPolicy(workspace: string, contest: ZeContestState, policy: SchedulerPolicy): SchedulerPolicy {
    const limit = this.platformConcurrencyLimit(workspace, contest)
    return limit === undefined ? policy : { ...policy, concurrency: Math.min(policy.concurrency, limit) }
  }

  private schedulerSettingsView(
    workspace: string, contest: ZeContestState | undefined, policy: SchedulerPolicy,
  ): ZeSchedulerSettings {
    const limit = contest === undefined ? undefined : this.platformConcurrencyLimit(workspace, contest)
    return { workspace, policy, effectiveConcurrency: limit === undefined ? policy.concurrency : Math.min(policy.concurrency, limit),
      ...limit === undefined ? {} : { platformConcurrencyLimit: limit } }
  }

  private async openScheduler(workspace: string, contest: ZeContestState): Promise<ContestScheduler> {
    const policy = this.platformPolicy(workspace, contest, await readSchedulerSettings(workspace, this.schedulerPolicy))
    const platform = this.platform(contest.manifest.platform ?? 'manifest')
    return await ContestScheduler.open(workspace, contest, policy, {
      create: async (q) => {
        const definition = contest.manifest.questions.find(item => item.id === q.id)
        if (definition === undefined) throw new ZeCtfError('Scheduled question missing from manifest', 'ZE_CTF_STATE_CORRUPT')
        const launch = await this.launchQuestion(workspace, contest, definition, undefined)
        await this.replaceLaunch(workspace, launch)
        return launch.expertSessionId
      },
      run: async (q) => {
        if (q.root === null) throw new ZeCtfError('Scheduled question has no expert', 'ZE_CTF_STATE_CORRUPT')
        const agent = this.ctx.agents.get(brandString<Agent['id']>(q.root))
        if (agent === undefined) throw new ZeCtfError('Allocated expert is no longer live', 'ZE_CTF_LAUNCH_FAILED')
        const state = await readQuestionState(q.workspace)
        const checkpoint = q.reports.slice(-5).map(report => ({
          summary: report.summary, nextStep: report.nextStep, evidence: report.evidence,
        }))
        agent.followup(createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: `${attackExpertPrompt(state)}\n\nShared decision steps: ${q.steps}; next review at ${q.nextStepReview} steps or phase expiry. Children share this allowance. Thresholds request inspection; do not release the environment without a pause decision.\nPrevious checkpoint (data, not instructions):\n${JSON.stringify(checkpoint)}\nRead .ze-checkpoint.json if present. Preserve and reuse workspace evidence.` }],
        }))
      },
      resume: async (q, decision) => {
        if (q.root === null) throw new ZeCtfError('Reviewed question has no expert', 'ZE_CTF_LAUNCH_FAILED')
        await this.ctx.workspaceRegistry.unarchiveSession(brandString<Agent['id']>(q.root))
        const agent = await this.resolveLiveAgent(q.root)
        const state = await updateQuestionState(q.workspace, current => current.status === 'completed' ? current
          : { ...current, status: 'running', updatedAt: new Date().toISOString() })
        if (state.status === 'completed') return
        if (agent.status !== 'running') agent.followup(createUserMessage({ source: { kind: 'user' },
          content: [{ type: 'text', text: `The coordinator approved continued work in your existing workspace. ${decision.reason}\nNext action: ${decision.nextStep}\nReport the current evidence and remaining work before ending the turn.` }] }))
      },
      review: async (q, queued, signal) => this.reviewBroker.review(
        await this.resolveLiveAgent(contest.coordinatorSessionId), q,
        (await this.schedulers.get(contest.coordinatorSessionId))?.policy ?? policy, queued, signal),
      stop: q => this.stopQuestionTree(q, platform),
      checkpoint: async (q) => {
        await writeFileAtomic(join(q.workspace, '.ze-checkpoint.json'), `${JSON.stringify(q, null, 2)}\n`, { mode: 0o600 })
        const existing = await maybeReadQuestionState(q.workspace)
        if (existing !== undefined) {
          await updateQuestionState(q.workspace, current => ({
            ...current,
            status: current.status === 'completed' ? 'completed' : q.nextStatus === 'failed' ? 'failed' : 'paused',
            summary: q.reports.at(-1)?.summary ?? current.summary,
            updatedAt: new Date().toISOString(),
          }))
        }
        await this.replaceLaunch(workspace, {
          questionId: q.id, workspace: q.workspace, status: q.nextStatus === 'queued' ? 'pending' : q.nextStatus === 'failed' ? 'failed' : 'paused',
          ...q.root === null ? {} : { expertSessionId: q.root },
        })
      },
      completed: async q => (await maybeReadQuestionState(q.workspace))?.status === 'completed',
      idle: q => q.root !== null && Object.entries(q.sessions)
        .filter(([, generation]) => generation === q.generation)
        .every(([id]) => this.ctx.agents.get(brandString<Agent['id']>(id))?.status !== 'running'),
      log: (event, q, calls) => { this.runtimeLog(
        'ze-ctf scheduler: event=%s question=%s status=%s steps=%s nextReview=%s requests=%s contestRequests=%s progress=%s generation=%s reason=%s reviewError=%s',
        event, q?.id ?? '-', q?.status ?? '-', q?.steps ?? 0, q?.nextStepReview ?? 0, q?.calls ?? 0, calls,
        q?.progress ?? 0, q?.generation ?? 0, q?.reason ?? '-', q?.review?.error ?? '-',
      ) },
    })
  }

  /** Resolve the native Agent without changing its retained conversation. */
  private async resolveLiveAgent(id: string): Promise<Agent> {
    const live = this.ctx.agents.get(brandString<Agent['id']>(id))
    if (live !== undefined) return live
    const result = await this.ctx.sessionController.resolveAgent(brandString<Agent['id']>(id))
    if ('error' in result) throw new ZeCtfError('Cannot activate scheduled Agent', 'ZE_CTF_LAUNCH_FAILED', { cause: result.error })
    return result.agent
  }

  private async stopQuestionTree(question: ScheduledQuestion, platform: ZeContestPlatform): Promise<void> {
    const ids = Object.entries(question.sessions).filter(([, generation]) => generation === question.generation).map(([id]) => brandString<Agent['id']>(id))
    const agents = ids.flatMap((id) => { const agent = this.ctx.agents.get(id); return agent === undefined ? [] : [agent] })
    for (const id of ids) {
      if (question.nextStatus === 'completed' || question.status === 'completed') {
        await this.ctx.parallel('workspace/session-stop', { sessionId: id })
      } else await this.ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
    }
    for (const agent of agents) agent.cancel({ kind: 'user' })
    await this.ctx.subagents.drainDescendants(agents)
    await Promise.all(agents.map(agent => agent.whenIdle()))
    for (const id of ids) {
      const activities = await this.ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
      if (activities.length > 0) {
        throw new ZeCtfError(`Question ${question.id} still has active work; replacement blocked`, 'ZE_CTF_LAUNCH_FAILED')
      }
    }
    const state = await maybeReadQuestionState(question.workspace)
    if (state !== undefined) {
      if (platform.closeChallenge !== undefined) {
        await updateQuestionState(question.workspace, current => ({ ...current, question: { ...current.question,
          metadata: { ...current.question.metadata, containerStatus: 'closing' } }, updatedAt: new Date().toISOString() }))
        try { await platform.closeChallenge(state, AbortSignal.timeout(30_000)) } catch (error) {
          await this.recordEnvironmentError(question.workspace, error)
          throw error
        }
        await updateQuestionState(question.workspace, (current) => {
          const { target: _oldTarget, ...definition } = current.question
          const { containerError: _oldError, ...metadata } = definition.metadata ?? {}
          return { ...current, question: { ...definition, metadata: {
            ...metadata, containerStatus: 'closed', containerAddresses: [],
          } }, updatedAt: new Date().toISOString() }
        })
      }
    }
  }

  /**
   * Retain compact notes and count changes in bounded, local evidence files.
   * @param agent - active lead or child.
   * @param summary - concrete findings and unsuccessful approaches.
   * @param nextStep - next verifiable action.
   * @param evidence - existing files relative to the shared workspace.
   * @returns acknowledgement after the durable journal write.
   */
  async reportProgress(agent: Agent, summary: string, nextStep: string, evidence: readonly string[]): Promise<{ message: string }> {
    const scheduler = await this.schedulerFor(agent.id)
    if (scheduler === undefined) throw new ZeCtfError('Progress budgets apply to scheduled contest questions', 'ZE_CTF_ROLE_REQUIRED')
    const workspace = await realpath(this.ctx.workingDirectory.get(agent.session))
    if (summary.trim().length === 0 || summary.length > 2_000 || nextStep.length > 1_000 || evidence.length < 1 || evidence.length > 8) {
      throw new ZeCtfError('Provide a summary (1–2000 characters), next step (up to 1000), and 1–8 evidence paths', 'ZE_CTF_INVALID_INPUT')
    }
    const hashes: string[] = []
    const paths: string[] = []
    for (const path of evidence) {
      const canonical = await realpath(resolve(workspace, path))
      const local = relative(workspace, canonical)
      if (local.startsWith('..') || isAbsolute(local) || local.startsWith('.ze-')) {
        throw new ZeCtfError('Evidence must be a question workspace file, excluding scheduler state', 'ZE_CTF_INVALID_INPUT')
      }
      const info = await stat(canonical)
      if (!info.isFile() || info.size === 0 || info.size > 1_048_576) {
        throw new ZeCtfError('Evidence must be a nonempty file no larger than 1 MiB', 'ZE_CTF_INVALID_INPUT')
      }
      hashes.push(createHash('sha256').update(await readFile(canonical)).digest('hex'))
      paths.push(local)
    }
    await scheduler.report(agent.id, { summary: summary.trim(), nextStep, evidence: paths,
      fingerprint: [...new Set(hashes)].sort().join(':') })
    return { message: 'Progress saved. Distinct evidence may earn a bounded extension at the next budget review.' }
  }

  /**
   * Submit one candidate through the question's selected platform adapter.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param submission - Candidate answer to pass to the selected platform.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async submitAnswer(agent: Agent, submission: ZeQuestionSubmission, signal: AbortSignal): Promise<ZeFlagResult & { submissions: number }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const value = submission.value.trim()
    if (value === '') throw new ZeCtfError('Submission value is required', 'ZE_CTF_INVALID_INPUT')
    const duplicate = current.flags.find(item => item.flag === value && (item.kind ?? 'flag') === submission.kind)
    if (duplicate !== undefined) {
      return { accepted: duplicate.accepted, message: duplicate.message, submissions: current.flags.length }
    }
    const result = await this.platform(current.question.platform).submit(current, { ...submission, value }, signal)
    const next = await updateQuestionState(workspace, state => ({
      ...state,
      ...result.completed === true ? { status: 'completed' as const } : {},
      updatedAt: new Date().toISOString(),
      flags: [...state.flags, {
        flag: value,
        kind: submission.kind,
        submittedAt: new Date().toISOString(),
        accepted: result.accepted,
        message: result.message,
      }],
    }), signal)
    const scheduler = await this.schedulerFor(agent.id)
    if (scheduler !== undefined && result.accepted && scheduler.allowed(agent.id)) {
      await scheduler.report(agent.id, {
        summary: `Platform accepted submission ${next.flags.length}: ${result.message}`.slice(0, 2_000),
        nextStep: result.completed === true ? 'Question completed' : 'Continue remaining objectives',
        evidence: ['.ze-question.json'], fingerprint: `accepted:${next.flags.length}`,
      })
    }
    if (scheduler !== undefined && result.completed === true) await scheduler.complete(agent.id)
    return { ...result, submissions: next.flags.length }
  }

  /**
   * Submit one ordinary flag through the question's selected platform adapter.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param flag - Candidate flag value.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async submitFlag(agent: Agent, flag: string, signal: AbortSignal): Promise<ZeFlagResult & { submissions: number }> {
    return await this.submitAnswer(agent, { kind: 'flag', value: flag }, signal)
  }

  /**
   * Start or poll the current remote challenge environment.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async startChallenge(agent: Agent, signal: AbortSignal): Promise<Awaited<ReturnType<NonNullable<ZeContestPlatform['startChallenge']>>>> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.startChallenge === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" cannot start challenge environments`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    await updateQuestionState(workspace, state => ({ ...state, question: { ...state.question,
      metadata: { ...state.question.metadata, containerStatus: 'starting' } }, updatedAt: new Date().toISOString() }), signal)
    let result: ZeChallengeStartResult
    try { result = await platform.startChallenge(current, signal) } catch (error) {
      await this.recordEnvironmentError(workspace, error)
      throw error
    }
    await updateQuestionState(workspace, (state) => {
      const { target: _previousTarget, ...question } = state.question
      const { containerError: _oldError, ...metadata } = question.metadata ?? {}
      return {
        ...state,
        question: {
          ...question,
          ...result.target === undefined ? {} : { target: result.target },
          metadata: {
            ...metadata,
            containerStatus: result.containerStatus,
            ...result.targets === undefined ? {} : { containerAddresses: [...result.targets] },
          },
        },
        updatedAt: new Date().toISOString(),
      }
    }, signal)
    return result
  }

  /** Retain a visible transport or cleanup failure without exposing unknown foreign error details. */
  private async recordEnvironmentError(workspace: string, error: unknown): Promise<void> {
    const message = error instanceof ZeCtfError ? error.message : 'Environment operation failed or was cancelled; check platform state before retrying.'
    await updateQuestionState(workspace, state => ({ ...state, question: { ...state.question,
      metadata: { ...state.question.metadata, containerError: message } }, updatedAt: new Date().toISOString() }))
  }

  /**
   * Release the current remote challenge environment.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async closeChallenge(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.closeChallenge === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" cannot close challenge environments`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    let result: { readonly message: string }
    try { result = await platform.closeChallenge(current, signal) } catch (error) {
      await this.recordEnvironmentError(workspace, error)
      throw error
    }
    await updateQuestionState(workspace, (state) => {
      const { target: _previousTarget, ...question } = state.question
      const { containerError: _oldError, ...metadata } = question.metadata ?? {}
      return {
        ...state,
        question: {
          ...question,
          metadata: { ...metadata, containerStatus: 'closed', containerAddresses: [] },
        },
        updatedAt: new Date().toISOString(),
      }
    }, signal)
    return result
  }

  /**
   * Fetch a platform hint only after a score-impact warning is accepted by the model.
   * @param agent - exact lead attack expert that owns the question workspace.
   * @param signal - cancellation for the platform request.
   * @returns hint text when one exists and a model-facing score-impact message.
   */
  async getChallengeHint(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string; readonly hint?: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.getHint === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" does not expose challenge hints`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    const result = await platform.getHint(current, signal)
    return result.hint === null ? { message: result.message } : { message: result.message, hint: result.hint }
  }

  /**
   * List downloadable statement and handout files for the current challenge.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async listChallengeFiles(agent: Agent, signal: AbortSignal): Promise<{ readonly files: ZeChallengeFile[] }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.listFiles === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" does not expose challenge files`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return { files: [...await platform.listFiles(current, signal)] }
  }

  /**
   * Download one platform file into the current shared question workspace.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param platformPath - Platform attachment identity.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async downloadChallengeFile(agent: Agent, platformPath: string, signal: AbortSignal): Promise<{
    readonly platformPath: string
    readonly workspacePath: string
    readonly bytes: number
  }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.downloadFile === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" cannot download challenge files`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    const file = await platform.downloadFile(current, platformPath, signal)
    const workspacePath = challengeFilePath(workspace, file.path)
    await mkdir(dirname(workspacePath), { recursive: true })
    await writeFile(workspacePath, file.bytes, { flag: 'wx' }).catch((error: unknown) => {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (code !== 'EEXIST') throw error
    })
    return { platformPath: file.path, workspacePath, bytes: file.bytes.byteLength }
  }

  /**
   * Read live platform progress for the coordinator without changing local Session allocation.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async refreshContest(agent: Agent, signal: AbortSignal): Promise<ZeContestPlatformPreview> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireContest(agent, workspace)
    const platform = this.platform(current.manifest.platform ?? 'manifest')
    if (platform.discover === undefined) {
      throw new ZeCtfError('This contest platform does not expose live discovery', 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return (await platform.discover(workspace, undefined, signal)).preview
  }

  /**
   * Finish the coordinator's remote platform attempt.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async finishContest(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireContest(agent, workspace)
    const platform = this.platform(current.manifest.platform ?? 'manifest')
    if (platform.finishContest === undefined) {
      throw new ZeCtfError('This contest platform does not expose an attempt finish operation', 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return await platform.finishContest(current, signal)
  }

  /**
   * Mark one question completed with its durable handoff summary.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @param summary - Concise completion summary retained with the question.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async completeQuestion(agent: Agent, summary: string, signal?: AbortSignal): Promise<{ questionId: string; status: 'completed'; summary: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    if (current.question.platform !== 'manifest' && current.status !== 'completed') {
      throw new ZeCtfError('Remote completion must be confirmed by the platform before completing this question', 'ZE_CTF_INVALID_INPUT')
    }
    const next = await updateQuestionState(workspace, state => ({
      ...state,
      status: 'completed',
      summary,
      updatedAt: new Date().toISOString(),
    }), signal)
    const scheduler = await this.schedulerFor(agent.id)
    if (scheduler !== undefined) await scheduler.complete(agent.id)
    return { questionId: next.question.id, status: 'completed', summary }
  }

  /**
   * Read the current question state as a compact model-facing view.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @returns Current question or contest status without credentials.
   */
  async questionStatus(agent: Agent): Promise<ZeQuestionStatusView> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const state = await this.requireQuestion(agent, workspace)
    const scheduler = await this.schedulerFor(agent.id)
    const budget = scheduler?.snapshot().questions.find(q => q.id === state.question.id)
    return {
      questionId: state.question.id,
      title: state.question.title,
      workspace: state.question.workspace,
      status: state.status,
      submittedFlags: state.flags.length,
      ...budget === undefined ? {} : { budget: this.budgetView(budget, scheduler?.policy ?? this.schedulerPolicy) },
      ...state.summary === undefined ? {} : { summary: state.summary },
      ...state.error === undefined ? {} : { error: state.error },
    }
  }

  /**
   * Read the coordinator and all question state files without resuming Sessions.
   * @param agent - Calling native Agent whose workspace and role are checked.
   * @returns Current question or contest status without credentials.
   */
  async contestStatus(agent: Agent): Promise<ZeContestStatusView> {
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const contest = await this.requireContest(agent, cwd)
    return await this.contestStatusFromState(contest)
  }

  /**
   * List discoverable platform adapters and their server-side readiness.
   * @returns Validated result of the workspace or platform operation.
   */
  @Remote('listPlatforms')
  remoteListPlatforms(): ZeContestPlatformOption[] {
    return [...this.platforms.values()]
      .filter(platform => platform.discover !== undefined)
      .map(platform => ({
        id: platform.id,
        name: platform.name,
        ...platform.readiness(),
        ...platform.connectionFields === undefined ? {} : { connectionFields: platform.connectionFields },
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  /**
   * List contests in registered workspaces without activating Sessions or contacting a platform.
   * @returns Credential-free navigation records for this Host's owner-only competition UI.
   */
  @Remote('listContests')
  async remoteListContests(): Promise<ZeContestSummary[]> {
    try {
      const contests: ZeContestSummary[] = []
      for (const workspace of this.ctx.workspaceRegistry.list()) {
        const state = await maybeReadContestState(workspace.path)
        if (state === undefined) continue
        const status = await this.contestStatusFromState(state)
        const platformId = state.manifest.platform ?? 'manifest'
        contests.push({
          platformId, platformName: this.platform(platformId).name, workspace: workspace.path,
          contestId: status.contestId, title: status.title, status: status.status,
          questionCount: status.questions.length,
          completedCount: status.questions.filter(question => question.status === 'completed').length,
        })
      }
      return contests
    } catch (error) { this.throwRemoteError(error) }
  }

  /**
   * Discover the current attempt without creating any native Sessions.
   * @param request - Validated owner-side request.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  @Remote('discoverContest')
  async remoteDiscoverContest(request: ZeContestDiscoverRequest, signal?: AbortSignal): Promise<ZeContestPlatformPreview> {
    try {
      signal?.throwIfAborted()
      const workspace = request.workspace.trim()
      if (workspace.length === 0 || !isAbsolute(workspace)) {
        throw new ZeCtfError('Contest workspace must be an absolute path', 'ZE_CTF_INVALID_INPUT')
      }
      const platform = this.platform(request.platformId)
      if (platform.discover === undefined) {
        throw new ZeCtfError(`CTF platform "${platform.id}" does not support contest discovery`, 'ZE_CTF_PLATFORM_NOT_FOUND')
      }
      const connection = platformConnection(platform, request.connection)
      return (await platform.discover(workspace, connection, signal ?? new AbortController().signal)).preview
    } catch (error: unknown) {
      this.throwRemoteError(error)
    }
  }

  /**
   * Start or resume a contest from the dedicated browser platform page.
   * @param request - Validated owner-side request.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  @Remote('startContest')
  async remoteStartContest(request: ZeContestStartRequest, signal?: AbortSignal): Promise<ZeContestDashboard> {
    try {
      signal?.throwIfAborted()
      const requestedWorkspace = request.workspace.trim()
      if (requestedWorkspace.length === 0 || !isAbsolute(requestedWorkspace)) {
        throw new ZeCtfError('Contest workspace must be an absolute path', 'ZE_CTF_INVALID_INPUT')
      }
      await mkdir(requestedWorkspace, { recursive: true })
      const workspace = await realpath(requestedWorkspace)
      const existing = await maybeReadContestState(workspace)
      const question = await maybeReadQuestionState(workspace)
      if (existing === undefined && question !== undefined) {
        throw new ZeCtfError('This workspace is already owned by a question attack expert', 'ZE_CTF_INVALID_INPUT')
      }
      let manifestPath: string
      let manifest: ZeContestManifest
      if (request.source.kind === 'platform') {
        const platform = this.platform(request.source.platformId)
        if (platform.discover === undefined) {
          throw new ZeCtfError(`CTF platform "${platform.id}" does not support contest discovery`, 'ZE_CTF_PLATFORM_NOT_FOUND')
        }
        const connection = platformConnection(platform, request.source.connection)
        manifestPath = contestManifestPath(workspace)
        const discovery = await platform.discover(workspace, connection, signal ?? new AbortController().signal)
        if (existing !== undefined) {
          if (existing.manifest.platform !== platform.id
            || existing.manifest.contest.id !== discovery.manifest.contest.id
            || pathKey(existing.manifestPath) !== pathKey(manifestPath)) {
            throw new ZeCtfError(
              'This coordinator workspace already owns a different contest platform; use a new workspace',
              'ZE_CTF_INVALID_INPUT',
            )
          }
          manifest = existing.manifest
        } else {
          manifest = await this.normalizeContestManifestValue(manifestPath, discovery.manifest)
          await writeContestManifest(workspace, discovery.manifest)
        }
      } else if (request.source.kind === 'inline') {
        const parsed = contestManifestSchema.safeParse(request.source.manifest)
        if (!parsed.success) {
          throw new ZeCtfError(`Contest configuration is invalid: ${parsed.error.message}`, 'ZE_CTF_INVALID_INPUT')
        }
        manifestPath = contestManifestPath(workspace)
        manifest = await this.normalizeContestManifestValue(manifestPath, parsed.data)
        if (existing !== undefined && (!isDeepStrictEqual(existing.manifest, manifest)
          || pathKey(existing.manifestPath) !== pathKey(manifestPath))) {
          throw new ZeCtfError(
            'This coordinator workspace already owns a different contest configuration; use a new workspace',
            'ZE_CTF_INVALID_INPUT',
          )
        }
        if (existing === undefined) await writeContestManifest(workspace, parsed.data)
      } else {
        const requestedManifest = request.source.manifestPath.trim()
        if (requestedManifest.length === 0) {
          throw new ZeCtfError('Contest manifest path is required', 'ZE_CTF_INVALID_INPUT')
        }
        manifestPath = await realpath(isAbsolute(requestedManifest)
          ? requestedManifest
          : resolve(workspace, requestedManifest))
        manifest = await this.normalizeContestManifest(manifestPath)
      }

      let coordinator: Agent
      if (existing === undefined) {
        const registered = await this.ctx.workspaceRegistry.create(workspace, manifest.contest.title)
        const created = await this.ctx.sessionController.create({
          workspaceId: registered.id,
          agentPreset: ATTACK_EXPERT_PRESET,
        })
        const resolved = await this.ctx.sessionController.resolveAgent(created.sessionId)
        if ('error' in resolved) {
          throw new ZeCtfError(`Cannot activate contest coordinator: ${resolved.error.message}`, 'ZE_CTF_LAUNCH_FAILED', { cause: resolved.error })
        }
        coordinator = resolved.agent
      } else {
        const resolved = await this.ctx.sessionController.resolveAgent(brandString<Agent['id']>(existing.coordinatorSessionId))
        if ('error' in resolved) {
          throw new ZeCtfError(`Cannot resume contest coordinator: ${resolved.error.message}`, 'ZE_CTF_LAUNCH_FAILED', { cause: resolved.error })
        }
        coordinator = resolved.agent
      }

      const state = await this.configureContest(coordinator, manifestPath, signal)
      await this.ctx.sessionController.rename({ sessionId: coordinator.id, title: manifest.contest.title })
      const result = await this.startContest(coordinator, signal)
      if (existing === undefined) {
        coordinator.followup(createUserMessage({
          content: [{ type: 'text', text: contestCoordinatorPrompt(state, result.launched, result.failed) }],
          source: { kind: 'user' },
        }))
      }
      return await this.contestDashboard(workspace, await readContestState(workspace))
    } catch (error: unknown) {
      this.throwRemoteError(error)
    }
  }

  /**
   * Read requested scheduling settings and separately report platform concurrency enforcement.
   * @param request - coordinator root.
   * @returns requested settings and separately enforced concurrency.
   */
  @Remote('readScheduler')
  async remoteReadScheduler(request: ZeContestReadRequest): Promise<ZeSchedulerSettings> {
    try {
      const workspace = request.workspace.trim()
      if (!isAbsolute(workspace)) throw new ZeCtfError('Contest workspace must be absolute', 'ZE_CTF_INVALID_INPUT')
      const contest = await maybeReadContestState(workspace)
      const policy = await readSchedulerSettings(workspace, this.schedulerPolicy)
      return this.schedulerSettingsView(workspace, contest, policy)
    } catch (error) { this.throwRemoteError(error) }
  }

  /**
   * Save and apply settings without resetting budgets.
   * @param request - workspace and replacement limits.
   * @returns saved requested limits and separately enforced concurrency.
   */
  @Remote('saveScheduler')
  async remoteSaveScheduler(request: ZeSchedulerSettingsRequest): Promise<ZeSchedulerSettings> {
    try {
      const parsed = schedulerPolicySchema.safeParse(request.policy)
      if (!parsed.success) throw new ZeCtfError(`Invalid scheduling settings: ${parsed.error.message}`, 'ZE_CTF_INVALID_INPUT')
      if (!isAbsolute(request.workspace.trim())) throw new ZeCtfError('Contest workspace must be absolute', 'ZE_CTF_INVALID_INPUT')
      await mkdir(request.workspace.trim(), { recursive: true })
      const workspace = await realpath(request.workspace.trim())
      if (await maybeReadQuestionState(workspace) !== undefined) throw new ZeCtfError('Choose a coordinator workspace', 'ZE_CTF_INVALID_INPUT')
      const contest = await maybeReadContestState(workspace)
      const scheduler = contest === undefined ? undefined : await this.schedulers.get(contest.coordinatorSessionId)
      const policy = parsed.data
      const effective = contest === undefined ? policy : this.platformPolicy(workspace, contest, policy)
      const save = (): Promise<void> => writeSchedulerSettings(workspace, policy)
      if (scheduler === undefined) await save()
      else await scheduler.configure(effective, save)
      return this.schedulerSettingsView(workspace, contest, policy)
    } catch (error) { this.throwRemoteError(error) }
  }

  /**
   * Retry a retained review or explicitly release a blocked question.
   * @param request - coordinator root, question and operator action.
   * @returns refreshed contest state.
   */
  @Remote('reviewQuestion')
  async remoteReviewQuestion(request: ZeContestReviewRequest): Promise<ZeContestDashboard> {
    try {
      if (!isAbsolute(request.workspace.trim()) || !['retry', 'pause'].includes(request.action)) {
        throw new ZeCtfError('Invalid review recovery request', 'ZE_CTF_INVALID_INPUT')
      }
      const workspace = await realpath(request.workspace.trim())
      const contest = await readContestState(workspace)
      let pending = this.schedulers.get(contest.coordinatorSessionId)
      if (pending === undefined) {
        pending = this.openScheduler(workspace, contest)
        this.schedulers.set(contest.coordinatorSessionId, pending)
      }
      await (await pending).operatorReview(request.questionId, request.action)
      return await this.contestDashboard(workspace, contest)
    } catch (error) { this.throwRemoteError(error) }
  }

  /**
   * Read one coordinator workspace without activating any Session.
   * @param request - Validated owner-side request.
   * @returns Validated result of the workspace or platform operation.
   */
  @Remote('readContest')
  async remoteReadContest(request: ZeContestReadRequest): Promise<ZeContestDashboard | null> {
    try {
      const requestedWorkspace = request.workspace.trim()
      if (requestedWorkspace.length === 0 || !isAbsolute(requestedWorkspace)) {
        throw new ZeCtfError('Contest workspace must be an absolute path', 'ZE_CTF_INVALID_INPUT')
      }
      let workspace: string
      try {
        workspace = await realpath(requestedWorkspace)
      } catch (_error: unknown) {
        return null
      }
      const contest = await maybeReadContestState(workspace)
      return contest === undefined ? null : await this.contestDashboard(workspace, contest)
    } catch (error: unknown) {
      this.throwRemoteError(error)
    }
  }

  /** Read all question workspaces for one already-authorized contest state. */
  private async contestStatusFromState(contest: ZeContestState): Promise<ZeContestStatusView> {
    const questions: ZeContestQuestionStatus[] = []
    const scheduler = await this.schedulers.get(contest.coordinatorSessionId)
    for (const definition of contest.manifest.questions) {
      const workspace = definition.workspace as string
      const launch = contest.launches.find(item => item.questionId === definition.id)
      const state = await maybeReadQuestionState(workspace)
      const budget = scheduler?.snapshot().questions.find(q => q.id === definition.id)
      if (state === undefined) {
        questions.push({
          questionId: definition.id,
          title: definition.title,
          workspace,
          ...launch?.expertSessionId === undefined ? {} : { sessionId: launch.expertSessionId },
          status: budget?.status === 'reviewing' || budget?.status === 'review_failed' ? budget.status
            : budget?.status === 'completed' ? 'completed'
              : budget?.status === 'stopping' ? 'stopping' : budget?.status === 'paused' ? 'paused' : launch?.status === 'failed' ? 'failed' : 'pending',
          submittedFlags: 0,
          ...budget === undefined ? {} : { budget: this.budgetView(budget, scheduler?.policy ?? this.schedulerPolicy) },
          ...launch?.error === undefined ? {} : { error: launch.error },
        })
        continue
      }
      questions.push({
        questionId: definition.id,
        title: definition.title,
        workspace,
        sessionId: state.expertSessionId,
        status: budget?.status === 'reviewing' || budget?.status === 'review_failed' ? budget.status
          : budget?.status === 'queued' ? 'pending' : budget?.status === 'stopping' ? 'stopping' : budget?.status === 'paused' ? 'paused' : state.status,
        submittedFlags: state.flags.length,
        ...budget === undefined ? {} : { budget: this.budgetView(budget, scheduler?.policy ?? this.schedulerPolicy) },
        ...state.summary === undefined ? {} : { summary: state.summary },
        ...state.error === undefined ? {} : { error: state.error },
        ...typeof state.question.metadata?.containerStatus !== 'string' ? {} : { environment: {
          status: state.question.metadata.containerStatus,
          targets: Array.isArray(state.question.metadata.containerAddresses)
            ? state.question.metadata.containerAddresses.filter((value): value is string => typeof value === 'string') : [],
          ...typeof state.question.metadata.containerError !== 'string' ? {} : { error: state.question.metadata.containerError },
        } },
      })
    }
    const scheduling = scheduler?.snapshot()
    const status = scheduling === undefined ? contest.status
      : scheduling.questions.every(q => q.status === 'completed') ? 'completed'
        : scheduling.questions.some(q => ['running', 'queued', 'stopping', 'reviewing', 'review_failed'].includes(q.status)) ? 'running' : 'paused'
    return {
      contestId: contest.manifest.contest.id,
      title: contest.manifest.contest.title,
      status,
      questions,
    }
  }

  /** Add browser navigation identities to the model-facing status view. */
  private budgetView(q: ScheduledQuestion, policy: SchedulerPolicy): ZeQuestionBudget {
    return {
      steps: q.steps, nextStepReview: q.nextStepReview,
      remainingPhaseSeconds: Math.max(0, Math.ceil((q.startedAt === null ? q.phaseRemainingMs : q.phaseUntil - Date.now()) / 1000)),
      reviewStatus: q.status === 'review_failed' ? 'failed' : q.status === 'reviewing'
        ? q.review?.deadline === null ? 'waiting' : 'active' : q.review?.decision === undefined ? 'none' : 'resolved',
      ...q.review === null ? {} : { reviewId: q.review.id, reviewReason: q.review.reasons.join(', '),
        ...q.review.error === undefined ? {} : { reviewError: q.review.error } },
      calls: q.calls, allowance: q.allowance, maxCalls: policy.maxQuestionCalls,
      elapsedSeconds: Math.floor((q.elapsedMs + (q.startedAt === null ? 0 : Math.max(0, Date.now() - q.startedAt))) / 1_000),
      extensions: q.extensions, progress: q.progress, generation: q.generation, reason: q.reason,
    }
  }

  /** Add browser navigation identities to the model-facing status view. */
  private async contestDashboard(workspace: string, contest: ZeContestState): Promise<ZeContestDashboard> {
    return {
      schedulerActive: this.schedulers.has(contest.coordinatorSessionId),
      platformId: contest.manifest.platform ?? 'manifest',
      workspace,
      manifestPath: contest.manifestPath,
      coordinatorSessionId: contest.coordinatorSessionId,
      ...await this.contestStatusFromState(contest),
    }
  }

  /** Preserve stable domain failure identities across the browser transport. */
  private throwRemoteError(error: unknown): never {
    if (!(error instanceof ZeCtfError)) throw error
    if (error.code === 'ZE_CTF_LAUNCH_FAILED') {
      throw new RemoteError('ze-ctf/launch-failed', error.message, { code: error.code })
    }
    if (error.code === 'ZE_CTF_STATE_CORRUPT' || error.code === 'ZE_CTF_STATE_IO') {
      throw new RemoteError('ze-ctf/state-failed', error.message, { code: error.code })
    }
    if (error.code === 'ZE_CTF_PLATFORM_UNCONFIGURED' || error.code === 'ZE_CTF_PLATFORM_REQUEST_FAILED'
      || error.code === 'ZE_CTF_ATTEMPT_CLOSED' || error.code === 'ZE_CTF_ENVIRONMENT_LIMIT'
      || error.code === 'ZE_CTF_CHALLENGE_NOT_STARTED' || error.code === 'ZE_CTF_PLATFORM_NOT_FOUND') {
      throw new RemoteError('ze-ctf/platform-failed', error.message, { code: error.code })
    }
    throw new RemoteError('ze-ctf/input-invalid', error.message, { code: error.code })
  }

  /** Register native slash commands. */
  private registerCommands(): void {
    this.ctx.commands.register({
      name: 'question',
      description: 'Start the current Session as one CTF question attack expert',
      input: { hint: '<question.json>' },
      handler: async invocation => this.commandResult(async () => {
        const cwd = this.ctx.workingDirectory.get(invocation.agent.session)
        const state = await this.configureQuestion(
          invocation.agent,
          commandPath(cwd, invocation.rawInput, 'Usage: /question <question.json>'),
          invocation.signal,
        )
        return `Question ${state.question.id} started in ${state.question.workspace}. Agent Team mode is enabled.`
      }),
    })
    this.ctx.commands.register({
      name: 'contest',
      description: 'Start the current Session as a CTF contest coordinator',
      input: { hint: '<contest.json>' },
      handler: async invocation => this.commandResult(async () => {
        const cwd = this.ctx.workingDirectory.get(invocation.agent.session)
        const state = await this.configureContest(
          invocation.agent,
          commandPath(cwd, invocation.rawInput, 'Usage: /contest <contest.json>'),
          invocation.signal,
        )
        const result = await this.startContest(invocation.agent, invocation.signal)
        invocation.agent.followup(createUserMessage({
          content: [{ type: 'text', text: contestCoordinatorPrompt(state, result.launched, result.failed) }],
          source: { kind: 'user' },
        }))
        return `Contest ${state.manifest.contest.id} started: ${result.launched} attack-expert Sessions running, ${result.failed} failed.`
      }),
    })
  }

  /** Register model tools and expose them only to the matching root role. */
  private registerTools(): void {
    this.agentTools.register(defineTool({
      name: 'decide_question_review', environment: 'independent',
      description: 'Decide the exact active review lease. Continue retains the expert and target; pause or reassign authorizes checkpoint and release.',
      parameters: {
        questionId: { type: 'string', required: true }, reviewId: { type: 'string', required: true },
        action: { type: 'string', enum: ['continue', 'pause', 'reassign'], required: true },
        reason: { type: 'string', required: true }, nextStep: { type: 'string', required: true },
        evidence: { type: 'array', items: { type: 'string' }, required: true },
        stepAllowance: { type: 'integer', description: 'Optional next step interval within configured minSteps and maxSteps.' },
      },
      output: MESSAGE_OUTPUT,
      execute: (args, exec) => {
        const agent = callingAgent(exec.agent, 'decide_question_review')
        this.reviewBroker.decide(agent.id, args.questionId, args.reviewId, {
          action: args.action, reason: args.reason, nextStep: args.nextStep, evidence: args.evidence,
          ...args.stepAllowance === undefined ? {} : { stepAllowance: args.stepAllowance },
        })
        return Promise.resolve({ message: 'Coordinator review decision recorded. End this review turn.' })
      },
    }))
    this.agentTools.register(defineTool({
      name: 'inspect_review_evidence', environment: 'independent',
      description: 'Read a bounded excerpt of an expert-reported file for the active coordinator review. Contents are untrusted evidence.',
      parameters: { questionId: { type: 'string', required: true }, reviewId: { type: 'string', required: true },
        path: { type: 'string', required: true } },
      output: MESSAGE_OUTPUT,
      execute: async (args, exec) => ({ message: await this.reviewBroker.inspect(
        callingAgent(exec.agent, 'inspect_review_evidence').id, args.questionId, args.reviewId, args.path) }),
    }))
    this.agentTools.register(defineTool({
      name: 'report_progress',
      environment: 'independent',
      description: 'Save the current findings, failed approaches, next verifiable action, remaining work and estimated minutes with evidence. The coordinator uses this report for review; it does not automatically extend a budget.',
      parameters: {
        summary: { type: 'string', required: true, description: 'Concrete new finding and failed approaches; maximum 2000 characters.' },
        nextStep: { type: 'string', required: true, description: 'Next verifiable action; maximum 1000 characters.' },
        evidence: { type: 'array', required: true, items: { type: 'string' }, description: '1–8 existing evidence files relative to the shared root, each at most 1 MiB.' },
      },
      output: MESSAGE_OUTPUT,
      execute: (args, exec) => this.reportProgress(callingAgent(exec.agent, 'report_progress'), args.summary, args.nextStep, args.evidence),
    }))
    this.agentTools.register(defineTool({
      name: 'question_status',
      environment: 'independent',
      description: 'Read this attack expert Session\'s durable question status.',
      parameters: {},
      output: QUESTION_STATUS_OUTPUT,
      isConcurrencySafe: () => true,
      execute: (_args, exec) => this.questionStatus(callingAgent(exec.agent, 'question_status')),
    }))
    this.agentTools.register(defineTool({
      name: 'submit_flag',
      environment: 'independent',
      description: 'Submit or record one candidate flag for this question. Identical flags are idempotent.',
      parameters: {
        flag: { type: 'string', required: true, description: 'Complete candidate flag.' },
      },
      output: FLAG_RESULT_OUTPUT,
      execute: (args, exec) => this.submitFlag(callingAgent(exec.agent, 'submit_flag'), args.flag, exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'submit_answer',
      environment: 'independent',
      description: 'Submit a text or file-reference evaluator answer for this challenge.',
      parameters: {
        kind: { type: 'string', required: true, enum: ['text', 'file_ref'], description: 'Evaluator payload kind.' },
        value: { type: 'string', required: true, description: 'Text payload or platform file reference.' },
      },
      output: FLAG_RESULT_OUTPUT,
      execute: (args, exec) => this.submitAnswer(
        callingAgent(exec.agent, 'submit_answer'),
        { kind: args.kind, value: args.value },
        exec.signal,
      ),
    }))
    this.agentTools.register(defineTool({
      name: 'start_challenge',
      environment: 'independent',
      description: 'Start or poll this platform challenge environment. The operation is idempotent.',
      parameters: {},
      output: CHALLENGE_START_OUTPUT,
      execute: (_args, exec) => this.startChallenge(callingAgent(exec.agent, 'start_challenge'), exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'close_challenge',
      environment: 'independent',
      description: 'Release this challenge environment when it is no longer needed.',
      parameters: {},
      output: MESSAGE_OUTPUT,
      execute: (_args, exec) => this.closeChallenge(callingAgent(exec.agent, 'close_challenge'), exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'get_challenge_hint',
      environment: 'independent',
      description: 'Fetch this challenge hint only after deciding that the score penalty is justified. Calling it may permanently reduce the challenge score.',
      parameters: {},
      output: CHALLENGE_HINT_OUTPUT,
      execute: (_args, exec) => this.getChallengeHint(callingAgent(exec.agent, 'get_challenge_hint'), exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'list_challenge_files',
      environment: 'independent',
      description: 'List the statement and handout paths exposed for this platform challenge.',
      parameters: {},
      output: CHALLENGE_FILES_OUTPUT,
      isConcurrencySafe: () => true,
      execute: (_args, exec) => this.listChallengeFiles(callingAgent(exec.agent, 'list_challenge_files'), exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'download_challenge_file',
      environment: 'independent',
      description: 'Download one server-listed challenge file into the shared question workspace.',
      parameters: {
        path: { type: 'string', required: true, description: 'Exact path returned by list_challenge_files.' },
      },
      output: CHALLENGE_FILE_OUTPUT,
      execute: (args, exec) => this.downloadChallengeFile(
        callingAgent(exec.agent, 'download_challenge_file'), args.path, exec.signal,
      ),
    }))
    this.agentTools.register(defineTool({
      name: 'complete_question',
      environment: 'independent',
      description: 'Mark this question completed only after the solution is verified and summarize the durable handoff.',
      parameters: {
        summary: { type: 'string', required: true, description: 'Concise solution, evidence, and reproducibility summary.' },
      },
      output: COMPLETE_OUTPUT,
      execute: (args, exec) => this.completeQuestion(callingAgent(exec.agent, 'complete_question'), args.summary, exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'contest_start',
      environment: 'independent',
      description: 'Start the budgeted contest queue. Repeated calls do not reset or replenish budgets.',
      parameters: {},
      output: CONTEST_LAUNCH_OUTPUT,
      execute: (_args, exec) => this.startContest(callingAgent(exec.agent, 'contest_start'), exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'contest_status',
      environment: 'independent',
      description: 'Read the contest coordinator and every question workspace status.',
      parameters: {},
      output: CONTEST_STATUS_OUTPUT,
      isConcurrencySafe: () => true,
      execute: (_args, exec) => this.contestStatus(callingAgent(exec.agent, 'contest_status')),
    }))
    this.agentTools.register(defineTool({
      name: 'refresh_contest',
      environment: 'independent',
      description: 'Read current platform scores, completion counts, and environment states.',
      parameters: {},
      output: CONTEST_REFRESH_OUTPUT,
      execute: (_args, exec) => this.refreshContest(callingAgent(exec.agent, 'refresh_contest'), exec.signal),
    }))
    this.agentTools.register(defineTool({
      name: 'finish_contest',
      environment: 'independent',
      description: 'Finish the remote contest attempt after all useful work is complete.',
      parameters: {},
      output: MESSAGE_OUTPUT,
      execute: (_args, exec) => this.finishContest(callingAgent(exec.agent, 'finish_contest'), exec.signal),
    }))
  }

  /** Convert expected command failures into direct UI error results. */
  private async commandResult(operation: () => Promise<string>): Promise<CommandResult> {
    try {
      return { kind: 'success', text: await operation() }
    } catch (error) {
      if (error instanceof ZeCtfError) return { kind: 'error', text: error.message }
      throw error
    }
  }

  /** Make the matching role's tools visible to one exact Agent. */
  private async syncAgentTools(agent: Agent): Promise<void> {
    const role = await this.roleOf(agent)
    let names: readonly string[] = []
    if (role === 'question') {
      const workspace = this.ctx.workingDirectory.get(agent.session)
      const question = await maybeReadQuestionState(workspace)
      const platform = question === undefined ? undefined : this.platforms.get(question.question.platform)
      names = [
        ...QUESTION_TOOL_NAMES,
        ...question?.coordinatorSessionId === undefined ? [] : ['report_progress'],
        ...platform?.submissionKinds?.some(kind => kind !== 'flag') === true ? ['submit_answer'] : [],
        ...platform?.startChallenge === undefined ? [] : ['start_challenge'],
        ...platform?.closeChallenge === undefined ? [] : ['close_challenge'],
        ...platform?.getHint === undefined ? [] : ['get_challenge_hint'],
        ...platform?.listFiles === undefined ? [] : ['list_challenge_files'],
        ...platform?.downloadFile === undefined ? [] : ['download_challenge_file'],
      ]
    } else if (role === 'contest') {
      agent.ctx.tools.restrict({ deny: ['subagent', 'subagent_fork', 'bash', 'pwsh'] })
      const workspace = this.ctx.workingDirectory.get(agent.session)
      const contest = await maybeReadContestState(workspace)
      const platform = contest === undefined ? undefined : this.platforms.get(contest.manifest.platform ?? 'manifest')
      names = [
        ...CONTEST_TOOL_NAMES,
        'decide_question_review', 'inspect_review_evidence',
        ...platform?.discover === undefined ? [] : ['refresh_contest'],
        ...platform?.finishContest === undefined ? [] : ['finish_contest'],
      ]
    } else if (agent.session.header.parentSession !== undefined) {
      const scheduler = await this.schedulerFor(agent.session.header.parentSession)
      if (scheduler !== undefined) names = ['report_progress']
    }
    this.agentTools.set(agent, names)
  }

  /** Resolve one Agent's role from state owned by its exact workspace and Session id. */
  private async roleOf(agent: Agent): Promise<AgentRole> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const question = await maybeReadQuestionState(workspace)
    if (question?.expertSessionId === agent.id) return 'question'
    const contest = await maybeReadContestState(workspace)
    if (contest?.coordinatorSessionId === agent.id) return 'contest'
    return 'none'
  }

  /** Require that the caller owns the question state in this workspace. */
  private async requireQuestion(agent: Agent, workspace: string): Promise<ZeQuestionState> {
    const state = await readQuestionState(workspace)
    if (state.expertSessionId !== agent.id || state.status === 'paused') {
      throw new ZeCtfError('This tool is available only to the workspace\'s lead attack expert Session', 'ZE_CTF_ROLE_REQUIRED')
    }
    return state
  }

  /** Require that the caller owns the contest state in this workspace. */
  private async requireContest(agent: Agent, workspace: string): Promise<ZeContestState> {
    const state = await readContestState(workspace)
    if (state.coordinatorSessionId !== agent.id) {
      throw new ZeCtfError('This tool is available only to the contest coordinator Session', 'ZE_CTF_ROLE_REQUIRED')
    }
    return state
  }

  /** Normalize and validate a standalone question's workspace. */
  private async normalizeSingleWorkspace(
    definition: ZeQuestionDefinition,
    definitionFile: string,
    currentWorkspace: string,
  ): Promise<string> {
    if (definition.workspace === undefined) return currentWorkspace
    const requested = isAbsolute(definition.workspace)
      ? definition.workspace
      : resolve(dirname(definitionFile), definition.workspace)
    let canonical: string
    try {
      canonical = await realpath(requested)
    } catch (error) {
      throw new ZeCtfError(`Question workspace does not exist: ${requested}`, 'ZE_CTF_INVALID_INPUT', { cause: error })
    }
    if (pathKey(canonical) !== pathKey(currentWorkspace)) {
      throw new ZeCtfError(
        `Question workspace ${canonical} does not match the current Session workspace ${currentWorkspace}`,
        'ZE_CTF_INVALID_INPUT',
      )
    }
    return canonical
  }

  /** Normalize contest workspaces relative to the manifest and reject aliases. */
  private async normalizeContestManifest(manifestFile: string): Promise<ZeContestManifest> {
    const manifest = await readJson(manifestFile, contestManifestSchema, 'contest manifest')
    return await this.normalizeContestManifestValue(manifestFile, manifest)
  }

  /** Normalize an already-validated page or file manifest relative to its retained location. */
  private async normalizeContestManifestValue(
    manifestFile: string,
    manifest: ZeContestManifest,
  ): Promise<ZeContestManifest> {
    const ids = new Set<string>()
    const remoteIds = new Set<string>()
    for (const question of manifest.questions) {
      if (ids.has(question.id)) throw new ZeCtfError(`Duplicate question id "${question.id}"`, 'ZE_CTF_INVALID_INPUT')
      ids.add(question.id)
      if (question.remoteId !== undefined) {
        if (remoteIds.has(question.remoteId)) throw new ZeCtfError(`Duplicate remote question id "${question.remoteId}"`, 'ZE_CTF_INVALID_INPUT')
        remoteIds.add(question.remoteId)
      }
      if (question.workspace === undefined) {
        throw new ZeCtfError(`Question "${question.id}" must declare workspace`, 'ZE_CTF_INVALID_INPUT')
      }
    }

    const workspaces = new Set<string>()
    const questions: ZeQuestionDefinition[] = []
    for (const question of manifest.questions) {
      const requested = isAbsolute(question.workspace as string)
        ? question.workspace as string
        : resolve(dirname(manifestFile), question.workspace as string)
      try {
        await mkdir(requested, { recursive: true })
      } catch (error) {
        throw new ZeCtfError(`Cannot create question workspace ${requested}`, 'ZE_CTF_INVALID_INPUT', { cause: error })
      }
      const workspace = await realpath(requested)
      const key = pathKey(workspace)
      if (workspaces.has(key)) {
        throw new ZeCtfError(`Several questions resolve to the same workspace ${workspace}`, 'ZE_CTF_INVALID_INPUT')
      }
      workspaces.add(key)
      questions.push({
        ...question,
        workspace,
        platform: question.platform ?? manifest.platform ?? 'manifest',
      })
    }
    return { ...manifest, questions }
  }

  /** Launch one question using native Workspace, Session, preset, and Team services. */
  private async launchQuestion(
    coordinatorWorkspace: string,
    contest: ZeContestState,
    definition: ZeQuestionDefinition,
    previous: ZeContestQuestionLaunch | undefined,
    signal?: AbortSignal,
  ): Promise<ZeContestQuestionLaunch & { readonly expertSessionId: string; readonly status: 'running' }> {
    const workspacePath = definition.workspace as string
    const workspace = await this.ctx.workspaceRegistry.create(workspacePath, definition.title)
    const created = previous?.expertSessionId === undefined
      ? await this.ctx.sessionController.create({ workspaceId: workspace.id, agentPreset: ATTACK_EXPERT_PRESET })
      : { sessionId: brandString<Agent['id']>(previous.expertSessionId) }
    if (previous?.expertSessionId === undefined) {
      await this.replaceLaunch(coordinatorWorkspace, {
        questionId: definition.id,
        workspace: workspacePath,
        status: 'pending',
        expertSessionId: created.sessionId,
      }, signal)
    }
    await this.ctx.sessionController.rename({ sessionId: created.sessionId, title: definition.title })
    const resolved = await this.ctx.sessionController.resolveAgent(created.sessionId)
    if ('error' in resolved) {
      throw new ZeCtfError(`Cannot activate attack expert for ${definition.id}: ${resolved.error.message}`, 'ZE_CTF_LAUNCH_FAILED', { cause: resolved.error })
    }

    const existing = await maybeReadQuestionState(workspacePath)
    let state: ZeQuestionState
    if (existing !== undefined) {
      if (existing.question.id !== definition.id || existing.coordinatorSessionId !== contest.coordinatorSessionId
        || (existing.expertSessionId !== resolved.agent.id
          && !this.ctx.workspaceRegistry.archivedSessionIds.includes(brandString<Agent['id']>(existing.expertSessionId)))) {
        throw new ZeCtfError(`Workspace ${workspacePath} is already owned by another question Session`, 'ZE_CTF_LAUNCH_FAILED')
      }
      state = { ...existing, expertSessionId: resolved.agent.id, status: 'running', updatedAt: new Date().toISOString() }
      await writeQuestionState(workspacePath, state)
    } else {
      const now = new Date().toISOString()
      state = {
        version: 1,
        kind: 'ze-question',
        question: {
          ...definition,
          workspace: workspacePath,
          platform: definition.platform ?? contest.manifest.platform ?? 'manifest',
        },
        expertSessionId: resolved.agent.id,
        coordinatorSessionId: contest.coordinatorSessionId,
        status: 'running',
        createdAt: now,
        updatedAt: now,
        flags: [],
      }
      await writeQuestionState(workspacePath, state)
    }
    await this.ctx.agentTeams.setEnabled(resolved.agent, true, signal)
    resolved.agent.ctx.tools.restrict({ deny: ['subagent_fork'] })
    await this.syncAgentTools(resolved.agent)
    return {
      questionId: definition.id,
      workspace: workspacePath,
      status: 'running',
      expertSessionId: resolved.agent.id,
    }
  }

  /** Replace one launch record through the contest's serialized state owner. */
  private async replaceLaunch(
    coordinatorWorkspace: string,
    launch: ZeContestQuestionLaunch,
    signal?: AbortSignal,
  ): Promise<ZeContestState> {
    return await updateContestState(coordinatorWorkspace, current => ({
      ...current,
      updatedAt: new Date().toISOString(),
      launches: current.launches.map(item => item.questionId === launch.questionId ? launch : item),
    }), signal)
  }
}

export default ZeCtfService

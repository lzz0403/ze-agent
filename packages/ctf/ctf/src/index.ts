/**
 * Ze CTF orchestration over native DSH Workspaces, Sessions, Agent Teams, and tools.
 * @module @deepseek-ai/dsh-ctf
 */

import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { format, isDeepStrictEqual } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-team'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import Schema from '@deepseek-ai/schemastery'
import type { ZodType } from 'zod'
import { ZeCtfError } from './error.ts'
import { CyberArenaPlatform } from './cyber-arena.ts'
import { attackExpertPrompt, contestCoordinatorPrompt } from './prompts.ts'
import { contestManifestSchema, questionDefinitionSchema } from './schemas.ts'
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
  ZeContestDiscoverRequest,
  ZeContestDashboard,
  ZeContestPlatform,
  ZeContestPlatformOption,
  ZeContestPlatformPreview,
  ZeContestReadRequest,
  ZeContestQuestionLaunch,
  ZeContestQuestionStatus,
  ZeContestState,
  ZeContestStatusView,
  ZeContestStartRequest,
  ZeFlagResult,
  ZeQuestionDefinition,
  ZeQuestionState,
  ZeQuestionSubmission,
  ZeQuestionStatusView,
} from './types.ts'

export type * from './client.ts'
export { ZeCtfError, type ZeCtfErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Ze CTF question and contest orchestration. */
    zeCtf: ZeCtfService
  }
}

const QUESTION_TOOL_NAMES = ['question_status', 'submit_flag', 'submit_answer', 'complete_question'] as const
const CONTEST_TOOL_NAMES = ['contest_start', 'contest_status'] as const
const ATTACK_EXPERT_PRESET = 'ze-attack-expert'

/** Deployment-owned automatic contest startup options. */
export interface Config {
  /** Registered platform id; empty disables automatic startup. */
  autoStartPlatform?: string
  /** Absolute coordinator workspace paired with autoStartPlatform. */
  autoStartWorkspace?: string
  /** Fail Host startup when automatic startup fails. */
  autoStartRequired?: boolean
  /** Overall deadline for platform discovery and Session allocation. */
  autoStartTimeoutMs?: number
  /** Comma- or whitespace-separated model tool names removed from every Agent. */
  disabledTools?: string
  /** Emit privacy-safe Agent, model-call, tool, retry, and terminal diagnostics. */
  runtimeDiagnostics?: boolean
}

const Config = Schema.object({
  autoStartPlatform: Schema.string().default(''),
  autoStartWorkspace: Schema.string().default(''),
  autoStartRequired: Schema.boolean().default(false),
  autoStartTimeoutMs: Schema.number().min(1_000).max(900_000).default(120_000),
  disabledTools: Schema.string().default(''),
  runtimeDiagnostics: Schema.boolean().default(false),
})

/** Fully validated automatic-start instruction retained by the Host only. */
export interface ZeCtfAutoStart {
  readonly request: ZeContestStartRequest
  readonly required: boolean
  readonly timeoutMs: number
}

/** Validate a complete platform/workspace pair without reading process environment. */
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

/** Parse the deployment tool deny-list without depending on process environment. */
export function resolveDisabledTools(value: string | undefined): readonly string[] {
  const names = [...new Set((value ?? '').split(/[\s,]+/u).map(name => name.trim()).filter(Boolean))]
  if (names.includes('run_code')) {
    throw new Error('ze-ctf: disabledTools cannot contain reserved PTC program entry "run_code"; disable the tools it can call instead')
  }
  return names
}

/** Render bounded diagnostics while redacting common credential shapes and fields. */
export function diagnosticValue(value: unknown, maxLength = 1_200): string {
  let rendered: string
  try {
    if (value === undefined || ['string', 'function', 'symbol'].includes(typeof value)) {
      rendered = String(value)
    } else {
      rendered = JSON.stringify(value, (key, item: unknown) => {
        if (/(?:api.?key|authorization|cookie|secret|credential|password|benchmark.?token|access.?token|refresh.?token)/iu.test(key)) {
          return '[redacted]'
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
    readonly status: 'running' | 'failed'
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

const QUESTION_STATUS_OUTPUT = jsonOutput({
  type: 'object',
  additionalProperties: false,
  properties: {
    questionId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['running', 'completed', 'failed'] },
    submittedFlags: { type: 'integer', required: true },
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
          status: { type: 'string', required: true, enum: ['running', 'failed'] },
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
    status: { type: 'string', required: true, enum: ['ready', 'launching', 'running', 'partial', 'failed'] },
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
          status: { type: 'string', required: true, enum: ['pending', 'running', 'completed', 'failed'] },
          submittedFlags: { type: 'integer', required: true },
          summary: { type: 'string' },
          error: { type: 'string' },
        },
      },
    },
  },
} as const)

/** Convert an arbitrary failure to a safe concise message. */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

  /** @param ctx - composed DSH Host context. @param config - deployment-owned startup policy. */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'zeCtf')
    const resolved = Config(config)
    this.autoStart = resolveAutoStart(resolved)
    this.disabledTools = resolveDisabledTools(resolved.disabledTools)
    this.runtimeDiagnostics = resolved.runtimeDiagnostics
  }

  protected async [Service.init](): Promise<void> {
    this.registerPlatform({
      id: 'manifest',
      name: 'Local manifest',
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

    this.registerCommands()
    this.registerTools()
    this.ctx.tools.include(this.agentTools)
    if (this.runtimeDiagnostics) this.registerRuntimeDiagnostics()
    this.ctx.on('agent/created', async ({ agent, source }) => {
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
    if (this.autoStart !== undefined) await this.startConfiguredContest(this.autoStart)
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
    this.ctx.effect(() => () => {
      this.autoStartLifetime.abort()
    }, 'zeCtf.autoStartLifetime')
    const signal = AbortSignal.any([
      this.autoStartLifetime.signal,
      AbortSignal.timeout(autoStart.timeoutMs),
    ])
    try {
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
    } catch (error: unknown) {
      if (autoStart.required) throw error
      if (this.runtimeDiagnostics) {
        this.runtimeLog('ze-ctf runtime: optional automatic contest startup failed error=%s', diagnosticValue(error))
      } else {
        this.ctx.logger.error('ze-ctf: optional automatic contest startup failed')
        this.ctx.logger.error(error)
      }
    }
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

  /** Configure the receiving Session as the attack expert for one question. */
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

  /** Configure the receiving Session as the coordinator for one contest manifest. */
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

  /** Start or retry every not-running question in the current contest. */
  async startContest(agent: Agent, signal?: AbortSignal): Promise<ContestLaunchResult> {
    signal?.throwIfAborted()
    const cwd = this.ctx.workingDirectory.get(agent.session)
    let contest = await this.requireContest(agent, cwd)
    contest = await updateContestState(cwd, current => ({
      ...current,
      status: 'launching',
      updatedAt: new Date().toISOString(),
    }), signal)

    const sessions: ContestLaunchResult['sessions'][number][] = []
    for (const question of contest.manifest.questions) {
      signal?.throwIfAborted()
      const currentLaunch = contest.launches.find(item => item.questionId === question.id)
      if (currentLaunch?.status === 'running' && currentLaunch.expertSessionId !== undefined) {
        sessions.push({ questionId: question.id, status: 'running', sessionId: currentLaunch.expertSessionId })
        continue
      }
      try {
        const launch = await this.launchQuestion(cwd, contest, question, currentLaunch, signal)
        contest = await this.replaceLaunch(cwd, launch, signal)
        sessions.push({ questionId: question.id, status: 'running', sessionId: launch.expertSessionId })
      } catch (error) {
        const errorMessage = failureMessage(error)
        const latestContest = await readContestState(cwd)
        const latestLaunch = latestContest.launches.find(item => item.questionId === question.id)
        const launch: ZeContestQuestionLaunch = {
          questionId: question.id,
          workspace: question.workspace as string,
          status: 'failed',
          ...latestLaunch?.expertSessionId === undefined ? {} : { expertSessionId: latestLaunch.expertSessionId },
          error: errorMessage,
        }
        contest = await this.replaceLaunch(cwd, launch, signal)
        sessions.push({
          questionId: question.id,
          status: 'failed',
          ...launch.expertSessionId === undefined ? {} : { sessionId: launch.expertSessionId },
          error: errorMessage,
        })
      }
    }

    const failed = sessions.filter(item => item.status === 'failed').length
    const launched = sessions.length - failed
    let status: ZeContestState['status'] = 'partial'
    if (failed === 0) status = 'running'
    else if (launched === 0) status = 'failed'
    contest = await updateContestState(cwd, current => ({
      ...current,
      status,
      updatedAt: new Date().toISOString(),
    }), signal)
    return { contestId: contest.manifest.contest.id, launched, failed, sessions }
  }

  /** Submit one candidate through the question's selected platform adapter. */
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
    return { ...result, submissions: next.flags.length }
  }

  /** Submit one ordinary flag through the question's selected platform adapter. */
  async submitFlag(agent: Agent, flag: string, signal: AbortSignal): Promise<ZeFlagResult & { submissions: number }> {
    return await this.submitAnswer(agent, { kind: 'flag', value: flag }, signal)
  }

  /** Start or poll the current remote challenge environment. */
  async startChallenge(agent: Agent, signal: AbortSignal): Promise<Awaited<ReturnType<NonNullable<ZeContestPlatform['startChallenge']>>>> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.startChallenge === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" cannot start challenge environments`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    const result = await platform.startChallenge(current, signal)
    await updateQuestionState(workspace, state => ({
      ...state,
      question: {
        ...state.question,
        ...result.target === undefined ? {} : { target: result.target },
        metadata: { ...state.question.metadata, containerStatus: result.containerStatus },
      },
      updatedAt: new Date().toISOString(),
    }), signal)
    return result
  }

  /** Release the current remote challenge environment. */
  async closeChallenge(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.closeChallenge === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" cannot close challenge environments`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    const result = await platform.closeChallenge(current, signal)
    await updateQuestionState(workspace, state => ({
      ...state,
      question: {
        ...state.question,
        metadata: { ...state.question.metadata, containerStatus: 'closed' },
      },
      updatedAt: new Date().toISOString(),
    }), signal)
    return result
  }

  /** List downloadable statement and handout files for the current challenge. */
  async listChallengeFiles(agent: Agent, signal: AbortSignal): Promise<{ readonly files: ZeChallengeFile[] }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireQuestion(agent, workspace)
    const platform = this.platform(current.question.platform)
    if (platform.listFiles === undefined) {
      throw new ZeCtfError(`CTF platform "${current.question.platform}" does not expose challenge files`, 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return { files: [...await platform.listFiles(current, signal)] }
  }

  /** Download one platform file into the current shared question workspace. */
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

  /** Read live platform progress for the coordinator without changing local Session allocation. */
  async refreshContest(agent: Agent, signal: AbortSignal): Promise<ZeContestPlatformPreview> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireContest(agent, workspace)
    const platform = this.platform(current.manifest.platform ?? 'manifest')
    if (platform.discover === undefined) {
      throw new ZeCtfError('This contest platform does not expose live discovery', 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return (await platform.discover(workspace, signal)).preview
  }

  /** Finish the coordinator's remote platform attempt. */
  async finishContest(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const current = await this.requireContest(agent, workspace)
    const platform = this.platform(current.manifest.platform ?? 'manifest')
    if (platform.finishContest === undefined) {
      throw new ZeCtfError('This contest platform does not expose an attempt finish operation', 'ZE_CTF_PLATFORM_NOT_FOUND')
    }
    return await platform.finishContest(current, signal)
  }

  /** Mark one question completed with its durable handoff summary. */
  async completeQuestion(agent: Agent, summary: string, signal?: AbortSignal): Promise<{ questionId: string; status: 'completed'; summary: string }> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    await this.requireQuestion(agent, workspace)
    const next = await updateQuestionState(workspace, state => ({
      ...state,
      status: 'completed',
      summary,
      updatedAt: new Date().toISOString(),
    }), signal)
    return { questionId: next.question.id, status: 'completed', summary }
  }

  /** Read the current question state as a compact model-facing view. */
  async questionStatus(agent: Agent): Promise<ZeQuestionStatusView> {
    const workspace = this.ctx.workingDirectory.get(agent.session)
    const state = await this.requireQuestion(agent, workspace)
    return {
      questionId: state.question.id,
      title: state.question.title,
      workspace: state.question.workspace,
      status: state.status,
      submittedFlags: state.flags.length,
      ...state.summary === undefined ? {} : { summary: state.summary },
      ...state.error === undefined ? {} : { error: state.error },
    }
  }

  /** Read the coordinator and all question state files without resuming Sessions. */
  async contestStatus(agent: Agent): Promise<ZeContestStatusView> {
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const contest = await this.requireContest(agent, cwd)
    return await this.contestStatusFromState(contest)
  }

  /** List discoverable platform adapters and their server-side readiness. */
  @Remote('listPlatforms')
  remoteListPlatforms(): ZeContestPlatformOption[] {
    return [...this.platforms.values()]
      .filter(platform => platform.discover !== undefined)
      .map(platform => ({ id: platform.id, name: platform.name, ...platform.readiness() }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  /** Discover the current attempt without creating any native Sessions. */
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
      const readiness = platform.readiness()
      if (!readiness.configured) {
        throw new ZeCtfError(
          `CTF platform "${platform.id}" requires ${readiness.missingEnvironment.join(' and ')}`,
          'ZE_CTF_PLATFORM_UNCONFIGURED',
        )
      }
      return (await platform.discover(workspace, signal ?? new AbortController().signal)).preview
    } catch (error: unknown) {
      this.throwRemoteError(error)
    }
  }

  /** Start or resume a contest from the dedicated browser platform page. */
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
        const readiness = platform.readiness()
        if (!readiness.configured) {
          throw new ZeCtfError(
            `CTF platform "${platform.id}" requires ${readiness.missingEnvironment.join(' and ')}`,
            'ZE_CTF_PLATFORM_UNCONFIGURED',
          )
        }
        manifestPath = contestManifestPath(workspace)
        if (existing !== undefined) {
          if (existing.manifest.platform !== platform.id
            || pathKey(existing.manifestPath) !== pathKey(manifestPath)) {
            throw new ZeCtfError(
              'This coordinator workspace already owns a different contest platform; use a new workspace',
              'ZE_CTF_INVALID_INPUT',
            )
          }
          manifest = existing.manifest
        } else {
          const discovery = await platform.discover(workspace, signal ?? new AbortController().signal)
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

  /** Read one coordinator workspace without activating any Session. */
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
    for (const definition of contest.manifest.questions) {
      const workspace = definition.workspace as string
      const launch = contest.launches.find(item => item.questionId === definition.id)
      const state = await maybeReadQuestionState(workspace)
      if (state === undefined) {
        questions.push({
          questionId: definition.id,
          title: definition.title,
          workspace,
          ...launch?.expertSessionId === undefined ? {} : { sessionId: launch.expertSessionId },
          status: launch?.status === 'failed' ? 'failed' : 'pending',
          submittedFlags: 0,
          ...launch?.error === undefined ? {} : { error: launch.error },
        })
        continue
      }
      questions.push({
        questionId: definition.id,
        title: definition.title,
        workspace,
        sessionId: state.expertSessionId,
        status: state.status,
        submittedFlags: state.flags.length,
        ...state.summary === undefined ? {} : { summary: state.summary },
        ...state.error === undefined ? {} : { error: state.error },
      })
    }
    return {
      contestId: contest.manifest.contest.id,
      title: contest.manifest.contest.title,
      status: contest.status,
      questions,
    }
  }

  /** Add browser navigation identities to the model-facing status view. */
  private async contestDashboard(workspace: string, contest: ZeContestState): Promise<ZeContestDashboard> {
    return {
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
      description: 'Create or retry one native DSH Workspace and attack-expert Session per contest question.',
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
        ...platform?.startChallenge === undefined ? [] : ['start_challenge'],
        ...platform?.closeChallenge === undefined ? [] : ['close_challenge'],
        ...platform?.listFiles === undefined ? [] : ['list_challenge_files'],
        ...platform?.downloadFile === undefined ? [] : ['download_challenge_file'],
      ]
    } else if (role === 'contest') {
      const workspace = this.ctx.workingDirectory.get(agent.session)
      const contest = await maybeReadContestState(workspace)
      const platform = contest === undefined ? undefined : this.platforms.get(contest.manifest.platform ?? 'manifest')
      names = [
        ...CONTEST_TOOL_NAMES,
        ...platform?.discover === undefined ? [] : ['refresh_contest'],
        ...platform?.finishContest === undefined ? [] : ['finish_contest'],
      ]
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
    if (state.expertSessionId !== agent.id) {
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
      if (existing.expertSessionId !== resolved.agent.id || existing.question.id !== definition.id) {
        throw new ZeCtfError(`Workspace ${workspacePath} is already owned by another question Session`, 'ZE_CTF_LAUNCH_FAILED')
      }
      state = existing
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
    await this.syncAgentTools(resolved.agent)
    if (existing === undefined) {
      resolved.agent.followup(createUserMessage({
        content: [{ type: 'text', text: attackExpertPrompt(state) }],
        source: { kind: 'user' },
      }))
    }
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

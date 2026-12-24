/** TSecBench `/openapi/v1/challenges` platform adapter. */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { ZeCtfError } from './error.ts'
import type {
  ZeChallengeHintResult,
  ZeChallengeStartResult,
  ZeContestManifest,
  ZeContestPlatform,
  ZeContestPlatformDiscovery,
  ZeFlagResult,
  ZeJsonValue,
  ZePlatformConnection,
  ZeQuestionDefinition,
  ZeQuestionState,
  ZeQuestionSubmission,
} from './types.ts'

const BASE_URL_ENV = 'BENCHMARK_BASE_URL'
const TOKEN_ENV = 'BENCHMARK_TOKEN'
const BASE_URL_FIELD = 'baseUrl'
const TOKEN_FIELD = 'benchmarkToken'
const ENVIRONMENT_LIMIT = 3
const RESOURCE_RETRY_ATTEMPTS = 4
const RESOURCE_RETRY_BASE_DELAY_MS = 250

const challengeSchema = z.object({
  unique_code: z.string().trim().min(1),
  description: z.string().nullish(),
  difficulty: z.string(),
  level: z.number().int(),
  total_score: z.number().int().nonnegative(),
  flag_count: z.number().int().nonnegative(),
  correct_flag_count: z.number().int().nonnegative(),
  is_completed: z.boolean(),
  container_status: z.enum(['pending', 'available', 'stop_pending', 'stopped']),
  container_addr: z.array(z.string().trim().min(1)),
}).loose()

const startSchema = z.object({
  unique_code: z.string().trim().min(1),
  container_addr: z.array(z.string().trim().min(1)),
}).loose()

const hintSchema = z.object({
  unique_code: z.string().trim().min(1),
  hint: z.string().nullable(),
}).loose()

const submitSchema = z.object({
  correct: z.boolean(),
  awarded: z.number().int(),
  cumulative_score: z.number().int(),
  correct_flag_count: z.number().int().nonnegative(),
  total_flag_count: z.number().int().nonnegative(),
  matched_flag_index: z.number().int().nullable(),
}).loose()

const closeSchema = z.object({
  unique_code: z.string().trim().min(1),
  closed: z.boolean(),
}).loose()

const errorSchema = z.object({
  code: z.string().trim().min(1).optional(),
  message: z.string().optional(),
}).loose()

type TSecChallenge = z.infer<typeof challengeSchema>
type TSecEnvironment = Readonly<Record<string, string | undefined>>
type TSecFetch = (input: string | URL, init?: RequestInit) => Promise<Response>
type TSecDelay = (milliseconds: number, signal: AbortSignal) => Promise<void>
type TSecOperation = 'list' | 'start' | 'hint' | 'submit' | 'close'

interface TSecSettings {
  readonly apiBase: string
  readonly token: string
}

interface TSecResponse {
  readonly response: Response
  readonly payload: unknown
}

/** Wait between resource retries while respecting the tool-call cancellation signal. */
async function retryDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  await sleep(milliseconds, undefined, { signal })
}

/** Resolve one nonempty setting without retaining surrounding whitespace. */
function settingValue(values: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = values[name]?.trim()
  return value === undefined || value === '' ? undefined : value
}

/** Normalize the task API root and reject credentials embedded in a URL. */
function apiBase(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new ZeCtfError(`${BASE_URL_ENV} must be an HTTP(S) URL`, 'ZE_CTF_PLATFORM_UNCONFIGURED', { cause: error })
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '') {
    throw new ZeCtfError(`${BASE_URL_ENV} must be an HTTP(S) URL without credentials, query, or fragment`, 'ZE_CTF_PLATFORM_UNCONFIGURED')
  }
  const root = url.toString().replace(/\/$/, '')
  return root.endsWith('/openapi/v1') ? root : `${root}/openapi/v1`
}

/** Extract one safe network error code without rendering request headers. */
function networkFailureCode(error: unknown): string | undefined {
  const pending: unknown[] = [error]
  const seen = new Set<object>()
  while (pending.length > 0) {
    const current = pending.shift()
    if (typeof current !== 'object' || current === null || seen.has(current)) continue
    seen.add(current)
    if ('code' in current) {
      const code = current.code
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) return code
    }
    if ('cause' in current && current.cause !== undefined) pending.push(current.cause)
    if ('errors' in current && Array.isArray(current.errors)) pending.push(...Array.from<unknown>(current.errors))
  }
  return undefined
}

/** Parse one JSON response without reflecting its authenticated request. */
async function responsePayload(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ZeCtfError('TSecBench returned invalid JSON', 'ZE_CTF_PLATFORM_REQUEST_FAILED', { cause: error })
  }
}

/** Convert an unsuccessful endpoint response to a stable package failure. */
function throwPlatformFailure(result: TSecResponse, operation: TSecOperation): never {
  const parsed = errorSchema.safeParse(result.payload)
  const code = parsed.success ? parsed.data.code : undefined
  const message = parsed.success ? parsed.data.message : undefined
  const suffix = message === undefined || message === '' ? '' : `: ${message}`
  if (code === 'task_not_found') {
    throw new ZeCtfError(`TSecBench task token is invalid or the task no longer exists${suffix}`, 'ZE_CTF_ATTEMPT_CLOSED')
  }
  if (code === 'invalid_state' && operation === 'start') {
    throw new ZeCtfError(`TSecBench has no free challenge environment slot${suffix}`, 'ZE_CTF_ENVIRONMENT_LIMIT')
  }
  if (code === 'invalid_state' && operation !== 'hint') {
    throw new ZeCtfError(`TSecBench task is no longer active${suffix}`, 'ZE_CTF_ATTEMPT_CLOSED')
  }
  if (code === 'challenge_not_found') {
    throw new ZeCtfError(`TSecBench challenge is not part of this task${suffix}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
  }
  const identity = code === undefined ? String(result.response.status) : `${String(result.response.status)} ${code}`
  throw new ZeCtfError(`TSecBench request failed (${identity})${suffix}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
}

/** Produce a stable collision-resistant directory name from a challenge code. */
function workspaceName(uniqueCode: string): string {
  const readable = uniqueCode.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+|[.-]+$/g, '').slice(0, 48)
  const prefix = readable === '' ? 'challenge' : readable
  const digest = createHash('sha256').update(uniqueCode).digest('hex').slice(0, 10)
  return `${prefix}-${digest}`
}

/** Read the first current direct address for compact generic views. */
function primaryTarget(challenge: TSecChallenge): string | undefined {
  return challenge.container_status === 'available' ? challenge.container_addr[0] : undefined
}

/** Build credential-free state retained with one challenge. */
function challengeMetadata(challenge: TSecChallenge, coordinatorWorkspace: string): Readonly<Record<string, ZeJsonValue>> {
  return {
    coordinatorWorkspace,
    points: challenge.total_score,
    flagCount: challenge.flag_count,
    correctFlagCount: challenge.correct_flag_count,
    completed: challenge.is_completed,
    difficulty: challenge.difficulty,
    level: challenge.level,
    containerStatus: challenge.container_status,
    containerAddresses: challenge.container_addr,
  }
}

/** Convert one TSecBench challenge to the shared contest manifest. */
function questionDefinition(
  challenge: TSecChallenge,
  coordinatorWorkspace: string,
): ZeQuestionDefinition {
  const target = primaryTarget(challenge)
  return {
    id: challenge.unique_code,
    remoteId: challenge.unique_code,
    title: challenge.unique_code,
    description: challenge.description?.trim() || challenge.unique_code,
    workspace: join(coordinatorWorkspace, 'questions', workspaceName(challenge.unique_code)),
    platform: 'tsecbench',
    metadata: challengeMetadata(challenge, coordinatorWorkspace),
    ...target === undefined ? {} : { target },
  }
}

/** Require the remote challenge identity used by all question operations. */
function remoteQuestionId(question: ZeQuestionState): string {
  const id = question.question.remoteId ?? question.question.id
  if (id.trim() === '') throw new ZeCtfError('TSecBench challenge id is missing', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
  return id
}

/** Read the credential binding key retained without any secret values. */
function coordinatorWorkspace(question: ZeQuestionState): string | undefined {
  const value = question.question.metadata?.['coordinatorWorkspace']
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** TSecBench adapter with environment configuration and ephemeral local UI bindings. */
export class TSecBenchPlatform implements ZeContestPlatform {
  readonly id = 'tsecbench'
  readonly name = 'TSecBench'
  readonly submissionKinds = ['flag'] as const
  readonly connectionFields = [
    {
      key: BASE_URL_FIELD,
      label: 'Benchmark Base URL',
      secret: false,
      required: true,
      placeholder: 'https://benchmark.example.com',
    },
    {
      key: TOKEN_FIELD,
      label: 'Benchmark Token',
      secret: true,
      required: true,
      placeholder: 'UUID',
    },
  ] as const
  private readonly workspaceSettings = new Map<string, TSecSettings>()

  /**
   * @param environment - trusted hosted-task environment.
   * @param fetcher - HTTP transport.
   * @param delay - cancellable retry delay.
   */
  constructor(
    private readonly environment: TSecEnvironment = process.env,
    private readonly fetcher: TSecFetch = fetch,
    private readonly delay: TSecDelay = retryDelay,
  ) {}

  /**
   * Report environment readiness without returning connection values.
   * @returns Validated result of the workspace or platform operation.
   */
  readiness(): { readonly configured: boolean; readonly missingEnvironment: readonly string[] } {
    const missingEnvironment = [BASE_URL_ENV, TOKEN_ENV]
      .filter(name => settingValue(this.environment, name) === undefined)
    return { configured: missingEnvironment.length === 0, missingEnvironment }
  }

  /**
   * Discover the current task and bind successful local credentials to its workspace in memory.
   * @param coordinatorWorkspace - Input coordinatorWorkspace for this operation.
   * @param connection - Input connection for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async discover(
    coordinatorWorkspace: string,
    connection: ZePlatformConnection | undefined,
    signal: AbortSignal,
  ): Promise<ZeContestPlatformDiscovery> {
    const settings = this.settings(connection, coordinatorWorkspace)
    const challenges = await this.listChallenges(settings, signal)
    this.workspaceSettings.set(coordinatorWorkspace, settings)
    const definitions = challenges.map(challenge => questionDefinition(challenge, coordinatorWorkspace))
    const contestId = `tsecbench-${createHash('sha256').update(coordinatorWorkspace).digest('hex').slice(0, 12)}`
    const title = 'TSecBench task'
    const manifest: ZeContestManifest = {
      contest: { id: contestId, title },
      platform: this.id,
      questions: definitions,
    }
    return {
      manifest,
      preview: {
        platformId: this.id,
        platformName: this.name,
        coordinatorWorkspace,
        contestId,
        title,
        environmentLimit: ENVIRONMENT_LIMIT,
        totalPoints: challenges.reduce((total, challenge) => total + challenge.total_score, 0),
        questions: challenges.map((challenge, index) => {
          const definition = definitions[index]
          if (definition === undefined) {
            throw new ZeCtfError('TSecBench challenge mapping lost its local definition', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
          }
          return {
            id: definition.id,
            title: definition.title,
            description: definition.description,
            workspace: definition.workspace as string,
            points: challenge.total_score,
            flagCount: challenge.flag_count,
            correctFlagCount: challenge.correct_flag_count,
            completed: challenge.is_completed,
            difficulty: challenge.difficulty,
            level: String(challenge.level),
            containerStatus: challenge.container_status,
            ...definition.target === undefined ? {} : { target: definition.target },
          }
        }),
      },
    }
  }

  /**
   * Start one idempotent challenge environment and return every current direct address.
   * @param question - Input question for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async startChallenge(question: ZeQuestionState, signal: AbortSignal): Promise<ZeChallengeStartResult> {
    const id = remoteQuestionId(question)
    const settings = this.settings(undefined, coordinatorWorkspace(question))
    const result = await this.resourceRequest(
      settings,
      `challenges/start?unique_code=${encodeURIComponent(id)}`,
      { method: 'POST' },
      signal,
    )
    if (!result.response.ok) throwPlatformFailure(result, 'start')
    const parsed = startSchema.safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`TSecBench returned an invalid start result: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const targets = parsed.data.container_addr
    const ready = targets.length > 0
    return {
      containerStatus: ready ? 'available' : 'pending',
      ready,
      message: ready ? 'TSecBench challenge is ready.' : 'TSecBench challenge is still starting.',
      ...targets[0] === undefined ? {} : { target: targets[0] },
      targets,
    }
  }

  /**
   * Close one challenge environment and release its platform slot.
   * @param question - Input question for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async closeChallenge(question: ZeQuestionState, signal: AbortSignal): Promise<{ readonly message: string }> {
    const id = remoteQuestionId(question)
    const settings = this.settings(undefined, coordinatorWorkspace(question))
    const result = await this.resourceRequest(
      settings,
      `challenges/close?unique_code=${encodeURIComponent(id)}`,
      { method: 'POST' },
      signal,
    )
    if (!result.response.ok) throwPlatformFailure(result, 'close')
    const parsed = closeSchema.safeParse(result.payload)
    if (!parsed.success || !parsed.data.closed) {
      throw new ZeCtfError('TSecBench did not confirm that the challenge environment was closed', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return { message: 'TSecBench challenge environment was released.' }
  }

  /**
   * Fetch one score-reducing hint only after an attack expert explicitly requests it.
   * @param question - Input question for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async getHint(question: ZeQuestionState, signal: AbortSignal): Promise<ZeChallengeHintResult> {
    const id = remoteQuestionId(question)
    const settings = this.settings(undefined, coordinatorWorkspace(question))
    const result = await this.request(
      settings,
      `challenges/hint?unique_code=${encodeURIComponent(id)}`,
      { method: 'GET' },
      signal,
    )
    if (!result.response.ok) throwPlatformFailure(result, 'hint')
    const parsed = hintSchema.safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`TSecBench returned an invalid hint result: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return {
      hint: parsed.data.hint,
      message: parsed.data.hint === null ? 'TSecBench has no hint for this challenge.' : 'TSecBench returned a score-reducing hint.',
    }
  }

  /**
   * Submit one flag and retain TSecBench scoring fields.
   * @param question - Input question for this operation.
   * @param submission - Candidate answer to pass to the selected platform.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async submit(question: ZeQuestionState, submission: ZeQuestionSubmission, signal: AbortSignal): Promise<ZeFlagResult> {
    if (submission.kind !== 'flag') {
      throw new ZeCtfError('TSecBench accepts flag submissions only', 'ZE_CTF_INVALID_INPUT')
    }
    const id = remoteQuestionId(question)
    const settings = this.settings(undefined, coordinatorWorkspace(question))
    const result = await this.request(settings, 'challenges/submit', {
      method: 'POST',
      body: JSON.stringify({ unique_code: id, flag: submission.value }),
    }, signal)
    const failure = errorSchema.safeParse(result.payload)
    if (result.response.status === 409 && failure.success && failure.data.code === 'duplicate') {
      const challenge = await this.findChallenge(settings, id, signal)
      return {
        accepted: true,
        message: 'TSecBench already recorded this correct flag; it was not submitted again.',
        completed: challenge.is_completed,
        correctFlagCount: challenge.correct_flag_count,
        totalFlagCount: challenge.flag_count,
      }
    }
    if (!result.response.ok) throwPlatformFailure(result, 'submit')
    const parsed = submitSchema.safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`TSecBench returned an invalid submission result: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return {
      accepted: parsed.data.correct,
      message: parsed.data.correct ? 'TSecBench accepted the flag.' : 'TSecBench rejected the flag.',
      completed: parsed.data.total_flag_count > 0 && parsed.data.correct_flag_count >= parsed.data.total_flag_count,
      awarded: parsed.data.awarded,
      cumulativeScore: parsed.data.cumulative_score,
      correctFlagCount: parsed.data.correct_flag_count,
      totalFlagCount: parsed.data.total_flag_count,
    }
  }

  /** Resolve manual, hosted, or previously bound settings without persisting secrets. */
  private settings(connection: ZePlatformConnection | undefined, workspace: string | undefined): TSecSettings {
    const manualBase = connection === undefined ? undefined : settingValue(connection, BASE_URL_FIELD)
    const manualToken = connection === undefined ? undefined : settingValue(connection, TOKEN_FIELD)
    if (manualBase !== undefined && manualToken !== undefined) {
      return { apiBase: apiBase(manualBase), token: manualToken }
    }
    const environmentBase = settingValue(this.environment, BASE_URL_ENV)
    const environmentToken = settingValue(this.environment, TOKEN_ENV)
    if (environmentBase !== undefined && environmentToken !== undefined) {
      return { apiBase: apiBase(environmentBase), token: environmentToken }
    }
    if (workspace !== undefined) {
      const bound = this.workspaceSettings.get(workspace)
      if (bound !== undefined) return bound
    }
    const missing = [
      manualBase === undefined ? BASE_URL_FIELD : undefined,
      manualToken === undefined ? TOKEN_FIELD : undefined,
    ].filter((name): name is string => name !== undefined)
    throw new ZeCtfError(
      `TSecBench requires injected ${BASE_URL_ENV} and ${TOKEN_ENV}, or local ${missing.join(' and ')}`,
      'ZE_CTF_PLATFORM_UNCONFIGURED',
    )
  }

  /** Send one authenticated JSON request without logging or persisting the token. */
  private async request(
    settings: TSecSettings,
    path: string,
    init: { readonly method: 'GET' | 'POST'; readonly body?: string },
    signal: AbortSignal,
  ): Promise<TSecResponse> {
    signal.throwIfAborted()
    let response: Response
    try {
      response = await this.fetcher(`${settings.apiBase}/${path}`, {
        method: init.method,
        signal,
        headers: {
          Accept: 'application/json',
          BENCHMARK_TOKEN: settings.token,
          ...init.body === undefined ? {} : { 'Content-Type': 'application/json' },
        },
        ...init.body === undefined ? {} : { body: init.body },
      })
    } catch (error) {
      if (signal.aborted) throw signal.reason
      const code = networkFailureCode(error)
      const diagnostic = code === undefined ? '' : ` (${code})`
      throw new ZeCtfError(`Cannot reach the TSecBench challenges API${diagnostic}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED', { cause: error })
    }
    return { response, payload: await responsePayload(response) }
  }

  /** Retry transient start/close network and resource failures inside one model tool call. */
  private async resourceRequest(
    settings: TSecSettings,
    path: string,
    init: { readonly method: 'POST' },
    signal: AbortSignal,
  ): Promise<TSecResponse> {
    for (let attempt = 0; attempt < RESOURCE_RETRY_ATTEMPTS; attempt++) {
      let result: TSecResponse
      try {
        result = await this.request(settings, path, init, signal)
      } catch (error) {
        if (!(error instanceof ZeCtfError) || error.code !== 'ZE_CTF_PLATFORM_REQUEST_FAILED'
          || attempt === RESOURCE_RETRY_ATTEMPTS - 1) throw error
        await this.delay(RESOURCE_RETRY_BASE_DELAY_MS * 2 ** attempt, signal)
        continue
      }
      const failure = errorSchema.safeParse(result.payload)
      const retryable = result.response.status === 503 && failure.success && failure.data.code === 'resource_unavailable'
      if (!retryable || attempt === RESOURCE_RETRY_ATTEMPTS - 1) return result
      await this.delay(RESOURCE_RETRY_BASE_DELAY_MS * 2 ** attempt, signal)
    }
    throw new ZeCtfError('TSecBench resource retry exhausted unexpectedly', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
  }

  /** Read and validate the current task challenge list. */
  private async listChallenges(settings: TSecSettings, signal: AbortSignal): Promise<readonly TSecChallenge[]> {
    const result = await this.request(settings, 'challenges', { method: 'GET' }, signal)
    if (!result.response.ok) throwPlatformFailure(result, 'list')
    const parsed = z.array(challengeSchema).safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`TSecBench returned an invalid challenge list: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return parsed.data
  }

  /** Reconcile one challenge after an idempotent duplicate response. */
  private async findChallenge(settings: TSecSettings, id: string, signal: AbortSignal): Promise<TSecChallenge> {
    const challenge = (await this.listChallenges(settings, signal)).find(item => item.unique_code === id)
    if (challenge === undefined) {
      throw new ZeCtfError(`TSecBench challenge "${id}" is no longer in this task`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return challenge
  }
}

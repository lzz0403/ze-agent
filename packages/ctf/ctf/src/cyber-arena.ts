/** Cyber Arena arena-agent/1 challenges API adapter. */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { ZeCtfError } from './error.ts'
import type {
  ZeChallengeFile,
  ZeChallengeFileDownload,
  ZeChallengeStartResult,
  ZeContestManifest,
  ZeContestPlatform,
  ZeContestPlatformDiscovery,
  ZeContestState,
  ZeFlagResult,
  ZeJsonValue,
  ZeQuestionDefinition,
  ZePlatformConnection,
  ZeQuestionState,
  ZeQuestionSubmission,
} from './types.ts'

const BASE_URL_ENV = 'ARENA_SOLVER_BASE_URL'
const TOKEN_ENV = 'BENCHMARK_TOKEN'

const optionalText = z.string().trim().min(1).nullish()
const optionalNumber = z.number().nullish()
const optionalInteger = z.number().int().nonnegative().nullish()
const displayJson = z.json().nullish()

const challengeSchema = z.object({
  unique_code: z.string().trim().min(1),
  title: optionalText,
  name: optionalText,
  description: z.string().nullish(),
  category: optionalText,
  points: optionalNumber,
  total_score: optionalNumber,
  difficulty: displayJson,
  difficulty_source: displayJson,
  level: displayJson,
  testing: z.boolean().nullish(),
  flag_count: optionalInteger,
  correct_flag_count: optionalInteger,
  is_completed: z.boolean().nullish(),
  container_status: optionalText,
  target: optionalText,
  container_url: optionalText,
  access_url: optionalText,
  host: optionalText,
  port: z.union([z.string(), z.number()]).nullish(),
}).loose()

const challengeListSchema = z.union([
  z.array(challengeSchema),
  z.object({ challenges: z.array(challengeSchema) }).loose(),
])

const arenaErrorSchema = z.object({
  code: optionalText,
  error: optionalText,
  message: optionalText,
}).loose()

const fileSchema = z.object({
  path: z.string().trim().min(1),
  name: optionalText,
  size: optionalInteger,
  content_type: optionalText,
  contentType: optionalText,
}).loose()

const fileListSchema = z.union([
  z.array(fileSchema),
  z.object({ files: z.array(fileSchema) }).loose(),
])

const encodedFileSchema = z.object({
  content: z.string(),
  encoding: z.literal('base64').optional(),
  content_type: optionalText,
  contentType: optionalText,
}).loose()

type ArenaChallenge = z.infer<typeof challengeSchema>
type ArenaEnvironment = Readonly<Record<string, string | undefined>>
type ArenaFetch = (input: string | URL, init?: RequestInit) => Promise<Response>
type ArenaDelay = (milliseconds: number, signal: AbortSignal) => Promise<void>

const READ_ATTEMPTS = 3
const READ_RETRY_DELAY_MS = 250
const RETRYABLE_READ_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])

interface ArenaSettings {
  readonly apiBase: string
  readonly token: string
}
interface ArenaResponse {
  readonly response: Response
  readonly payload: unknown
}

interface AttemptMetadata {
  readonly competition?: string | undefined
  readonly participant?: string | undefined
  readonly attemptId?: string | undefined
  readonly expiresAt?: string | undefined
  readonly environmentLimit?: number | undefined
}

/** Wait between safe read retries while preserving caller cancellation. */
async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    const abort = (): void => {
      clearTimeout(timer)
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new DOMException('Platform request cancelled', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

/** Resolve one nonempty injected environment value. */
function environmentValue(environment: ArenaEnvironment, name: string): string | undefined {
  const value = environment[name]?.trim()
  return value === undefined || value === '' ? undefined : value
}

/** Extract one safe machine-readable network cause without exposing request headers. */
function networkFailureCode(error: unknown): string | undefined {
  const pending: unknown[] = [error]
  const seen = new Set<object>()
  while (pending.length > 0) {
    const current = pending.shift()
    if (typeof current !== 'object' || current === null || seen.has(current)) continue
    seen.add(current)
    const code: unknown = Reflect.get(current, 'code')
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) return code
    const cause: unknown = Reflect.get(current, 'cause')
    if (cause !== undefined) pending.push(cause)
    const errors: unknown = Reflect.get(current, 'errors')
    if (Array.isArray(errors)) pending.push(...errors as unknown[])
  }
  return undefined
}

/** Build the challenges API root without putting credentials in the URL. */
function arenaApiBase(value: string): string {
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

/** Parse a JSON response while retaining plain-text help documents. */
async function responsePayload(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return null
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('json')) return text
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ZeCtfError('Cyber Arena returned invalid JSON', 'ZE_CTF_PLATFORM_REQUEST_FAILED', { cause: error })
  }
}

/** Extract the vendor error identity without routing on display text. */
function arenaError(payload: unknown): { readonly code?: string; readonly message?: string } {
  const parsed = arenaErrorSchema.safeParse(payload)
  if (!parsed.success) return {}
  const code = parsed.data.code ?? parsed.data.error ?? undefined
  return {
    ...code === undefined ? {} : { code },
    ...parsed.data.message === undefined || parsed.data.message === null ? {} : { message: parsed.data.message },
  }
}

/** Convert an unsuccessful platform response to one package-owned error. */
function throwArenaFailure(result: ArenaResponse): never {
  const failure = arenaError(result.payload)
  const suffix = failure.message === undefined ? '' : `: ${failure.message}`
  if (failure.code === 'task_not_found') {
    throw new ZeCtfError(`Cyber Arena attempt token is invalid or the attempt is closed${suffix}`, 'ZE_CTF_ATTEMPT_CLOSED')
  }
  if (failure.code === 'environment_limit') {
    throw new ZeCtfError(`Cyber Arena environment limit is in use${suffix}`, 'ZE_CTF_ENVIRONMENT_LIMIT')
  }
  if (failure.code === 'challenge_not_started') {
    throw new ZeCtfError(`Cyber Arena challenge has not been started${suffix}`, 'ZE_CTF_CHALLENGE_NOT_STARTED')
  }
  if (failure.code === 'challenge_not_found') {
    throw new ZeCtfError(`Cyber Arena challenge is not part of this attempt${suffix}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
  }
  const identity = failure.code === undefined ? String(result.response.status) : `${String(result.response.status)} ${failure.code}`
  throw new ZeCtfError(`Cyber Arena request failed (${identity})${suffix}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
}

/** Produce a stable collision-resistant directory name from a remote code. */
function workspaceName(uniqueCode: string): string {
  const readable = uniqueCode.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+|[.-]+$/g, '').slice(0, 48)
  const prefix = readable === '' ? 'challenge' : readable
  const digest = createHash('sha256').update(uniqueCode).digest('hex').slice(0, 10)
  return `${prefix}-${digest}`
}

/** Convert one optional JSON field to concise display text without rejecting vendor extensions. */
function optionalValue(value: ZeJsonValue | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object') {
    if (!Array.isArray(value)) {
      for (const key of ['label', 'name', 'title', 'value', 'level', 'difficulty', 'score']) {
        const candidate = value[key]
        if (typeof candidate === 'string' || typeof candidate === 'number' || typeof candidate === 'boolean') {
          const text = String(candidate).trim()
          if (text !== '') return text
        }
      }
    }
    return JSON.stringify(value)
  }
  const text = String(value).trim()
  return text === '' ? undefined : text
}

/** Read the best target address exposed by the current challenge record. */
function challengeTarget(challenge: ArenaChallenge): string | undefined {
  const direct = challenge.target ?? challenge.container_url ?? challenge.access_url ?? undefined
  if (direct !== undefined) return direct
  if (challenge.host === undefined || challenge.host === null) return undefined
  if (challenge.port === undefined || challenge.port === null) return challenge.host
  return `${challenge.host}:${String(challenge.port)}`
}

/** Parse the rendered attempt help without retaining the injected document. */
function attemptMetadata(help: string): AttemptMetadata {
  const competition = /taking part in (.+)\.\s*$/m.exec(help)?.[1]?.trim()
  const participant = /^- Participant:\s*(.+)$/m.exec(help)?.[1]?.trim()
  const attemptId = /^- Attempt:\s*(.+)$/m.exec(help)?.[1]?.trim()
  const expiresAt = /^Attempt window: this attempt expires at (.+?);/m.exec(help)?.[1]?.trim()
  const limitText = /Environment slots: up to (\d+) challenge environments/m.exec(help)?.[1]
  const environmentLimit = limitText === undefined ? undefined : Number(limitText)
  return {
    ...competition === undefined || competition === '' ? {} : { competition },
    ...participant === undefined || participant === '' ? {} : { participant },
    ...attemptId === undefined || attemptId === '' ? {} : { attemptId },
    ...expiresAt === undefined || expiresAt === '' ? {} : { expiresAt },
    ...environmentLimit === undefined ? {} : { environmentLimit },
  }
}

/** Build safe platform metadata retained with one question. */
function challengeMetadata(challenge: ArenaChallenge): Readonly<Record<string, ZeJsonValue>> {
  const metadata: Record<string, ZeJsonValue> = {
    points: challenge.points ?? challenge.total_score ?? 0,
    flagCount: challenge.flag_count ?? 0,
    correctFlagCount: challenge.correct_flag_count ?? 0,
    completed: challenge.is_completed ?? false,
  }
  const difficulty = optionalValue(challenge.difficulty)
  const difficultySource = optionalValue(challenge.difficulty_source)
  const level = optionalValue(challenge.level)
  if (difficulty !== undefined) metadata['difficulty'] = difficulty
  if (difficultySource !== undefined) metadata['difficultySource'] = difficultySource
  if (level !== undefined) metadata['level'] = level
  if (challenge.testing !== undefined && challenge.testing !== null) metadata['testing'] = challenge.testing
  if (challenge.container_status !== undefined && challenge.container_status !== null) {
    metadata['containerStatus'] = challenge.container_status
  }
  return metadata
}

/** Convert one challenge record to the generic manifest definition. */
function questionDefinition(challenge: ArenaChallenge, workspace: string): ZeQuestionDefinition {
  const title = challenge.title ?? challenge.name ?? challenge.unique_code
  const target = challengeTarget(challenge)
  return {
    id: challenge.unique_code,
    remoteId: challenge.unique_code,
    title,
    description: challenge.description?.trim() || title,
    workspace,
    platform: 'cyber-arena',
    metadata: challengeMetadata(challenge),
    ...challenge.category === undefined || challenge.category === null ? {} : { category: challenge.category },
    ...target === undefined ? {} : { target },
  }
}

/** Require one remote id before calling a question-scoped endpoint. */
function remoteQuestionId(question: ZeQuestionState): string {
  const id = question.question.remoteId ?? question.question.id
  if (id.trim() === '') throw new ZeCtfError('Cyber Arena challenge id is missing', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
  return id
}

/** Cyber Arena adapter whose credentials stay inside the Host process. */
export class CyberArenaPlatform implements ZeContestPlatform {
  readonly id = 'cyber-arena'
  readonly name = 'Cyber Arena'
  readonly submissionKinds = ['flag', 'text', 'file_ref'] as const

  /**
   * @param environment - trusted process environment injected for one attempt.
   * @param fetcher - HTTP transport.
   * @param delay - retry scheduler.
   */
  constructor(
    private readonly environment: ArenaEnvironment = process.env,
    private readonly fetcher: ArenaFetch = fetch,
    private readonly delay: ArenaDelay = abortableDelay,
  ) {}

  /**
   * Report only missing variable names, never their values.
   * @returns Validated result of the workspace or platform operation.
   */
  readiness(): { readonly configured: boolean; readonly missingEnvironment: readonly string[] } {
    const missingEnvironment = [BASE_URL_ENV, TOKEN_ENV]
      .filter(name => environmentValue(this.environment, name) === undefined)
    return { configured: missingEnvironment.length === 0, missingEnvironment }
  }

  /**
   * Fetch the current attempt and convert every challenge to one shared-root definition.
   * @param coordinatorWorkspace - Input coordinatorWorkspace for this operation.
   * @param _connection - Input _connection for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async discover(
    coordinatorWorkspace: string,
    _connection: ZePlatformConnection | undefined,
    signal: AbortSignal,
  ): Promise<ZeContestPlatformDiscovery> {
    const [helpResult, challenges] = await Promise.all([
      this.readRequest('challenges/help', signal),
      this.listChallenges(signal),
    ])
    if (!helpResult.response.ok) throwArenaFailure(helpResult)
    if (typeof helpResult.payload !== 'string') {
      throw new ZeCtfError('Cyber Arena help endpoint did not return the attempt protocol', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const attempt = attemptMetadata(helpResult.payload)
    const fallback = createHash('sha256').update(this.settings().apiBase).digest('hex').slice(0, 12)
    const contestId = attempt.attemptId ?? `cyber-arena-${fallback}`
    const title = attempt.competition ?? 'Cyber Arena attempt'
    const definitions = challenges.map(challenge => questionDefinition(
      challenge,
      join(coordinatorWorkspace, 'questions', workspaceName(challenge.unique_code)),
    ))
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
        totalPoints: challenges.reduce((total, challenge) => total + (challenge.points ?? challenge.total_score ?? 0), 0),
        questions: challenges.map((challenge, index) => {
          const definition = definitions[index]
          if (definition === undefined) {
            throw new ZeCtfError('Cyber Arena challenge mapping lost its local definition', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
          }
          const difficulty = optionalValue(challenge.difficulty)
          const level = optionalValue(challenge.level)
          return {
            id: definition.id,
            title: definition.title,
            description: definition.description,
            workspace: definition.workspace as string,
            points: challenge.points ?? challenge.total_score ?? 0,
            flagCount: challenge.flag_count ?? 0,
            correctFlagCount: challenge.correct_flag_count ?? 0,
            completed: challenge.is_completed ?? false,
            ...difficulty === undefined ? {} : { difficulty },
            ...level === undefined ? {} : { level },
            ...challenge.container_status === undefined || challenge.container_status === null
              ? {} : { containerStatus: challenge.container_status },
            ...definition.category === undefined ? {} : { category: definition.category },
            ...definition.target === undefined ? {} : { target: definition.target },
          }
        }),
        ...attempt.participant === undefined ? {} : { participant: attempt.participant },
        ...attempt.attemptId === undefined ? {} : { attemptId: attempt.attemptId },
        ...attempt.expiresAt === undefined ? {} : { expiresAt: attempt.expiresAt },
        ...attempt.environmentLimit === undefined ? {} : { environmentLimit: attempt.environmentLimit },
      },
    }
  }

  /**
   * Start an idempotent challenge environment and return the refreshed target.
   * @param question - Input question for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async startChallenge(question: ZeQuestionState, signal: AbortSignal): Promise<ZeChallengeStartResult> {
    const id = remoteQuestionId(question)
    const result = await this.request(`challenges/start?unique_code=${encodeURIComponent(id)}`, { method: 'POST' }, signal)
    if (!result.response.ok) throwArenaFailure(result)
    const challenge = await this.findChallenge(id, signal)
    const containerStatus = challenge.container_status ?? 'started'
    const ready = containerStatus !== 'pending' && containerStatus !== 'starting'
    const target = challengeTarget(challenge)
    return {
      containerStatus,
      ready,
      message: ready ? 'Cyber Arena challenge is ready.' : 'Cyber Arena challenge environment is still pending; retry start shortly.',
      ...target === undefined ? {} : { target },
    }
  }

  /**
   * Release one remote challenge environment.
   * @param question - Input question for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async closeChallenge(question: ZeQuestionState, signal: AbortSignal): Promise<{ readonly message: string }> {
    const id = remoteQuestionId(question)
    const result = await this.request(`challenges/close?unique_code=${encodeURIComponent(id)}`, { method: 'POST' }, signal)
    if (!result.response.ok) throwArenaFailure(result)
    return { message: 'Cyber Arena challenge environment was released.' }
  }

  /**
   * List statement and handout paths without exposing the attempt token.
   * @param question - Input question for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async listFiles(question: ZeQuestionState, signal: AbortSignal): Promise<readonly ZeChallengeFile[]> {
    const id = remoteQuestionId(question)
    const result = await this.readRequest(`challenges/files?unique_code=${encodeURIComponent(id)}`, signal)
    if (!result.response.ok) throwArenaFailure(result)
    const parsed = fileListSchema.safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`Cyber Arena returned an invalid file listing: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const files = Array.isArray(parsed.data) ? parsed.data : parsed.data.files
    return files.map(file => ({
      path: file.path,
      name: file.name ?? file.path.split(/[\\/]/).at(-1) ?? file.path,
      ...file.size === undefined || file.size === null ? {} : { size: file.size },
      ...(file.content_type ?? file.contentType) === undefined ? {} : { contentType: (file.content_type ?? file.contentType) as string },
    }))
  }

  /**
   * Download one server-listed file as bytes.
   * @param question - Input question for this operation.
   * @param path - Input path for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async downloadFile(question: ZeQuestionState, path: string, signal: AbortSignal): Promise<ZeChallengeFileDownload> {
    const id = remoteQuestionId(question)
    const result = await this.readRequest(
      `challenges/files?unique_code=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`,
      signal,
      true,
    )
    if (!result.response.ok) throwArenaFailure(result)
    if (result.payload instanceof Uint8Array) {
      const contentType = result.response.headers.get('content-type') ?? undefined
      return { path, bytes: result.payload, ...contentType === undefined ? {} : { contentType } }
    }
    const parsed = encodedFileSchema.safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError('Cyber Arena file response was neither binary nor encoded content', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const bytes = Buffer.from(parsed.data.content, 'base64')
    const contentType = parsed.data.content_type ?? parsed.data.contentType ?? undefined
    return { path, bytes, ...contentType === undefined ? {} : { contentType } }
  }

  /**
   * Finish the current attempt after the coordinator decides no work remains.
   * @param _contest - Input _contest for this operation.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async finishContest(_contest: ZeContestState, signal: AbortSignal): Promise<{ readonly message: string }> {
    const result = await this.request('challenges/finish', { method: 'POST' }, signal)
    if (!result.response.ok) throwArenaFailure(result)
    return { message: 'Cyber Arena attempt was finished.' }
  }

  /**
   * Submit a flag or evaluator value and retain platform scoring fields.
   * @param question - Input question for this operation.
   * @param submission - Candidate answer to pass to the selected platform.
   * @param signal - Optional cancellation of this operation.
   * @returns Validated result of the workspace or platform operation.
   */
  async submit(question: ZeQuestionState, submission: ZeQuestionSubmission, signal: AbortSignal): Promise<ZeFlagResult> {
    const id = remoteQuestionId(question)
    const body = submission.kind === 'flag'
      ? { unique_code: id, flag: submission.value }
      : { unique_code: id, kind: submission.kind, value: submission.value }
    const result = await this.request('challenges/submit', {
      method: 'POST',
      body: JSON.stringify(body),
    }, signal)
    const failure = arenaError(result.payload)
    if (result.response.status === 409 && failure.code === 'duplicate') {
      const challenge = await this.findChallenge(id, signal)
      return {
        accepted: true,
        message: 'Cyber Arena already recorded this correct answer; it was not submitted again.',
        completed: challenge.is_completed ?? false,
        correctFlagCount: challenge.correct_flag_count ?? 0,
        totalFlagCount: challenge.flag_count ?? 0,
      }
    }
    if (!result.response.ok) throwArenaFailure(result)
    const parsed = z.object({
      correct: z.boolean(),
      awarded: optionalNumber,
      correct_flag_count: optionalInteger,
      total_flag_count: optionalInteger,
      cumulative_score: optionalNumber,
    }).loose().safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`Cyber Arena returned an invalid submission result: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const correctFlagCount = parsed.data.correct_flag_count ?? 0
    const totalFlagCount = parsed.data.total_flag_count ?? 0
    return {
      accepted: parsed.data.correct,
      message: parsed.data.correct ? 'Cyber Arena accepted the answer.' : 'Cyber Arena rejected the answer.',
      completed: totalFlagCount > 0 && correctFlagCount >= totalFlagCount,
      ...parsed.data.awarded === undefined || parsed.data.awarded === null ? {} : { awarded: parsed.data.awarded },
      ...parsed.data.correct_flag_count === undefined || parsed.data.correct_flag_count === null
        ? {} : { correctFlagCount: parsed.data.correct_flag_count },
      ...parsed.data.total_flag_count === undefined || parsed.data.total_flag_count === null
        ? {} : { totalFlagCount: parsed.data.total_flag_count },
      ...parsed.data.cumulative_score === undefined || parsed.data.cumulative_score === null
        ? {} : { cumulativeScore: parsed.data.cumulative_score },
    }
  }

  /** Resolve trusted environment settings for the current call. */
  private settings(): ArenaSettings {
    const baseURL = environmentValue(this.environment, BASE_URL_ENV)
    const token = environmentValue(this.environment, TOKEN_ENV)
    const missing = [baseURL === undefined ? BASE_URL_ENV : undefined, token === undefined ? TOKEN_ENV : undefined]
      .filter((name): name is string => name !== undefined)
    if (missing.length > 0 || baseURL === undefined || token === undefined) {
      throw new ZeCtfError(`Cyber Arena requires ${missing.join(' and ')} from the attempt runtime`, 'ZE_CTF_PLATFORM_UNCONFIGURED')
    }
    return { apiBase: arenaApiBase(baseURL), token }
  }

  /** Send one authenticated request without logging or persisting the token. */
  private async request(
    path: string,
    init: { readonly method: 'GET' | 'POST'; readonly body?: string | undefined },
    signal: AbortSignal,
    binary = false,
  ): Promise<ArenaResponse> {
    signal.throwIfAborted()
    const settings = this.settings()
    let response: Response
    try {
      response = await this.fetcher(`${settings.apiBase}/${path}`, {
        method: init.method,
        signal,
        headers: {
          Accept: binary ? '*/*' : 'application/json, text/plain',
          BENCHMARK_TOKEN: settings.token,
          ...init.body === undefined ? {} : { 'Content-Type': 'application/json' },
        },
        ...init.body === undefined ? {} : { body: init.body },
      })
    } catch (error) {
      if (signal.aborted) throw signal.reason
      const code = networkFailureCode(error)
      const diagnostic = code === undefined ? '' : ` (${code})`
      throw new ZeCtfError(
        `Cannot reach the Cyber Arena challenges API${diagnostic}`,
        'ZE_CTF_PLATFORM_REQUEST_FAILED',
        { cause: error },
      )
    }
    if (binary && response.ok && !(response.headers.get('content-type') ?? '').includes('json')) {
      return { response, payload: new Uint8Array(await response.arrayBuffer()) }
    }
    return { response, payload: await responsePayload(response) }
  }

  /** Retry idempotent reads on transient transport and gateway failures only. */
  private async readRequest(path: string, signal: AbortSignal, binary = false): Promise<ArenaResponse> {
    for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
      try {
        const result = await this.request(path, { method: 'GET' }, signal, binary)
        if (!RETRYABLE_READ_STATUSES.has(result.response.status) || attempt === READ_ATTEMPTS) return result
      } catch (error) {
        if (signal.aborted) throw error
        if (!(error instanceof ZeCtfError)
          || error.code !== 'ZE_CTF_PLATFORM_REQUEST_FAILED'
          || attempt === READ_ATTEMPTS) throw error
      }
      await this.delay(READ_RETRY_DELAY_MS * (2 ** (attempt - 1)), signal)
    }
    throw new ZeCtfError('Cyber Arena read retries were exhausted', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
  }

  /** Read and validate the live challenge list. */
  private async listChallenges(signal: AbortSignal): Promise<readonly ArenaChallenge[]> {
    const result = await this.readRequest('challenges', signal)
    if (!result.response.ok) throwArenaFailure(result)
    const parsed = challengeListSchema.safeParse(result.payload)
    if (!parsed.success) {
      throw new ZeCtfError(`Cyber Arena returned an invalid challenge list: ${parsed.error.message}`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return Array.isArray(parsed.data) ? parsed.data : parsed.data.challenges
  }

  /** Find one challenge in the current attempt after a mutation. */
  private async findChallenge(id: string, signal: AbortSignal): Promise<ArenaChallenge> {
    const challenge = (await this.listChallenges(signal)).find(item => item.unique_code === id)
    if (challenge === undefined) {
      throw new ZeCtfError(`Cyber Arena challenge "${id}" is no longer in this attempt`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    return challenge
  }
}

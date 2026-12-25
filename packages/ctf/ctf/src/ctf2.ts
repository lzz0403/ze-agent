/** Remote-only CTF² / DASCTF competition adapter over the Agent Open API. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z, type ZodType } from 'zod'
import { ZeCtfError } from './error.ts'
import {
  answerSchema, attachmentSchema, challengesSchema, competitionSchema, competitionsSchema,
  ctf2ChallengeSchema, ctf2OptionsSchema, environmentSchema, failureSchema, identitySchema,
  questionBindingSchema, submissionSchema, type Ctf2Challenge, type Ctf2Options,
} from './ctf2-protocol.ts'
import type {
  ZeChallengeFile, ZeChallengeFileDownload, ZeChallengeStartResult, ZeContestPlatform,
  ZeContestPlatformDiscovery, ZeFlagResult, ZePlatformConnection, ZeQuestionState, ZeQuestionSubmission,
} from './types.ts'

const API_PATH = '/api/open/v1/user'
const OFFICIAL_BASE = 'https://ctf2.dasctf.com'
const STATEMENT = 'challenge.md'
type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>
type Wait = (milliseconds: number, signal: AbortSignal) => Promise<void>
type Settings = {
  readonly apiBase: string
  readonly token: string
  readonly competitionId: string
  readonly stageId?: string
  readonly inviteCode?: string
  readonly agentId?: string
}
type Binding = z.output<typeof questionBindingSchema>

/** These states carry no usable allocation and require an explicit start request. */
function absentEnvironment(status: string): boolean { return ['none', 'stopped', 'deleted'].includes(status) }

/** Reject URL credentials and route every authenticated call through the Agent API. */
function apiBase(value: string): string {
  let url: URL
  try { url = new URL(value) } catch (error) {
    throw new ZeCtfError('CTF² Base URL must be an absolute HTTP(S) URL', 'ZE_CTF_INVALID_INPUT', { cause: error })
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '' || !['', '/', API_PATH, `${API_PATH}/`].includes(url.pathname)) {
    throw new ZeCtfError(`CTF² Base URL must be an origin or end with ${API_PATH}`, 'ZE_CTF_INVALID_INPUT')
  }
  return `${url.origin}${API_PATH}`
}

/** Include participant-specific answer instructions without exposing connection credentials. */
function statement(challenge: Ctf2Challenge): string {
  const lines = [`# ${challenge.name}`, '', challenge.description ?? challenge.name]
  if (challenge.choice !== undefined) {
    lines.push('', `Choice type: ${challenge.choice.question_type}; attempts left: ${challenge.choice.attempts_left}; locked: ${challenge.choice.locked}`,
      ...challenge.choice.options.map(option => `${option.label}. ${option.text}`),
      'Use submit_answer with kind=text and JSON value {"choice":["A"]}. Use only your own option labels; do not guess or exhaust attempts.')
  }
  if (challenge.flag_completion_mode === 'all') {
    lines.push('', 'Submit each proven sub-answer with submit_answer kind=text and JSON value {"sub_flag_id":"<id>","flag":"<answer>"}.',
      ...(challenge.sub_flags ?? []).map(flag => `Sub-question ${flag.index}; id=${flag.id}; points=${flag.points}; solved=${flag.is_solved}: ${flag.description ?? ''}`))
  }
  lines.push('', 'Call list_challenge_files and download_challenge_file for the current statement and personal attachments.',
    'Use start_challenge to join and start/poll the environment. Calling it again renews an environment near expiry.',
    'Only investigate this challenge and its assigned targets. Respect platform rules and attempt limits.')
  return lines.join('\n')
}

/** Read optional manual values without retaining empty strings. */
function value(connection: ZePlatformConnection, key: string): string | undefined {
  return connection[key]?.trim() || undefined
}

/** CTF² remote connections remain in Host memory and are scoped to a coordinator root. */
export class Ctf2Platform implements ZeContestPlatform {
  readonly id = 'ctf2'
  readonly name = 'CTF² / DASCTF'
  readonly submissionKinds = ['flag', 'text'] as const
  readonly connectionFields = [
    { key: 'baseUrl', label: 'CTF² Base URL', secret: false, required: false, placeholder: OFFICIAL_BASE },
    { key: 'agentToken', label: 'CTF² Agent Token', secret: true, required: true },
    { key: 'competitionId', label: 'Competition ID', secret: false, required: false, placeholder: 'UUID (optional when only one competition is running)' },
    { key: 'stageId', label: 'Stage ID', secret: false, required: false, placeholder: 'UUID (optional; all running Agent stages)' },
    { key: 'inviteCode', label: 'Competition invite code', secret: true, required: false },
  ] as const
  private readonly bindings = new Map<string, Settings>()
  private readonly limits = new Map<string, number>()
  private readonly options: Ctf2Options

  /**
   * @param options - deployment transport limits.
   * @param fetcher - HTTP transport.
   * @param wait - abortable environment wait.
   */
  constructor(options: Partial<Ctf2Options> = {}, private readonly fetcher: Fetcher = fetch,
    private readonly wait: Wait = async (ms, signal) => { await delay(ms, undefined, { signal }) }) {
    this.options = ctf2OptionsSchema.parse(options)
  }

  readiness(): { readonly configured: boolean; readonly missingEnvironment: readonly string[] } {
    return { configured: false, missingEnvironment: [] }
  }

  /**
   * Cap scheduled experts by the account quota learned during discovery.
   * @param workspace - Absolute root owning the retained contest or question files.
   * @returns Validated result of the workspace or platform operation.
   */
  concurrencyLimit(workspace: string): number | undefined { return this.limits.get(workspace) }

  /**
   * Read a competition without joining or starting model work.
   * @param workspace - coordinator root retaining the credential-free manifest.
   * @param connection - manual remote credentials, or a previously bound connection.
   * @param signal - caller cancellation.
   * @returns normalized questions and the browser preview.
   */
  async discover(workspace: string, connection: ZePlatformConnection | undefined,
    signal: AbortSignal): Promise<ZeContestPlatformDiscovery> {
    let settings = this.settings(workspace, connection)
    const identity = await this.request(settings, 'agent/me/', 'GET', identitySchema, signal)
    if (!identity.competition_enabled) {
      throw new ZeCtfError('Enable “Allow competitions” for this CTF² Agent first', 'ZE_CTF_PLATFORM_UNCONFIGURED')
    }
    if (settings.competitionId === '') {
      const candidates: Array<{ readonly id: string; readonly name: string }> = []
      let received = 0
      for (let page = 1; ; page++) {
        const result = await this.request(settings, `agent/competitions/?page=${page}&page_size=100`, 'GET', competitionsSchema, signal)
        candidates.push(...result.items.filter(item => item.status === 'running' && item.is_paused !== true && item.opted_out !== true))
        received += result.items.length
        if (received >= result.total) break
        if (result.items.length === 0) throw new ZeCtfError('CTF² returned an incomplete competition list', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
      }
      if (candidates.length !== 1 || candidates[0] === undefined) {
        throw new ZeCtfError(`Set Competition ID to choose a running competition. Available: ${candidates.map(item => `${item.name} (${item.id})`).join(', ') || 'none'}`, 'ZE_CTF_INVALID_INPUT')
      }
      settings = { ...settings, competitionId: candidates[0].id }
    }
    const competition = await this.request(settings, `agent/competitions/${settings.competitionId}/`, 'GET', competitionSchema, signal)
    if (competition.id !== settings.competitionId) throw new ZeCtfError('CTF² returned a different competition', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    if (competition.status !== 'running' || competition.is_paused === true) {
      throw new ZeCtfError(`CTF² competition is ${competition.is_paused === true ? 'paused' : competition.status}`, 'ZE_CTF_ATTEMPT_CLOSED')
    }
    if (!competition.entry.entered && competition.requires_invite_code === true && settings.inviteCode === undefined) {
      throw new ZeCtfError('This private CTF² competition requires an invite code or an existing arena registration', 'ZE_CTF_PLATFORM_UNCONFIGURED')
    }
    const stages = competition.stages.filter(stage => stage.status === 'running' && stage.is_paused !== true
      && (settings.stageId === undefined || stage.id === settings.stageId))
    if (stages.length === 0) throw new ZeCtfError('CTF² has no running Agent stage matching Stage ID', 'ZE_CTF_INVALID_INPUT')
    const questions: Ctf2Challenge[] = []
    for (const stage of stages) {
      const path = `agent/competitions/${competition.id}/stages/${stage.id}/challenges/`
      const listed = await this.request(settings, `${path}?limit=100`, 'GET', challengesSchema, signal)
      if (listed.total !== listed.items.length) throw new ZeCtfError('CTF² stage listing was truncated; refusing to omit challenges', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
      for (const item of listed.items) {
        if (item.window_state !== undefined && item.window_state !== 'open') continue
        if (item.submission_type === 'scored_file' || item.submission_type === 'ops_check') continue
        const detail = await this.request(settings, `${path}${item.id}/`, 'GET', ctf2ChallengeSchema, signal)
        this.checkIdentity(detail, competition.id, stage.id, item.id)
        questions.push(detail)
      }
    }
    if (questions.length === 0) throw new ZeCtfError('CTF² has no open flag or choice challenges in the selected stages', 'ZE_CTF_INVALID_INPUT')
    const stageLimits = stages.map(stage => stage.max_targets).filter((limit): limit is number => limit !== undefined && limit > 0)
    const environmentLimit = Math.min(identity.quotas.max_environments, ...stageLimits)
    const previous = this.bindings.get(workspace)
    if (previous !== undefined && (previous.competitionId !== competition.id || previous.agentId !== identity.agent.id
      || previous.apiBase !== settings.apiBase || previous.stageId !== settings.stageId)) {
      throw new ZeCtfError('This workspace is already connected to a different CTF² competition, stage selection, or Agent; choose a new workspace', 'ZE_CTF_INVALID_INPUT')
    }
    this.bindings.set(workspace, { ...settings, agentId: identity.agent.id })
    this.limits.set(workspace, Math.max(1, environmentLimit))
    const selection = createHash('sha256')
      .update(JSON.stringify({ base: settings.apiBase, stages: stages.map(stage => stage.id).sort() }))
      .digest('hex').slice(0, 12)
    const contestId = `ctf2-${competition.id}-${identity.agent.id}-${selection}`
    const definitions = questions.map((challenge) => {
      const localId = `${challenge.stage_id}-${challenge.id}`
      const digest = createHash('sha256').update(localId).digest('hex').slice(0, 12)
      return {
        id: localId, remoteId: challenge.id, title: challenge.name, description: statement(challenge),
        workspace: join(workspace, 'questions', `ctf2-${digest}`), platform: this.id,
        ...challenge.category === undefined ? {} : { category: challenge.category },
        metadata: {
          coordinatorWorkspace: workspace, competitionId: competition.id, stageId: challenge.stage_id, challengeId: challenge.id,
          agentId: identity.agent.id, points: challenge.points ?? 0, completed: challenge.is_solved,
          difficulty: challenge.difficulty ?? '', environmentLimit,
          flagCount: challenge.total_sub_flag_count ?? 1,
          correctFlagCount: challenge.solved_sub_flag_count ?? (challenge.is_solved ? 1 : 0),
        },
      }
    })
    return {
      manifest: { platform: this.id, contest: { id: contestId, title: competition.name }, questions: definitions },
      preview: {
        platformId: this.id, platformName: this.name, coordinatorWorkspace: workspace,
        contestId, title: competition.name, participant: identity.agent.name,
        environmentLimit, ...competition.end_time === undefined ? {} : { expiresAt: competition.end_time },
        totalPoints: questions.reduce((sum, challenge) => sum + (challenge.points ?? 0), 0),
        questions: definitions.map(definition => ({
          id: definition.id, title: definition.title, description: definition.description,
          workspace: definition.workspace, points: definition.metadata.points,
          completed: definition.metadata.completed, flagCount: definition.metadata.flagCount,
          correctFlagCount: definition.metadata.correctFlagCount, difficulty: definition.metadata.difficulty,
        })),
      },
    }
  }

  async startChallenge(question: ZeQuestionState, signal: AbortSignal): Promise<ZeChallengeStartResult> {
    const { settings, binding, path } = this.question(question)
    await this.join(settings, signal)
    const detail = await this.detail(settings, binding, path, signal)
    if (detail.has_container !== true) return { containerStatus: 'not-required', ready: true, message: 'CTF² challenge has no environment; use its statement and attachments.' }
    let environment: z.output<typeof environmentSchema> | undefined
    try { environment = await this.request(settings, `${path}environment/`, 'GET', environmentSchema, signal) } catch (error) {
      if (!(error instanceof ZeCtfError) || error.code !== 'ZE_CTF_CHALLENGE_NOT_STARTED') throw error
    }
    if (environment === undefined || absentEnvironment(environment.status)) {
      const identity = await this.request(settings, 'agent/me/', 'GET', identitySchema, signal)
      if (identity.quotas.active_environments >= identity.quotas.max_environments) {
        throw new ZeCtfError('CTF² environment quota is occupied; close your other challenge environment or wait for its expiry', 'ZE_CTF_ENVIRONMENT_LIMIT')
      }
      environment = await this.request(settings, `${path}environment/start/`, 'POST', environmentSchema, signal, {})
    } else if (environment.access_ready && environment.remaining_seconds !== null && environment.remaining_seconds !== undefined
      && environment.remaining_seconds < this.options.renewBeforeSeconds) {
      environment = await this.request(settings, `${path}environment/extend/`, 'POST', environmentSchema, signal, {})
    }
    const deadline = Date.now() + this.options.environmentWaitMs
    while (!environment.access_ready && environment.lifecycle_failed !== true && Date.now() < deadline) {
      await this.wait(Math.min(this.options.pollIntervalMs, deadline - Date.now()), signal)
      environment = await this.request(settings, `${path}environment/`, 'GET', environmentSchema, signal)
    }
    if (environment.lifecycle_failed === true) throw new ZeCtfError('CTF² environment startup failed; close it before requesting a replacement', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    const addresses = [environment.access_url, environment.web_url,
      ...(environment.access_urls ?? []).flatMap(item => [item.url, item.web_url])]
    const targets = environment.access_ready
      ? [...new Set(addresses.filter((url): url is string => url !== undefined))]
      : []
    return {
      containerStatus: environment.status, ready: environment.access_ready, targets,
      ...targets[0] === undefined ? {} : { target: targets[0] },
      message: environment.access_ready ? 'CTF² environment is ready.' : 'CTF² environment is still starting; call start_challenge again to poll.',
    }
  }

  async closeChallenge(question: ZeQuestionState, signal: AbortSignal): Promise<{ readonly message: string }> {
    const { settings, binding, path } = this.question(question)
    const detail = await this.detail(settings, binding, path, signal)
    if (detail.has_container !== true) return { message: 'CTF² challenge has no environment to release.' }
    try {
      await this.request(settings, `${path}environment/`, 'DELETE', z.object({ removed: z.literal(true) }), signal)
    } catch (error) {
      if (!(error instanceof ZeCtfError) || error.code !== 'ZE_CTF_CHALLENGE_NOT_STARTED') throw error
    }
    const deadline = Date.now() + this.options.environmentWaitMs
    for (;;) {
      let current: z.output<typeof environmentSchema> | undefined
      try { current = await this.request(settings, `${path}environment/`, 'GET', environmentSchema, signal) } catch (error) {
        if (!(error instanceof ZeCtfError) || error.code !== 'ZE_CTF_CHALLENGE_NOT_STARTED') throw error
      }
      if (current === undefined || absentEnvironment(current.status)) {
        const identity = await this.request(settings, 'agent/me/', 'GET', identitySchema, signal)
        const held = identity.quotas.active_environment_items?.some(item => item.challenge_id === binding.challengeId
          && item.competition_id === binding.competitionId)
        if (held !== true) return { message: 'CTF² environment deletion confirmed; the next challenge may acquire its slot.' }
      }
      if (Date.now() >= deadline) {
        throw new ZeCtfError('CTF² environment cleanup is still pending; the question keeps its scheduling slot. Check its environment before retrying.', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
      }
      await this.wait(Math.min(this.options.pollIntervalMs, deadline - Date.now()), signal)
    }
  }

  async listFiles(question: ZeQuestionState, signal: AbortSignal): Promise<readonly ZeChallengeFile[]> {
    const { settings, binding, path } = this.question(question)
    await this.join(settings, signal)
    const detail = await this.detail(settings, binding, path, signal)
    this.requirePersonalFiles(detail)
    return [{ path: STATEMENT, name: STATEMENT, contentType: 'text/markdown' }, ...(detail.files ?? []).map(file => ({
      path: file.file_id, name: file.file_name ?? file.file_id,
      ...file.size === undefined ? {} : { size: file.size },
      ...file.mime_type === undefined ? {} : { contentType: file.mime_type },
    }))]
  }

  /**
   * Read the current statement or download a participant attachment without forwarding credentials.
   * @param question - current question and credential-free remote identity.
   * @param filePath - challenge.md or an attachment ID from listFiles.
   * @param signal - caller cancellation.
   * @returns bounded file bytes for the Host workspace writer.
   */
  async downloadFile(question: ZeQuestionState, filePath: string, signal: AbortSignal): Promise<ZeChallengeFileDownload> {
    const { settings, binding, path } = this.question(question)
    await this.join(settings, signal)
    const detail = await this.detail(settings, binding, path, signal)
    if (filePath === STATEMENT) return { path: STATEMENT, contentType: 'text/markdown', bytes: new TextEncoder().encode(statement(detail)) }
    this.requirePersonalFiles(detail)
    const file = detail.files?.find(item => item.file_id === filePath)
    if (file === undefined) throw new ZeCtfError('CTF² attachment ID is not part of this challenge', 'ZE_CTF_INVALID_INPUT')
    if (file.size !== undefined && file.size > this.options.maxAttachmentBytes) throw new ZeCtfError('CTF² attachment exceeds maxAttachmentBytes', 'ZE_CTF_INVALID_INPUT')
    const link = await this.request(settings, `${path}attachments/${filePath}/url/`, 'GET', attachmentSchema, signal)
    if (link.file_id !== filePath) throw new ZeCtfError('CTF² returned a different attachment', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    let url: URL
    try { url = new URL(link.url, `${settings.apiBase}/`) } catch (error) {
      throw new ZeCtfError('CTF² returned an invalid attachment URL', 'ZE_CTF_PLATFORM_REQUEST_FAILED', { cause: error })
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '') {
      throw new ZeCtfError('CTF² returned an unsupported attachment URL', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const timed = AbortSignal.any([signal, AbortSignal.timeout(this.options.requestTimeoutMs)])
    try {
      const response = await this.fetcher(url, { signal: timed, credentials: 'omit', headers: { Accept: '*/*' } })
      if (!response.ok || response.body === null) throw new ZeCtfError(`CTF² attachment download failed (HTTP ${response.status}); request a fresh link`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > this.options.maxAttachmentBytes) throw new ZeCtfError('CTF² attachment exceeds maxAttachmentBytes', 'ZE_CTF_INVALID_INPUT')
        chunks.push(chunk)
      }
      return { path: filePath, contentType: file.mime_type ?? 'application/octet-stream', bytes: Buffer.concat(chunks) }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (error instanceof ZeCtfError) throw error
      throw new ZeCtfError('CTF² attachment download failed or timed out; request a fresh link', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
  }

  async submit(question: ZeQuestionState, submission: ZeQuestionSubmission, signal: AbortSignal): Promise<ZeFlagResult> {
    const { settings, binding, path } = this.question(question)
    await this.join(settings, signal)
    const detail = await this.detail(settings, binding, path, signal)
    if (detail.is_solved) return { accepted: true, completed: true, message: 'CTF² already recorded this challenge as solved.' }
    let answer: { readonly flag: string; readonly sub_flag_id?: string } | { readonly choice: string[] }
    if (submission.kind === 'flag' && detail.submission_type !== 'choice' && detail.flag_completion_mode !== 'all') {
      answer = { flag: submission.value }
    } else if (submission.kind === 'text') {
      let parsed: unknown
      try { parsed = JSON.parse(submission.value) } catch (error) {
        throw new ZeCtfError('CTF² structured answers must be JSON', 'ZE_CTF_INVALID_INPUT', { cause: error })
      }
      const result = answerSchema.safeParse(parsed)
      if (!result.success) throw new ZeCtfError('Use {"choice":["A"]} or {"sub_flag_id":"UUID","flag":"answer"}', 'ZE_CTF_INVALID_INPUT')
      answer = result.data
    } else throw new ZeCtfError('Use submit_answer kind=text for CTF² choices and sub-flags', 'ZE_CTF_INVALID_INPUT')
    if ('choice' in answer) {
      const choice = detail.choice
      if (detail.submission_type !== 'choice' || choice === undefined || choice.locked || choice.attempts_left === 0
        || new Set(answer.choice).size !== answer.choice.length
        || answer.choice.some(label => !choice.options.some(option => option.label === label))
        || (choice.question_type !== 'multiple_choice' && answer.choice.length !== 1)) {
        throw new ZeCtfError('CTF² choice answer does not match the current options or remaining attempts', 'ZE_CTF_INVALID_INPUT')
      }
    } else if (detail.submission_type === 'choice' || (detail.flag_completion_mode === 'all'
      && !detail.sub_flags?.some(flag => flag.id === answer.sub_flag_id && !flag.is_solved))) {
      throw new ZeCtfError('CTF² requires a current unsolved sub_flag_id for this answer', 'ZE_CTF_INVALID_INPUT')
    }
    const result = await this.request(settings, `${path}submit/`, 'POST', submissionSchema, signal, { ...answer, confirmation: true })
    // Reading state after judging avoids treating a partially solved suite as complete.
    const current = await this.detail(settings, binding, path, signal)
    return {
      accepted: result.accepted, completed: current.is_solved, awarded: result.points,
      correctFlagCount: current.solved_sub_flag_count ?? (current.is_solved ? 1 : 0),
      totalFlagCount: current.total_sub_flag_count ?? 1,
      message: result.accepted ? 'CTF² accepted the answer.' : 'CTF² rejected the answer; respect remaining attempts.',
    }
  }

  private settings(workspace: string, connection?: ZePlatformConnection): Settings {
    if (connection === undefined) {
      const bound = this.bindings.get(workspace)
      if (bound !== undefined) return bound
      throw new ZeCtfError('Enter the CTF² Agent Token in the competition page and sync again after a Host restart', 'ZE_CTF_PLATFORM_UNCONFIGURED')
    }
    const token = value(connection, 'agentToken')
    const competitionId = value(connection, 'competitionId')
    const stageId = value(connection, 'stageId')
    const inviteCode = value(connection, 'inviteCode')
    if (token === undefined) throw new ZeCtfError('CTF² Agent Token is required', 'ZE_CTF_PLATFORM_UNCONFIGURED')
    if ((competitionId !== undefined && !z.uuid().safeParse(competitionId).success)
      || (stageId !== undefined && !z.uuid().safeParse(stageId).success)) {
      throw new ZeCtfError('Competition ID and Stage ID must be UUIDs from a competition, not the Agent profile ID', 'ZE_CTF_INVALID_INPUT')
    }
    return { apiBase: apiBase(value(connection, 'baseUrl') ?? OFFICIAL_BASE), token, competitionId: competitionId ?? '',
      ...stageId === undefined ? {} : { stageId }, ...inviteCode === undefined ? {} : { inviteCode } }
  }

  private question(question: ZeQuestionState): { settings: Settings; binding: Binding; path: string } {
    const parsed = questionBindingSchema.safeParse(question.question.metadata)
    if (!parsed.success) throw new ZeCtfError('CTF² question metadata is missing its competition identity', 'ZE_CTF_STATE_CORRUPT')
    const binding = parsed.data
    const settings = this.settings(binding.coordinatorWorkspace)
    if (settings.competitionId !== binding.competitionId || settings.agentId !== binding.agentId) throw new ZeCtfError('CTF² connection belongs to a different competition or Agent', 'ZE_CTF_INVALID_INPUT')
    return { settings, binding, path: `agent/competitions/${binding.competitionId}/stages/${binding.stageId}/challenges/${binding.challengeId}/` }
  }

  private async join(settings: Settings, signal: AbortSignal): Promise<void> {
    const path = `agent/competitions/${settings.competitionId}/`
    const competition = await this.request(settings, path, 'GET', competitionSchema, signal)
    if (competition.entry.entered) return
    await this.request(settings, `${path}join/`, 'POST', z.object({ competition_id: z.literal(settings.competitionId), status: z.literal('entered') }), signal,
      settings.inviteCode === undefined ? {} : { invite_code: settings.inviteCode })
  }

  private async detail(settings: Settings, binding: Binding, path: string, signal: AbortSignal): Promise<Ctf2Challenge> {
    const detail = await this.request(settings, path, 'GET', ctf2ChallengeSchema, signal)
    this.checkIdentity(detail, binding.competitionId, binding.stageId, binding.challengeId)
    return detail
  }

  private checkIdentity(detail: Ctf2Challenge, competitionId: string, stageId: string, challengeId: string): void {
    if (detail.competition_id !== competitionId || detail.stage_id !== stageId || detail.id !== challengeId) {
      throw new ZeCtfError('CTF² returned a different challenge identity', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
  }

  private requirePersonalFiles(detail: Ctf2Challenge): void {
    if (detail.personal_files_status === 'pending' || detail.personal_files_status === 'failed' || detail.personal_files_status === 'join_required') {
      throw new ZeCtfError(`CTF² personal attachments are ${detail.personal_files_status}; refresh the challenge later`, 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
  }

  private async request<T>(settings: Settings, path: string, method: 'GET' | 'POST' | 'DELETE', schema: ZodType<T>, signal: AbortSignal, body?: object): Promise<T> {
    signal.throwIfAborted()
    const timed = AbortSignal.any([signal, AbortSignal.timeout(this.options.requestTimeoutMs)])
    let response: Response
    let payload: unknown
    try {
      response = await this.fetcher(`${settings.apiBase}/${path}`, {
        method, signal: timed, redirect: 'error', credentials: 'omit',
        headers: { Accept: 'application/json', Authorization: `Bearer ${settings.token}`, ...body === undefined ? {} : { 'Content-Type': 'application/json' } },
        ...body === undefined ? {} : { body: JSON.stringify(body) },
      })
      payload = await response.json()
    } catch (_error) {
      if (signal.aborted) throw signal.reason
      throw new ZeCtfError('CTF² API connection failed, timed out, or returned non-JSON; check Base URL and network access. Mutation outcomes must be checked before retrying.', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const failure = failureSchema.safeParse(payload)
    if (!response.ok || failure.success) {
      const code = failure.success ? failure.data.error.code.toUpperCase() : `HTTP_${response.status}`
      if (code === 'ENVIRONMENT_NOT_FOUND') throw new ZeCtfError('CTF² environment does not exist', 'ZE_CTF_CHALLENGE_NOT_STARTED')
      if (code === 'AGENT_ENVIRONMENT_LIMIT') throw new ZeCtfError('CTF² account environment quota is occupied', 'ZE_CTF_ENVIRONMENT_LIMIT')
      const retryAfter = response.headers.get('retry-after')
      const hint = response.status === 429 ? ` Respect Retry-After${retryAfter === null ? '' : ` (${retryAfter})`}; do not retry in a tight loop.` : ''
      throw new ZeCtfError(`CTF² API rejected ${method} (${code}).${hint}`, response.status === 401 || code === 'AGENT_COMPETITION_NOT_ENABLED' ? 'ZE_CTF_PLATFORM_UNCONFIGURED' : 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    }
    const envelope = z.object({ success: z.literal(true), data: schema }).safeParse(payload)
    if (!envelope.success) throw new ZeCtfError('CTF² API returned invalid response fields', 'ZE_CTF_PLATFORM_REQUEST_FAILED')
    return envelope.data.data
  }
}

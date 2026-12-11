/** Public Ze CTF domain records. */

/** Stable Ze CTF error identities shared with browser Remote failures. */
export type ZeCtfErrorCode =
  | 'ZE_CTF_INVALID_INPUT'
  | 'ZE_CTF_STATE_CORRUPT'
  | 'ZE_CTF_STATE_IO'
  | 'ZE_CTF_ROLE_REQUIRED'
  | 'ZE_CTF_PLATFORM_NOT_FOUND'
  | 'ZE_CTF_PLATFORM_UNCONFIGURED'
  | 'ZE_CTF_PLATFORM_REQUEST_FAILED'
  | 'ZE_CTF_ATTEMPT_CLOSED'
  | 'ZE_CTF_ENVIRONMENT_LIMIT'
  | 'ZE_CTF_CHALLENGE_NOT_STARTED'
  | 'ZE_CTF_DUPLICATE_PLATFORM'
  | 'ZE_CTF_LAUNCH_FAILED'

/** JSON values accepted in platform-specific metadata. */
export type ZeJsonValue = null | boolean | number | string | ZeJsonValue[] | { readonly [key: string]: ZeJsonValue }

/** One challenge definition before or after workspace normalization. */
export interface ZeQuestionDefinition {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly workspace?: string | undefined
  readonly remoteId?: string | undefined
  readonly category?: string | undefined
  readonly target?: string | undefined
  readonly platform?: string | undefined
  readonly metadata?: Readonly<Record<string, ZeJsonValue>> | undefined
}

/** One contest manifest loaded by the coordinator. */
export interface ZeContestManifest {
  readonly contest: {
    readonly id: string
    readonly title: string
  }
  readonly platform?: string | undefined
  readonly questions: readonly ZeQuestionDefinition[]
}

/** Lifecycle state of one question workspace. */
export type ZeQuestionStatus = 'running' | 'completed' | 'failed'

/** One recorded platform submission. */
export interface ZeFlagSubmission {
  readonly flag: string
  readonly kind?: ZeQuestionSubmissionKind | undefined
  readonly submittedAt: string
  readonly accepted: boolean
  readonly message: string
}

/** Durable state stored in the root of a question workspace. */
export interface ZeQuestionState {
  readonly version: 1
  readonly kind: 'ze-question'
  readonly question: ZeQuestionDefinition & { readonly workspace: string; readonly platform: string }
  readonly expertSessionId: string
  readonly coordinatorSessionId?: string | undefined
  readonly status: ZeQuestionStatus
  readonly createdAt: string
  readonly updatedAt: string
  readonly flags: readonly ZeFlagSubmission[]
  readonly summary?: string | undefined
  readonly error?: string | undefined
}

/** Launch record retained by the contest coordinator. */
export interface ZeContestQuestionLaunch {
  readonly questionId: string
  readonly workspace: string
  readonly status: 'pending' | 'running' | 'failed'
  readonly expertSessionId?: string | undefined
  readonly error?: string | undefined
}

/** Durable state stored in the contest coordinator's workspace. */
export interface ZeContestState {
  readonly version: 1
  readonly kind: 'ze-contest'
  readonly manifestPath: string
  readonly manifest: ZeContestManifest
  readonly coordinatorSessionId: string
  readonly status: 'ready' | 'launching' | 'running' | 'partial' | 'failed'
  readonly createdAt: string
  readonly updatedAt: string
  readonly launches: readonly ZeContestQuestionLaunch[]
}

/** Result returned by a contest-platform flag adapter. */
export interface ZeFlagResult {
  readonly accepted: boolean
  readonly message: string
  readonly completed?: boolean
  readonly awarded?: number
  readonly correctFlagCount?: number
  readonly totalFlagCount?: number
  readonly cumulativeScore?: number
}

/** Submission kinds supported by the Cyber Arena challenges API. */
export type ZeQuestionSubmissionKind = 'flag' | 'text' | 'file_ref'

/** One answer submitted without exposing platform credentials to a Session. */
export interface ZeQuestionSubmission {
  readonly kind: ZeQuestionSubmissionKind
  readonly value: string
}

/** Runtime result after starting one remote challenge environment. */
export interface ZeChallengeStartResult {
  readonly containerStatus: string
  readonly ready: boolean
  readonly message: string
  readonly target?: string
}

/** One downloadable challenge file exposed by a platform adapter. */
export interface ZeChallengeFile {
  readonly path: string
  readonly name: string
  readonly size?: number
  readonly contentType?: string
}

/** Downloaded challenge bytes and the platform-owned relative path. */
export interface ZeChallengeFileDownload {
  readonly path: string
  readonly contentType?: string
  readonly bytes: Uint8Array
}

/** Live platform metadata for a contest before native Sessions are created. */
export interface ZeContestPlatformPreview {
  readonly platformId: string
  readonly platformName: string
  readonly coordinatorWorkspace: string
  readonly contestId: string
  readonly title: string
  readonly participant?: string
  readonly attemptId?: string
  readonly expiresAt?: string
  readonly environmentLimit?: number
  readonly totalPoints: number
  readonly questions: ZeContestPlatformQuestion[]
}

/** One platform challenge shown before the attack expert is launched. */
export interface ZeContestPlatformQuestion {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly workspace: string
  readonly points: number
  readonly flagCount: number
  readonly correctFlagCount: number
  readonly completed: boolean
  readonly difficulty?: string
  readonly level?: string
  readonly containerStatus?: string
  readonly category?: string
  readonly target?: string
}

/** Discovery result retained only long enough to build a local contest manifest. */
export interface ZeContestPlatformDiscovery {
  readonly preview: ZeContestPlatformPreview
  readonly manifest: ZeContestManifest
}

/** Browser-visible readiness for one discoverable platform adapter. */
export interface ZeContestPlatformOption {
  readonly id: string
  readonly name: string
  readonly configured: boolean
  readonly missingEnvironment: readonly string[]
}

/** Replaceable platform boundary for discovery and challenge operations. */
export interface ZeContestPlatform {
  readonly id: string
  readonly name: string
  readiness(): { readonly configured: boolean; readonly missingEnvironment: readonly string[] }
  discover?(coordinatorWorkspace: string, signal: AbortSignal): Promise<ZeContestPlatformDiscovery>
  startChallenge?(question: ZeQuestionState, signal: AbortSignal): Promise<ZeChallengeStartResult>
  closeChallenge?(question: ZeQuestionState, signal: AbortSignal): Promise<{ readonly message: string }>
  listFiles?(question: ZeQuestionState, signal: AbortSignal): Promise<readonly ZeChallengeFile[]>
  downloadFile?(question: ZeQuestionState, path: string, signal: AbortSignal): Promise<ZeChallengeFileDownload>
  finishContest?(contest: ZeContestState, signal: AbortSignal): Promise<{ readonly message: string }>
  submit(question: ZeQuestionState, submission: ZeQuestionSubmission, signal: AbortSignal): Promise<ZeFlagResult>
}

/** One question row in the coordinator's live status view. */
export interface ZeContestQuestionStatus {
  readonly questionId: string
  readonly title: string
  readonly workspace: string
  readonly sessionId?: string
  readonly status: 'pending' | ZeQuestionStatus
  readonly submittedFlags: number
  readonly summary?: string
  readonly error?: string
}

/** Complete contest status returned to the coordinator model. */
export interface ZeContestStatusView {
  readonly contestId: string
  readonly title: string
  readonly status: ZeContestState['status']
  readonly questions: ZeContestQuestionStatus[]
}

/** Complete browser-facing contest platform snapshot. */
export interface ZeContestDashboard extends ZeContestStatusView {
  readonly platformId: string
  readonly workspace: string
  readonly manifestPath: string
  readonly coordinatorSessionId: string
}

/** Request to create or resume a contest from its coordinator workspace. */
export interface ZeContestStartRequest {
  readonly workspace: string
  readonly source:
    | { readonly kind: 'platform'; readonly platformId: string }
    | { readonly kind: 'inline'; readonly manifest: ZeContestManifest }
    | { readonly kind: 'file'; readonly manifestPath: string }
}

/** Request to discover one platform attempt before starting native Sessions. */
export interface ZeContestDiscoverRequest {
  readonly workspace: string
  readonly platformId: string
}

/** Request to read the contest owned by one coordinator workspace. */
export interface ZeContestReadRequest {
  readonly workspace: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Invalid path, manifest, or conflicting workspace ownership. */
    'ze-ctf/input-invalid': { readonly code: ZeCtfErrorCode }
    /** A coordinator Session or question Session could not be launched. */
    'ze-ctf/launch-failed': { readonly code: ZeCtfErrorCode }
    /** Durable contest state could not be read or written. */
    'ze-ctf/state-failed': { readonly code: ZeCtfErrorCode }
    /** Remote platform configuration, attempt, capacity, or request failure. */
    'ze-ctf/platform-failed': { readonly code: ZeCtfErrorCode }
  }
}

/** Exact question-only status returned to an attack expert. */
export interface ZeQuestionStatusView {
  readonly questionId: string
  readonly title: string
  readonly workspace: string
  readonly status: ZeQuestionStatus
  readonly submittedFlags: number
  readonly summary?: string
  readonly error?: string
}

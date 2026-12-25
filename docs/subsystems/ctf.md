# CTF competition scheduling

English | [中文](ctf.zh.md)

The [CTF service](../../packages/ctf/ctf/README.md) owns platform discovery, challenge workspaces, durable budget accounting, and coordinator review leases. The [contest page](../../packages/client/ui-ctf/README.md) sends owner-authorized settings and recovery requests. Platform adapters own remote challenge lifecycle and submission semantics; native DSH owns Session persistence and execution.

Owner-only contest listing returns `ZeContestSummary` records from registered coordinator workspaces without activating Sessions. Each workspace has an independent native detail page. `ZeContestDashboard.schedulerActive` distinguishes a resumed scheduler from retained state. `ZeContestQuestionStatus` includes `stopping` while resources retain a scheduling slot, plus optional environment status, target addresses, and operation errors. See the [navigation decision](../../.agents/notes/implemented/architecture/2026-12-25-ctf-contest-pages.md).

`ZeSchedulerSettings.policy` contains saved or default user-requested limits. `effectiveConcurrency` reports the enforced concurrency, and optional `platformConcurrencyLimit` identifies the platform cap. Reading or saving settings never replaces requested concurrency with that cap.

## Threshold and decision ownership

Time, shared native steps, idle experts, missing progress, and deep-review intervals request coordinator inspection. Waiting freezes new question steps and active-time accounting while retaining the environment. A named lease accepts an explicit decision only from its owning coordinator. Reported evidence is bounded; expert transcripts are not copied into reviews.

Continuation keeps the expert and remaining time, or adds a phase after expiry. Pause and reassignment checkpoint, drain, and release resources before freeing a slot. Descendants and later generations retain cumulative usage. Emergency hard caps are separate, explicit settings.

## Failure and restart

Review timeout or request exhaustion retains the environment and slot, exposes a durable diagnostic, and permits operator retry or release. Resource cleanup failures retain occupancy. Version 1 scheduler journals migrate to version 2 without inventing historical steps. Session format versions do not change. Never run two Hosts against one coordinator workspace.

The [architecture decision](../../.agents/notes/implemented/architecture/2026-12-25-ctf-review-budgets.md) records rejected alternatives. Unit, UI, and native-profile fixture tests live under the package test directories; simulated platforms do not establish live-provider access or solve rates.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxzectf--zectfservice"></a>

### `ctx.zeCtf` — `ZeCtfService`

Ze CTF domain service.

```ts cordis-catalog
/**
 * Register one contest platform for this effect lifetime.
 * @param platform - unique platform adapter.
 * @returns disposer that removes this exact registration.
 */
registerPlatform(platform: ZeContestPlatform): () => Promise<void>

/**
 * Configure the receiving Session as the attack expert for one question.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param definitionFile - Path to the standalone question definition.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated retained state for the configured role.
 */
async configureQuestion(agent: Agent, definitionFile: string, signal?: AbortSignal): Promise<ZeQuestionState>

/**
 * Configure the receiving Session as the coordinator for one contest manifest.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param manifestFile - Path to the contest manifest.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated retained state for the configured role.
 */
async configureContest(agent: Agent, manifestFile: string, signal?: AbortSignal): Promise<ZeContestState>

/**
 * Start the durable queue without refilling budgets or reviving paused work.
 * @param agent - owning coordinator.
 * @param signal - caller cancellation before scheduling starts.
 * @returns active, pending and paused question identities.
 */
async startContest(agent: Agent, signal?: AbortSignal): Promise<ContestLaunchResult>

/**
 * Retain compact notes and count changes in bounded, local evidence files.
 * @param agent - active lead or child.
 * @param summary - concrete findings and unsuccessful approaches.
 * @param nextStep - next verifiable action.
 * @param evidence - existing files relative to the shared workspace.
 * @returns acknowledgement after the durable journal write.
 */
async reportProgress(agent: Agent, summary: string, nextStep: string, evidence: readonly string[]): Promise<{ message: string }>

/**
 * Submit one candidate through the question's selected platform adapter.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param submission - Candidate answer to pass to the selected platform.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async submitAnswer(agent: Agent, submission: ZeQuestionSubmission, signal: AbortSignal): Promise<ZeFlagResult & { submissions: number }>

/**
 * Submit one ordinary flag through the question's selected platform adapter.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param flag - Candidate flag value.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async submitFlag(agent: Agent, flag: string, signal: AbortSignal): Promise<ZeFlagResult & { submissions: number }>

/**
 * Start or poll the current remote challenge environment.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async startChallenge(agent: Agent, signal: AbortSignal): Promise<Awaited<ReturnType<NonNullable<ZeContestPlatform['startChallenge']>>>>

/**
 * Release the current remote challenge environment.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async closeChallenge(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string }>

/**
 * Fetch a platform hint only after a score-impact warning is accepted by the model.
 * @param agent - exact lead attack expert that owns the question workspace.
 * @param signal - cancellation for the platform request.
 * @returns hint text when one exists and a model-facing score-impact message.
 */
async getChallengeHint(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string; readonly hint?: string }>

/**
 * List downloadable statement and handout files for the current challenge.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async listChallengeFiles(agent: Agent, signal: AbortSignal): Promise<{ readonly files: ZeChallengeFile[] }>

/**
 * Download one platform file into the current shared question workspace.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param platformPath - Platform attachment identity.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async downloadChallengeFile(agent: Agent, platformPath: string, signal: AbortSignal): Promise<{ readonly platformPath: string readonly workspacePath: string readonly bytes: number }>

/**
 * Read live platform progress for the coordinator without changing local Session allocation.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async refreshContest(agent: Agent, signal: AbortSignal): Promise<ZeContestPlatformPreview>

/**
 * Finish the coordinator's remote platform attempt.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async finishContest(agent: Agent, signal: AbortSignal): Promise<{ readonly message: string }>

/**
 * Mark one question completed with its durable handoff summary.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @param summary - Concise completion summary retained with the question.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
async completeQuestion(agent: Agent, summary: string, signal?: AbortSignal): Promise<{ questionId: string; status: 'completed'; summary: string }>

/**
 * Read the current question state as a compact model-facing view.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @returns Current question or contest status without credentials.
 */
async questionStatus(agent: Agent): Promise<ZeQuestionStatusView>

/**
 * Read the coordinator and all question state files without resuming Sessions.
 * @param agent - Calling native Agent whose workspace and role are checked.
 * @returns Current question or contest status without credentials.
 */
async contestStatus(agent: Agent): Promise<ZeContestStatusView>

/**
 * List discoverable platform adapters and their server-side readiness.
 * @returns Validated result of the workspace or platform operation.
 */
@Remote('listPlatforms') remoteListPlatforms(): ZeContestPlatformOption[]

/**
 * List contests in registered workspaces without activating Sessions or contacting a platform.
 * @returns Credential-free navigation records for this Host's owner-only competition UI.
 */
@Remote('listContests') async remoteListContests(): Promise<ZeContestSummary[]>

/**
 * Discover the current attempt without creating any native Sessions.
 * @param request - Validated owner-side request.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
@Remote('discoverContest') async remoteDiscoverContest(request: ZeContestDiscoverRequest, signal?: AbortSignal): Promise<ZeContestPlatformPreview>

/**
 * Start or resume a contest from the dedicated browser platform page.
 * @param request - Validated owner-side request.
 * @param signal - Optional cancellation of this operation.
 * @returns Validated result of the workspace or platform operation.
 */
@Remote('startContest') async remoteStartContest(request: ZeContestStartRequest, signal?: AbortSignal): Promise<ZeContestDashboard>

/**
 * Read requested scheduling settings and separately report platform concurrency enforcement.
 * @param request - coordinator root.
 * @returns requested settings and separately enforced concurrency.
 */
@Remote('readScheduler') async remoteReadScheduler(request: ZeContestReadRequest): Promise<ZeSchedulerSettings>

/**
 * Save and apply settings without resetting budgets.
 * @param request - workspace and replacement limits.
 * @returns saved requested limits and separately enforced concurrency.
 */
@Remote('saveScheduler') async remoteSaveScheduler(request: ZeSchedulerSettingsRequest): Promise<ZeSchedulerSettings>

/**
 * Retry a retained review or explicitly release a blocked question.
 * @param request - coordinator root, question and operator action.
 * @returns refreshed contest state.
 */
@Remote('reviewQuestion') async remoteReviewQuestion(request: ZeContestReviewRequest): Promise<ZeContestDashboard>

/**
 * Read one coordinator workspace without activating any Session.
 * @param request - Validated owner-side request.
 * @returns Validated result of the workspace or platform operation.
 */
@Remote('readContest') async remoteReadContest(request: ZeContestReadRequest): Promise<ZeContestDashboard | null>
```

Types: [Agent](core.md)

Source: [`packages/ctf/ctf/src/index.ts`](../../packages/ctf/ctf/src/index.ts)
<!-- END GENERATED cordis-surface -->

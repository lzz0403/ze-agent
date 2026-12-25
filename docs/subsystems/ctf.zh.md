# CTF 比赛调度

[English](ctf.md) | 中文

[CTF 服务](../../packages/ctf/ctf/README.zh.md) 持有平台发现、题目工作区、持久化预算和主 Agent 复审租约。[比赛页面](../../packages/client/ui-ctf/README.zh.md) 发送所有者授权的配置及恢复请求，平台适配器负责远端题目生命周期和提交语义，原生 DSH 持有 Session 持久化与执行。

仅限所有者调用的比赛列表从已注册总调度工作区返回 `ZeContestSummary`，不激活 Session。每个工作区对应独立的原生详情页。`ZeContestDashboard.schedulerActive` 区分已恢复的调度器与仅载入的保存状态。`ZeContestQuestionStatus` 包含资源仍占用调度名额时的 `stopping` 状态，以及可选的靶机状态、目标地址和操作错误。详见[导航决策](../../.agents/notes/implemented/architecture/2026-12-25-ctf-contest-pages.zh.md)。

`ZeSchedulerSettings.policy` 包含用户保存或默认请求的限制，`effectiveConcurrency` 返回实际调度并发，可选的 `platformConcurrencyLimit` 标明平台上限。读取或保存配置不会用平台上限覆盖用户设置的并发。

## 阈值和决策职责

时间、共享原生步数、专家空闲、缺少进展和深度复审间隔触发主 Agent 检查。等待期间阻止题目新执行步并冻结运行时间，保留环境。带标识的租约只接受所属主 Agent 明确决策。上报证据有界，不向复审复制专家完整历史。

继续保留原专家与剩余时间，阶段到期则追加一轮。暂停和换专家先保存、等待工作退出并释放资源，再空出名额。子 Agent 和后续代数继承累计用量。紧急硬上限属于独立显式配置。

## 失败与重启

复审超时或请求耗尽保留环境和名额，显示持久化诊断，允许用户重试或释放。资源清理失败继续占用名额。版本 1 调度日志迁移到版本 2，不虚构历史步数，Session 格式版本不变。同一总调度工作区不可同时运行两个 Host。

[架构决策](../../.agents/notes/implemented/architecture/2026-12-25-ctf-review-budgets.zh.md) 记录取舍。单元、UI 和原生 profile 测试位于对应包目录，模拟平台无法证明真实供应商接入或解题率。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [Agent](core.zh.md)

Source: [`packages/ctf/ctf/src/index.ts`](../../packages/ctf/ctf/src/index.ts)
<!-- END GENERATED cordis-surface -->

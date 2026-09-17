import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { ChallengeCategory } from "../challenge.ts";
import type { PlatformModelSettings, PlatformSettings } from "../config.ts";
import type { EngineControls } from "../web/api.ts";
import type { WebControlPlane } from "../web/server.ts";
import type { RunManager } from "../web/supervisor.ts";
import { candidateHash, PlatformApiHttpClient } from "./client.ts";
import type {
	PlatformApiClient,
	PlatformCoordinatorEventType,
	PlatformCoordinatorState,
	PlatformExerciseDetail,
	PlatformExerciseState,
	PlatformExerciseSummary,
	PlatformMatchInfo,
	PlatformNotice,
	PlatformNoticeDetail,
	PlatformOverview,
	PlatformRunAttempt,
	PlatformSolverStage,
} from "./types.ts";

export interface PlatformAttachmentFile {
	readonly name: string;
	readonly size: number;
	readonly updatedAt: number;
}

export interface PlatformCoordinatorApi {
	view(): PlatformCoordinatorState;
	start(): Promise<{ ok: boolean; error?: string }>;
	stop(): Promise<{ ok: boolean }>;
	sync(): Promise<{ ok: boolean; error?: string }>;
	controlExercise(
		exerciseId: number,
		action: "start" | "pause" | "resume" | "close" | "restart",
	): Promise<{ ok: boolean; error?: string }>;
	submitReviewed(exerciseId: number): Promise<{ ok: boolean; error?: string }>;
	matchInfo(): Promise<PlatformMatchInfo>;
	overview(): Promise<PlatformOverview>;
	noticeDetail(id: number): Promise<PlatformNoticeDetail>;
	exerciseDetail(exerciseId: number): Promise<PlatformExerciseDetail>;
	listAttachments(exerciseId: number): Promise<readonly PlatformAttachmentFile[]>;
	downloadAttachments(exerciseId: number): Promise<readonly PlatformAttachmentFile[]>;
	attachmentPath(exerciseId: number, name: string): Promise<string | undefined>;
}

export interface PlatformCoordinatorOptions {
	readonly worktree: string;
	readonly settings: PlatformSettings;
	readonly model: PlatformModelSettings;
	readonly manager: RunManager;
	readonly controlPlane: WebControlPlane;
	readonly fetch?: typeof globalThis.fetch;
	readonly client?: PlatformApiClient;
}

function safeName(name: string): string {
	const cleaned = basename(name).replace(/[^a-zA-Z0-9._-]+/g, "_");
	return cleaned === "" || cleaned === "." || cleaned === ".." ? "attachment.bin" : cleaned;
}

function endpointTargets(detail: PlatformExerciseDetail, category: ChallengeCategory): string[] {
	const targets = new Set<string>();
	for (const endpoint of detail.endpoints) {
		if (endpoint.isProxy && endpoint.proxyIps.length > 0) {
			for (const host of endpoint.proxyIps) {
				if (endpoint.portMappings.length === 0) targets.add(host);
				for (const mapping of endpoint.portMappings) targets.add(`${host}:${mapping.proxy}`);
			}
		} else {
			for (const host of endpoint.exposeIps) {
				if (endpoint.ports.length === 0) targets.add(host);
				for (const port of endpoint.ports) targets.add(`${host}:${port}`);
			}
		}
	}
	return [...targets].map((target) =>
		category === "web" && !/^https?:\/\//i.test(target) ? `http://${target}` : target,
	);
}

function detailHash(detail: PlatformExerciseDetail): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				description: detail.description,
				attachments: detail.attachments,
				endpoints: detail.endpoints,
			}),
		)
		.digest("hex");
}

function launchConstraints(
	detail: PlatformExerciseDetail,
	attachmentPaths: readonly string[],
	matchInfo: PlatformMatchInfo | undefined,
	notices: readonly PlatformNotice[],
	stage: PlatformSolverStage,
): string[] {
	return [
		"This is one authorized platform challenge. Never call the platform API and never submit flags directly.",
		"Return evidence-gated flag candidates to the local engine; the central platform coordinator owns submission.",
		"Use the unified run blackboard for evidence, conclusions, delegated work and platform updates.",
		...(stage === "focused"
			? [
					"Focused GoT stage: the primary solver must rank several plausible directions, attack the most likely first, and reassess after decisive evidence.",
					"Child agents are allowed only for bounded downstream tasks with one concrete deliverable; they are not independent competing solvers.",
				]
			: [
					"Forest fallback stage: the focused solver reported unresolved. Use the original full multi-agent Tree-GoT strategy and avoid repeating dead evidence.",
				]),
		...(matchInfo === undefined
			? []
			: [`Competition note: ${matchInfo.note}`, `Competition rules: ${matchInfo.rule}`]),
		...notices.map((notice) => `Platform announcement ${notice.id} (${notice.title}): ${notice.content}`),
		...detail.endpoints.map((endpoint) => `Authorized endpoint metadata: ${JSON.stringify(endpoint)}`),
		...attachmentPaths.map((path) => `Downloaded challenge attachment: ${path}`),
	];
}

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

export class PlatformCoordinator implements PlatformCoordinatorApi {
	private readonly options: PlatformCoordinatorOptions;
	private readonly client: PlatformApiClient;
	private readonly statePath: string;
	private state: PlatformCoordinatorState;
	private timer?: NodeJS.Timeout;
	private syncing?: Promise<void>;
	private eventSequence = 0;

	constructor(options: PlatformCoordinatorOptions) {
		this.options = options;
		this.client =
			options.client ??
			new PlatformApiHttpClient(
				{ serverHost: options.settings.serverHost, accessKey: options.settings.accessKey },
				options.fetch,
			);
		this.statePath = join(options.worktree, ".ze-agent", "platform", "coordinator.json");
		this.state = {
			version: 2,
			serverHost: options.settings.serverHost,
			running: false,
			notices: [],
			exercises: {},
			events: [],
		};
	}

	view(): PlatformCoordinatorState {
		return this.state;
	}

	private event(
		type: PlatformCoordinatorEventType,
		message: string,
		context: { exerciseId?: number; runID?: string } = {},
	): void {
		const at = Date.now();
		this.eventSequence += 1;
		this.state = {
			...this.state,
			events: [
				...this.state.events,
				{
					id: `${at}-${this.eventSequence}`,
					type,
					at,
					message,
					...(context.exerciseId !== undefined ? { exerciseId: context.exerciseId } : {}),
					...(context.runID !== undefined ? { runID: context.runID } : {}),
				},
			].slice(-200),
		};
	}

	private async save(): Promise<void> {
		await mkdir(join(this.options.worktree, ".ze-agent", "platform"), { recursive: true });
		const temp = `${this.statePath}.tmp-${process.pid}`;
		await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
		await rename(temp, this.statePath);
	}

	async load(): Promise<void> {
		try {
			const loaded = JSON.parse(await readFile(this.statePath, "utf8")) as PlatformCoordinatorState;
			if (loaded.version !== 2) return;
			const exercises = Object.fromEntries(
				Object.entries(loaded.exercises).map(([key, exercise]) => {
					if (exercise.runID === undefined) return [key, exercise];
					const paused = exercise.status === "paused";
					return [
						key,
						{
							...exercise,
							status: paused ? ("closed" as const) : ("discovered" as const),
							runID: undefined,
							lastError: paused
								? "supervisor restarted while paused; start the exercise to restart the workflow"
								: `supervisor restarted; relaunching the ${exercise.solverStage} solver stage`,
						},
					];
				}),
			);
			this.state = {
				...loaded,
				version: 2,
				serverHost: this.options.settings.serverHost,
				running: false,
				exercises,
			};
		} catch {
			// A new coordinator intentionally does not import the removed campaign state.
		}
	}

	async start(): Promise<{ ok: boolean; error?: string }> {
		if (this.state.running) return { ok: true };
		this.state = { ...this.state, running: true, startedAt: this.state.startedAt ?? Date.now() };
		await this.save();
		const result = await this.sync();
		if (!result.ok) {
			this.state = { ...this.state, running: false };
			await this.save();
			return result;
		}
		this.timer = setInterval(() => void this.sync(), (this.options.settings.pollIntervalSec ?? 30) * 1000);
		return { ok: true };
	}

	async stop(): Promise<{ ok: boolean }> {
		if (this.timer !== undefined) clearInterval(this.timer);
		this.timer = undefined;
		this.state = { ...this.state, running: false };
		await this.save();
		return { ok: true };
	}

	async sync(): Promise<{ ok: boolean; error?: string }> {
		if (this.syncing !== undefined) {
			await this.syncing;
			return { ok: true };
		}
		let failure: string | undefined;
		this.syncing = this.syncOnce()
			.catch((cause: unknown) => {
				failure = errorMessage(cause);
			})
			.finally(() => {
				this.syncing = undefined;
			});
		await this.syncing;
		return failure === undefined ? { ok: true } : { ok: false, error: failure };
	}

	private updateExercise(exerciseId: number, patch: Partial<PlatformExerciseState>): void {
		const key = String(exerciseId);
		const current = this.state.exercises[key];
		if (current === undefined) return;
		this.state = { ...this.state, exercises: { ...this.state.exercises, [key]: { ...current, ...patch } } };
	}

	private async syncOnce(): Promise<void> {
		const firstSync = this.state.lastSyncedAt === undefined;
		const previousNoticeIds = new Set(this.state.notices.map((notice) => notice.id));
		const [summaries, notices, matchInfo] = await Promise.all([
			this.client.listExercises(),
			this.client.notices(),
			this.client.matchInfo(),
		]);
		const exercises = { ...this.state.exercises };
		for (const summary of summaries) {
			const key = String(summary.id);
			const previous = exercises[key];
			if (previous === undefined) {
				exercises[key] = {
					exerciseId: summary.id,
					category: summary.category,
					categoryName: summary.categoryName,
					name: summary.name,
					status: summary.hasSolved ? "solved" : "discovered",
					submissions: [],
					solverStage: "focused",
					runHistory: [],
				};
				this.event("exercise-discovered", `discovered ${summary.categoryName}/${summary.name}`, {
					exerciseId: summary.id,
				});
				continue;
			}
			exercises[key] = {
				...previous,
				category: summary.category,
				categoryName: summary.categoryName,
				name: summary.name,
			};
		}
		this.state = { ...this.state, notices, matchInfo, exercises, lastSyncedAt: Date.now() };

		for (const summary of summaries) {
			const exercise = this.state.exercises[String(summary.id)];
			if (exercise === undefined) continue;
			if (summary.hasSolved) {
				if (exercise.runID !== undefined) await this.options.manager.terminatePlatform(exercise.runID);
				if (exercise.status !== "solved")
					this.event("solved", `${exercise.name} is solved according to the platform`, {
						exerciseId: exercise.exerciseId,
						runID: exercise.runID,
					});
				this.updateExercise(summary.id, {
					status: "solved",
					runID: undefined,
					review: undefined,
					lastError: undefined,
				});
			} else if (exercise.status === "solved") {
				this.updateExercise(summary.id, {
					status: "discovered",
					solverStage: "focused",
					acceptedFlagHash: undefined,
					lastError: "platform reports this exercise is unsolved; restarting from focused GoT",
				});
			}
		}

		if (!firstSync) {
			for (const notice of notices.filter((entry) => !previousNoticeIds.has(entry.id))) {
				let message = `New platform announcement ${notice.id} (${notice.title}): ${notice.content}`;
				try {
					const detail = await this.client.noticeDetail(notice.id);
					message = `New platform announcement ${notice.id} (${detail.title}): ${detail.content}`;
				} catch {
					// The list body is sufficient when the detail endpoint is temporarily unavailable.
				}
				this.event("notice", message);
				await this.broadcast(message);
			}
		}

		const details = new Map<number, PlatformExerciseDetail>();
		for (const summary of summaries.filter((entry) => entry.isOpen && !entry.hasSolved)) {
			try {
				const detail = await this.client.exercise(summary.id);
				details.set(summary.id, detail);
				const exercise = this.state.exercises[String(summary.id)];
				if (exercise === undefined) continue;
				const hash = detailHash(detail);
				if (exercise.descriptionHash !== undefined && exercise.descriptionHash !== hash) {
					const message = `Platform hint/update for ${exercise.name}: ${detail.description}`;
					this.updateExercise(summary.id, { descriptionHash: hash, lastHintAt: Date.now() });
					this.event("hint", message, { exerciseId: summary.id, runID: exercise.runID });
					if (exercise.runID !== undefined) await this.options.manager.steerPlatform(exercise.runID, message);
				} else if (exercise.descriptionHash === undefined) {
					this.updateExercise(summary.id, { descriptionHash: hash });
				}
			} catch (cause) {
				const message = `exercise detail poll failed: ${errorMessage(cause)}`;
				const current = this.state.exercises[String(summary.id)];
				if (current?.lastError !== message) this.event("error", message, { exerciseId: summary.id });
				this.updateExercise(summary.id, { lastError: message });
			}
		}

		await this.inspectRuns();
		for (const summary of summaries.filter((entry) => entry.isOpen && !entry.hasSolved))
			await this.ensureRun(summary, details.get(summary.id));
		await this.save();
	}

	private async broadcast(message: string): Promise<void> {
		for (const exercise of Object.values(this.state.exercises)) {
			if (exercise.runID !== undefined && exercise.status === "running")
				await this.options.manager.steerPlatform(exercise.runID, message);
		}
	}

	private activeExerciseCount(): number {
		return Object.values(this.state.exercises).filter((exercise) =>
			["preparing", "running", "paused", "awaiting-review"].includes(exercise.status),
		).length;
	}

	private async ensureRun(summary: PlatformExerciseSummary, knownDetail?: PlatformExerciseDetail): Promise<void> {
		let current = this.state.exercises[String(summary.id)];
		if (
			current === undefined ||
			current.runID !== undefined ||
			current.status === "solved" ||
			current.status === "paused" ||
			current.status === "closed" ||
			current.status === "awaiting-review" ||
			current.status === "exhausted" ||
			current.status === "error"
		)
			return;
		if (
			current.status !== "preparing" &&
			this.activeExerciseCount() >= (this.options.settings.maxConcurrentExercises ?? 2)
		)
			return;
		try {
			const detail = knownDetail ?? (await this.client.exercise(summary.id));
			if (
				detail.isNeedInit &&
				current.status !== "preparing" &&
				(this.options.settings.autoStartEnvironments ?? true)
			) {
				await this.client.buildEnvironment(summary.id);
				this.updateExercise(summary.id, { status: "preparing", lastError: undefined });
				return;
			}
			if (detail.isNeedCheck) {
				this.updateExercise(summary.id, { status: "preparing", lastError: undefined });
				return;
			}
			if (detail.isNeedInit) {
				this.updateExercise(summary.id, { status: "discovered", lastError: undefined });
				return;
			}

			current = this.state.exercises[String(summary.id)] ?? current;
			const attachments = await this.storeAttachments(detail);
			const targets = endpointTargets(detail, summary.category);
			const stage = current.solverStage;
			const launched = await this.options.manager.launchPlatform(
				{
					category: summary.category,
					description:
						`[Platform exercise ${summary.id}: ${summary.name}]\n` +
						`Solver stage: ${stage === "focused" ? "focused single-root GoT" : "full multi-agent forest fallback"}.\n` +
						detail.description,
					...(targets[0] !== undefined ? { target: targets[0] } : {}),
					scope: targets,
					constraints: launchConstraints(detail, attachments, this.state.matchInfo, this.state.notices, stage),
					flagTemplate: "^(?:flag\\{[^{}\\r\\n]+\\}|[^\\r\\n]{1,256})$",
					flagCount: 1,
					orchestrationMode: stage,
					budgets: stage === "focused" ? { maxTrees: 1 } : {},
				},
				{
					baseUrl: this.options.model.baseUrl,
					baseUrlMode: this.options.model.baseUrlMode,
					api: this.options.model.api,
					...(this.options.model.token !== undefined ? { token: this.options.model.token } : {}),
					...(this.options.model.credentials !== undefined ? { credentials: this.options.model.credentials } : {}),
				},
				{
					default: this.options.model.model,
					main: this.options.model.model,
					tree: this.options.model.model,
					verify: this.options.model.model,
				},
			);
			if (!launched.ok || launched.runID === undefined) {
				const message = launched.problems?.join("; ") ?? "platform run launch failed";
				if (!message.includes("run cap reached")) {
					this.updateExercise(summary.id, { status: "error", lastError: message });
					this.event("error", message, { exerciseId: summary.id });
				}
				return;
			}
			const attempt: PlatformRunAttempt = { runID: launched.runID, stage, startedAt: Date.now() };
			this.updateExercise(summary.id, {
				status: "running",
				runID: launched.runID,
				runHistory: [...current.runHistory, attempt],
				lastError: undefined,
			});
			this.event("run-started", `${summary.name} started ${stage} solver ${launched.runID}`, {
				exerciseId: summary.id,
				runID: launched.runID,
			});
		} catch (cause) {
			const message = errorMessage(cause);
			this.updateExercise(summary.id, { status: "error", lastError: message });
			this.event("error", message, { exerciseId: summary.id });
		}
	}

	private finishAttempt(exercise: PlatformExerciseState, end: string): PlatformRunAttempt[] {
		if (exercise.runID === undefined) return [...exercise.runHistory];
		return exercise.runHistory.map((attempt) =>
			attempt.runID === exercise.runID && attempt.finishedAt === undefined
				? { ...attempt, finishedAt: Date.now(), end }
				: attempt,
		);
	}

	private fallback(exercise: PlatformExerciseState, reason: string, end: string): void {
		const runID = exercise.runID;
		this.updateExercise(exercise.exerciseId, {
			status: "discovered",
			runID: undefined,
			solverStage: "forest",
			runHistory: this.finishAttempt(exercise, end),
			review: undefined,
			lastError: reason,
		});
		this.event("fallback", `${exercise.name}: ${reason}; starting full multi-agent forest`, {
			exerciseId: exercise.exerciseId,
			...(runID !== undefined ? { runID } : {}),
		});
	}

	private exhaust(exercise: PlatformExerciseState, reason: string, end: string): void {
		this.updateExercise(exercise.exerciseId, {
			status: end === "error" ? "error" : "exhausted",
			runID: undefined,
			runHistory: this.finishAttempt(exercise, end),
			review: undefined,
			lastError: reason,
		});
	}

	private async inspectRuns(): Promise<void> {
		for (const snapshot of Object.values(this.state.exercises)) {
			if (snapshot.runID === undefined || snapshot.status !== "running") continue;
			const active = this.options.controlPlane.getRun(snapshot.runID);
			if (active !== undefined) {
				await this.submitActiveCandidates(snapshot, active.engine);
				continue;
			}
			const view = this.options.manager.consoleView(snapshot.runID);
			if (view.active) continue;
			const finalFlag = view.result?.flag ?? (await this.persistedFinalFlag(snapshot.runID));
			if (finalFlag !== undefined)
				await this.submitCandidate(snapshot, finalFlag, `terminal:${snapshot.runID}`, "terminal");
			const current = this.state.exercises[String(snapshot.exerciseId)] ?? snapshot;
			if (current.status === "solved" || current.status === "awaiting-review") continue;
			const end = view.result?.end ?? "unavailable";
			if (current.solverStage === "focused")
				this.fallback(current, `focused solver ended without an accepted flag (${end})`, end);
			else this.exhaust(current, `full multi-agent fallback ended without an accepted flag (${end})`, end);
		}
	}

	private async submitActiveCandidates(exercise: PlatformExerciseState, engine: EngineControls): Promise<void> {
		const submitted = new Set(exercise.submissions.map((submission) => submission.candidateHash));
		for (const pending of engine.flagQueue().pending) {
			const hash = candidateHash(pending.candidateFlag);
			if (submitted.has(hash)) continue;
			await this.submitCandidate(exercise, pending.candidateFlag, pending.recordId, "pending", engine);
			submitted.add(hash);
			const status = this.state.exercises[String(exercise.exerciseId)]?.status;
			if (status === "awaiting-review" || status === "solved") break;
		}
	}

	private shouldRequireReview(exercise: PlatformExerciseState): boolean {
		return (
			exercise.remainingAttempts !== undefined &&
			exercise.remainingAttempts <= (this.options.settings.manualReviewRemainingAttempts ?? 5)
		);
	}

	private async submitCandidate(
		exercise: PlatformExerciseState,
		candidate: string,
		recordId: string,
		source: "pending" | "terminal",
		engine?: EngineControls,
		force = false,
	): Promise<void> {
		const current = this.state.exercises[String(exercise.exerciseId)] ?? exercise;
		const hash = candidateHash(candidate);
		const previous = current.submissions.find((submission) => submission.candidateHash === hash);
		if (previous?.accepted === true) {
			this.updateExercise(exercise.exerciseId, {
				status: "solved",
				acceptedFlagHash: hash,
				review: undefined,
				lastError: undefined,
			});
			return;
		}
		if (previous !== undefined) return;
		if (current.submissions.length >= 50) {
			this.updateExercise(exercise.exerciseId, {
				status: "error",
				lastError: "platform submission limit reached (50)",
			});
			return;
		}
		if (!force && this.shouldRequireReview(current)) {
			this.updateExercise(exercise.exerciseId, {
				status: "awaiting-review",
				review: { source, recordId, candidateHash: hash, requestedAt: Date.now() },
				lastError: `only ${current.remainingAttempts} platform submission attempt(s) remain; manual confirmation required`,
			});
			return;
		}
		let result: { accepted: boolean; message?: string; remainingAttempts?: number };
		try {
			result = await this.client.submitFlag(exercise.exerciseId, candidate);
		} catch (cause) {
			this.updateExercise(exercise.exerciseId, { lastError: `flag submission deferred: ${errorMessage(cause)}` });
			return;
		}
		this.updateExercise(exercise.exerciseId, {
			submissions: [
				...current.submissions,
				{
					recordId,
					candidateHash: hash,
					submittedAt: Date.now(),
					accepted: result.accepted,
					...(result.message !== undefined ? { message: result.message } : {}),
				},
			],
			...(result.remainingAttempts !== undefined ? { remainingAttempts: result.remainingAttempts } : {}),
			...(result.accepted
				? { status: "solved", acceptedFlagHash: hash, review: undefined, lastError: undefined }
				: {
						status: "running",
						review: undefined,
						lastError: `platform rejected candidate${result.message === undefined ? "" : `: ${result.message}`}`,
					}),
		});
		if (engine !== undefined) {
			if (result.accepted) await engine.confirmFlag(recordId);
			else await engine.rejectFlag(recordId, result.message ?? "the platform rejected this candidate");
		}
		if (result.accepted) {
			this.event("solved", `${exercise.name} solved by ${exercise.solverStage} solver`, {
				exerciseId: exercise.exerciseId,
				runID: exercise.runID,
			});
			await this.recoverEnvironment(exercise.exerciseId);
		}
	}

	async submitReviewed(exerciseId: number): Promise<{ ok: boolean; error?: string }> {
		const exercise = this.state.exercises[String(exerciseId)];
		if (exercise === undefined) return { ok: false, error: `unknown platform exercise ${exerciseId}` };
		if (exercise.status !== "awaiting-review" || exercise.review === undefined)
			return { ok: false, error: "this exercise has no flag awaiting manual review" };
		if (exercise.review.source === "terminal") {
			if (exercise.runID === undefined) return { ok: false, error: "reviewed terminal run is missing" };
			const candidate = await this.persistedFinalFlag(exercise.runID);
			if (candidate === undefined || candidateHash(candidate) !== exercise.review.candidateHash)
				return { ok: false, error: "reviewed terminal flag is no longer available" };
			await this.submitCandidate(exercise, candidate, `terminal:${exercise.runID}`, "terminal", undefined, true);
			await this.save();
			return { ok: true };
		}
		if (exercise.runID === undefined) return { ok: false, error: "reviewed active run is missing" };
		const active = this.options.controlPlane.getRun(exercise.runID);
		if (active === undefined) return { ok: false, error: "reviewed active run is no longer attached" };
		const pending = active.engine
			.flagQueue()
			.pending.find(
				(entry) =>
					entry.recordId === exercise.review?.recordId &&
					candidateHash(entry.candidateFlag) === exercise.review?.candidateHash,
			);
		if (pending === undefined) return { ok: false, error: "reviewed flag candidate is no longer pending" };
		await this.submitCandidate(exercise, pending.candidateFlag, pending.recordId, "pending", active.engine, true);
		await this.save();
		return { ok: true };
	}

	async controlExercise(
		exerciseId: number,
		action: "start" | "pause" | "resume" | "close" | "restart",
	): Promise<{ ok: boolean; error?: string }> {
		const exercise = this.state.exercises[String(exerciseId)];
		if (exercise === undefined) return { ok: false, error: `unknown platform exercise ${exerciseId}` };
		if (exercise.status === "solved") return { ok: false, error: "the exercise is already solved" };
		if (action === "pause") {
			if (exercise.status === "paused") return { ok: true };
			if (exercise.runID === undefined || exercise.status !== "running")
				return { ok: false, error: "only a running exercise can be paused" };
			const result = await this.options.manager.pausePlatform(exercise.runID);
			if (!result.ok) return result;
			this.updateExercise(exerciseId, { status: "paused", lastError: undefined });
		} else if (action === "resume") {
			if (exercise.status !== "paused" || exercise.runID === undefined)
				return { ok: false, error: "only a paused exercise can be resumed" };
			const result = await this.options.manager.resumePlatform(exercise.runID);
			if (!result.ok) return result;
			this.updateExercise(exerciseId, { status: "running", lastError: undefined });
		} else if (action === "close") {
			if (exercise.runID !== undefined) await this.options.manager.terminatePlatform(exercise.runID);
			await this.recoverEnvironment(exerciseId);
			this.updateExercise(exerciseId, {
				status: "closed",
				runID: undefined,
				runHistory: this.finishAttempt(exercise, "operator-closed"),
				review: undefined,
				lastError: "exercise was closed by the operator",
			});
		} else {
			if (action === "restart" && exercise.runID !== undefined)
				await this.options.manager.terminatePlatform(exercise.runID);
			if (action === "restart") await this.recoverEnvironment(exerciseId);
			if (action === "start" && (exercise.status === "running" || exercise.status === "preparing"))
				return { ok: true };
			this.updateExercise(exerciseId, {
				status: "discovered",
				runID: undefined,
				solverStage: "focused",
				...(action === "restart" ? { runHistory: this.finishAttempt(exercise, "operator-restart") } : {}),
				review: undefined,
				lastError: undefined,
			});
			const result = await this.sync();
			if (!result.ok) return result;
		}
		await this.save();
		return { ok: true };
	}

	private async persistedFinalFlag(runID: string): Promise<string | undefined> {
		try {
			const raw = JSON.parse(
				await readFile(join(this.options.worktree, ".ctf", runID, "forest.json"), "utf8"),
			) as unknown;
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
			const flag = (raw as Record<string, unknown>).flag;
			return typeof flag === "string" && flag.trim() !== "" ? flag.trim() : undefined;
		} catch {
			return undefined;
		}
	}

	private async recoverEnvironment(exerciseId: number): Promise<void> {
		try {
			await this.client.recoverEnvironment(exerciseId);
		} catch {
			// The environment may have expired or never have been initialized.
		}
	}

	private attachmentsDir(exerciseId: number): string {
		return join(this.options.worktree, ".ze-agent", "platform", "exercises", String(exerciseId), "attachments");
	}

	async matchInfo(): Promise<PlatformMatchInfo> {
		return this.client.matchInfo();
	}

	async overview(): Promise<PlatformOverview> {
		return this.client.overview();
	}

	async noticeDetail(id: number): Promise<PlatformNoticeDetail> {
		return this.client.noticeDetail(id);
	}

	async exerciseDetail(exerciseId: number): Promise<PlatformExerciseDetail> {
		return this.client.exercise(exerciseId);
	}

	async listAttachments(exerciseId: number): Promise<readonly PlatformAttachmentFile[]> {
		let entries: string[];
		try {
			entries = await readdir(this.attachmentsDir(exerciseId));
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw cause;
		}
		const files: PlatformAttachmentFile[] = [];
		for (const entry of entries) {
			if (entry.endsWith(".sha256")) continue;
			const info = await stat(join(this.attachmentsDir(exerciseId), entry));
			if (info.isFile()) files.push({ name: entry, size: info.size, updatedAt: info.mtimeMs });
		}
		return files.sort((left, right) => left.name.localeCompare(right.name));
	}

	async downloadAttachments(exerciseId: number): Promise<readonly PlatformAttachmentFile[]> {
		await this.storeAttachments(await this.client.exercise(exerciseId));
		return this.listAttachments(exerciseId);
	}

	async attachmentPath(exerciseId: number, name: string): Promise<string | undefined> {
		if (!/^[^/\\]+$/.test(name) || name.includes("..")) return undefined;
		const root = resolve(this.attachmentsDir(exerciseId));
		const candidate = resolve(root, name);
		if (!candidate.startsWith(`${root}${sep}`)) return undefined;
		try {
			await access(candidate);
			return candidate;
		} catch {
			return undefined;
		}
	}

	private async storeAttachments(detail: PlatformExerciseDetail): Promise<string[]> {
		const directory = this.attachmentsDir(detail.id);
		await mkdir(directory, { recursive: true });
		const paths: string[] = [];
		for (const attachment of detail.attachments) {
			const attachmentUrl = new URL(
				attachment.url,
				`${this.options.settings.serverHost.replace(/\/$/, "")}/`,
			).toString();
			const response = await (this.options.fetch ?? globalThis.fetch)(attachmentUrl);
			if (!response.ok) throw new Error(`attachment ${attachment.name}: HTTP ${response.status}`);
			const bytes = new Uint8Array(await response.arrayBuffer());
			const path = join(directory, safeName(attachment.name));
			await writeFile(path, bytes);
			await writeFile(
				`${path}.sha256`,
				`${createHash("sha256").update(bytes).digest("hex")}  ${basename(path)}\n`,
				"utf8",
			);
			paths.push(path);
		}
		return paths;
	}
}

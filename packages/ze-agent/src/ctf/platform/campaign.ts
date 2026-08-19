import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { ChallengeCategory } from "../challenge.ts";
import type { PlatformModelSettings, PlatformSettings } from "../config.ts";
import type { EngineControls } from "../web/api.ts";
import type { WebControlPlane } from "../web/server.ts";
import type { RunManager } from "../web/supervisor.ts";
import { candidateHash, PlatformClient } from "./client.ts";
import type {
	PlatformApiClient,
	PlatformCampaignState,
	PlatformExerciseDetail,
	PlatformExerciseState,
	PlatformExerciseSummary,
	PlatformMatchInfo,
	PlatformNoticeDetail,
	PlatformOverview,
} from "./types.ts";

export interface PlatformAttachmentFile {
	readonly name: string;
	readonly size: number;
	readonly updatedAt: number;
}

export interface PlatformCampaignApi {
	view(): PlatformCampaignState;
	start(): Promise<{ ok: boolean; error?: string }>;
	stop(): Promise<{ ok: boolean }>;
	sync(): Promise<{ ok: boolean; error?: string }>;
	controlExercise(
		exerciseId: number,
		action: "start" | "pause" | "resume" | "close" | "restart",
	): Promise<{ ok: boolean; error?: string }>;
	submitReviewed(exerciseId: number): Promise<{ ok: boolean; error?: string }>;
	/** Live reads straight from the platform API (the 混合赛题 console page). */
	matchInfo(): Promise<PlatformMatchInfo>;
	overview(): Promise<PlatformOverview>;
	noticeDetail(id: number): Promise<PlatformNoticeDetail>;
	exerciseDetail(exerciseId: number): Promise<PlatformExerciseDetail>;
	/** Attachments cached under .ze-agent/platform/exercises/<id>/attachments/. */
	listAttachments(exerciseId: number): Promise<readonly PlatformAttachmentFile[]>;
	downloadAttachments(exerciseId: number): Promise<readonly PlatformAttachmentFile[]>;
	attachmentPath(exerciseId: number, name: string): Promise<string | undefined>;
}

export interface PlatformCampaignOptions {
	readonly worktree: string;
	readonly settings: PlatformSettings;
	readonly model: PlatformModelSettings;
	readonly manager: RunManager;
	readonly controlPlane: WebControlPlane;
	readonly fetch?: typeof globalThis.fetch;
	readonly client?: PlatformApiClient;
	readonly comparisonProblems?: readonly string[];
}

function safeName(name: string): string {
	const cleaned = basename(name).replace(/[^a-zA-Z0-9._-]+/g, "_");
	return cleaned === "" || cleaned === "." || cleaned === ".." ? "attachment.bin" : cleaned;
}

function targetFrom(detail: PlatformExerciseDetail, category: ChallengeCategory): string | undefined {
	const endpoint = detail.endpoints[0];
	if (endpoint === undefined) return undefined;
	const host = endpoint.isProxy ? endpoint.proxyIps[0] : endpoint.exposeIps[0];
	if (host === undefined) return undefined;
	const port = endpoint.isProxy ? endpoint.portMappings[0]?.proxy : endpoint.ports[0];
	const address = port === undefined ? host : `${host}:${port}`;
	return category === "web" || category === "pentest" ? `http://${address}` : address;
}

function constraintsFrom(
	detail: PlatformExerciseDetail,
	attachmentPaths: readonly string[],
	requiredSkill?: string,
): string[] {
	return [
		"This is one isolated platform challenge. Never call the platform API and never submit flags directly.",
		"Return evidence-gated flag candidates to the local engine; the deterministic platform coordinator owns submission.",
		...(requiredSkill === undefined
			? []
			: [
					`Required platform skill: ${requiredSkill}. Call load_skill with this exact name before reconnaissance or execution.`,
				]),
		...detail.endpoints.map((endpoint) => `Authorized endpoint metadata: ${JSON.stringify(endpoint)}`),
		...attachmentPaths.map((path) => `Downloaded challenge attachment: ${path}`),
	];
}

export class PlatformCampaign implements PlatformCampaignApi {
	private readonly options: PlatformCampaignOptions;
	private readonly client: PlatformApiClient;
	private readonly statePath: string;
	private state: PlatformCampaignState;
	private timer?: NodeJS.Timeout;
	private syncing?: Promise<void>;

	constructor(options: PlatformCampaignOptions) {
		this.options = options;
		this.client =
			options.client ??
			new PlatformClient(
				{
					serverHost: options.settings.serverHost,
					accessKey: options.settings.accessKey,
					pollIntervalSec: options.settings.pollIntervalSec ?? 30,
					autoStartEnvironments: options.settings.autoStartEnvironments ?? true,
				},
				options.fetch,
			);
		this.statePath = join(options.worktree, ".ze-agent", "platform", "campaign.json");
		this.state = { version: 1, serverHost: options.settings.serverHost, running: false, notices: [], exercises: {} };
	}

	view(): PlatformCampaignState {
		return this.options.comparisonProblems === undefined
			? this.state
			: { ...this.state, comparisonProblems: [...this.options.comparisonProblems] };
	}

	private async save(): Promise<void> {
		await mkdir(join(this.options.worktree, ".ze-agent", "platform"), { recursive: true });
		const temp = `${this.statePath}.tmp-${process.pid}`;
		await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
		await rename(temp, this.statePath);
	}

	async load(): Promise<void> {
		try {
			const loaded = JSON.parse(await readFile(this.statePath, "utf8")) as PlatformCampaignState;
			const exercises = Object.fromEntries(
				Object.entries(loaded.exercises).map(([key, exercise]) => [
					key,
					exercise.status === "paused"
						? {
								...exercise,
								status: "closed" as const,
								lastError: "supervisor restarted while paused; start this exercise to create a new run",
							}
						: exercise,
				]),
			);
			this.state = { ...loaded, exercises, serverHost: this.options.settings.serverHost, running: false };
		} catch {
			// First start or invalid stale state: begin from a clean, secret-free document.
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
		this.syncing = (async () => {
			try {
				await this.syncOnce();
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}
		})().finally(() => {
			this.syncing = undefined;
		});
		await this.syncing;
		return failure === undefined ? { ok: true } : { ok: false, error: failure };
	}

	private async syncOnce(): Promise<void> {
		const [summaries, notices] = await Promise.all([this.client.listExercises(), this.client.notices()]);
		const exercises = { ...this.state.exercises };
		for (const summary of summaries) {
			const key = String(summary.id);
			const previous = exercises[key];
			exercises[key] = previous ?? {
				exerciseId: summary.id,
				category: summary.category,
				categoryName: summary.categoryName,
				name: summary.name,
				status: summary.hasSolved ? "solved" : "discovered",
				submissions: [],
			};
			if (summary.hasSolved && exercises[key]?.status !== "solved")
				exercises[key] = { ...exercises[key]!, status: "solved", review: undefined, lastError: undefined };
			if (!summary.hasSolved && exercises[key]?.status === "solved")
				exercises[key] = {
					...exercises[key]!,
					status: exercises[key]!.runID === undefined ? "discovered" : "running",
					acceptedFlagHash: undefined,
					lastError: "platform reports this exercise is unsolved; resuming validation",
				};
		}
		this.state = { ...this.state, notices, exercises, lastSyncedAt: Date.now() };
		await this.save();

		for (const summary of summaries.filter((entry) => entry.isOpen && !entry.hasSolved))
			await this.ensureRun(summary);
		await this.submitPendingFlags();
		await this.save();
	}

	private attachmentsDir(exerciseId: number): string {
		return join(this.options.worktree, ".ze-agent", "platform", "exercises", String(exerciseId), "attachments");
	}

	private unsupportedClient(name: string): never {
		throw new Error(`当前平台适配器不支持 ${name}（需要 DASCTF 适配器）`);
	}

	async matchInfo(): Promise<PlatformMatchInfo> {
		if (this.client.matchInfo === undefined) this.unsupportedClient("matchInfo");
		return this.client.matchInfo();
	}

	async overview(): Promise<PlatformOverview> {
		if (this.client.overview === undefined) this.unsupportedClient("overview");
		return this.client.overview();
	}

	async noticeDetail(id: number): Promise<PlatformNoticeDetail> {
		if (this.client.noticeDetail === undefined) this.unsupportedClient("noticeDetail");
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
		const detail = await this.client.exercise(exerciseId);
		await this.storeAttachments(detail);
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

	private async ensureRun(summary: PlatformExerciseSummary): Promise<void> {
		const current = this.state.exercises[String(summary.id)];
		if (
			current === undefined ||
			current.runID !== undefined ||
			current.status === "solved" ||
			current.status === "paused" ||
			current.status === "closed"
		)
			return;
		try {
			const detail = await this.client.exercise(summary.id);
			if (current.lastError !== undefined) this.updateExercise(summary.id, { lastError: undefined });
			if (
				detail.isNeedInit &&
				current.status !== "preparing" &&
				(this.options.settings.autoStartEnvironments ?? true)
			) {
				await this.client.buildEnvironment(summary.id);
				this.updateExercise(summary.id, { status: "preparing" });
				return;
			}
			if (detail.isNeedCheck) {
				this.updateExercise(summary.id, { status: "preparing" });
				return;
			}
			if (detail.isNeedInit) {
				this.updateExercise(summary.id, { status: "discovered", lastError: undefined });
				return;
			}
			const attachments = await this.storeAttachments(detail);
			const target = targetFrom(detail, summary.category);
			const launched = await this.options.manager.launchPlatform(
				{
					category: summary.category,
					description: `[Platform exercise ${summary.id}: ${summary.name}]\n${detail.description}`,
					...(target !== undefined ? { target } : {}),
					scope: target !== undefined ? [target] : [],
					constraints: constraintsFrom(detail, attachments, this.options.settings.skill),
					flagTemplate: "^(?:DASCTF|flag)\\{[^{}]+\\}$",
					flagCount: 1,
					budgets: { maxTrees: 1 },
					roleModels: {
						model: this.options.model.model,
						main: this.options.model.model,
						tree: this.options.model.model,
						verify: this.options.model.model,
					},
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
				if (!message.includes("run cap reached"))
					this.updateExercise(summary.id, { status: "error", lastError: message });
				return;
			}
			this.updateExercise(summary.id, { status: "running", runID: launched.runID, lastError: undefined });
		} catch (error) {
			this.updateExercise(summary.id, {
				status: "error",
				lastError: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private updateExercise(exerciseId: number, patch: Partial<PlatformExerciseState>): void {
		const key = String(exerciseId);
		const current = this.state.exercises[key];
		if (current === undefined) return;
		this.state = { ...this.state, exercises: { ...this.state.exercises, [key]: { ...current, ...patch } } };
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
			if (exercise.runID !== undefined) {
				const result = await this.options.manager.terminatePlatform(exercise.runID);
				if (!result.ok) return result;
			}
			// 关闭随解题 run 一并回收平台靶机环境（best-effort：环境可能已过期或从未启动）。
			await this.recoverEnvironment(exerciseId);
			this.updateExercise(exerciseId, {
				status: "closed",
				review: undefined,
				lastError: "exercise was terminated by the operator; start it to create a new run",
			});
		} else if (action === "restart") {
			// 重启 = 终结当前解题 run + 回收平台环境，然后回到 discovered 由 sync 重建环境并起新 run。
			if (exercise.runID !== undefined) {
				const result = await this.options.manager.terminatePlatform(exercise.runID);
				if (!result.ok) return result;
			}
			await this.recoverEnvironment(exerciseId);
			this.updateExercise(exerciseId, {
				status: "discovered",
				runID: undefined,
				review: undefined,
				lastError: undefined,
			});
			const result = await this.sync();
			if (!result.ok) return result;
		} else {
			if (exercise.status === "running" || exercise.status === "preparing") return { ok: true };
			this.updateExercise(exerciseId, {
				status: "discovered",
				runID: undefined,
				review: undefined,
				lastError: undefined,
			});
			const result = await this.sync();
			if (!result.ok) return result;
		}
		await this.save();
		return { ok: true };
	}

	/** Best-effort /ctf/recover-exercise-env — absent on generic skill adapters, tolerated failures. */
	private async recoverEnvironment(exerciseId: number): Promise<void> {
		try {
			await this.client.recoverEnvironment?.(exerciseId);
		} catch {
			// The environment may not exist (expired or never built); lifecycle control must not fail on it.
		}
	}

	private async persistedFinalFlag(runID: string): Promise<string | undefined> {
		try {
			const raw = JSON.parse(
				await readFile(join(this.options.worktree, ".ctf", runID, "forest.json"), "utf8"),
			) as unknown;
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
			const flag = (raw as Record<string, unknown>).flag;
			return typeof flag === "string" && flag.trim() !== "" ? flag : undefined;
		} catch {
			return undefined;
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
		if (previous !== undefined) {
			if (source === "terminal")
				this.updateExercise(exercise.exerciseId, {
					status: "discovered",
					runID: undefined,
					review: undefined,
					lastError: "terminal flag was already rejected by the platform; queued for a fresh run",
				});
			return;
		}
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
		} catch (error) {
			this.updateExercise(exercise.exerciseId, {
				lastError: `flag submission deferred: ${error instanceof Error ? error.message : String(error)}`,
			});
			return;
		}
		const submission = {
			recordId,
			candidateHash: hash,
			submittedAt: Date.now(),
			accepted: result.accepted,
			...(result.message !== undefined ? { message: result.message } : {}),
		};
		this.updateExercise(exercise.exerciseId, {
			submissions: [...current.submissions, submission],
			...(result.remainingAttempts !== undefined ? { remainingAttempts: result.remainingAttempts } : {}),
			...(result.accepted
				? { status: "solved", acceptedFlagHash: hash, review: undefined, lastError: undefined }
				: source === "terminal"
					? {
							status: "discovered",
							runID: undefined,
							review: undefined,
							lastError: `platform rejected terminal flag${result.message === undefined ? "" : `: ${result.message}`}`,
						}
					: {
							status: "running",
							review: undefined,
							lastError: `platform rejected candidate${result.message === undefined ? "" : `: ${result.message}`}`,
						}),
		});
		if (engine !== undefined) {
			if (result.accepted) await engine.confirmFlag(recordId);
			else
				await engine.rejectFlag(
					recordId,
					`platform rejected candidate${result.message === undefined ? "" : `: ${result.message}`}`,
				);
		}
	}

	private async submitTerminalFlag(exercise: PlatformExerciseState, candidate: string, force = false): Promise<void> {
		await this.submitCandidate(
			exercise,
			candidate,
			`terminal:${exercise.runID ?? "unknown"}`,
			"terminal",
			undefined,
			force,
		);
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
			await this.submitTerminalFlag(exercise, candidate, true);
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

	private async submitPendingFlags(): Promise<void> {
		for (const exercise of Object.values(this.state.exercises)) {
			if (exercise.runID === undefined || exercise.status !== "running") continue;
			const active = this.options.controlPlane.getRun(exercise.runID);
			if (active === undefined) {
				const view = this.options.manager.consoleView(exercise.runID);
				if (view.active) continue;
				const finalFlag = view.result?.flag ?? (await this.persistedFinalFlag(exercise.runID));
				if (finalFlag !== undefined) {
					await this.submitTerminalFlag(exercise, finalFlag);
					continue;
				}
				if (view.result !== undefined)
					this.updateExercise(exercise.exerciseId, {
						status:
							view.result.flag !== undefined ? "solved" : view.result.end === "error" ? "error" : "exhausted",
					});
				else
					this.updateExercise(exercise.exerciseId, {
						status: "discovered",
						runID: undefined,
						lastError: "previous child run is unavailable; queued for relaunch",
					});
				continue;
			}
			const submitted = new Set(exercise.submissions.map((submission) => submission.candidateHash));
			for (const pending of active.engine.flagQueue().pending) {
				const hash = candidateHash(pending.candidateFlag);
				if (submitted.has(hash)) continue;
				if (submitted.size >= 50) {
					this.updateExercise(exercise.exerciseId, {
						status: "error",
						lastError: "platform submission limit reached (50)",
					});
					break;
				}
				await this.submitCandidate(exercise, pending.candidateFlag, pending.recordId, "pending", active.engine);
				submitted.add(hash);
				if (this.state.exercises[String(exercise.exerciseId)]?.status === "awaiting-review") break;
			}
		}
	}
}

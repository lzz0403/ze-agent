/**
 * supervisor.ts — the F7 run manager (§13.9): the launch wizard's payload
 * validation (reusing the intake's scope/budget parsers), the per-run
 * registry (one AbortController per run), the `maxConcurrentRuns` gate
 * (default 2), and abort-all on supervisor shutdown.
 *
 * Runs launch from the wizard, not the chat intake: the validated form IS the
 * collect → confirm. Each launch creates the run directory up front
 * (`BlackboardStore.createRun`) and drives the standard engine stack via
 * `executeRun` in the background — the supervisor reuses the F6 run driver
 * verbatim, only its I/O is web-shaped: progress prints become bus events,
 * §14.17 questions surface as answerable console state, and the console
 * input line feeds the run's line queue (with `wake <agent>` intercepted
 * before it, mirroring how the CLI input layer intercepts `revive`).
 */

import { stat } from "node:fs/promises";
import { BlackboardStore, type RunInfo } from "../blackboard.ts";
import { CHALLENGE_CATEGORIES, type ChallengeCategory, isChallengeCategory } from "../challenge.ts";
import { parseBudgetOverrides, resolveBudgets } from "../config.ts";
import { type ConfirmedScope, deriveTargetFromDescription, generateRunID } from "../intake.ts";
import type { AgentHarness, Api, Model, Models, Skill } from "../pi.ts";
import {
	createLiveModelsFromEnv,
	executeRun,
	type LiveApiConfig,
	type LiveRoleModels,
	type RoleModelNames,
} from "../run.ts";
import type { ToolWorkerManager } from "../tool-worker/manager.ts";
import type { Budgets } from "../tree/types.ts";
import {
	parseRunIDTimestamp,
	type RunConsoleResult,
	type RunConsoleView,
	type SupervisorApi,
	type SupervisorLaunchOutcome,
} from "./api.ts";
import type { LiveAgentRef, LiveHub } from "./live.ts";
import type { WebControlPlane } from "./server.ts";

// ---------------------------------------------------------------------------
// The launch wizard payload (§13.9)
// ---------------------------------------------------------------------------

export interface WizardSpec {
	readonly category: ChallengeCategory;
	readonly description: string;
	readonly target?: string;
	/** F23: chat session workspace — the run executes there when provided. */
	readonly workdir?: string;
	readonly scope: readonly string[];
	readonly constraints: readonly string[];
	/** §6.1: optional flag format regex; non-matching candidates fail the gate. */
	readonly flagTemplate?: string;
	/** F13: number of operator-confirmed flag slots (default 1, max 32). */
	readonly flagCount?: number;
	readonly budgets: Partial<Budgets>;
	readonly roleModels: {
		readonly model?: string;
		readonly main?: string;
		readonly tree?: string;
		readonly verify?: string;
	};
}

function stringListProblem(key: string, value: unknown): string | undefined {
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
		return `"${key}" must be an array of non-empty strings`;
	}
	return undefined;
}

/**
 * Validate one wizard document. Every problem is reported together (the
 * config.ts rule: a silently ignored field is a safety problem, §17).
 */
export function validateWizardPayload(raw: unknown): { spec?: WizardSpec; problems: string[] } {
	const problems: string[] = [];
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return {
			problems: ["wizard payload must be an object { category, description, target?, scope?, constraints?, ... }"],
		};
	}
	const doc = raw as Record<string, unknown>;

	let category: ChallengeCategory = "web";
	if (typeof doc.category !== "string" || !isChallengeCategory(doc.category.toLowerCase()))
		problems.push(`"category" is required and must be one of: ${CHALLENGE_CATEGORIES.join(", ")}`);
	else category = doc.category.toLowerCase() as ChallengeCategory;

	let description = "";
	if (typeof doc.description !== "string" || doc.description.trim() === "")
		problems.push(`"description" is required and must be a non-empty string`);
	else description = doc.description.trim();

	let target: string | undefined;
	if (doc.target !== undefined) {
		if (typeof doc.target !== "string") problems.push(`"target" must be a string when provided`);
		else if (doc.target.trim() !== "") target = doc.target.trim();
	}

	let workdir: string | undefined;
	if (doc.workdir !== undefined) {
		if (typeof doc.workdir !== "string" || doc.workdir.trim() === "")
			problems.push(`"workdir" must be a non-empty string when provided`);
		else workdir = doc.workdir.trim();
	}

	let scope: string[] = [];
	if (doc.scope !== undefined) {
		const problem = stringListProblem("scope", doc.scope);
		if (problem !== undefined) problems.push(problem);
		else scope = (doc.scope as string[]).map((entry) => entry.trim());
	}
	if (target === undefined && scope.length > 0) problems.push(`"scope" requires a non-empty "target"`);
	let constraints: string[] = [];
	if (doc.constraints !== undefined) {
		const problem = stringListProblem("constraints", doc.constraints);
		if (problem !== undefined) problems.push(problem);
		else constraints = (doc.constraints as string[]).map((entry) => entry.trim());
	}

	let flagTemplate: string | undefined;
	if (doc.flagTemplate !== undefined) {
		if (typeof doc.flagTemplate !== "string" || doc.flagTemplate.trim() === "") {
			problems.push(`"flagTemplate" must be a non-empty regex string when provided`);
		} else {
			try {
				new RegExp(doc.flagTemplate.trim());
				flagTemplate = doc.flagTemplate.trim();
			} catch (cause) {
				problems.push(`"flagTemplate" does not compile as a regex — ${(cause as Error).message}`);
			}
		}
	}

	let flagCount: number | undefined;
	if (doc.flagCount !== undefined) {
		if (
			typeof doc.flagCount !== "number" ||
			!Number.isInteger(doc.flagCount) ||
			doc.flagCount < 0 ||
			doc.flagCount > 32
		) {
			problems.push(`"flagCount" must be an integer between 0 and 32 when provided (0 = auto: open-ended slots)`);
		} else {
			flagCount = doc.flagCount;
		}
	}

	let budgets: Partial<Budgets> = {};
	if (doc.budgets !== undefined) {
		if (typeof doc.budgets !== "object" || doc.budgets === null || Array.isArray(doc.budgets)) {
			problems.push(`"budgets" must be an object of §9 budget names to positive integers`);
		} else {
			const parsed = parseBudgetOverrides(doc.budgets as Record<string, unknown>);
			problems.push(...parsed.problems);
			budgets = parsed.budgets;
		}
	}

	const roleModels: { model?: string; main?: string; tree?: string; verify?: string } = {};
	for (const [key, field] of [
		["model", "model"],
		["mainModel", "main"],
		["treeModel", "tree"],
		["verifyModel", "verify"],
	] as const) {
		const value = doc[key];
		if (value === undefined) continue;
		if (typeof value !== "string" || value.trim() === "") {
			problems.push(`"${key}" must be a non-empty string ("provider/model" or a model id)`);
			continue;
		}
		roleModels[field] = value.trim();
	}

	if (problems.length > 0) return { problems };
	return {
		spec: {
			category,
			description,
			...(target !== undefined ? { target } : {}),
			...(workdir !== undefined ? { workdir } : {}),
			scope,
			constraints,
			...(flagTemplate !== undefined ? { flagTemplate } : {}),
			...(flagCount !== undefined ? { flagCount } : {}),
			budgets,
			roleModels,
		},
		problems: [],
	};
}

// ---------------------------------------------------------------------------
// The run manager
// ---------------------------------------------------------------------------

interface ManagedRun {
	readonly run: RunInfo;
	readonly scope: ConfirmedScope;
	/** F23: the chat session workspace this run executes in (when chat-launched). */
	readonly workdir?: string;
	readonly ctl: AbortController;
	readonly lines: string[];
	readonly waiters: ((line: string | undefined) => void)[];
	pendingQuestion?: string;
	result?: RunConsoleResult;
	task: Promise<void>;
}

export interface RunManagerOptions {
	readonly worktree: string;
	/** Base budgets (config file + CLI); wizard overrides merge on top. */
	readonly budgets: Budgets;
	/** §13.9 global run cap; launches beyond it are refused with the reason. */
	readonly maxConcurrentRuns: number;
	readonly skills: readonly Skill[];
	/** The shared Models registry (§13.9); launches are refused when absent. */
	readonly live?: LiveRoleModels | { readonly models: Models; readonly model: Model<Api> };
	readonly liveApi?: LiveApiConfig;
	readonly roleModels?: RoleModelNames;
	/** Preserve the supervisor's config source and CLI precedence on hot reload. */
	readonly configPath?: string;
	readonly cliBudgets?: readonly string[];
	/** Tool-worker layer: run bash routes through it when docker is enabled. */
	readonly workers?: ToolWorkerManager;
	/** Live agent stream hub (the 实况 view); absent → runs are not tapped. */
	readonly liveHub?: LiveHub;
	/** runID clock / suffix (tests). */
	readonly now?: () => Date;
	readonly random?: () => string;
}

interface LaunchConfig {
	readonly budgets: Budgets;
	readonly maxConcurrentRuns: number;
	readonly liveApi: LiveApiConfig;
	readonly roleModels: RoleModelNames;
	/** Skills switched off in ze-agent.json (skills.disabled); filtered per launch. */
	readonly disabledSkills?: readonly string[];
}

export class RunManager implements SupervisorApi {
	private readonly options: RunManagerOptions;
	private readonly runs = new Map<string, ManagedRun>();
	private readonly finished = new Map<string, RunConsoleResult>();
	private pendingLaunches = 0;
	private plane?: WebControlPlane;

	constructor(options: RunManagerOptions) {
		this.options = options;
	}

	/** The plane is constructed after the manager (it mounts this API). */
	attachControlPlane(plane: WebControlPlane): void {
		this.plane = plane;
	}

	/**
	 * Re-resolve the settings file (ze-agent.json) before every launch. The
	 * original config path and CLI budget flags are retained so hot reload uses
	 * the same source and precedence as supervisor boot. When the file is absent
	 * or invalid, the boot-time options remain the fallback.
	 */
	private async resolveLaunchConfig(): Promise<LaunchConfig | undefined> {
		if (this.options.configPath === undefined && (this.options.cliBudgets?.length ?? 0) === 0) return undefined;
		try {
			const resolved = await resolveBudgets({
				cwd: this.options.worktree,
				cliBudgets: this.options.cliBudgets,
				configPath: this.options.configPath,
			});
			const hasReloadableBudgets = resolved.file !== undefined || (this.options.cliBudgets?.length ?? 0) > 0;
			return {
				budgets: hasReloadableBudgets ? resolved.budgets : this.options.budgets,
				maxConcurrentRuns: resolved.maxConcurrentRuns ?? this.options.maxConcurrentRuns,
				liveApi: {
					...this.options.liveApi,
					...(resolved.baseUrl !== undefined ? { baseUrl: resolved.baseUrl } : {}),
					...(resolved.baseUrlMode !== undefined ? { baseUrlMode: resolved.baseUrlMode } : {}),
					...(resolved.api !== undefined ? { api: resolved.api } : {}),
					...(resolved.token !== undefined ? { token: resolved.token } : {}),
					...(resolved.credentials !== undefined ? { credentials: resolved.credentials } : {}),
				},
				roleModels: {
					...this.options.roleModels,
					...(resolved.model !== undefined ? { default: resolved.model } : {}),
					...(resolved.mainModel !== undefined ? { main: resolved.mainModel } : {}),
					...(resolved.treeModel !== undefined ? { tree: resolved.treeModel } : {}),
					...(resolved.verifyModel !== undefined ? { verify: resolved.verifyModel } : {}),
				},
				...(resolved.file?.skills?.disabled !== undefined && resolved.file.skills.disabled.length > 0
					? { disabledSkills: resolved.file.skills.disabled }
					: {}),
			};
		} catch {
			return undefined;
		}
	}

	/** Active run count — the cap gate's measure (§13.9). */
	get activeCount(): number {
		return this.runs.size;
	}

	/**
	 * The live model registry for non-run consumers (the chat service): when a
	 * settings file is in play, rebuild from disk so model edits apply without
	 * a restart; otherwise fall back to the boot-time shared registry. Unlike
	 * the launch path there are no wizard overrides here, so a fresh build is
	 * always preferred over the sticky boot registry.
	 */
	async resolveLiveModels(): Promise<LiveRoleModels | undefined> {
		const launchConfig = await this.resolveLaunchConfig();
		if (launchConfig !== undefined) {
			const live = createLiveModelsFromEnv(launchConfig.roleModels, launchConfig.liveApi);
			if (live !== undefined) return live;
		}
		const boot = this.options.live;
		if (boot === undefined) return undefined;
		if ("mainModel" in boot) return boot;
		// The {models, model} test seam: one model fills every role.
		return { models: boot.models, mainModel: boot.model, treeModel: boot.model, verifyModel: boot.model };
	}

	private publish(runID: string, type: string, message: string): void {
		this.plane?.events.publish({ type, message, runID });
	}

	async launch(payload: unknown): Promise<SupervisorLaunchOutcome> {
		return this.launchConfigured(payload);
	}

	async launchPlatform(
		payload: unknown,
		liveApi: LiveApiConfig,
		roleModels: RoleModelNames,
	): Promise<SupervisorLaunchOutcome> {
		return this.launchConfigured(payload, { liveApi, roleModels });
	}

	private async launchConfigured(
		payload: unknown,
		forced?: { readonly liveApi: LiveApiConfig; readonly roleModels: RoleModelNames },
	): Promise<SupervisorLaunchOutcome> {
		const { spec, problems } = validateWizardPayload(payload);
		if (spec === undefined) return { ok: false, problems };

		// F23: a chat-launched run names its session workspace as the execution
		// worktree; it must be an existing directory (the docker worker
		// bind-mounts it, and the run's bash cwd lives there).
		if (spec.workdir !== undefined) {
			const workdirStat = await stat(spec.workdir).catch(() => undefined);
			if (workdirStat === undefined || !workdirStat.isDirectory()) {
				return { ok: false, problems: [`"workdir" must be an existing directory: ${spec.workdir}`] };
			}
		}

		// Settings are re-resolved from disk on every launch, so resource edits
		// made via PUT /api/settings affect subsequent runs without a restart.
		const launchConfig = await this.resolveLaunchConfig();
		const baseBudgets = launchConfig?.budgets ?? this.options.budgets;
		const maxConcurrentRuns = launchConfig?.maxConcurrentRuns ?? this.options.maxConcurrentRuns;
		const liveApi: LiveApiConfig = forced?.liveApi ?? launchConfig?.liveApi ?? this.options.liveApi ?? {};
		const bootModels: RoleModelNames =
			forced?.roleModels ?? launchConfig?.roleModels ?? this.options.roleModels ?? {};
		// Skill switches (ze-agent.json skills.disabled): excluded skills stay on
		// disk but never reach the harness — the index omits them and load_skill
		// answers "no skill named …" for the rest of the run.
		const disabledSkills = new Set(launchConfig?.disabledSkills ?? []);
		const skills =
			disabledSkills.size === 0
				? this.options.skills
				: this.options.skills.filter((skill) => !disabledSkills.has(skill.name));

		// Models: the shared boot registry, or a per-run build when the wizard
		// overrides a role model (§13.9 shares one registry by default).
		const overrides = spec.roleModels;
		const hasOverrides = Object.values(overrides).some((value) => value !== undefined);
		let live = forced === undefined ? this.options.live : undefined;
		if (hasOverrides || live === undefined) {
			live = createLiveModelsFromEnv(
				{
					...(overrides.model !== undefined || bootModels.default !== undefined
						? { default: overrides.model ?? bootModels.default! }
						: {}),
					...(overrides.main !== undefined || bootModels.main !== undefined
						? { main: overrides.main ?? bootModels.main! }
						: {}),
					...(overrides.tree !== undefined || bootModels.tree !== undefined
						? { tree: overrides.tree ?? bootModels.tree! }
						: {}),
					...(overrides.verify !== undefined || bootModels.verify !== undefined
						? { verify: overrides.verify ?? bootModels.verify! }
						: {}),
				},
				liveApi,
			);
		}
		if (live === undefined) {
			return {
				ok: false,
				problems: [
					"no live model configured — set the model/API settings (model, baseUrl, token or credentials) " +
						"via PUT /api/settings or the ZE_* environment",
				],
			};
		}

		// The cap check and the slot reservation must happen BEFORE the first
		// await in this method: createRun yields to the event loop, and two
		// concurrent launch() calls would otherwise both pass the check and
		// exceed maxConcurrentRuns.
		if (this.runs.size + this.pendingLaunches >= maxConcurrentRuns) {
			return {
				ok: false,
				problems: [
					`run cap reached: ${this.runs.size + this.pendingLaunches}/${maxConcurrentRuns} active runs ` +
						`(maxConcurrentRuns) — abort a run or raise the cap in settings`,
				],
			};
		}
		this.pendingLaunches++;
		try {
			const budgets: Budgets = { ...baseBudgets, ...spec.budgets };
			// §13.9/F21: an empty wizard target is derived from the description
			// (first URL or host:port wins) so remote categories get the remote
			// proof standard and the §17 scope hook a concrete allowlist; an
			// explicit target always wins over the derivation.
			const derivedTarget = spec.target === undefined ? deriveTargetFromDescription(spec.description) : undefined;
			const target = spec.target ?? derivedTarget;
			const scope: ConfirmedScope = {
				category: spec.category,
				description: spec.description,
				...(target !== undefined ? { target } : {}),
				allowed: spec.scope,
				constraints: spec.constraints,
				...(spec.flagTemplate !== undefined ? { flagTemplate: spec.flagTemplate } : {}),
				...(spec.flagCount !== undefined ? { flagCount: spec.flagCount } : {}),
			};
			const now = this.options.now ?? (() => new Date());
			const random = this.options.random ?? (() => Math.random().toString(36).slice(2, 6));
			const runID = generateRunID(now(), random);
			const store = await BlackboardStore.createRun(
				this.options.worktree,
				runID,
				budgets,
				undefined,
				spec.flagCount,
			);

			const ctl = new AbortController();
			const managed: ManagedRun = {
				run: store.run,
				scope,
				...(spec.workdir !== undefined ? { workdir: spec.workdir } : {}),
				ctl,
				lines: [],
				waiters: [],
				task: Promise.resolve(),
			};
			ctl.signal.addEventListener(
				"abort",
				() => {
					for (const waiter of managed.waiters.splice(0)) waiter(undefined);
				},
				{ once: true },
			);

			const task = (async (): Promise<void> => {
				try {
					const result = await executeRun({
						run: store.run,
						scope,
						budgets,
						skills,
						...(spec.workdir !== undefined ? { execWorktree: spec.workdir } : {}),
						...(this.options.workers !== undefined ? { workers: this.options.workers } : {}),
						nextLine: () => {
							const line = managed.lines.shift();
							if (line !== undefined) return Promise.resolve(line);
							if (ctl.signal.aborted) return Promise.resolve(undefined);
							return new Promise<string | undefined>((resolve) => managed.waiters.push(resolve));
						},
						print: (text) => this.publish(runID, "console", text),
						roleModels: bootModels,
						liveApi,
						live,
						...(this.plane !== undefined ? { controlPlane: this.plane } : {}),
						...(this.options.liveHub !== undefined
							? {
									onAgentHarness: (ref: LiveAgentRef, harness: AgentHarness<any>) =>
										this.options.liveHub!.attach(runID, ref, harness),
									onAgentHarnessClosed: (agentID: string) => this.options.liveHub!.detach(runID, agentID),
								}
							: {}),
						onAsk: (question) => {
							managed.pendingQuestion = question;
							this.publish(runID, question !== undefined ? "ask" : "console", question ?? "question answered");
						},
						handleSigint: false,
						signal: ctl.signal,
					});
					managed.result = {
						...(result?.end !== undefined ? { end: result.end } : {}),
						...(result?.flag !== undefined ? { flag: result.flag } : {}),
						finishedAt: Date.now(),
					};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					managed.result = { end: "error", finishedAt: Date.now() };
					this.publish(runID, "error", `run failed: ${message}`);
				} finally {
					if (managed.result !== undefined) this.finished.set(runID, managed.result);
					this.options.liveHub?.finish(runID);
					this.runs.delete(runID);
					// F23: a chat-launched run owned its workspace container — stop it
					// once no other active run shares the workdir. A later chat or run
					// on the same workspace lazily boots a fresh one.
					if (managed.workdir !== undefined && this.options.workers !== undefined) {
						const workdir = managed.workdir;
						const shared = [...this.runs.values()].some((other) => other.workdir === workdir);
						if (!shared) {
							try {
								await this.options.workers.disposeFor(workdir);
								this.publish(runID, "console", `workspace container stopped for ${workdir}`);
							} catch {
								// best-effort: worker teardown must not fail the run
							}
						}
					}
					this.publish(runID, "run", `run ${runID} finished (${managed.result?.end ?? "unknown"})`);
				}
			})();
			managed.task = task;
			this.runs.set(runID, managed);
			if (derivedTarget !== undefined) {
				this.publish(
					runID,
					"console",
					`target derived from the description: ${derivedTarget} (launch with an explicit target to override)`,
				);
			}
			this.publish(runID, "run", `run ${runID} launched from the wizard`);
			return { ok: true, runID };
		} finally {
			this.pendingLaunches--;
		}
	}

	async pausePlatform(runID: string): Promise<{ ok: boolean; error?: string }> {
		const managed = this.runs.get(runID);
		if (managed === undefined) return { ok: false, error: "run is not active" };
		const active = this.plane?.getRun(runID);
		if (active === undefined) return { ok: false, error: "run is starting — the engine is not ready yet" };
		if (active.engine.pause === undefined) return { ok: false, error: "this engine does not support pausing" };
		return active.engine.pause();
	}

	async resumePlatform(runID: string): Promise<{ ok: boolean; error?: string }> {
		const managed = this.runs.get(runID);
		if (managed === undefined) return { ok: false, error: "run is not active" };
		const active = this.plane?.getRun(runID);
		if (active === undefined) return { ok: false, error: "run is starting — the engine is not ready yet" };
		if (active.engine.resume === undefined) return { ok: false, error: "this engine does not support resuming" };
		return active.engine.resume();
	}

	async terminatePlatform(runID: string): Promise<{ ok: boolean; error?: string }> {
		const managed = this.runs.get(runID);
		if (managed === undefined) return { ok: true };
		managed.ctl.abort();
		await Promise.race([managed.task, new Promise((resolve) => setTimeout(resolve, 15_000))]);
		return { ok: true };
	}

	consoleView(runID: string): RunConsoleView {
		const managed = this.runs.get(runID);
		if (managed !== undefined) {
			// F12 run timing: the live engine state carries the persisted start;
			// the runID timestamp covers the boot window before the stack is up.
			const startedAt = this.plane?.getRun(runID)?.engine.state.startedAt ?? parseRunIDTimestamp(runID);
			// F29: pending operator requests ride the console view ( polled by the
			// web console) — the service lands in the registry with the engine.
			const operatorRequests = this.plane?.getRun(runID)?.operator?.list() ?? [];
			return {
				active: true,
				...(startedAt !== undefined ? { startedAt } : {}),
				...(managed.pendingQuestion !== undefined ? { pendingQuestion: managed.pendingQuestion } : {}),
				...(operatorRequests.length > 0 ? { operatorRequests } : {}),
				...(managed.result !== undefined ? { result: managed.result } : {}),
			};
		}
		const finished = this.finished.get(runID);
		return { active: false, ...(finished !== undefined ? { result: finished } : {}) };
	}

	/** F29: route an operator answer to the run's request channel. */
	operatorAnswer(
		runID: string,
		requestID: string,
		answer: { approved?: boolean; scope?: "once" | "target"; note?: string; text?: string },
	): { ok: boolean; error?: string } {
		const operator = this.plane?.getRun(runID)?.operator;
		if (operator === undefined) return { ok: false, error: "run is not active or has no operator channel" };
		const result = operator.answer(requestID, answer);
		if (result.ok) this.publish(runID, "console", `operator request ${requestID} answered`);
		return result;
	}

	async consoleInput(runID: string, line: string): Promise<{ ok: boolean; error?: string }> {
		const managed = this.runs.get(runID);
		if (managed === undefined) return { ok: false, error: "run is not active" };
		const text = line.trim();
		if (text === "") return { ok: false, error: "empty line" };
		// `wake <agent>` and `kill <agent>` go straight to the engine (the
		// console input layer only understands revive/quit); the registry entry
		// appears once the run's engine stack is up.
		const wake = /^wake\s+(\S+)\s*$/i.exec(text);
		if (wake !== null) {
			const active = this.plane?.getRun(runID);
			if (active === undefined) return { ok: false, error: "run is starting — the engine is not ready yet" };
			const result = await active.engine.wake(wake[1]);
			this.publish(
				runID,
				"wake",
				result.ok
					? `manual wake: ${wake[1]} (console input)`
					: `manual wake rejected: ${result.error ?? "unknown"}`,
			);
			return result;
		}
		if (/^wake(?:\s|$)/i.test(text)) return { ok: false, error: "usage: wake <agentID>" };
		const kill = /^kill\s+(\S+)\s*$/i.exec(text);
		if (kill !== null) {
			const active = this.plane?.getRun(runID);
			if (active === undefined) return { ok: false, error: "run is starting — the engine is not ready yet" };
			const result = await active.engine.killAgent(kill[1]);
			const descendants = (result.killed?.length ?? 1) - 1;
			this.publish(
				runID,
				"kill",
				result.ok
					? `manual kill: ${kill[1]}${descendants > 0 ? ` (+${descendants} descendants)` : ""} (console input)`
					: `manual kill rejected: ${result.error ?? "unknown"}`,
			);
			return result;
		}
		if (/^kill(?:\s|$)/i.test(text)) return { ok: false, error: "usage: kill <agentID>" };
		const steer = /^steer(?:\s+(t\d+\/a0))?\s+(.+)$/i.exec(text);
		if (/^steer(?:\s|$)/i.test(text) && steer === null)
			return { ok: false, error: "usage: steer [tN/a0] <direction>" };
		if (managed.pendingQuestion !== undefined && !/^(?:revive|flag|answer)(?:\s|$)/i.test(text)) {
			managed.pendingQuestion = undefined;
			const waiter = managed.waiters.shift();
			if (waiter !== undefined) waiter(text);
			else managed.lines.push(text);
			this.publish(runID, "console", "question answered");
			return { ok: true };
		}
		// F29: `answer <qN> allow [target] | deny [reason] | <text>` — the web
		// console's typed path for operator requests (the cards use the API).
		const answerMatch = /^answer\s+(q\d+)\s+([\s\S]+)$/i.exec(text);
		if (/^answer(?:\s|$)/i.test(text) && answerMatch === null) {
			return { ok: false, error: "usage: answer <qN> allow [target] · deny [reason] · <free text>" };
		}
		if (answerMatch !== null) {
			const [, requestID, body] = answerMatch;
			const payload = /^(allow|deny)\b/i.exec(body!.trim());
			const result =
				payload !== null
					? this.operatorAnswer(runID, requestID!, {
							approved: payload[1]!.toLowerCase() === "allow",
							scope: /\btarget\b/i.test(body!) ? "target" : "once",
							note: body!
								.replace(/^(allow|deny)\b/i, "")
								.replace(/\btarget\b/i, "")
								.trim(),
						})
					: this.operatorAnswer(runID, requestID!, { text: body! });
			return result;
		}
		if (steer !== null) {
			const active = this.plane?.getRun(runID);
			if (active === undefined) return { ok: false, error: "run is starting — the engine is not ready yet" };
			const result = await active.engine.steer(steer[2], steer[1]);
			this.publish(
				runID,
				"steer",
				result.ok
					? `operator steering applied: ${steer[2]}`
					: `operator steering rejected: ${result.error ?? "unknown"}`,
			);
			return result;
		}
		if (!/^(?:revive|flag|wake|kill|steer|quit|exit|abort|q)(?:\s|$)/i.test(text)) {
			const active = this.plane?.getRun(runID);
			if (active === undefined) return { ok: false, error: "run is starting — the engine is not ready yet" };
			const result = await active.engine.steer(text);
			this.publish(
				runID,
				"steer",
				result.ok
					? `operator steering applied: ${text}`
					: `operator steering rejected: ${result.error ?? "unknown"}`,
			);
			return result;
		}
		const waiter = managed.waiters.shift();
		if (waiter !== undefined) waiter(text);
		else managed.lines.push(text);
		return { ok: true };
	}

	/** Abort every run (§19.11: abort-all on supervisor shutdown). */
	async shutdown(): Promise<void> {
		const tasks = [...this.runs.values()].map((managed) => managed.task);
		for (const managed of this.runs.values()) managed.ctl.abort();
		await Promise.race([Promise.allSettled(tasks), new Promise((resolve) => setTimeout(resolve, 15_000))]);
	}
}

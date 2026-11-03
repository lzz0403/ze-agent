/**
 * intake.ts — CTF intake state machine (architecture doc §13.1, §16/F2).
 *
 * The ze-agent binary boots straight into this intake: it is the engine, not
 * a pi feature, extension, or command. The state machine is
 *
 *   collect → confirm → run
 *
 * - collect: gather the authorized target, additional in-scope entries
 *   (hosts/domains/CIDRs) and rules-of-engagement constraints. `--target`
 *   and `--scope-file` pre-seed the answers; anything missing is asked in
 *   chat.
 * - confirm: render the full scope and budgets; only an explicit "yes"
 *   starts the run (§17: only user-authorized targets).
 * - run: resolve budgets (CLI > ze-agentdev.json > §9 defaults), create
 *   `<worktree>/.ctf/<runID>/` with a zero-tree `forest.json`, discover the
 *   user's skill library (§13.7), and hand control to the engine's
 *   interactive run session (run.ts: the main-agent loop plus the §14.19
 *   revive-intercepting input layer).
 *
 * Scope file format (--scope-file, JSON):
 *   {
 *     "target": "https://target.htb",            // optional; may come from --target
 *     "scope": ["target.htb", "10.10.10.0/24"],  // optional extra in-scope entries
 *     "constraints": ["no brute force on /login"] // optional rules of engagement
 *     "flagTemplate": "flag\\{[0-9a-f]{32}\\}"    // optional flag format regex (§6.1)
 *   }
 *
 * The machine is UI-agnostic: `runIntake` drives it through the injected
 * `IntakeIo` (readline in the CLI, scripted answers in tests).
 */

import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import chalk from "chalk";
import type { Args } from "../cli/args.ts";
import { VERSION } from "../config.ts";
import { BlackboardStore, type RunInfo } from "./blackboard.ts";
import { CHALLENGE_CATEGORIES, type ChallengeCategory, isChallengeCategory } from "./challenge.ts";
import { ConfigError, ensureUserConfig, type ResolvedConfig, resolveBudgets } from "./config.ts";
import type { Skill } from "./pi.ts";
import { executeRun } from "./run.ts";
import { discoverSkills } from "./skills.ts";
import { ToolWorkerManager } from "./tool-worker/manager.ts";
import type { Budgets } from "./tree/types.ts";
import { startWebControlPlane, type WebControlPlane } from "./web/server.ts";

export const ZE_BANNER = [
	"┌──────────────────────────────────────────────┐",
	"│  澤agent — CTF recursive Tree-GoT engine     │",
	`${`│  ze-agent ${VERSION} · dedicated CTF agent`.padEnd(47)}│`,
	"└──────────────────────────────────────────────┘",
].join("\n");

export function printZeBanner(): void {
	console.log(chalk.bold(ZE_BANNER));
}

// ---------------------------------------------------------------------------
// Intake state machine
// ---------------------------------------------------------------------------

/** The confirmed attack scope — the allowlist the §13.6 scope hook enforces. */
export interface ConfirmedScope {
	/** User-selected challenge direction. */
	readonly category: ChallengeCategory;
	/** Required challenge statement and any relevant workspace paths. */
	readonly description: string;
	/** Primary authorized target (URL or host). */
	readonly target?: string;
	/** Additional in-scope hosts/domains/CIDRs. */
	readonly allowed: readonly string[];
	/** Explicitly denied hosts owned by other simultaneously running platform challenges. */
	readonly denied?: readonly string[];
	/** Rules of engagement (free text). */
	readonly constraints: readonly string[];
	/**
	 * §6.1 optional flag format regex: candidates must full-match it
	 * (`^(?:template)$`) or the deterministic gate auto-rejects them.
	 */
	readonly flagTemplate?: string;
	/** Optional extraction regex. Unlike flagTemplate, this is never used to accept/reject a submitted candidate. */
	readonly flagDetectionPattern?: string;
	/**
	 * F13 number of operator-confirmed flag slots (default 1). Above 1 the
	 * forest keeps flag1..flagN slots: one confirmation fills a slot and the
	 * run ends only when every slot is confirmed. F25: 0 = auto — open-ended
	 * slots, a confirmation never ends the run (the operator ends it).
	 */
	readonly flagCount?: number;
	/** Platform ownership tag carried into evidence, candidates, and the final report. */
	readonly platformExerciseId?: string;
}

/**
 * §13.9/F21: derive the primary target from the challenge description when
 * the launch leaves `target` empty — the first absolute http(s) URL wins
 * (kept verbatim), else the first host:port or IPv4:port pair. Returns
 * undefined when the description names nothing target-shaped (the run stays
 * description-driven); an explicit target always wins over this derivation.
 * The derived value feeds both the §6 proof-source decision
 * (category-protocol) and the §17 scope-hook allowlist.
 */
export function deriveTargetFromDescription(description: string): string | undefined {
	const url = /https?:\/\/[^\s)"'<>]+/i.exec(description)?.[0].replace(/[.,;:!?。，；：！？、\]}）】」]+$/u, "");
	if (url !== undefined && /^https?:\/\/[^\s/]/i.test(url)) return url;
	return /\b(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}\b|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}:\d{1,5}\b/i.exec(
		description,
	)?.[0];
}

/** I/O the state machine drives — readline in the CLI, scripted in tests. */
export interface IntakeIo {
	/** Ask one question; resolves with one line of user input. */
	ask(question: string): Promise<string>;
	print(text: string): void;
}

export interface IntakeOptions {
	/** The workspace the run directory is created in (<worktree>/.ctf/<runID>/). */
	readonly worktree: string;
	readonly category?: ChallengeCategory;
	readonly description?: string;
	readonly target?: string;
	readonly scopeFile?: string;
	/** §6.1: --flag-template, an optional flag format regex. */
	readonly flagTemplate?: string;
	/** F13: --flag-count, the number of flag slots (default 1, max 32; F25: 0 = auto/open-ended). */
	readonly flagCount?: number;
	readonly budgetFlags?: readonly string[];
	readonly configPath?: string;
	/** Skip the ~/.ze-agent/ze-agentdev.json fallback (tests). */
	readonly includeUserConfig?: boolean;
	/** Override the skill library location (default ~/.ze-agent/skills/). */
	readonly skillsDir?: string;
	/** runID clock (tests). */
	readonly now?: () => Date;
	/** runID random suffix (tests). */
	readonly random?: () => string;
}

export interface IntakeResult {
	readonly outcome: "run" | "aborted";
	readonly scope?: ConfirmedScope;
	readonly budgets?: Budgets;
	readonly run?: RunInfo;
	readonly skills?: readonly Skill[];
	readonly config?: ResolvedConfig;
	/** Human-readable reason when outcome is "aborted". */
	readonly reason?: string;
}

interface ScopeFile {
	category?: ChallengeCategory;
	description?: string;
	target?: string;
	scope?: string[];
	constraints?: string[];
	flagTemplate?: string;
	flagCount?: number;
}

/** Parse a --scope-file document. Returns problems; nothing throws. */
export function parseScopeFile(text: string, origin: string): { scope?: ScopeFile; problems: string[] } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { problems: [`${origin}: invalid JSON — ${(error as Error).message}`] };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return {
			problems: [
				`${origin}: top level must be an object { category?, description?, target?, scope?, constraints?, flagTemplate?, flagCount? }`,
			],
		};
	}
	const doc = raw as Record<string, unknown>;
	const problems: string[] = [];
	const scope: ScopeFile = {};
	if (doc.category !== undefined) {
		if (typeof doc.category !== "string" || !isChallengeCategory(doc.category.toLowerCase()))
			problems.push(`${origin}: "category" must be one of: ${CHALLENGE_CATEGORIES.join(", ")}`);
		else scope.category = doc.category.toLowerCase() as ChallengeCategory;
	}
	if (doc.description !== undefined) {
		if (typeof doc.description !== "string" || doc.description.trim() === "")
			problems.push(`${origin}: "description" must be a non-empty string`);
		else scope.description = doc.description.trim();
	}
	if (doc.target !== undefined) {
		if (typeof doc.target !== "string" || doc.target.trim() === "")
			problems.push(`${origin}: "target" must be a non-empty string`);
		else scope.target = doc.target.trim();
	}
	for (const key of ["scope", "constraints"] as const) {
		if (doc[key] === undefined) continue;
		if (!Array.isArray(doc[key]) || doc[key].some((entry) => typeof entry !== "string" || entry.trim() === "")) {
			problems.push(`${origin}: "${key}" must be an array of non-empty strings`);
			continue;
		}
		scope[key] = (doc[key] as string[]).map((entry) => entry.trim());
	}
	if (doc.flagTemplate !== undefined) {
		if (typeof doc.flagTemplate !== "string" || doc.flagTemplate.trim() === "") {
			problems.push(`${origin}: "flagTemplate" must be a non-empty regex string`);
		} else {
			try {
				new RegExp(doc.flagTemplate.trim());
				scope.flagTemplate = doc.flagTemplate.trim();
			} catch (error) {
				problems.push(`${origin}: "flagTemplate" does not compile as a regex — ${(error as Error).message}`);
			}
		}
	}
	if (doc.flagCount !== undefined) {
		if (
			typeof doc.flagCount !== "number" ||
			!Number.isInteger(doc.flagCount) ||
			doc.flagCount < 0 ||
			doc.flagCount > 32
		) {
			problems.push(`${origin}: "flagCount" must be an integer between 0 and 32 (0 = auto: open-ended slots)`);
		} else {
			scope.flagCount = doc.flagCount;
		}
	}
	return { scope: problems.length === 0 ? scope : undefined, problems };
}

function splitList(answer: string): string[] {
	return answer
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

function isQuit(answer: string): boolean {
	const a = answer.trim().toLowerCase();
	return a === "q" || a === "quit" || a === "exit" || a === "abort";
}

function isYes(answer: string): boolean {
	const a = answer.trim().toLowerCase();
	return a === "y" || a === "yes";
}

function isNo(answer: string): boolean {
	const a = answer.trim().toLowerCase();
	return a === "n" || a === "no" || a === "e" || a === "edit";
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** run-<yyyymmdd>-<hhmmss>-<suffix>; the suffix keeps same-second runs distinct. */
export function generateRunID(now: Date, random: () => string): string {
	const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
	return `run-${stamp}-${random()}`;
}

function defaultRandom(): string {
	return Math.random().toString(36).slice(2, 6);
}

function renderScope(scope: ConfirmedScope, budgets: Budgets): string {
	const lines = [
		"",
		"──────────────── challenge ────────────────",
		`  direction:   ${scope.category}`,
		`  description: ${scope.description}`,
		`  target:      ${scope.target ?? "(unspecified — description-driven)"}`,
		`  in-scope:    ${scope.allowed.length > 0 ? scope.allowed.join(", ") : scope.target ? "(only the target)" : "(unrestricted — whatever the description names)"}`,
		`  constraints: ${scope.constraints.length > 0 ? scope.constraints.join("; ") : "(none)"}`,
		`  flag format: ${scope.flagTemplate ?? "(any non-placeholder string)"}`,
		...(scope.flagCount !== undefined && scope.flagCount > 1 ? [`  flag slots:  ${scope.flagCount}`] : []),
		...(scope.flagCount === 0 ? ["  flag slots:  auto (open-ended — the operator ends the run)"] : []),
		"────────────────── budgets ─────────────────",
		...Object.entries(budgets).map(([key, value]) => `  ${key.padEnd(22)} ${value}`),
		"───────────────────────────────────────────",
	];
	return lines.join("\n");
}

/**
 * Drive the collect → confirm → run state machine. Never throws for user
 * input; configuration problems abort with a reason.
 */
export async function runIntake(io: IntakeIo, options: IntakeOptions): Promise<IntakeResult> {
	const now = options.now ?? (() => new Date());
	const random = options.random ?? defaultRandom;

	// ---- collect -------------------------------------------------------------
	let fileScope: ScopeFile = {};
	if (options.scopeFile !== undefined) {
		try {
			const text = await readFile(options.scopeFile, "utf8");
			const parsed = parseScopeFile(text, options.scopeFile);
			if (parsed.problems.length > 0) {
				io.print(chalk.yellow(`scope file ignored:\n${parsed.problems.map((p) => `  - ${p}`).join("\n")}`));
			} else if (parsed.scope) {
				fileScope = parsed.scope;
			}
		} catch (error) {
			io.print(chalk.yellow(`scope file ignored: cannot read ${options.scopeFile} — ${(error as Error).message}`));
		}
	}

	let scope: ConfirmedScope;
	for (;;) {
		let category = options.category ?? fileScope.category;
		while (category === undefined) {
			const answer = await io.ask(`Challenge direction (${CHALLENGE_CATEGORIES.join("/")}, 'q' to abort):`);
			if (isQuit(answer)) return { outcome: "aborted", reason: "aborted by user at direction prompt" };
			const normalized = answer.trim().toLowerCase();
			if (isChallengeCategory(normalized)) category = normalized;
			else io.print(`direction must be one of: ${CHALLENGE_CATEGORIES.join(", ")}`);
		}

		let description = options.description?.trim() || fileScope.description;
		while (description === undefined) {
			const answer = await io.ask("Challenge description ('q' to abort):");
			if (isQuit(answer)) return { outcome: "aborted", reason: "aborted by user at description prompt" };
			if (answer.trim() !== "") description = answer.trim();
		}

		// target: --target > scope file > ask; empty means the description decides
		let target = options.target !== undefined ? options.target.trim() || undefined : fileScope.target;
		if (target === undefined) {
			const answer = await io.ask(
				"Authorized target (URL or host, empty = derive from the description, 'q' to abort):",
			);
			if (isQuit(answer)) return { outcome: "aborted", reason: "aborted by user at target prompt" };
			if (answer.trim() !== "") target = answer.trim();
		}

		// additional in-scope entries: taken from the scope file when it
		// provides them (no re-ask); otherwise asked once in chat
		const fileEntries = fileScope.scope ?? [];
		let allowed: string[] = [];
		if (target === undefined && fileEntries.length > 0) {
			io.print("scope file entries ignored because no target was authorized; network access remains disabled");
		} else if (fileEntries.length > 0) {
			allowed = [...fileEntries];
			io.print(`scope file entries: ${fileEntries.join(", ")}`);
		} else if (target !== undefined) {
			const scopeAnswer = await io.ask("Additional in-scope hosts/CIDRs (comma-separated, empty to skip):");
			if (isQuit(scopeAnswer)) return { outcome: "aborted", reason: "aborted by user at scope prompt" };
			allowed = splitList(scopeAnswer);
		}

		const fileConstraints = fileScope.constraints ?? [];
		let constraints = [...fileConstraints];
		if (fileConstraints.length > 0) {
			io.print(`scope file constraints: ${fileConstraints.join("; ")}`);
		} else {
			const constraintAnswer = await io.ask("Rules of engagement / constraints (comma-separated, empty for none):");
			if (isQuit(constraintAnswer)) return { outcome: "aborted", reason: "aborted by user at constraints prompt" };
			constraints = splitList(constraintAnswer);
		}

		// §6.1: CLI --flag-template wins over the scope file; neither is re-asked
		const flagTemplate = options.flagTemplate ?? fileScope.flagTemplate;
		// F13: CLI --flag-count wins over the scope file; neither is re-asked
		const flagCount = options.flagCount ?? fileScope.flagCount;
		scope = {
			category,
			description,
			...(target !== undefined ? { target } : {}),
			allowed,
			constraints,
			...(flagTemplate !== undefined ? { flagTemplate } : {}),
			...(flagCount !== undefined ? { flagCount } : {}),
		};

		// ---- confirm -----------------------------------------------------------
		let resolvedConfig: ResolvedConfig;
		try {
			resolvedConfig = await resolveBudgets({
				cliBudgets: options.budgetFlags,
				configPath: options.configPath,
				cwd: options.worktree,
				includeUserConfig: options.includeUserConfig,
			});
		} catch (error) {
			if (error instanceof ConfigError) return { outcome: "aborted", reason: error.message };
			throw error;
		}

		const budgets = resolvedConfig.budgets;
		io.print(renderScope(scope, budgets));
		const confirm = await io.ask("Confirm this scope and start the run? [yes/no/edit, empty aborts]");
		if (isYes(confirm)) {
			// ---- run ---------------------------------------------------------------
			const skills = await discoverSkills(options.skillsDir);
			for (const diagnostic of skills.diagnostics) {
				io.print(chalk.yellow(`skill warning (${diagnostic.path}): ${diagnostic.message}`));
			}
			for (let attempt = 0; ; attempt++) {
				const runID = generateRunID(now(), random);
				try {
					const store = await BlackboardStore.createRun(
						options.worktree,
						runID,
						budgets,
						undefined,
						scope.flagCount,
					);
					return { outcome: "run", scope, budgets, run: store.run, skills: skills.skills, config: resolvedConfig };
				} catch (error) {
					// Same-second collision on the run directory: mint a new ID and retry.
					if (attempt < 3 && error instanceof Error && error.message.includes("already exists")) continue;
					throw error;
				}
			}
		}
		if (isNo(confirm)) {
			io.print("back to collect — re-enter the scope.");
			options = { ...options, category: undefined, description: undefined, target: undefined, scopeFile: undefined };
			fileScope = {};
			continue;
		}
		return { outcome: "aborted", reason: "scope not confirmed" };
	}
}

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

/** readline-backed IntakeIo; input lines are buffered (piped stdin works),
 *  and a closed stdin answers "q" (aborts cleanly). The same line stream is
 *  reused by the run phase (nextLine/close) so intake and the engine's
 *  interactive session never attach two interfaces to stdin. */
function createReadlineIo(): IntakeIo & { nextLine(): Promise<string | undefined>; close(): void } {
	const rl = createInterface({ input: process.stdin });
	const buffered: string[] = [];
	const waiters: ((line: string | undefined) => void)[] = [];
	let closed = false;
	rl.on("line", (line) => {
		const waiter = waiters.shift();
		if (waiter) waiter(line);
		else buffered.push(line);
	});
	rl.on("close", () => {
		closed = true;
		for (const waiter of waiters.splice(0)) waiter(undefined);
	});
	return {
		ask(question: string): Promise<string> {
			process.stdout.write(`${question} `);
			return this.nextLine().then((line) => line ?? "q");
		},
		nextLine(): Promise<string | undefined> {
			const line = buffered.shift();
			if (line !== undefined) return Promise.resolve(line);
			if (closed) return Promise.resolve(undefined);
			return new Promise((resolve) => waiters.push(resolve));
		},
		print(text: string): void {
			console.log(text);
		},
		close(): void {
			rl.close();
		},
	};
}

/** CLI entry: run the intake interactively, then drive the run (F4). */
export async function runCtfIntake(parsed: Args): Promise<void> {
	printZeBanner();
	const ensured = await ensureUserConfig({ configPath: parsed.config });
	if (ensured.created) {
		console.log(chalk.dim(`created default config: ${ensured.path} — edit it directly or in the web settings page`));
	}
	const io = createReadlineIo();
	// The control plane is opt-in (--web / --web-intake / --web-host, with
	// implications resolved in args.ts): an always-on listener would collide
	// on the default port when a second ze-agent runs on the same machine.
	// Budgets are resolved here only when the plane starts (webPort lookup);
	// runIntake resolves them again for the run itself.
	let controlPlane: WebControlPlane | undefined;
	if (parsed.web) {
		let webConfig: ResolvedConfig;
		try {
			webConfig = await resolveBudgets({
				cliBudgets: parsed.budget,
				configPath: parsed.config,
				cwd: process.cwd(),
			});
		} catch (error) {
			io.close();
			console.error(error instanceof Error ? error.message : String(error));
			return;
		}
		controlPlane = await startWebControlPlane({
			worktree: process.cwd(),
			host: parsed.webHost,
			port: webConfig.webPort,
			allowRemote: parsed.webHost !== undefined,
			token: parsed.webToken,
		});
		console.log(
			chalk.cyan(`web control plane: ${controlPlane.url}${parsed.webIntake ? " (browser intake enabled)" : ""}`),
		);
	}
	const intakeIo = parsed.webIntake && controlPlane !== undefined ? controlPlane.intake : io;
	const result = await runIntake(intakeIo, {
		worktree: process.cwd(),
		category: parsed.category,
		description: parsed.description,
		target: parsed.target,
		scopeFile: parsed.scopeFile,
		flagTemplate: parsed.flagTemplate,
		flagCount: parsed.flagCount,
		budgetFlags: parsed.budget,
		configPath: parsed.config,
	});

	if (result.outcome === "aborted") {
		io.close();
		await controlPlane?.close();
		console.log(chalk.dim(`\nintake aborted${result.reason ? ` — ${result.reason}` : ""}`));
		return;
	}

	const { run, scope, budgets, skills, config } = result;
	console.log(chalk.green(`\nrun created: ${run!.runDir}`));
	if (skills && skills.length > 0) {
		console.log(`  skills: ${skills.length} discovered in your library:`);
		for (const skill of skills) console.log(`    - ${skill.name}: ${skill.description}`);
	} else {
		console.log("  skills: none found (~/.ze-agent/skills/ is empty — see packages/ze-agent/skills/README.md)");
	}
	const workers = new ToolWorkerManager({
		mode: config?.file?.toolWorker?.mode ?? "docker",
		...(config?.file?.toolWorker?.image !== undefined ? { image: config.file.toolWorker.image } : {}),
	});
	try {
		await executeRun({
			run: run!,
			scope: scope!,
			budgets: budgets!,
			roleModels: {
				default: parsed.model ?? config?.model,
				main: config?.mainModel,
				tree: config?.treeModel,
				verify: config?.verifyModel,
			},
			liveApi: {
				baseUrl: config?.baseUrl,
				baseUrlMode: config?.baseUrlMode,
				api: config?.api,
				token: config?.token,
				credentials: config?.credentials,
			},
			skills: skills ?? [],
			nextLine: () => io.nextLine(),
			print: (text) => io.print(text),
			controlPlane,
			workers,
			...(config?.webSearch !== undefined ? { webSearch: config.webSearch } : {}),
		});
	} finally {
		await workers.dispose();
		io.close();
		await controlPlane?.close();
	}
}

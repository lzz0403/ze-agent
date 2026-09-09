/**
 * config.ts — budget/config plumbing (§9, §13.2, §14.18).
 *
 * Resolution order (§16/F2): CLI `--budget key=value` flags override
 * `ze-agent.json`, which overrides the §9 `DEFAULT_BUDGETS`.
 *
 * `ze-agent.json` shape:
 *   {
 *     "budgets": { "maxTrees": 4, ... },   // all keys optional, §9 names only
 *     "model": "k3",                        // default model id for all roles
 *     "mainModel": "provider/model",        // per-role overrides (§14.18)
 *     "treeModel": "...",
 *     "verifyModel": "...",
 *     "baseUrl": "https://api.kimi.com/coding",  // endpoint (§14.18)
 *     "api": "anthropic",                 // wire protocol: "anthropic" (default)
 *                                         // or "openai" (chat/completions-compatible)
 *     "token": "…",                         // direct token (prefer "credentials")
 *     "credentials": "<path-to-json>",      // credentials file with access_token
 *     "webPort": 4317,
 *     "maxConcurrentRuns": 2,               // supervisor run cap (§13.9, F7)
 *     "toolWorker": { "mode": "auto", "image": "ze-agent-attack:latest" }
 *                                         // tool worker: "auto" (docker when
 *                                         // available, else local), "local",
 *                                         // or "docker" (docker-worker-plan §3.2)
 *   }
 *
 * Model/API precedence (§14.18): CLI `--model` > config > ZE_* env > built-in
 * defaults. A direct `token` beats the credentials file.
 *
 * Discovery: explicit `--config <path>` wins; otherwise `<cwd>/ze-agent.json`,
 * then `~/.ze-agent/ze-agent.json`. Invalid keys or values are hard errors —
 * a silently ignored budget is a safety problem (§17).
 */

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "../config.ts";
import { type Budgets, DEFAULT_BUDGETS } from "./tree/types.ts";

export interface ZeAgentConfig {
	readonly mode?: "normal" | "platform";
	readonly budgets?: Partial<Budgets>;
	readonly model?: string;
	readonly mainModel?: string;
	readonly treeModel?: string;
	readonly verifyModel?: string;
	readonly baseUrl?: string;
	readonly baseUrlMode?: "base" | "exact";
	readonly api?: "openai" | "anthropic";
	readonly token?: string;
	readonly credentials?: string;
	readonly webPort?: number;
	readonly maxConcurrentRuns?: number;
	readonly platform?: PlatformSettings;
	readonly platformModel?: PlatformModelSettings;
	readonly toolWorker?: ToolWorkerSettings;
	readonly skills?: SkillsSettings;
}

/** Skill library switches: named skills are excluded from runs (§13.7). */
export interface SkillsSettings {
	/** Skill names that stay on disk but are not indexed or loadable in runs. */
	readonly disabled?: readonly string[];
}

/** Tool-worker settings (docker-worker-plan §3.2): bash execution surface. */
export interface ToolWorkerSettings {
	/** "auto": docker when the daemon+image are reachable, else local. */
	readonly mode?: "auto" | "local" | "docker";
	/** Worker image; defaults to ze-agent-attack:latest. */
	readonly image?: string;
	/** Container memory cap in MB (docker run --memory); unset = docker default. */
	readonly memoryMb?: number;
}

export interface PlatformSettings {
	readonly serverHost: string;
	readonly accessKey: string;
	readonly adapter?: "dasctf" | "skill" | "compare";
	readonly skill?: string;
	readonly pollIntervalSec?: number;
	readonly autoStartEnvironments?: boolean;
	readonly manualReviewRemainingAttempts?: number;
	readonly maxConcurrentExercises?: number;
}

export interface PlatformModelSettings {
	readonly model: string;
	readonly baseUrl: string;
	readonly baseUrlMode: "base" | "exact";
	readonly api: "openai" | "anthropic";
	readonly token?: string;
	readonly credentials?: string;
}

/** All problems found while reading config, reported together. */
export class ConfigError extends Error {
	readonly problems: readonly string[];
	constructor(problems: readonly string[]) {
		super(`ze-agent config error:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
		this.name = "ConfigError";
		this.problems = problems;
	}
}

export const BUDGET_KEYS = Object.keys(DEFAULT_BUDGETS) as (keyof Budgets)[];

/** Writable view used while assembling overrides (Budgets fields are readonly). */
type MutableBudgets = { -readonly [K in keyof Budgets]?: number };

function isBudgetKey(key: string): key is keyof Budgets {
	return (BUDGET_KEYS as string[]).includes(key);
}

/** Validate one budget value: a finite integer > 0. */
function budgetValueProblem(key: string, value: unknown): string | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		return `budget "${key}" must be a positive integer, got ${JSON.stringify(value)}`;
	}
	return undefined;
}

/** Parse and validate a ze-agent.json document. Throws ConfigError. */
export function parseZeAgentConfig(text: string, origin: string): ZeAgentConfig {
	const problems: string[] = [];
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new ConfigError([`${origin}: invalid JSON — ${(error as Error).message}`]);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new ConfigError([`${origin}: top level must be an object`]);
	}
	const doc = raw as Record<string, unknown>;
	const config: {
		mode?: "normal" | "platform";
		budgets?: Partial<Budgets>;
		model?: string;
		mainModel?: string;
		treeModel?: string;
		verifyModel?: string;
		baseUrl?: string;
		baseUrlMode?: "base" | "exact";
		api?: "openai" | "anthropic";
		token?: string;
		credentials?: string;
		webPort?: number;
		maxConcurrentRuns?: number;
		skills?: SkillsSettings;
		platform?: PlatformSettings;
		platformModel?: PlatformModelSettings;
		toolWorker?: ToolWorkerSettings;
	} = {};

	if (doc.mode !== undefined && doc.mode !== "normal" && doc.mode !== "platform")
		problems.push(`${origin}: "mode" must be "normal" or "platform"`);
	if (doc.mode === "normal" || doc.mode === "platform") config.mode = doc.mode;

	if (doc.budgets !== undefined) {
		if (typeof doc.budgets !== "object" || doc.budgets === null || Array.isArray(doc.budgets)) {
			problems.push(`${origin}: "budgets" must be an object of §9 budget names to positive integers`);
		} else {
			const budgets: MutableBudgets = {};
			for (const [key, value] of Object.entries(doc.budgets)) {
				if (!isBudgetKey(key)) {
					problems.push(`${origin}: unknown budget "${key}" (known: ${BUDGET_KEYS.join(", ")})`);
					continue;
				}
				const problem = budgetValueProblem(key, value);
				if (problem) {
					problems.push(`${origin}: ${problem}`);
					continue;
				}
				budgets[key] = value as number;
			}
			config.budgets = budgets;
		}
	}

	for (const role of ["model", "mainModel", "treeModel", "verifyModel"] as const) {
		const value = doc[role];
		if (value === undefined) continue;
		if (typeof value !== "string" || value.trim() === "") {
			problems.push(`${origin}: "${role}" must be a non-empty string ("provider/model" or a model id)`);
			continue;
		}
		config[role] = value;
	}

	if (doc.baseUrl !== undefined) {
		if (typeof doc.baseUrl !== "string" || !/^https?:\/\/\S+$/.test(doc.baseUrl)) {
			problems.push(`${origin}: "baseUrl" must be an http(s) URL`);
		} else {
			config.baseUrl = doc.baseUrl;
		}
	}
	if (doc.baseUrlMode !== undefined) {
		if (doc.baseUrlMode !== "base" && doc.baseUrlMode !== "exact") {
			problems.push(`${origin}: "baseUrlMode" must be "base" or "exact"`);
		} else {
			config.baseUrlMode = doc.baseUrlMode;
		}
	}
	if (doc.baseUrlMode === "exact" && config.baseUrl === undefined) {
		problems.push(`${origin}: "baseUrlMode" "exact" requires "baseUrl"`);
	}
	if (doc.api !== undefined) {
		if (doc.api !== "openai" && doc.api !== "anthropic") {
			problems.push(`${origin}: "api" must be "openai" or "anthropic"`);
		} else {
			config.api = doc.api;
		}
	}
	for (const field of ["token", "credentials"] as const) {
		const value = doc[field];
		if (value === undefined) continue;
		if (typeof value !== "string" || value.trim() === "") {
			problems.push(`${origin}: "${field}" must be a non-empty string`);
			continue;
		}
		config[field] = value;
	}
	if (doc.webPort !== undefined) {
		if (
			typeof doc.webPort !== "number" ||
			!Number.isInteger(doc.webPort) ||
			doc.webPort < 1 ||
			doc.webPort > 65_535
		) {
			problems.push(`${origin}: "webPort" must be an integer from 1 to 65535`);
		} else {
			config.webPort = doc.webPort;
		}
	}
	if (doc.maxConcurrentRuns !== undefined) {
		if (
			typeof doc.maxConcurrentRuns !== "number" ||
			!Number.isInteger(doc.maxConcurrentRuns) ||
			doc.maxConcurrentRuns < 1
		) {
			problems.push(`${origin}: "maxConcurrentRuns" must be a positive integer`);
		} else {
			config.maxConcurrentRuns = doc.maxConcurrentRuns;
		}
	}
	if (doc.toolWorker !== undefined) {
		if (typeof doc.toolWorker !== "object" || doc.toolWorker === null || Array.isArray(doc.toolWorker)) {
			problems.push(`${origin}: "toolWorker" must be an object ({ mode?, image?, memoryMb? })`);
		} else {
			const toolWorker = doc.toolWorker as Record<string, unknown>;
			const parsed: { mode?: "auto" | "local" | "docker"; image?: string; memoryMb?: number } = {};
			if (toolWorker.mode !== undefined) {
				if (toolWorker.mode !== "auto" && toolWorker.mode !== "local" && toolWorker.mode !== "docker") {
					problems.push(`${origin}: "toolWorker.mode" must be "auto", "local", or "docker"`);
				} else {
					parsed.mode = toolWorker.mode;
				}
			}
			if (toolWorker.image !== undefined) {
				if (typeof toolWorker.image !== "string" || toolWorker.image.trim() === "") {
					problems.push(`${origin}: "toolWorker.image" must be a non-empty string`);
				} else {
					parsed.image = toolWorker.image.trim();
				}
			}
			if (toolWorker.memoryMb !== undefined) {
				if (
					typeof toolWorker.memoryMb !== "number" ||
					!Number.isFinite(toolWorker.memoryMb) ||
					toolWorker.memoryMb <= 0
				) {
					problems.push(`${origin}: "toolWorker.memoryMb" must be a positive number (MB)`);
				} else {
					parsed.memoryMb = Math.floor(toolWorker.memoryMb);
				}
			}
			if (parsed.mode !== undefined || parsed.image !== undefined || parsed.memoryMb !== undefined)
				config.toolWorker = parsed;
		}
	}
	if (doc.skills !== undefined) {
		if (typeof doc.skills !== "object" || doc.skills === null || Array.isArray(doc.skills)) {
			problems.push(`${origin}: "skills" must be an object ({ disabled? })`);
		} else {
			const skills = doc.skills as Record<string, unknown>;
			if (skills.disabled !== undefined) {
				if (!Array.isArray(skills.disabled)) {
					problems.push(`${origin}: "skills.disabled" must be an array of skill names`);
				} else {
					const names: string[] = [];
					for (const entry of skills.disabled) {
						if (typeof entry !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(entry)) {
							problems.push(
								`${origin}: "skills.disabled" entries must be skill names (lowercase/digits/dashes)`,
							);
						} else if (!names.includes(entry)) {
							names.push(entry);
						}
					}
					config.skills = { disabled: names };
				}
			}
		}
	}
	if (doc.platform !== undefined) {
		if (typeof doc.platform !== "object" || doc.platform === null || Array.isArray(doc.platform)) {
			problems.push(`${origin}: "platform" must be an object`);
		} else {
			const platform = doc.platform as Record<string, unknown>;
			const serverHost = platform.serverHost;
			const accessKey = platform.accessKey;
			const adapter = platform.adapter;
			const skill = platform.skill;
			const pollIntervalSec = platform.pollIntervalSec;
			const autoStartEnvironments = platform.autoStartEnvironments;
			const manualReviewRemainingAttempts = platform.manualReviewRemainingAttempts;
			const maxConcurrentExercises = platform.maxConcurrentExercises;
			if (typeof serverHost !== "string" || !/^https?:\/\/\S+$/.test(serverHost))
				problems.push(`${origin}: "platform.serverHost" must be an http(s) URL`);
			if (typeof accessKey !== "string" || accessKey.trim() === "")
				problems.push(`${origin}: "platform.accessKey" must be a non-empty string`);
			if (adapter !== undefined && adapter !== "dasctf" && adapter !== "skill" && adapter !== "compare")
				problems.push(`${origin}: "platform.adapter" must be "dasctf", "skill", or "compare"`);
			if (skill !== undefined && (typeof skill !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(skill)))
				problems.push(`${origin}: "platform.skill" must be a lowercase skill name`);
			if ((adapter === "skill" || adapter === "compare") && typeof skill !== "string")
				problems.push(`${origin}: "platform.skill" is required for adapter ${String(adapter)}`);
			if (
				pollIntervalSec !== undefined &&
				(typeof pollIntervalSec !== "number" || !Number.isInteger(pollIntervalSec) || pollIntervalSec < 5)
			)
				problems.push(`${origin}: "platform.pollIntervalSec" must be an integer of at least 5`);
			if (autoStartEnvironments !== undefined && typeof autoStartEnvironments !== "boolean")
				problems.push(`${origin}: "platform.autoStartEnvironments" must be boolean`);
			if (
				manualReviewRemainingAttempts !== undefined &&
				(typeof manualReviewRemainingAttempts !== "number" ||
					!Number.isInteger(manualReviewRemainingAttempts) ||
					manualReviewRemainingAttempts < 0 ||
					manualReviewRemainingAttempts > 49)
			)
				problems.push(`${origin}: "platform.manualReviewRemainingAttempts" must be an integer from 0 to 49`);
			if (
				maxConcurrentExercises !== undefined &&
				(typeof maxConcurrentExercises !== "number" ||
					!Number.isInteger(maxConcurrentExercises) ||
					maxConcurrentExercises < 1 ||
					maxConcurrentExercises > 32)
			)
				problems.push(`${origin}: "platform.maxConcurrentExercises" must be an integer from 1 to 32`);
			if (
				typeof serverHost === "string" &&
				/^https?:\/\/\S+$/.test(serverHost) &&
				typeof accessKey === "string" &&
				accessKey.trim() !== "" &&
				(pollIntervalSec === undefined ||
					(typeof pollIntervalSec === "number" && Number.isInteger(pollIntervalSec) && pollIntervalSec >= 5)) &&
				(autoStartEnvironments === undefined || typeof autoStartEnvironments === "boolean") &&
				(manualReviewRemainingAttempts === undefined ||
					(typeof manualReviewRemainingAttempts === "number" &&
						Number.isInteger(manualReviewRemainingAttempts) &&
						manualReviewRemainingAttempts >= 0 &&
						manualReviewRemainingAttempts <= 49)) &&
				(maxConcurrentExercises === undefined ||
					(typeof maxConcurrentExercises === "number" &&
						Number.isInteger(maxConcurrentExercises) &&
						maxConcurrentExercises >= 1 &&
						maxConcurrentExercises <= 32))
			) {
				config.platform = {
					serverHost,
					accessKey,
					...(adapter === "dasctf" || adapter === "skill" || adapter === "compare" ? { adapter } : {}),
					...(typeof skill === "string" ? { skill } : {}),
					...(typeof pollIntervalSec === "number" ? { pollIntervalSec } : {}),
					...(typeof autoStartEnvironments === "boolean" ? { autoStartEnvironments } : {}),
					...(typeof manualReviewRemainingAttempts === "number" ? { manualReviewRemainingAttempts } : {}),
					...(typeof maxConcurrentExercises === "number" ? { maxConcurrentExercises } : {}),
				};
			}
		}
	}
	if (doc.platformModel !== undefined) {
		if (typeof doc.platformModel !== "object" || doc.platformModel === null || Array.isArray(doc.platformModel)) {
			problems.push(`${origin}: "platformModel" must be an object`);
		} else {
			const model = doc.platformModel as Record<string, unknown>;
			if (typeof model.model !== "string" || model.model.trim() === "")
				problems.push(`${origin}: "platformModel.model" must be a non-empty string`);
			if (typeof model.baseUrl !== "string" || !/^https?:\/\/\S+$/.test(model.baseUrl))
				problems.push(`${origin}: "platformModel.baseUrl" must be an http(s) URL`);
			if (model.baseUrlMode !== "base" && model.baseUrlMode !== "exact")
				problems.push(`${origin}: "platformModel.baseUrlMode" must be "base" or "exact"`);
			if (model.api !== "openai" && model.api !== "anthropic")
				problems.push(`${origin}: "platformModel.api" must be "openai" or "anthropic"`);
			if (model.token !== undefined && (typeof model.token !== "string" || model.token.trim() === ""))
				problems.push(`${origin}: "platformModel.token" must be a non-empty string`);
			if (
				model.credentials !== undefined &&
				(typeof model.credentials !== "string" || model.credentials.trim() === "")
			)
				problems.push(`${origin}: "platformModel.credentials" must be a non-empty string`);
			if (model.token === undefined && model.credentials === undefined)
				problems.push(`${origin}: "platformModel" requires token or credentials`);
			if (
				typeof model.model === "string" &&
				model.model.trim() !== "" &&
				typeof model.baseUrl === "string" &&
				/^https?:\/\/\S+$/.test(model.baseUrl) &&
				(model.baseUrlMode === "base" || model.baseUrlMode === "exact") &&
				(model.api === "openai" || model.api === "anthropic") &&
				((typeof model.token === "string" && model.token.trim() !== "") ||
					(typeof model.credentials === "string" && model.credentials.trim() !== ""))
			) {
				config.platformModel = {
					model: model.model,
					baseUrl: model.baseUrl,
					baseUrlMode: model.baseUrlMode,
					api: model.api,
					...(typeof model.token === "string" ? { token: model.token } : {}),
					...(typeof model.credentials === "string" ? { credentials: model.credentials } : {}),
				};
			}
		}
	}

	if (problems.length > 0) throw new ConfigError(problems);
	if (config.mode === undefined) config.mode = config.platform === undefined ? "normal" : "platform";
	return config;
}

/** Load a ze-agent.json file. Throws ConfigError on any problem. */
export async function loadZeAgentConfig(path: string): Promise<ZeAgentConfig> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		throw new ConfigError([`${path}: cannot read file — ${(error as Error).message}`]);
	}
	return parseZeAgentConfig(text, path);
}

/** The user-level config location: ~/.ze-agent/ze-agent.json (§1 naming). */
export function getUserConfigPath(): string {
	return join(homedir(), CONFIG_DIR_NAME, "ze-agent.json");
}

/** The document seeded on first boot: safe defaults only — never
 * `token`/`credentials`, which each user adds themselves (a placeholder
 * credentials path would shadow the real default credential file). */
export function defaultUserConfigDocument(): Record<string, unknown> {
	return {
		model: "k3",
		baseUrl: "https://api.kimi.com/coding",
		budgets: { ...DEFAULT_BUDGETS },
		maxConcurrentRuns: 2,
		webPort: 4317,
	};
}

export interface EnsureUserConfigOptions {
	/** Explicit --config path: never generate (missing file is a hard error there). */
	readonly configPath?: string;
	/** Discovery directory for `<cwd>/ze-agent.json` (defaults to process.cwd()). */
	readonly cwd?: string;
	/** User-level fallback (tests); defaults to ~/.ze-agent/ze-agent.json. */
	readonly userConfigPath?: string;
}

/**
 * First-boot self-check: when no config exists anywhere (no --config, no
 * `<cwd>/ze-agent.json`, no `~/.ze-agent/ze-agent.json`), seed the user-level
 * file with `defaultUserConfigDocument()` so there is something concrete to
 * edit — directly or via the web settings page. Never clobbers.
 */
export async function ensureUserConfig(options: EnsureUserConfigOptions = {}): Promise<{
	readonly created: boolean;
	readonly path?: string;
}> {
	if (options.configPath !== undefined) return { created: false };
	const cwdPath = join(options.cwd ?? process.cwd(), "ze-agent.json");
	if (await fileExists(cwdPath)) return { created: false };
	const userPath = options.userConfigPath ?? getUserConfigPath();
	if (await fileExists(userPath)) return { created: false };
	const body = `${JSON.stringify(defaultUserConfigDocument(), null, 2)}\n`;
	await mkdir(dirname(userPath), { recursive: true });
	try {
		await writeFile(userPath, body, { encoding: "utf8", flag: "wx" });
	} catch {
		return { created: false }; // lost a creation race — it exists now either way
	}
	return { created: true, path: userPath };
}

export interface ResolveBudgetsOptions {
	/** CLI `--budget key=value` entries (repeatable). */
	readonly cliBudgets?: readonly string[];
	/** Explicit --config path; skips discovery when set. */
	readonly configPath?: string;
	/** Discovery directory for ze-agent.json (defaults to process.cwd()). */
	readonly cwd?: string;
	/** Set false to skip the ~/.ze-agent/ze-agent.json fallback (tests). */
	readonly includeUserConfig?: boolean;
}

export interface ResolvedConfig {
	readonly mode: "normal" | "platform";
	readonly budgets: Budgets;
	readonly model?: string;
	readonly mainModel?: string;
	readonly treeModel?: string;
	readonly verifyModel?: string;
	readonly baseUrl?: string;
	readonly baseUrlMode?: "base" | "exact";
	readonly api?: "openai" | "anthropic";
	readonly token?: string;
	readonly credentials?: string;
	readonly webPort?: number;
	readonly maxConcurrentRuns?: number;
	readonly platform?: PlatformSettings;
	readonly platformModel?: PlatformModelSettings;
	/** The full parsed config file (undefined when no file was found/given). */
	readonly file?: ZeAgentConfig;
	/** Where `file` came from. */
	readonly filePath?: string;
}

export function parseBudgetOverrides(raw: Record<string, unknown>): {
	budgets: Partial<Budgets>;
	problems: string[];
} {
	const budgets: MutableBudgets = {};
	const problems: string[] = [];
	for (const [key, value] of Object.entries(raw)) {
		if (!isBudgetKey(key)) {
			problems.push(`unknown budget "${key}" (known: ${BUDGET_KEYS.join(", ")})`);
			continue;
		}
		const problem = budgetValueProblem(key, value);
		if (problem !== undefined) problems.push(problem);
		else budgets[key] = value as number;
	}
	return { budgets, problems };
}

/** Parse one CLI `--budget key=value` entry. Returns problems instead of throwing. */
export function parseBudgetFlag(entry: string): { key?: keyof Budgets; value?: number; problem?: string } {
	const eq = entry.indexOf("=");
	if (eq === -1) return { problem: `--budget "${entry}" is not key=value` };
	const key = entry.slice(0, eq).trim();
	const raw = entry.slice(eq + 1).trim();
	if (!isBudgetKey(key)) return { problem: `--budget: unknown budget "${key}" (known: ${BUDGET_KEYS.join(", ")})` };
	const value = Number(raw);
	const problem = budgetValueProblem(key, value);
	if (problem) return { problem: `--budget: ${problem}` };
	return { key, value };
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolve the effective §9 budgets: DEFAULT_BUDGETS ← ze-agent.json ← CLI.
 * Throws ConfigError listing every problem found.
 */
export async function resolveBudgets(options: ResolveBudgetsOptions = {}): Promise<ResolvedConfig> {
	const problems: string[] = [];

	let filePath: string | undefined;
	let file: ZeAgentConfig | undefined;
	if (options.configPath !== undefined) {
		filePath = options.configPath;
	} else {
		const cwdPath = join(options.cwd ?? process.cwd(), "ze-agent.json");
		if (await fileExists(cwdPath)) {
			filePath = cwdPath;
		} else if (options.includeUserConfig !== false) {
			const userPath = getUserConfigPath();
			if (await fileExists(userPath)) filePath = userPath;
		}
	}
	if (filePath !== undefined) {
		if (options.configPath !== undefined && !(await fileExists(filePath))) {
			problems.push(`--config: file not found: ${filePath}`);
		} else {
			try {
				file = await loadZeAgentConfig(filePath);
			} catch (error) {
				if (error instanceof ConfigError) problems.push(...error.problems);
				else throw error;
			}
		}
	}

	const cli: MutableBudgets = {};
	for (const entry of options.cliBudgets ?? []) {
		const parsed = parseBudgetFlag(entry);
		if (parsed.problem) {
			problems.push(parsed.problem);
			continue;
		}
		cli[parsed.key!] = parsed.value!;
	}

	if (problems.length > 0) throw new ConfigError(problems);
	return {
		mode: file?.mode ?? (file?.platform === undefined ? "normal" : "platform"),
		budgets: { ...DEFAULT_BUDGETS, ...file?.budgets, ...cli },
		...(file?.model !== undefined ? { model: file.model } : {}),
		...(file?.mainModel !== undefined ? { mainModel: file.mainModel } : {}),
		...(file?.treeModel !== undefined ? { treeModel: file.treeModel } : {}),
		...(file?.verifyModel !== undefined ? { verifyModel: file.verifyModel } : {}),
		...(file?.baseUrl !== undefined ? { baseUrl: file.baseUrl } : {}),
		...(file?.baseUrlMode !== undefined ? { baseUrlMode: file.baseUrlMode } : {}),
		...(file?.api !== undefined ? { api: file.api } : {}),
		...(file?.token !== undefined ? { token: file.token } : {}),
		...(file?.credentials !== undefined ? { credentials: file.credentials } : {}),
		...(file?.webPort !== undefined ? { webPort: file.webPort } : {}),
		...(file?.maxConcurrentRuns !== undefined ? { maxConcurrentRuns: file.maxConcurrentRuns } : {}),
		...(file?.platform !== undefined ? { platform: file.platform } : {}),
		...(file?.platformModel !== undefined ? { platformModel: file.platformModel } : {}),
		...(file !== undefined ? { file } : {}),
		...(file !== undefined && filePath !== undefined ? { filePath } : {}),
	};
}

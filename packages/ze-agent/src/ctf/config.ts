/**
 * config.ts — budget/config plumbing (§9, §13.2, §14.18).
 *
 * Resolution order (§16/F2): CLI `--budget key=value` flags override
 * `ze-agentdev.json`, which overrides the §9 `DEFAULT_BUDGETS`.
 *
 * `ze-agentdev.json` shape:
 *   {
 *     "budgets": { "maxTrees": 4, ... },   // all keys optional, §9 names only
 *     "model": "k3",                        // default model id for all roles
 *     "mainModel": "provider/model",        // per-role overrides (§14.18)
 *     "treeModel": "...",
 *     "verifyModel": "...",
 *     "baseUrl": "https://api.kimi.com/coding",  // endpoint (§14.18)
 *     "api": "anthropic",                 // wire protocol: "anthropic" (default)
 *                                         // "openai" (chat/completions-compatible),
 *                                         // or "opencode-go" (dedicated mixed-protocol adapter)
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
 * Discovery: explicit `--config <path>` wins; otherwise `<cwd>/ze-agentdev.json`,
 * then `~/.ze-agent/ze-agentdev.json`. Invalid keys or values are hard errors —
 * a silently ignored budget is a safety problem (§17).
 */

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, CONFIG_FILE_NAME } from "../config.ts";
import { type Budgets, DEFAULT_BUDGETS } from "./tree/types.ts";

export type ModelApiAdapter = "openai" | "anthropic" | "opencode-go";

export interface ZeAgentConfig {
	readonly mode?: "normal" | "platform";
	readonly budgets?: Partial<Budgets>;
	readonly model?: string;
	readonly mainModel?: string;
	readonly treeModel?: string;
	readonly verifyModel?: string;
	readonly baseUrl?: string;
	readonly baseUrlMode?: "base" | "exact";
	readonly api?: ModelApiAdapter;
	readonly token?: string;
	readonly credentials?: string;
	readonly webPort?: number;
	readonly maxConcurrentRuns?: number;
	readonly platform?: PlatformSettings;
	readonly platformModel?: PlatformModelSettings;
	readonly toolWorker?: ToolWorkerSettings;
	readonly webSearch?: WebSearchSettings;
}

/** Search/Fetch uses its own DeepSeek credential, independent of model routing. */
export interface WebSearchSettings {
	readonly enabled: boolean;
	readonly token?: string;
	readonly baseUrl?: string;
}

/** Tool-worker settings (docker-worker-plan §3.2): bash execution surface. */
export interface ToolWorkerSettings {
	/** "auto": docker when the daemon+image are reachable, else local. */
	readonly mode?: "auto" | "local" | "docker";
	/** Worker image; defaults to ze-agent-attack:latest. */
	readonly image?: string;
}

export interface PlatformSettings {
	readonly provider?: "tsec" | "slab-match";
	readonly flagSubmissionFormat?: "content" | "wrapped" | "both";
	readonly baseUrl: string;
	readonly benchmarkToken?: string;
	readonly accessKey?: string;
	readonly useGateway?: boolean;
	readonly gatewayUrl?: string;
	readonly pollIntervalSec?: number;
	readonly autoStartEnvironments?: boolean;
	readonly maxConcurrentExercises?: number;
}

export interface PlatformModelSettings {
	readonly model: string;
	/** Optional for OpenCode Go, whose per-model endpoints come from its catalog. */
	readonly baseUrl?: string;
	readonly baseUrlMode?: "base" | "exact";
	readonly api: ModelApiAdapter;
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

/** Parse and validate a ze-agentdev.json document. Throws ConfigError. */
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
		api?: ModelApiAdapter;
		token?: string;
		credentials?: string;
		webPort?: number;
		maxConcurrentRuns?: number;
		platform?: PlatformSettings;
		platformModel?: PlatformModelSettings;
		toolWorker?: ToolWorkerSettings;
		webSearch?: WebSearchSettings;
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
		if (doc.api !== "openai" && doc.api !== "anthropic" && doc.api !== "opencode-go") {
			problems.push(`${origin}: "api" must be "openai", "anthropic", or "opencode-go"`);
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
			problems.push(`${origin}: "toolWorker" must be an object ({ mode?, image? })`);
		} else {
			const toolWorker = doc.toolWorker as Record<string, unknown>;
			const parsed: { mode?: "auto" | "local" | "docker"; image?: string } = {};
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
			if (parsed.mode !== undefined || parsed.image !== undefined) config.toolWorker = parsed;
		}
	}
	if (doc.webSearch !== undefined) {
		if (typeof doc.webSearch !== "object" || doc.webSearch === null || Array.isArray(doc.webSearch)) {
			problems.push(`${origin}: "webSearch" must be an object`);
		} else {
			const search = doc.webSearch as Record<string, unknown>;
			if (typeof search.enabled !== "boolean") problems.push(`${origin}: "webSearch.enabled" must be boolean`);
			if (search.token !== undefined && (typeof search.token !== "string" || search.token.trim() === ""))
				problems.push(`${origin}: "webSearch.token" must be a non-empty string`);
			if (search.enabled === true && (typeof search.token !== "string" || search.token.trim() === ""))
				problems.push(`${origin}: "webSearch.token" is required when search is enabled`);
			if (
				search.baseUrl !== undefined &&
				(typeof search.baseUrl !== "string" || !/^https?:\/\/\S+$/.test(search.baseUrl))
			)
				problems.push(`${origin}: "webSearch.baseUrl" must be an http(s) URL`);
			if (
				typeof search.enabled === "boolean" &&
				(search.token === undefined || (typeof search.token === "string" && search.token.trim() !== "")) &&
				(search.baseUrl === undefined ||
					(typeof search.baseUrl === "string" && /^https?:\/\/\S+$/.test(search.baseUrl)))
			) {
				config.webSearch = {
					enabled: search.enabled,
					...(typeof search.token === "string" ? { token: search.token.trim() } : {}),
					...(typeof search.baseUrl === "string" ? { baseUrl: search.baseUrl.replace(/\/+$/, "") } : {}),
				};
			}
		}
	}
	if (doc.platform !== undefined) {
		if (typeof doc.platform !== "object" || doc.platform === null || Array.isArray(doc.platform)) {
			problems.push(`${origin}: "platform" must be an object`);
		} else {
			const platform = doc.platform as Record<string, unknown>;
			const provider = platform.provider === undefined ? "tsec" : platform.provider;
			const flagSubmissionFormat = platform.flagSubmissionFormat;
			const baseUrl = platform.baseUrl;
			const benchmarkToken = platform.benchmarkToken;
			const accessKey = platform.accessKey;
			const useGateway = platform.useGateway;
			const gatewayUrl = platform.gatewayUrl;
			const pollIntervalSec = platform.pollIntervalSec;
			const autoStartEnvironments = platform.autoStartEnvironments;
			const maxConcurrentExercises = platform.maxConcurrentExercises;
			if (typeof baseUrl !== "string" || !/^https?:\/\/\S+$/.test(baseUrl))
				problems.push(`${origin}: "platform.baseUrl" must be an http(s) URL`);
			if (provider !== "tsec" && provider !== "slab-match")
				problems.push(`${origin}: "platform.provider" must be "tsec" or "slab-match"`);
			if (
				flagSubmissionFormat !== undefined &&
				flagSubmissionFormat !== "content" &&
				flagSubmissionFormat !== "wrapped" &&
				flagSubmissionFormat !== "both"
			)
				problems.push(`${origin}: "platform.flagSubmissionFormat" must be "content", "wrapped", or "both"`);
			if (provider === "tsec" && (typeof benchmarkToken !== "string" || benchmarkToken.trim() === ""))
				problems.push(`${origin}: "platform.benchmarkToken" must be a non-empty string`);
			if (provider === "slab-match" && (typeof accessKey !== "string" || accessKey.trim() === ""))
				problems.push(`${origin}: "platform.accessKey" must be a non-empty string`);
			if (useGateway !== undefined && typeof useGateway !== "boolean")
				problems.push(`${origin}: "platform.useGateway" must be boolean`);
			if (useGateway === true && (typeof gatewayUrl !== "string" || !/^https?:\/\/\S+$/.test(gatewayUrl)))
				problems.push(`${origin}: "platform.gatewayUrl" must be an http(s) URL when useGateway is true`);
			if (
				platform.adapter !== undefined ||
				platform.skill !== undefined ||
				platform.serverHost !== undefined ||
				(provider === "tsec" && platform.accessKey !== undefined) ||
				platform.manualReviewRemainingAttempts !== undefined
			)
				problems.push(
					`${origin}: legacy platform keys were removed; use baseUrl and benchmarkToken for the TSec Benchmark API`,
				);
			if (
				pollIntervalSec !== undefined &&
				(typeof pollIntervalSec !== "number" || !Number.isInteger(pollIntervalSec) || pollIntervalSec < 5)
			)
				problems.push(`${origin}: "platform.pollIntervalSec" must be an integer of at least 5`);
			if (autoStartEnvironments !== undefined && typeof autoStartEnvironments !== "boolean")
				problems.push(`${origin}: "platform.autoStartEnvironments" must be boolean`);
			if (
				maxConcurrentExercises !== undefined &&
				(typeof maxConcurrentExercises !== "number" ||
					!Number.isInteger(maxConcurrentExercises) ||
					maxConcurrentExercises < 1 ||
					maxConcurrentExercises > 3)
			)
				problems.push(`${origin}: "platform.maxConcurrentExercises" must be an integer from 1 to 3`);
			if (
				typeof baseUrl === "string" &&
				/^https?:\/\/\S+$/.test(baseUrl) &&
				(provider === "tsec" || provider === "slab-match") &&
				(flagSubmissionFormat === undefined ||
					flagSubmissionFormat === "content" ||
					flagSubmissionFormat === "wrapped" ||
					flagSubmissionFormat === "both") &&
				(provider === "tsec"
					? typeof benchmarkToken === "string" && benchmarkToken.trim() !== ""
					: typeof accessKey === "string" && accessKey.trim() !== "") &&
				(useGateway === undefined || typeof useGateway === "boolean") &&
				(useGateway !== true || (typeof gatewayUrl === "string" && /^https?:\/\/\S+$/.test(gatewayUrl))) &&
				(pollIntervalSec === undefined ||
					(typeof pollIntervalSec === "number" && Number.isInteger(pollIntervalSec) && pollIntervalSec >= 5)) &&
				(autoStartEnvironments === undefined || typeof autoStartEnvironments === "boolean") &&
				(maxConcurrentExercises === undefined ||
					(typeof maxConcurrentExercises === "number" &&
						Number.isInteger(maxConcurrentExercises) &&
						maxConcurrentExercises >= 1 &&
						maxConcurrentExercises <= 3))
			) {
				config.platform = {
					baseUrl,
					provider,
					...(flagSubmissionFormat === "content" ||
					flagSubmissionFormat === "wrapped" ||
					flagSubmissionFormat === "both"
						? { flagSubmissionFormat }
						: {}),
					...(provider === "tsec" && typeof benchmarkToken === "string" ? { benchmarkToken } : {}),
					...(provider === "slab-match" && typeof accessKey === "string" ? { accessKey } : {}),
					...(typeof useGateway === "boolean" ? { useGateway } : {}),
					...(typeof gatewayUrl === "string" ? { gatewayUrl } : {}),
					...(typeof pollIntervalSec === "number" ? { pollIntervalSec } : {}),
					...(typeof autoStartEnvironments === "boolean" ? { autoStartEnvironments } : {}),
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
			const openCodeGo = model.api === "opencode-go";
			if (
				(!openCodeGo || model.baseUrl !== undefined) &&
				(typeof model.baseUrl !== "string" || !/^https?:\/\/\S+$/.test(model.baseUrl))
			)
				problems.push(`${origin}: "platformModel.baseUrl" must be an http(s) URL`);
			if (
				(!openCodeGo || model.baseUrlMode !== undefined) &&
				model.baseUrlMode !== "base" &&
				model.baseUrlMode !== "exact"
			)
				problems.push(`${origin}: "platformModel.baseUrlMode" must be "base" or "exact"`);
			if (model.api !== "openai" && model.api !== "anthropic" && model.api !== "opencode-go")
				problems.push(`${origin}: "platformModel.api" must be "openai", "anthropic", or "opencode-go"`);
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
				(openCodeGo || (typeof model.baseUrl === "string" && /^https?:\/\/\S+$/.test(model.baseUrl))) &&
				(openCodeGo || model.baseUrlMode === "base" || model.baseUrlMode === "exact") &&
				(model.api === "openai" || model.api === "anthropic" || model.api === "opencode-go") &&
				((typeof model.token === "string" && model.token.trim() !== "") ||
					(typeof model.credentials === "string" && model.credentials.trim() !== ""))
			) {
				config.platformModel = {
					model: model.model,
					api: model.api,
					...(typeof model.baseUrl === "string" ? { baseUrl: model.baseUrl } : {}),
					...(model.baseUrlMode === "base" || model.baseUrlMode === "exact"
						? { baseUrlMode: model.baseUrlMode }
						: {}),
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

/** Load a ze-agentdev.json file. Throws ConfigError on any problem. */
export async function loadZeAgentConfig(path: string): Promise<ZeAgentConfig> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		throw new ConfigError([`${path}: cannot read file — ${(error as Error).message}`]);
	}
	return parseZeAgentConfig(text, path);
}

/** The user-level config location: ~/.ze-agent/ze-agentdev.json (§1 naming). */
export function getUserConfigPath(): string {
	return join(homedir(), CONFIG_DIR_NAME, CONFIG_FILE_NAME);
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
	/** Discovery directory for `<cwd>/ze-agentdev.json` (defaults to process.cwd()). */
	readonly cwd?: string;
	/** User-level fallback (tests); defaults to ~/.ze-agent/ze-agentdev.json. */
	readonly userConfigPath?: string;
}

/**
 * First-boot self-check: when no config exists anywhere (no --config, no
 * `<cwd>/ze-agentdev.json`, no `~/.ze-agent/ze-agentdev.json`), seed the user-level
 * file with `defaultUserConfigDocument()` so there is something concrete to
 * edit — directly or via the web settings page. Never clobbers.
 */
export async function ensureUserConfig(options: EnsureUserConfigOptions = {}): Promise<{
	readonly created: boolean;
	readonly path?: string;
}> {
	if (options.configPath !== undefined) return { created: false };
	const cwdPath = join(options.cwd ?? process.cwd(), CONFIG_FILE_NAME);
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
	/** Discovery directory for ze-agentdev.json (defaults to process.cwd()). */
	readonly cwd?: string;
	/** Set false to skip the ~/.ze-agent/ze-agentdev.json fallback (tests). */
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
	readonly api?: ModelApiAdapter;
	readonly token?: string;
	readonly credentials?: string;
	readonly webPort?: number;
	readonly maxConcurrentRuns?: number;
	readonly platform?: PlatformSettings;
	readonly platformModel?: PlatformModelSettings;
	readonly webSearch?: WebSearchSettings;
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
 * Resolve the effective §9 budgets: DEFAULT_BUDGETS ← ze-agentdev.json ← CLI.
 * Throws ConfigError listing every problem found.
 */
export async function resolveBudgets(options: ResolveBudgetsOptions = {}): Promise<ResolvedConfig> {
	const problems: string[] = [];

	let filePath: string | undefined;
	let file: ZeAgentConfig | undefined;
	if (options.configPath !== undefined) {
		filePath = options.configPath;
	} else {
		const cwdPath = join(options.cwd ?? process.cwd(), CONFIG_FILE_NAME);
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
		...(file?.webSearch !== undefined ? { webSearch: file.webSearch } : {}),
		...(file !== undefined ? { file } : {}),
		...(file !== undefined && filePath !== undefined ? { filePath } : {}),
	};
}

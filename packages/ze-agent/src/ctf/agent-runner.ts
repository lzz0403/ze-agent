/**
 * agent-runner.ts — tree-agent lifecycle (§13.2, §13.6, §14.1, §14.12–14.15).
 *
 * One persistent AgentHarness per tree agent (§14.1): session on a JsonlStore
 * under `trees/<root>/sessions/`, base tools + the engine custom tools
 * (`submit_turn_result`, `load_skill`, `save_artifact`), `tool_call` policy
 * hooks, `streamOptions.timeoutMs` from budgets. `runTurn` executes one turn
 * and returns a typed `TurnOutcome`; `runAgentTurn` wraps it with the §14.14
 * respawn loop and the §14.15 timeout backstop.
 *
 * Session layout note: the JsonlStore controls file names, so sessions land
 * at `trees/<root>/sessions/<encoded-cwd>/<timestamp>_<id>.jsonl` rather than
 * the doc's literal `<agentID>.jsonl` (§12.1) — still under the tree's
 * sessions/ directory, still durable (§14.10).
 */

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { WebSearchSettings } from "./config.ts";
import { createIsolatedBashTool, executionWorkDir } from "./container-boundary.ts";
import type { ConfirmedScope } from "./intake.ts";
import {
	MODEL_IDLE_TIMEOUT_MS,
	modelRetryDelayMs,
	promptWithModelWatchdog,
	retryableModelError,
	TRANSIENT_MODEL_RETRIES,
	waitForModelRetry,
} from "./model-health.ts";
import { type SubmitTurnResultInput, SubmitTurnResultSchema } from "./output.ts";
import {
	AgentHarness,
	type AgentHarnessStreamOptions,
	type AgentHarnessTool,
	createBashTool,
	createEditTool,
	createJsonlSessionStore,
	createReadTool,
	createSessionRepository,
	createWriteTool,
	type ExecutionEnv,
	type Model,
	type Models,
	NodeExecutionEnv,
	type Skill,
	type TSchema,
	Type,
	type Usage,
} from "./pi.ts";
import { primarySolverSystemPrompt, treeAgentSystemPrompt } from "./prompts.ts";
import { WorkerExecutionEnv } from "./tool-worker/env.ts";
import type { ToolWorkerManager } from "./tool-worker/manager.ts";
import { agentWorkspaceDir, sharedSourceDir } from "./tool-worker/workspace.ts";
import { safeArtifactPath } from "./tree/paths.ts";
import type { BlackboardRecord, Budgets, SharedFactPayload, TreeAgent } from "./tree/types.ts";
import type { LiveAgentRef } from "./web/live.ts";
import { createWebSearchTools } from "./web-search.ts";

// ---------------------------------------------------------------------------
// toolContext shared by every engine tool (§13.6)
// ---------------------------------------------------------------------------

export interface RunnerToolContext {
	/** ExecutionEnv: bash may route to a docker worker; FS always stays on host. */
	readonly env: ExecutionEnv;
	readonly agentID: string;
	readonly lineage: readonly string[];
	readonly runDir: string;
	readonly scope: ConfirmedScope;
	readonly skills: readonly Skill[];
}

// ---------------------------------------------------------------------------
// Engine custom tools
// ---------------------------------------------------------------------------

type CtfTool<TParameters extends TSchema, TDetails> = AgentHarnessTool<RunnerToolContext, TParameters, TDetails>;

/** The §14.12 turn-output contract: one terminating call per turn. */
export function createSubmitTurnResultTool(): CtfTool<typeof SubmitTurnResultSchema, SubmitTurnResultInput> {
	return {
		name: "submit_turn_result",
		label: "Submit turn result",
		description:
			"End the turn by submitting its structured result. Call exactly once per turn, after all work is done. " +
			"action=executed (observations/claims), decomposed (forward-only next-step ideas), " +
			"exhausted (four-field report), flag (solutionProof with local or remote evidence).",
		parameters: SubmitTurnResultSchema,
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text" as const, text: "turn result recorded" }],
			details: params,
		}),
	};
}

const LoadSkillSchema = Type.Object({
	name: Type.String({ description: "Skill name from the system prompt index" }),
	path: Type.Optional(Type.String({ description: "Optional file path relative to that skill's SKILL.md directory" })),
});

/** §13.7: pull one skill body on demand — unloaded skills cost no context. */
export function createLoadSkillTool(): CtfTool<
	typeof LoadSkillSchema,
	{ name: string; found: boolean; path?: string }
> {
	return {
		name: "load_skill",
		label: "Load skill",
		description:
			"Load a skill by name, or read one of its referenced text attachments with a path relative to its SKILL.md directory.",
		parameters: LoadSkillSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const skill = context.skills.find((entry) => entry.name === params.name);
			if (!skill) {
				const available = context.skills.map((entry) => entry.name).join(", ") || "(none)";
				throw new Error(`no skill named "${params.name}" — available: ${available}`);
			}
			if (params.path !== undefined) {
				const root = dirname(skill.filePath);
				const path = resolve(root, params.path);
				if (!within(root, path) || path === root)
					throw new Error("skill attachment path escapes its skill directory");
				const info = await stat(path);
				if (!info.isFile() || info.size > 256 * 1024)
					throw new Error("skill attachment must be a text file under 256 KiB");
				const content = await readFile(path, "utf8");
				return {
					content: [
						{
							type: "text" as const,
							text: `<skill-file name="${skill.name}" path="${params.path}">\n${content}\n</skill-file>`,
						},
					],
					details: { name: skill.name, found: true, path: params.path },
				};
			}
			return {
				content: [
					{
						type: "text" as const,
						text: `<skill name="${skill.name}" location="${skill.filePath}">\n${skill.content}\n</skill>`,
					},
				],
				details: { name: skill.name, found: true },
			};
		},
	};
}

const ARTIFACT_CATEGORIES = ["exploit", "mirror", "source", "local-lab"] as const;
const SaveArtifactSchema = Type.Object({
	category: Type.Union([
		Type.Literal("exploit"),
		Type.Literal("mirror"),
		Type.Literal("source"),
		Type.Literal("local-lab"),
	]),
	relpath: Type.String({ description: "Path inside the category directory" }),
	content: Type.String(),
});

/** §13.6 (optional): write into the run directory's artifact categories. */
export function createSaveArtifactTool(): CtfTool<typeof SaveArtifactSchema, { path: string }> {
	return {
		name: "save_artifact",
		label: "Save artifact",
		description: `Save a file into the run directory under one of: ${ARTIFACT_CATEGORIES.join(", ")}.`,
		parameters: SaveArtifactSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const path = safeArtifactPath(join(context.runDir, params.category), params.relpath);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, params.content, "utf8");
			return {
				content: [{ type: "text" as const, text: `artifact saved: ${path}` }],
				details: { path },
			};
		},
	};
}

// ---------------------------------------------------------------------------
// Policy hooks (§13.6, §14.4, §17)
// ---------------------------------------------------------------------------

const CTF_PATH_PATTERN = /(^|[\s/\\"'`])\.ctf([/\\]|$)/;

export interface AgentWorkspaceAccess {
	readonly workspaceDir: string;
	readonly ownDir: string;
	readonly proofDir?: string;
}

function canonicalTarget(path: string): string {
	let parent = resolve(path);
	const missing: string[] = [];
	while (!existsSync(parent)) {
		const next = dirname(parent);
		if (next === parent) break;
		missing.unshift(basename(parent));
		parent = next;
	}
	return resolve(existsSync(parent) ? realpathSync(parent) : parent, ...missing);
}

function within(root: string, path: string): boolean {
	const base = process.platform === "win32" ? canonicalTarget(root).toLowerCase() : canonicalTarget(root);
	const candidate = process.platform === "win32" ? canonicalTarget(path).toLowerCase() : canonicalTarget(path);
	return candidate === base || candidate.startsWith(`${base}${sep}`);
}

function workspacePathAllowed(path: string, tool: string, access: AgentWorkspaceAccess): boolean {
	const target = resolve(access.ownDir, path);
	if (within(access.ownDir, target)) return true;
	if (tool === "read" && access.proofDir !== undefined && within(access.proofDir, target)) {
		const first = relative(canonicalTarget(access.proofDir), canonicalTarget(target)).split(sep)[0];
		return ["exploit", "mirror", "source", "local-lab"].includes(first);
	}
	if (tool !== "read" || !within(access.workspaceDir, target)) return false;
	const first = relative(canonicalTarget(access.workspaceDir), canonicalTarget(target)).split(sep)[0];
	return first !== "agent-runs" && !/^(?:t\d+|scout|verify|writeup)树$/i.test(first);
}

type ScopeMatcher = { kind: "host"; host: string; port?: number } | { kind: "cidr"; base: number; mask: number };

interface NetworkEndpoint {
	readonly host: string;
	readonly port?: number;
}

function ipv4ToInt(ip: string): number | undefined {
	const parts = ip.split(".");
	if (parts.length !== 4) return undefined;
	let value = 0;
	for (const part of parts) {
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255 || String(n) !== part) return undefined;
		value = value * 256 + n;
	}
	return value >>> 0;
}

function defaultUrlPort(protocol: string): number | undefined {
	if (protocol === "http:") return 80;
	if (protocol === "https:") return 443;
	if (protocol === "ftp:") return 21;
	if (protocol === "ssh:") return 22;
	return undefined;
}

function scopeEntryEndpoint(raw: string): NetworkEndpoint | undefined {
	const entry = raw.trim().toLowerCase().replace(/\.$/, "");
	if (entry === "" || (!entry.includes("://") && entry.includes("/"))) return undefined;
	try {
		const url = new URL(entry.includes("://") ? entry : `http://${entry}`);
		const port =
			url.port === "" ? (entry.includes("://") ? defaultUrlPort(url.protocol) : undefined) : Number(url.port);
		return {
			host: url.hostname.toLowerCase().replace(/\.$/, ""),
			...(port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535 ? { port } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Compile the confirmed scope into host/port/CIDR matchers (target included). */
export function scopeMatchers(scope: ConfirmedScope, runtimeAllowed: readonly string[] = []): ScopeMatcher[] {
	const entries = [...(scope.target !== undefined ? [scope.target] : []), ...scope.allowed, ...runtimeAllowed];
	const matchers: ScopeMatcher[] = [];
	for (const raw of entries) {
		const entry = raw.trim().toLowerCase().replace(/\.$/, "");
		if (entry === "") continue;
		const cidr = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/.exec(entry);
		if (cidr) {
			const base = ipv4ToInt(cidr[1]);
			const bits = Number(cidr[2]);
			if (base !== undefined && bits >= 0 && bits <= 32) {
				const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
				matchers.push({ kind: "cidr", base: base & mask, mask });
			}
			continue;
		}
		const endpoint = scopeEntryEndpoint(entry);
		if (endpoint !== undefined) matchers.push({ kind: "host", ...endpoint });
	}
	return matchers;
}

export function hostAllowed(host: string, matchers: readonly ScopeMatcher[]): boolean {
	const normalized = host.trim().toLowerCase().replace(/\.$/, "");
	const ip = ipv4ToInt(normalized);
	for (const matcher of matchers) {
		if (matcher.kind === "host") {
			if (normalized === matcher.host || normalized.endsWith(`.${matcher.host}`)) return true;
		} else if (ip !== undefined) {
			if ((ip & matcher.mask) === matcher.base) return true;
		}
	}
	return false;
}

function endpointAllowed(endpoint: NetworkEndpoint, matchers: readonly ScopeMatcher[]): boolean {
	const normalized = endpoint.host.trim().toLowerCase().replace(/\.$/, "");
	const ip = ipv4ToInt(normalized);
	for (const matcher of matchers) {
		if (matcher.kind === "host") {
			if (normalized !== matcher.host && !normalized.endsWith(`.${matcher.host}`)) continue;
			if (matcher.port === undefined || matcher.port === endpoint.port) return true;
		} else if (ip !== undefined && (ip & matcher.mask) === matcher.base) {
			return true;
		}
	}
	return false;
}

const NETWORK_TOOLS = new Set([
	"nmap",
	"ffuf",
	"gobuster",
	"dirb",
	"dirsearch",
	"nikto",
	"hydra",
	"sqlmap",
	"curl",
	"wget",
	"nc",
	"ncat",
	"whatweb",
	"wpscan",
	"dig",
	"host",
	"nslookup",
	"ping",
	"smbclient",
	"enum4linux",
	"wfuzz",
	"feroxbuster",
	"masscan",
	"rustscan",
	"telnet",
	"ssh",
	"ftp",
]);

const FILE_EXTENSIONS = new Set([
	"txt",
	"json",
	"md",
	"py",
	"sh",
	"xml",
	"html",
	"htm",
	"gz",
	"zip",
	"tar",
	"tgz",
	"png",
	"jpg",
	"jpeg",
	"pdf",
	"csv",
	"log",
	"out",
	"lst",
	"php",
	"asp",
	"aspx",
	"js",
	"css",
]);

/**
 * Host literals parsed out of a bash command: URL hosts, IPv4 literals
 * always; bare domain-looking tokens only when the command is a known
 * network tool (so local file work never false-positives).
 */
export function extractHosts(command: string): string[] {
	const hosts = new Set<string>();
	for (const match of command.matchAll(/[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s"']+@)?([^/:\s"']+)/gi)) {
		hosts.add(match[1].toLowerCase());
	}
	for (const match of command.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
		if (ipv4ToInt(match[0]) !== undefined) hosts.add(match[0]);
	}
	const firstWord = (command.trim().split(/\s+/, 1)[0] ?? "").replace(/^.*\//, "").toLowerCase();
	if (NETWORK_TOOLS.has(firstWord)) {
		for (const token of command.split(/\s+/)) {
			const cleaned = token.replace(/^["']|["',;]$/g, "").toLowerCase();
			if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(cleaned)) continue;
			if (cleaned.includes("=") || cleaned.includes("/")) continue;
			const ext = cleaned.slice(cleaned.lastIndexOf(".") + 1);
			if (FILE_EXTENSIONS.has(ext)) continue;
			hosts.add(cleaned);
		}
	}
	return [...hosts];
}

function commandEndpoints(command: string): NetworkEndpoint[] {
	const endpoints = new Map<string, NetworkEndpoint>();
	const add = (host: string, port?: number) => {
		const normalized = host.trim().toLowerCase().replace(/\.$/, "");
		if (normalized === "") return;
		const endpoint = { host: normalized, ...(port !== undefined ? { port } : {}) };
		endpoints.set(`${normalized}:${port ?? "*"}`, endpoint);
	};
	for (const match of command.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi)) {
		try {
			const url = new URL(match[0]);
			const port = url.port === "" ? defaultUrlPort(url.protocol) : Number(url.port);
			add(url.hostname, port);
		} catch {
			// malformed URLs are handled by the remaining host extraction
		}
	}
	for (const match of command.matchAll(/\b((?:\d{1,3}\.){3}\d{1,3}|[a-z0-9][a-z0-9.-]*\.[a-z]{2,}):(\d{1,5})\b/gi)) {
		const port = Number(match[2]);
		if (port >= 1 && port <= 65535) add(match[1], port);
	}
	const firstWord = (command.trim().split(/\s+/, 1)[0] ?? "").replace(/^.*\//, "").toLowerCase();
	let toolPort: number | undefined;
	if (firstWord === "ssh" || firstWord === "nmap" || firstWord === "masscan" || firstWord === "rustscan") {
		const match = /(?:^|\s)-p\s*(\d{1,5})(?:\s|$)/i.exec(command);
		if (match !== null) toolPort = Number(match[1]);
		else if (firstWord === "ssh") toolPort = 22;
	} else if (firstWord === "ftp") toolPort = 21;
	else if (firstWord === "telnet") toolPort = 23;
	if (firstWord === "nc" || firstWord === "ncat" || firstWord === "telnet") {
		for (const host of extractHosts(command)) {
			const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const match = new RegExp(`${escaped}\\s+(\\d{1,5})(?:\\s|$)`, "i").exec(command);
			if (match !== null) toolPort = Number(match[1]);
		}
	}
	for (const host of extractHosts(command)) {
		const alreadySpecific = [...endpoints.values()].some((endpoint) => endpoint.host === host);
		if (alreadySpecific) continue;
		const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const adjacent = new RegExp(`${escaped}\\s+(\\d{1,5})(?:\\s|$)`, "i").exec(command);
		const adjacentPort = adjacent === null ? undefined : Number(adjacent[1]);
		add(host, adjacentPort !== undefined && adjacentPort <= 65535 ? adjacentPort : toolPort);
	}
	return [...endpoints.values()];
}

/** Out-of-scope block reason, or undefined when every host is in scope. */
export function scopeViolation(
	command: string,
	scope: ConfirmedScope,
	runtimeAllowed: readonly string[] = [],
): string | undefined {
	if (scope.target === undefined) {
		// No explicit target: the challenge description is the scope document —
		// the agent derives the target from it. §17 only gates DEFINED scopes.
		return undefined;
	}
	const matchers = scopeMatchers(scope, runtimeAllowed);
	const denied = (scope.denied ?? []).flatMap((entry) => scopeMatchers({ ...scope, target: entry, allowed: [] }));
	for (const endpoint of commandEndpoints(command)) {
		if (hostAllowed(endpoint.host, denied)) {
			return `out-of-scope host "${endpoint.host}" — it belongs to another platform challenge (§17)`;
		}
		if (!endpointAllowed(endpoint, matchers)) {
			const rendered = `${endpoint.host}${endpoint.port === undefined ? "" : `:${endpoint.port}`}`;
			return `out-of-scope endpoint "${rendered}" — the confirmed scope only covers ${[
				...(scope.target !== undefined ? [scope.target] : []),
				...scope.allowed,
				...runtimeAllowed,
			].join(", ")} (§17)`;
		}
	}
	return undefined;
}

const DANGEROUS_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
	{ pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/, reason: "recursive force delete from /" },
	{ pattern: /\bmkfs\b/, reason: "filesystem format" },
	{ pattern: /\bdd\b[^|]*\bof=\/dev\//, reason: "raw write to a device" },
	{ pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;:/, reason: "fork bomb" },
	{ pattern: /\b(shutdown|reboot|poweroff|halt)\b/, reason: "host power operation" },
];

/** The §13.6 policy layer, one `tool_call` hook per tree-agent harness. */
export function createPolicyHook(
	scope: ConfirmedScope,
	runtimeAllowed: () => readonly string[] = () => [],
	access?: AgentWorkspaceAccess,
): (event: { toolName: string; input: Record<string, unknown> }) => { block: boolean; reason: string } | undefined {
	return (event) => {
		if (event.toolName === "bash") {
			const command = String(event.input.command ?? "");
			if (CTF_PATH_PATTERN.test(command)) {
				return { block: true, reason: "blackboard files under .ctf/ are off-limits to agents (§14.4)" };
			}
			for (const { pattern, reason } of DANGEROUS_PATTERNS) {
				if (pattern.test(command)) return { block: true, reason: `dangerous command denied: ${reason}` };
			}
			const violation = scopeViolation(command, scope, runtimeAllowed());
			if (violation) return { block: true, reason: violation };
			return undefined;
		}
		if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
			const path = String(event.input.path ?? "");
			if (
				CTF_PATH_PATTERN.test(path) &&
				!(access !== undefined && workspacePathAllowed(path, event.toolName, access))
			) {
				return { block: true, reason: "blackboard files under .ctf/ are off-limits to agents (§14.4)" };
			}
			if (access !== undefined && !workspacePathAllowed(path, event.toolName, access)) {
				return {
					block: true,
					reason: "agent files are private; read source workspace or use your own tree/agent directory",
				};
			}
		}
		return undefined;
	};
}

// ---------------------------------------------------------------------------
// Turn outcomes (§14.14)
// ---------------------------------------------------------------------------

export type TurnOutcome =
	| {
			readonly type: "records";
			readonly details: SubmitTurnResultInput;
			readonly usage?: Usage;
			readonly rejections: readonly string[];
			readonly toolEvidence: readonly CapturedToolEvidence[];
	  }
	| { readonly type: "parseFailure"; readonly reason: string; readonly toolEvidence: readonly CapturedToolEvidence[] }
	| { readonly type: "infraFailure"; readonly reason: string; readonly toolEvidence: readonly CapturedToolEvidence[] };

export interface SubmissionValidation {
	readonly rejections: readonly string[];
	/** A valid flag proof may end the turn even when unrelated records were rejected. */
	readonly accept?: boolean;
}

export interface CapturedToolEvidence {
	readonly tool: string;
	readonly input: string;
	readonly outputPreview: string;
	readonly outputSha256: string;
	readonly isError: boolean;
	readonly fullOutputPath?: string;
	readonly runID?: string;
	readonly exerciseId?: string;
}

const EVIDENCE_CHUNK_BYTES = 128 * 1024;

function redactEvidence(value: string): string {
	return value.replace(/(authorization|token|password|passwd|secret|cookie)(["'\s:=]+)[^\s,"'}]+/gi, "$1$2[REDACTED]");
}

export type ValidateSubmission = (details: unknown) => SubmissionValidation;

export interface AgentHandle {
	readonly agentID: string;
	readonly harness: AgentHarness<any>;
	readonly sessionFile: string;
	/** Details captured by the tool_result hook from the last submit call. */
	captured?: unknown;
	validateSubmission?: ValidateSubmission;
	submitCount: number;
	rejections: readonly string[];
	toolEvidence: CapturedToolEvidence[];
	/** The currently armed turn deadline; cleared before harness shutdown. */
	turnTimer?: ReturnType<typeof setTimeout>;
	timeoutAbortFailure?: string;
}

export interface AgentRunnerDeps {
	readonly worktree: string;
	readonly runDir: string;
	readonly execWorktree?: string;
	readonly scope: ConfirmedScope;
	readonly skills: readonly Skill[];
	readonly preloadedSkills?: readonly Skill[];
	readonly models: Models;
	readonly model: Model<any>;
	/** The solo stage uses the main model; HERO tree agents keep the tree model. */
	readonly primarySolverModel?: Model<any>;
	readonly primarySolver?: boolean;
	readonly budgets: Budgets;
	readonly webSearch?: WebSearchSettings;
	/** Tool-worker layer; docker workers replace the per-command container boundary. */
	readonly workers?: ToolWorkerManager;
	/** System prompt override (tests); defaults to treeAgentSystemPrompt. */
	readonly systemPromptFor?: (agent: TreeAgent) => string;
	/** Role tool gating (§6); defaults to every tool. */
	readonly activeToolNames?: readonly string[];
	/** Live stream tap (web 实况 view): fired when an agent harness is created/discarded. */
	readonly onAgentHarness?: (ref: LiveAgentRef, harness: AgentHarness<any>) => void;
	readonly onAgentHarnessClosed?: (agentID: string) => void;
	readonly onAgentRetry?: (
		ref: LiveAgentRef,
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		reason: string,
	) => void;
	readonly onAgentFailure?: (ref: LiveAgentRef, reason: string) => void;
	readonly signal?: AbortSignal;
}

export class AgentRunner {
	private readonly handles = new Map<string, AgentHandle>();
	private readonly deps: AgentRunnerDeps;
	private readonly runtimeAllowed = new Set<string>();
	private readonly discoveredAssets = new Map<string, string>();

	constructor(deps: AgentRunnerDeps) {
		this.deps = deps;
	}

	/** Promote only evidence-backed pentest routes whose source is already authorized. */
	authorizeDiscoveredScope(records: readonly BlackboardRecord[]): string[] {
		if (this.deps.scope.category !== "pentest") return [];
		for (const record of records) {
			if (record.kind !== "fact") continue;
			const fact = record.payload as unknown as SharedFactPayload;
			if (fact.factType !== "asset" || fact.address === undefined) continue;
			if (scopeEntryEndpoint(fact.address) !== undefined) this.discoveredAssets.set(fact.subject, fact.address);
		}
		const added: string[] = [];
		let changed = true;
		while (changed) {
			changed = false;
			const allowedMatchers = scopeMatchers(this.deps.scope, [...this.runtimeAllowed]);
			const deniedMatchers = (this.deps.scope.denied ?? []).flatMap((entry) =>
				scopeMatchers({ ...this.deps.scope, target: entry, allowed: [] }),
			);
			for (const record of records) {
				if (record.kind !== "fact") continue;
				const fact = record.payload as unknown as SharedFactPayload;
				if (fact.factType !== "route" || !["reachable", "proxies-to"].includes(fact.relation ?? "")) continue;
				const fromValue = fact.from === undefined ? undefined : (this.discoveredAssets.get(fact.from) ?? fact.from);
				const from = fromValue === undefined ? undefined : scopeEntryEndpoint(fromValue);
				if (from === undefined || !endpointAllowed(from, allowedMatchers)) continue;
				const destination =
					fact.to === undefined ? undefined : (this.discoveredAssets.get(fact.to) ?? fact.to).trim();
				if (destination === undefined || destination === "") continue;
				const endpoint = scopeEntryEndpoint(destination);
				if (endpoint !== undefined && hostAllowed(endpoint.host, deniedMatchers)) continue;
				const candidate = /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(destination) ? destination : endpoint?.host;
				if (
					candidate === undefined ||
					scopeMatchers({ ...this.deps.scope, target: candidate, allowed: [] }).length === 0
				)
					continue;
				if (this.runtimeAllowed.has(candidate)) continue;
				this.runtimeAllowed.add(candidate);
				added.push(candidate);
				changed = true;
			}
		}
		return added;
	}

	/** Persistent harness per agent (§14.1); created on first use. */
	async handleFor(agent: TreeAgent): Promise<AgentHandle> {
		const existing = this.handles.get(agent.id);
		if (existing) return existing;
		const handle = await this.createHarness(agent, agent.id);
		this.handles.set(agent.id, handle);
		return handle;
	}

	private async evidenceSnapshot(handle: AgentHandle): Promise<CapturedToolEvidence[]> {
		return Promise.all(
			handle.toolEvidence.map(async (evidence) => {
				if (evidence.fullOutputPath === undefined) return evidence;
				try {
					const info = await stat(evidence.fullOutputPath);
					const file = await open(evidence.fullOutputPath, "r");
					try {
						const first = Buffer.alloc(Math.min(EVIDENCE_CHUNK_BYTES, info.size));
						const firstRead = await file.read(first, 0, first.length, 0);
						let text = first.subarray(0, firstRead.bytesRead).toString("utf8");
						if (info.size > EVIDENCE_CHUNK_BYTES) {
							const tailSize = Math.min(EVIDENCE_CHUNK_BYTES, info.size - EVIDENCE_CHUNK_BYTES);
							const tail = Buffer.alloc(tailSize);
							const tailRead = await file.read(tail, 0, tail.length, Math.max(0, info.size - tailSize));
							text += `\n[... ${info.size - firstRead.bytesRead - tailRead.bytesRead} bytes omitted ...]\n`;
							text += tail.subarray(0, tailRead.bytesRead).toString("utf8");
						}
						return { ...evidence, outputPreview: redactEvidence(text) };
					} finally {
						await file.close();
					}
				} catch {
					return evidence;
				}
			}),
		);
	}

	private async createHarness(agent: TreeAgent, sessionId: string): Promise<AgentHandle> {
		const { deps } = this;
		const workspaceDir = deps.execWorktree ?? deps.worktree;
		const workDir = agentWorkspaceDir(workspaceDir, deps.runDir, agent.id);
		await mkdir(workDir, { recursive: true });
		const host = new NodeExecutionEnv({ cwd: workDir });
		const sourceDir = deps.workers === undefined ? undefined : await sharedSourceDir(deps.runDir, workspaceDir);
		const worker = await deps.workers?.forWorkdir(workDir, deps.runDir, sourceDir);
		const viaWorker = worker?.kind === "docker" ? worker : undefined;
		const env: ExecutionEnv = viaWorker === undefined ? host : new WorkerExecutionEnv(host, viaWorker);
		const sessionsRoot = join(deps.runDir, "trees", agent.tree, "sessions");
		const store = createJsonlSessionStore({ fs: host, sessionsRoot });
		const session = await createSessionRepository({ store }).create({
			id: sessionId,
			cwd: workDir,
			metadata: { agentID: agent.id, tree: agent.tree },
		});
		const toolContext: RunnerToolContext = {
			env,
			agentID: agent.id,
			lineage: agent.lineage,
			runDir: deps.runDir,
			scope: deps.scope,
			skills: deps.skills,
		};
		// Mixed context types across built-in and engine tools: the harness
		// binds `toolContext` per turn; the union collapses to any here.
		const tools: AgentHarnessTool<any, any, any>[] = [
			viaWorker === undefined ? createIsolatedBashTool(deps.scope, workspaceDir, workDir) : createBashTool(),
			createReadTool(),
			createWriteTool(),
			createEditTool(),
			createSubmitTurnResultTool(),
			createLoadSkillTool(),
			createSaveArtifactTool(),
			...createWebSearchTools<RunnerToolContext>(deps.webSearch),
		];
		const streamOptions: AgentHarnessStreamOptions = {
			timeoutMs: deps.budgets.agentTurnTimeoutSec * 1000,
			maxRetries: 0,
		};
		const primarySolver = deps.primarySolver === true && agent.id === "t1/a0";
		const promptContext = {
			agentID: agent.id,
			lineage: agent.lineage,
			scope: deps.scope,
			skills: deps.skills.map((skill) => ({ name: skill.name, description: skill.description })),
			preloadedSkills: deps.preloadedSkills,
			workDir: viaWorker === undefined ? executionWorkDir(deps.scope, workDir) : workDir,
			containerized: viaWorker !== undefined,
		};
		const systemPrompt = deps.systemPromptFor
			? deps.systemPromptFor(agent)
			: primarySolver
				? primarySolverSystemPrompt(promptContext)
				: treeAgentSystemPrompt(promptContext);

		const handle: AgentHandle = {
			agentID: agent.id,
			harness: new AgentHarness({
				session,
				models: deps.models,
				model: primarySolver ? (deps.primarySolverModel ?? deps.model) : deps.model,
				tools,
				toolContext,
				systemPrompt,
				streamOptions,
				...(deps.activeToolNames ? { activeToolNames: [...deps.activeToolNames] } : {}),
			}),
			sessionFile: sessionsRoot,
			submitCount: 0,
			rejections: [],
			toolEvidence: [],
		};

		const policy = createPolicyHook(deps.scope, () => [...this.runtimeAllowed], { workspaceDir, ownDir: workDir });
		handle.harness.on("tool_call", (event) => policy(event));
		handle.harness.on("tool_result", (event) => {
			if (event.toolName !== "submit_turn_result" && event.toolName !== "load_skill") {
				const output = event.content
					.map((item) => (item.type === "text" ? item.text : "[image output]"))
					.join("\n");
				const details = event.details as { fullOutputPath?: unknown } | undefined;
				handle.toolEvidence.push({
					tool: event.toolName,
					input: redactEvidence(JSON.stringify(event.input)).slice(0, 1024),
					outputPreview: redactEvidence(output).slice(0, 64 * 1024),
					outputSha256: createHash("sha256").update(output).digest("hex"),
					isError: event.isError,
					...(typeof details?.fullOutputPath === "string" ? { fullOutputPath: details.fullOutputPath } : {}),
					runID: deps.runDir.split(/[\\/]/).pop() ?? deps.runDir,
					...(deps.scope.platformExerciseId !== undefined ? { exerciseId: deps.scope.platformExerciseId } : {}),
				});
			}
			if (event.toolName !== "submit_turn_result") return undefined;
			handle.captured = event.details;
			handle.submitCount++;
			const validation = handle.validateSubmission?.(event.details) ?? { rejections: [] };
			handle.rejections = validation.rejections;
			if (validation.accept === true || validation.rejections.length === 0 || handle.submitCount >= 3)
				return { terminate: true };
			return {
				content: [
					{
						type: "text" as const,
						text:
							"Submission rejected. Correct the listed entries and call submit_turn_result again. " +
							`Attempts remaining: ${3 - handle.submitCount}.\n- ${validation.rejections.join("\n- ")}`,
					},
				],
				isError: true,
				terminate: false,
			};
		});
		deps.onAgentHarness?.({ id: agent.id, tree: agent.tree, role: primarySolver ? "main" : "tree" }, handle.harness);
		return handle;
	}

	/**
	 * One turn on the agent's harness (§14.12): resolves to a typed outcome;
	 * a turn ending without submit_turn_result is a parse failure; provider/
	 * timeout/abort failures are infrastructure failures (§5.5, §14.15).
	 */
	async runTurn(
		handle: AgentHandle,
		promptText: string,
		timeoutMs?: number,
		validateSubmission?: ValidateSubmission,
	): Promise<TurnOutcome> {
		const budgetTimeout = this.deps.budgets.agentTurnTimeoutSec * 1000;
		const effectiveTimeout = timeoutMs ?? budgetTimeout;
		handle.captured = undefined;
		handle.validateSubmission = validateSubmission;
		handle.submitCount = 0;
		handle.rejections = [];
		handle.toolEvidence = [];
		handle.timeoutAbortFailure = undefined;
		let timedOut = false;
		let idleTimedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			// shutdown may win this race. abort() then rejects with invalid_state;
			// consuming that expected rejection keeps Node from terminating the
			// supervisor with an unhandled promise rejection.
			void handle.harness.abort().catch((cause: unknown) => {
				const error = cause as { code?: unknown; message?: unknown };
				if (error.code === "invalid_state" && error.message === "AgentHarness has been shut down") return;
				handle.timeoutAbortFailure = cause instanceof Error ? cause.message : String(cause);
			});
		}, effectiveTimeout);
		handle.turnTimer = timer;
		try {
			let message = await promptWithModelWatchdog(
				handle.harness,
				promptText,
				() => {
					idleTimedOut = true;
				},
				Math.min(MODEL_IDLE_TIMEOUT_MS, effectiveTimeout),
			);
			if (handle.captured === undefined && message.stopReason === "stop") {
				message = await promptWithModelWatchdog(
					handle.harness,
					"You ended without submit_turn_result. Call submit_turn_result now with what you have; empty collections are allowed.",
					() => {
						idleTimedOut = true;
					},
					Math.min(MODEL_IDLE_TIMEOUT_MS, effectiveTimeout),
				);
			}
			if (handle.captured !== undefined) {
				return {
					type: "records",
					details: handle.captured as SubmitTurnResultInput,
					usage: message.usage,
					rejections: handle.rejections,
					toolEvidence: await this.evidenceSnapshot(handle),
				};
			}
			if (message.stopReason === "error") {
				return {
					type: "infraFailure",
					reason: idleTimedOut
						? `model stream idle for ${Math.min(MODEL_IDLE_TIMEOUT_MS, effectiveTimeout)}ms`
						: (message.errorMessage ?? "provider error"),
					toolEvidence: await this.evidenceSnapshot(handle),
				};
			}
			if (message.stopReason === "aborted") {
				const abortFailure = handle.timeoutAbortFailure;
				return {
					type: "infraFailure",
					reason: idleTimedOut
						? `model stream idle for ${Math.min(MODEL_IDLE_TIMEOUT_MS, effectiveTimeout)}ms`
						: timedOut
							? `turn timeout after ${effectiveTimeout}ms (§14.15)${abortFailure === undefined ? "" : `; abort failed: ${abortFailure}`}`
							: "turn aborted",
					toolEvidence: await this.evidenceSnapshot(handle),
				};
			}
			return {
				type: "parseFailure",
				reason: `turn ended without submit_turn_result (stopReason "${message.stopReason}") — §14.14`,
				toolEvidence: await this.evidenceSnapshot(handle),
			};
		} catch (error) {
			return {
				type: "infraFailure",
				reason: idleTimedOut
					? `model stream idle for ${Math.min(MODEL_IDLE_TIMEOUT_MS, effectiveTimeout)}ms`
					: (error as Error).message,
				toolEvidence: await this.evidenceSnapshot(handle),
			};
		} finally {
			clearTimeout(timer);
			if (handle.turnTimer === timer) handle.turnTimer = undefined;
			handle.timeoutAbortFailure = undefined;
			handle.validateSubmission = undefined;
		}
	}

	/**
	 * Retry transient provider failures on the same session with backoff. Other
	 * failed turns use the bounded compaction/respawn budget. Failure never
	 * counts as an exhaustion report (§5.5).
	 */
	async runAgentTurn(
		agent: TreeAgent,
		promptText: string,
		timeoutMs?: number,
		validateSubmission?: ValidateSubmission,
	): Promise<{ outcome: TurnOutcome; respawns: number }> {
		const handle = await this.handleFor(agent);
		const recoveredEvidence: CapturedToolEvidence[] = [];
		let respawns = 0;
		let transientRetries = 0;
		for (;;) {
			const attemptPrompt =
				transientRetries > 0 && respawns === 0
					? "Continue from the interrupted model request. Preserve completed tools and evidence, and submit partial results early with submit_turn_result."
					: respawns === 0
						? promptText
						: "Continue from the compacted session after the failed attempt. Work only on the most valuable half of the remaining scope, preserve prior evidence, and submit partial results early with submit_turn_result.";
			const current = await this.runTurn(handle, attemptPrompt, timeoutMs, validateSubmission);
			recoveredEvidence.push(...current.toolEvidence);
			const outcome: TurnOutcome = { ...current, toolEvidence: [...recoveredEvidence] };
			if (
				outcome.type === "infraFailure" &&
				retryableModelError(outcome.reason) &&
				transientRetries < TRANSIENT_MODEL_RETRIES &&
				!this.deps.signal?.aborted
			) {
				transientRetries++;
				const delayMs = modelRetryDelayMs(transientRetries);
				this.deps.onAgentRetry?.(
					{
						id: agent.id,
						tree: agent.tree,
						role: this.deps.primarySolver && agent.id === "t1/a0" ? "main" : "tree",
					},
					transientRetries,
					TRANSIENT_MODEL_RETRIES,
					delayMs,
					outcome.reason,
				);
				if (await waitForModelRetry(delayMs, this.deps.signal)) continue;
			}
			if (
				outcome.type === "records" ||
				(outcome.type === "infraFailure" &&
					retryableModelError(outcome.reason) &&
					transientRetries >= TRANSIENT_MODEL_RETRIES) ||
				respawns >= this.deps.budgets.maxAgentRespawns ||
				this.deps.signal?.aborted
			) {
				if (outcome.type !== "records") {
					this.deps.onAgentFailure?.(
						{
							id: agent.id,
							tree: agent.tree,
							role: this.deps.primarySolver && agent.id === "t1/a0" ? "main" : "tree",
						},
						outcome.reason,
					);
					this.discardHandle(agent.id);
				}
				return { outcome, respawns };
			}
			try {
				await handle.harness.compact(
					"Preserve concrete tool output, partial findings, attempted commands, and the exact CTF step. Remove repetition.",
				);
			} catch {
				// Best effort: short or failed sessions may have nothing compactable.
			}
			respawns++;
		}
	}

	private discardHandle(agentID: string): void {
		const handle = this.handles.get(agentID);
		if (!handle) return;
		if (handle.turnTimer !== undefined) {
			clearTimeout(handle.turnTimer);
			handle.turnTimer = undefined;
		}
		this.deps.onAgentHarnessClosed?.(agentID);
		handle.harness.requestShutdown();
		this.handles.delete(agentID);
	}

	/** F15: abort one agent's in-flight turn (operator shutdown); the session stays on disk. */
	shutdown(agentID: string): void {
		this.discardHandle(agentID);
	}

	/** §7/§14.16: abort every in-flight turn; sessions stay on disk. */
	async shutdownAll(): Promise<void> {
		for (const agentID of [...this.handles.keys()]) {
			this.discardHandle(agentID);
		}
		await Promise.resolve();
	}
}

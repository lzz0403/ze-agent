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
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentWorkDir } from "./blackboard.ts";
import { containerBoundaryForScope, createIsolatedBashTool, executionWorkDir } from "./container-boundary.ts";
import type { ConfirmedScope } from "./intake.ts";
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
	type TextContent,
	type ToolResultEvent,
	type ToolResultPatch,
	type TSchema,
	Type,
	type Usage,
} from "./pi.ts";
import { treeAgentSystemPrompt } from "./prompts.ts";
import { WorkerExecutionEnv } from "./tool-worker/env.ts";
import type { ToolWorkerManager } from "./tool-worker/manager.ts";
import { safeArtifactPath } from "./tree/paths.ts";
import type { BlackboardRecord, Budgets, Tree, TreeAgent } from "./tree/types.ts";
import type { LiveAgentRef } from "./web/live.ts";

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

const LoadSkillSchema = Type.Object({ name: Type.String({ description: "Skill name from the system prompt index" }) });

/** §13.7: pull one skill body on demand — unloaded skills cost no context. */
export function createLoadSkillTool(): CtfTool<typeof LoadSkillSchema, { name: string; found: boolean }> {
	return {
		name: "load_skill",
		label: "Load skill",
		description:
			"Load the full body of one skill from your library by name (see the skill index in your system prompt).",
		parameters: LoadSkillSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const skill = context.skills.find((entry) => entry.name === params.name);
			if (!skill) {
				const available = context.skills.map((entry) => entry.name).join(", ") || "(none)";
				throw new Error(`no skill named "${params.name}" — available: ${available}`);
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

const QueryBlackboardSchema = Type.Object({
	id: Type.Optional(Type.String({ description: 'Exact record ID (e.g. "t1/r12") — returns that one record in full' })),
	kind: Type.Optional(
		Type.String({ description: "Filter by kind: observation|claim|idea|exhaustion|flag|tool-evidence|fact|note" }),
	),
	target: Type.Optional(Type.String({ description: "Filter to records carrying this target host" })),
	limit: Type.Optional(Type.Number({ description: "Max records, newest first (default 8, hard cap 16)" })),
});

/**
 * F26: read-only, tree-isolated blackboard pull. The §4.3 projection carries
 * compressed summaries; this tool fetches the full record(s) behind an ID —
 * the escape hatch that lets the projection stay small. It reads ONLY the
 * agent's own tree blackboard (lineage[0]); other trees stay unreachable
 * (§2.7). The file read is mediated here because the tool policy blocks
 * agents from reading blackboard files directly.
 */
export function createQueryBlackboardTool(): CtfTool<typeof QueryBlackboardSchema, { count: number }> {
	return {
		name: "query_blackboard",
		label: "Query blackboard",
		description:
			"Read-only pull from YOUR OWN tree's blackboard: one record by exact id, or a filtered list " +
			"(kind/target, newest first). The projection is compressed on purpose — use this to fetch full " +
			"record payloads (ancestor idea prompts, long observations) when you truly need them.",
		parameters: QueryBlackboardSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const root = context.lineage[0];
			if (root === undefined) throw new Error("query_blackboard: the agent has no lineage root");
			const path = safeArtifactPath(join(context.runDir, "trees", root), "blackboard.json");
			let tree: Tree;
			try {
				tree = JSON.parse(await readFile(path, "utf8")) as Tree;
			} catch {
				throw new Error(`query_blackboard: no blackboard found for tree ${root}`);
			}
			const limit = Math.max(1, Math.min(16, Math.floor(params.limit ?? 8)));
			const payloadTarget = (record: BlackboardRecord): string => {
				const value = record.payload.target;
				return typeof value === "string" ? value : "";
			};
			let records: BlackboardRecord[];
			if (params.id !== undefined && params.id.trim() !== "") {
				const record = tree.records[params.id.trim()];
				if (record === undefined) throw new Error(`query_blackboard: no record "${params.id}" on tree ${root}`);
				records = [record];
			} else {
				records = Object.values(tree.records)
					.filter(
						(record) =>
							(params.kind === undefined || record.kind === params.kind) &&
							(params.target === undefined || payloadTarget(record).includes(params.target)),
					)
					.sort((a, b) => b.ts - a.ts)
					.slice(0, limit);
			}
			const PER_RECORD_CAP = 2000;
			const lines = records.map((record) => {
				let payload = JSON.stringify(record.payload);
				if (payload.length > PER_RECORD_CAP) payload = `${payload.slice(0, PER_RECORD_CAP)}…(truncated)`;
				return `### ${record.id} ${record.kind} by ${record.author} at ${new Date(record.ts).toISOString()}\nrefs: ${record.refs.join(", ") || "(none)"}\n${payload}`;
			});
			return {
				content: [
					{
						type: "text" as const,
						text:
							lines.length === 0
								? `no records match (tree ${root})`
								: `${lines.length} record(s) from tree ${root}:\n\n${lines.join("\n\n")}`,
					},
				],
				details: { count: lines.length },
			};
		},
	};
}

// ---------------------------------------------------------------------------
// Policy hooks (§13.6, §14.4, §17)
// ---------------------------------------------------------------------------

const CTF_PATH_PATTERN = /(^|[\s/\\"'`])\.ctf([/\\]|$)/;
type ScopeMatcher = { kind: "host"; host: string } | { kind: "cidr"; base: number; mask: number };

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

/** Compile the confirmed scope into host/CIDR matchers (target included). */
export function scopeMatchers(scope: ConfirmedScope): ScopeMatcher[] {
	const entries = [...(scope.target !== undefined ? [scope.target] : []), ...scope.allowed];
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
		let host = entry;
		try {
			host = new URL(entry.includes("://") ? entry : `http://${entry}`).hostname.toLowerCase();
		} catch {
			// not URL-shaped — keep the raw entry as a host literal
		}
		if (host) matchers.push({ kind: "host", host });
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

/** Out-of-scope block reason, or undefined when every host is in scope. */
export function scopeViolation(command: string, scope: ConfirmedScope): string | undefined {
	if (scope.target === undefined) {
		// No explicit target: the challenge description is the scope document —
		// the agent derives the target from it. §17 only gates DEFINED scopes.
		return undefined;
	}
	const matchers = scopeMatchers(scope);
	for (const host of extractHosts(command)) {
		if (!hostAllowed(host, matchers)) {
			return `out-of-scope host "${host}" — the confirmed scope only covers ${[
				...(scope.target !== undefined ? [scope.target] : []),
				...scope.allowed,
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
			const violation = scopeViolation(command, scope);
			if (violation) return { block: true, reason: violation };
			return undefined;
		}
		if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
			const path = String(event.input.path ?? "");
			if (CTF_PATH_PATTERN.test(path)) {
				return { block: true, reason: "blackboard files under .ctf/ are off-limits to agents (§14.4)" };
			}
		}
		return undefined;
	};
}

// ---------------------------------------------------------------------------
// Tool-result spill (context economy)
// ---------------------------------------------------------------------------

/**
 * Large tool outputs are the biggest per-turn context grower (a single
 * nmap/curl dump can be 10K+ chars and then stays in the session verbatim).
 * This hook spills any over-threshold text result to `<worktree>/out/` and
 * patches the in-context content down to a head+tail excerpt pointing at the
 * spill file, so the agent greps the full log on demand instead of carrying
 * it in every subsequent prompt. Register it AFTER the evidence/submit
 * listener: every `tool_result` listener sees the pre-patch event (evidence
 * sha256/preview stay over the full output) and emitHook's
 * last-non-undefined-wins lets this patch apply while the submit listener's
 * own patches (terminate/rejection) survive for submit_turn_result.
 * `details`/`isError` are left unset so the loop keeps the originals — the
 * bash tool's built-in 50KB truncation fullOutputPath survives too.
 */
const TOOL_RESULT_SPILL_THRESHOLD = 1500;
const TOOL_RESULT_SPILL_HEAD = 500;
const TOOL_RESULT_SPILL_TAIL = 200;
// Errors keep a longer tail — the actionable part (stack, error line) sits at the end.
const TOOL_RESULT_SPILL_ERROR_HEAD = 200;
const TOOL_RESULT_SPILL_ERROR_TAIL = 800;
/** submit_turn_result is engine protocol; load_skill is a doc the agent explicitly asked for. */
const TOOL_RESULT_SPILL_EXEMPT = new Set(["submit_turn_result", "load_skill"]);

export function createToolResultSpillHook(
	env: ExecutionEnv,
	worktree: string,
	agentID: string,
	/** Worker / per-command container: the worktree is the agent's /workspace. */
	containerized: boolean,
): (event: ToolResultEvent) => Promise<ToolResultPatch | undefined> {
	const flatID = agentID.replaceAll("/", "-");
	let seq = 0;
	return async (event) => {
		if (TOOL_RESULT_SPILL_EXEMPT.has(event.toolName)) return undefined;
		if (!event.content.every((item) => item.type === "text")) return undefined;
		const output = event.content.map((item) => (item as TextContent).text).join("\n");
		if (output.length <= TOOL_RESULT_SPILL_THRESHOLD) return undefined;
		const name = `${flatID}-${String(++seq).padStart(4, "0")}-${event.toolName}.log`;
		// env.writeFile lands on the host worktree even under a docker worker
		// (WorkerExecutionEnv delegates the FileSystem half to the host), and
		// out/ is outside .ctf/ so the §14.4 policy lets the agent read it back.
		const written = await env.writeFile(join(worktree, "out", name), output);
		if (!written.ok) return undefined; // keep the full output rather than lose it
		const agentPath = containerized ? `/workspace/out/${name}` : join(worktree, "out", name).replaceAll("\\", "/");
		const headLen = event.isError ? TOOL_RESULT_SPILL_ERROR_HEAD : TOOL_RESULT_SPILL_HEAD;
		const tailLen = event.isError ? TOOL_RESULT_SPILL_ERROR_TAIL : TOOL_RESULT_SPILL_TAIL;
		const omitted = output.length - headLen - tailLen;
		const lines = output.split("\n").length;
		return {
			content: [
				{
					type: "text" as const,
					text: `${output.slice(0, headLen)}\n\n[${omitted} chars omitted — full output (${output.length} chars, ${lines} lines) spilled to ${agentPath}; grep/sed/tail that file for details]\n\n${output.slice(-tailLen)}`,
				},
			],
		};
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
	| { readonly type: "parseFailure"; readonly reason: string }
	| { readonly type: "infraFailure"; readonly reason: string };

export interface SubmissionValidation {
	readonly rejections: readonly string[];
}

export interface CapturedToolEvidence {
	readonly tool: string;
	readonly input: string;
	readonly outputPreview: string;
	readonly outputSha256: string;
	readonly isError: boolean;
	readonly fullOutputPath?: string;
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
}

export interface AgentRunnerDeps {
	readonly worktree: string;
	readonly runDir: string;
	readonly scope: ConfirmedScope;
	readonly skills: readonly Skill[];
	readonly models: Models;
	readonly model: Model<any>;
	readonly budgets: Budgets;
	/** Tool-worker layer; docker workers replace the per-command container boundary. */
	readonly workers?: ToolWorkerManager;
	/** System prompt override (tests); defaults to treeAgentSystemPrompt. */
	readonly systemPromptFor?: (agent: TreeAgent) => string;
	/** Role tool gating (§6); defaults to every tool. */
	readonly activeToolNames?: readonly string[];
	/** Live stream tap (web 实况 view): fired when an agent harness is created/discarded. */
	readonly onAgentHarness?: (ref: LiveAgentRef, harness: AgentHarness<any>) => void;
	readonly onAgentHarnessClosed?: (agentID: string) => void;
}

export class AgentRunner {
	private readonly handles = new Map<string, AgentHandle>();
	private readonly deps: AgentRunnerDeps;

	constructor(deps: AgentRunnerDeps) {
		this.deps = deps;
	}

	/** Persistent harness per agent (§14.1); created on first use. */
	async handleFor(agent: TreeAgent): Promise<AgentHandle> {
		const existing = this.handles.get(agent.id);
		if (existing) return existing;
		const handle = await this.createHarness(agent, agent.id);
		this.handles.set(agent.id, handle);
		return handle;
	}

	private async createHarness(agent: TreeAgent, sessionId: string): Promise<AgentHandle> {
		const { deps } = this;
		const host = new NodeExecutionEnv({ cwd: deps.worktree });
		// Tool-worker layer: when a docker worker is enabled, bash executes inside
		// the long-lived tool container (workspace mounted at /workspace) and the
		// per-command container boundary is skipped — the worker IS the boundary.
		const worker = await deps.workers?.forWorkdir(deps.worktree);
		const viaWorker = worker?.kind === "docker" ? worker : undefined;
		const env: ExecutionEnv = viaWorker === undefined ? host : new WorkerExecutionEnv(host, viaWorker);
		const sessionsRoot = join(deps.runDir, "trees", agent.tree, "sessions");
		// F17: the agent's scratch directory — created idempotently here and
		// re-ensured by the engine every turn.
		const workDir = agentWorkDir(deps.runDir, agent.id);
		await mkdir(workDir, { recursive: true });
		const store = createJsonlSessionStore({ fs: host, sessionsRoot });
		const session = await createSessionRepository({ store }).create({
			id: sessionId,
			cwd: deps.worktree,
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
			viaWorker === undefined ? createIsolatedBashTool(deps.scope, deps.worktree, workDir) : createBashTool(),
			createReadTool(),
			createWriteTool(),
			createEditTool(),
			createSubmitTurnResultTool(),
			createLoadSkillTool(),
			createSaveArtifactTool(),
			createQueryBlackboardTool(),
		];
		const streamOptions: AgentHarnessStreamOptions = {
			timeoutMs: deps.budgets.agentTurnTimeoutSec * 1000,
			maxRetries: 1,
		};
		const systemPrompt = deps.systemPromptFor
			? deps.systemPromptFor(agent)
			: treeAgentSystemPrompt({
					agentID: agent.id,
					lineage: agent.lineage,
					scope: deps.scope,
					skills: deps.skills.map((skill) => ({ name: skill.name, description: skill.description })),
					workDir: viaWorker === undefined ? executionWorkDir(deps.scope, workDir) : "/workspace",
				});

		const handle: AgentHandle = {
			agentID: agent.id,
			harness: new AgentHarness({
				session,
				models: deps.models,
				model: deps.model,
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

		const policy = createPolicyHook(deps.scope);
		handle.harness.on("tool_call", (event) => policy(event));
		handle.harness.on("tool_result", (event) => {
			if (event.toolName !== "submit_turn_result" && event.toolName !== "load_skill") {
				const redact = (value: string) =>
					value
						.replace(
							/(authorization|token|password|passwd|secret|cookie)(["'\s:=]+)[^\s,"'}]+/gi,
							"$1$2[REDACTED]",
						)
						.slice(0, 2048);
				const output = event.content
					.map((item) => (item.type === "text" ? item.text : "[image output]"))
					.join("\n");
				const details = event.details as { fullOutputPath?: unknown } | undefined;
				handle.toolEvidence.push({
					tool: event.toolName,
					input: redact(JSON.stringify(event.input)).slice(0, 1024),
					outputPreview: redact(output),
					outputSha256: createHash("sha256").update(output).digest("hex"),
					isError: event.isError,
					...(typeof details?.fullOutputPath === "string" ? { fullOutputPath: details.fullOutputPath } : {}),
				});
			}
			if (event.toolName !== "submit_turn_result") return undefined;
			handle.captured = event.details;
			handle.submitCount++;
			const validation = handle.validateSubmission?.(event.details) ?? { rejections: [] };
			handle.rejections = validation.rejections;
			if (validation.rejections.length === 0 || handle.submitCount >= 3) return { terminate: true };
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
		// Registered after the evidence/submit listener on purpose — see the
		// factory docblock for the ordering rationale.
		const containerized = viaWorker !== undefined || containerBoundaryForScope(deps.scope).mode === "required";
		handle.harness.on("tool_result", createToolResultSpillHook(env, deps.worktree, agent.id, containerized));
		deps.onAgentHarness?.({ id: agent.id, tree: agent.tree, role: "tree" }, handle.harness);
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
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			void handle.harness.abort();
		}, effectiveTimeout);
		try {
			let message = await handle.harness.prompt(promptText);
			if (handle.captured === undefined && message.stopReason === "stop") {
				message = await handle.harness.prompt(
					"You ended without submit_turn_result. Call submit_turn_result now with what you have; empty collections are allowed.",
				);
			}
			if (handle.captured !== undefined) {
				return {
					type: "records",
					details: handle.captured as SubmitTurnResultInput,
					usage: message.usage,
					rejections: handle.rejections,
					toolEvidence: [...handle.toolEvidence],
				};
			}
			if (message.stopReason === "error") {
				return { type: "infraFailure", reason: message.errorMessage ?? "provider error" };
			}
			if (message.stopReason === "aborted") {
				return {
					type: "infraFailure",
					reason: timedOut ? `turn timeout after ${effectiveTimeout}ms (§14.15)` : "turn aborted",
				};
			}
			return {
				type: "parseFailure",
				reason: `turn ended without submit_turn_result (stopReason "${message.stopReason}") — §14.14`,
			};
		} catch (error) {
			return { type: "infraFailure", reason: (error as Error).message };
		} finally {
			clearTimeout(timer);
			handle.validateSubmission = undefined;
		}
	}

	/**
	 * The §14.14 respawn loop: on parse/infra failure the turn is retried in a
	 * FRESH harness for the same idea (the failed session is discarded, its
	 * file kept for forensics), up to budgets.maxAgentRespawns. The idea's
	 * status is never touched — failure is not exhaustion (§5.5).
	 */
	async runAgentTurn(
		agent: TreeAgent,
		promptText: string,
		timeoutMs?: number,
		validateSubmission?: ValidateSubmission,
	): Promise<{ outcome: TurnOutcome; respawns: number }> {
		const handle = await this.handleFor(agent);
		for (let respawns = 0; ; respawns++) {
			const attemptPrompt =
				respawns === 0
					? promptText
					: "Continue from the compacted session after the failed attempt. Work only on the most valuable half of the remaining scope, preserve prior evidence, and submit partial results early with submit_turn_result.";
			const outcome = await this.runTurn(handle, attemptPrompt, timeoutMs, validateSubmission);
			if (outcome.type === "records" || respawns >= this.deps.budgets.maxAgentRespawns) {
				if (outcome.type !== "records") this.discardHandle(agent.id);
				return { outcome, respawns };
			}
			try {
				await handle.harness.compact(
					"Preserve concrete tool output, partial findings, attempted commands, and the exact CTF step. Remove repetition.",
				);
			} catch {
				// Best effort: short or failed sessions may have nothing compactable.
			}
		}
	}

	private discardHandle(agentID: string): void {
		const handle = this.handles.get(agentID);
		if (!handle) return;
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

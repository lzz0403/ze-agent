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
import {
	type CredentialUseExecutor,
	createAccessRuntimeTools,
	type SecretHandleResolver,
} from "./access-runtime/access-tools.ts";
import type { RunAccessRuntime } from "./access-runtime/runtime.ts";
import { agentWorkDir } from "./blackboard.ts";
import { containerBoundaryForScope, createIsolatedBashTool, executionWorkDir } from "./container-boundary.ts";
import type { ConfirmedScope } from "./intake.ts";
import {
	classifyDangerous,
	extractCommandTarget,
	type OperatorRequestService,
	RequestOperatorSchema,
} from "./operator-requests.ts";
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
import { routeSkillNames } from "./triage.ts";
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
	/** F29: the operator channel (request_operator tool); absent in tests. */
	readonly operator?: OperatorRequestService;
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
	const commandWords = command.trim().split(/\s+/);
	const firstWord = (commandWords[0] ?? "").replace(/^.*[/\\]/, "").toLowerCase();
	const wrapped = new Set(["sudo", "env", "command", "nohup", "timeout"]);
	const networkTool = NETWORK_TOOLS.has(firstWord)
		? firstWord
		: wrapped.has(firstWord)
			? commandWords
					.map((word) => word.replace(/^.*[/\\]/, "").toLowerCase())
					.find((word) => NETWORK_TOOLS.has(word))
			: undefined;
	if (networkTool !== undefined) {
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

/** Validate an explicit access-runtime target without relying on command token extraction. */
export function targetViolation(target: string, scope: ConfirmedScope): string | undefined {
	if (scope.target === undefined) return undefined;
	const raw = target.trim().toLowerCase().replace(/\.$/, "");
	const authorized = [...(scope.target !== undefined ? [scope.target] : []), ...scope.allowed]
		.map((entry) => entry.trim().toLowerCase().replace(/\.$/, ""))
		.filter((entry) => entry !== "");
	if (authorized.includes(raw)) return undefined;
	// A route expressed as a CIDR must have been authorized as that exact CIDR;
	// checking only its base IP would silently broaden a single-host grant.
	if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(raw)) {
		return `out-of-scope target "${target}" — the confirmed scope only covers ${authorized.join(", ")} (§17)`;
	}
	let host = raw;
	try {
		host = new URL(raw.includes("://") ? raw : `http://${raw}`).hostname.toLowerCase();
	} catch {
		// Preserve the raw identifier: exact authorization was already checked.
	}
	if (hostAllowed(host, scopeMatchers(scope))) return undefined;
	return `out-of-scope target "${target}" — the confirmed scope only covers ${authorized.join(", ")} (§17)`;
}

function commandUsesNetworkTool(command: string): boolean {
	return command.split(/&&|\|\||[;|]/).some((segment) =>
		segment
			.trim()
			.split(/\s+/)
			.some((token) => NETWORK_TOOLS.has(token.replace(/^.*[/\\]/, "").toLowerCase())),
	);
}

function targetCoversHost(target: string, host: string): boolean {
	const normalizedTarget = target.trim().toLowerCase().replace(/\.$/, "");
	const normalizedHost = host.trim().toLowerCase().replace(/\.$/, "");
	if (normalizedHost === normalizedTarget) return true;
	const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(normalizedTarget);
	if (cidr !== null) {
		const base = ipv4ToInt(cidr[1]);
		const candidate = ipv4ToInt(host);
		const bits = Number(cidr[2]);
		if (base === undefined || candidate === undefined || bits < 0 || bits > 32) return false;
		const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
		return (candidate & mask) === (base & mask);
	}
	let targetHost = normalizedTarget;
	try {
		targetHost = new URL(normalizedTarget.includes("://") ? normalizedTarget : `tcp://${normalizedTarget}`).hostname
			.toLowerCase()
			.replace(/^\[|\]$/g, "");
	} catch {
		// Preserve the explicit opaque hostname for exact token matching below.
	}
	return (
		host
			.toLowerCase()
			.replace(/^\[|\]$/g, "")
			.replace(/\.$/, "") === targetHost
	);
}

const POSITIONAL_NETWORK_TOOLS = new Set([
	"nmap",
	"masscan",
	"rustscan",
	"ping",
	"host",
	"nslookup",
	"dig",
	"ssh",
	"ftp",
	"telnet",
	"nc",
	"ncat",
]);

const NETWORK_OPTIONS_WITH_VALUE = new Set([
	"-p",
	"-o",
	"-on",
	"-ox",
	"-og",
	"-oa",
	"-il",
	"--exclude",
	"--excludefile",
	"--script",
	"--script-args",
	"--top-ports",
	"--host-timeout",
	"--max-rate",
	"--min-rate",
	"-i",
	"-l",
	"-f",
	"-w",
	"-s",
]);

/**
 * Extract positional destinations for network CLIs whose grammar makes them
 * distinguishable from output files and remote commands. This deliberately
 * fails closed on extra nmap-style destinations, including dotless lab host
 * aliases that URL/domain regexes cannot see.
 */
function positionalNetworkHosts(command: string): string[] {
	const hosts = new Set<string>();
	for (const segment of command.split(/&&|\|\||[;|]/)) {
		const words = segment
			.trim()
			.split(/\s+/)
			.map((word) => word.replace(/^["']|["',;]$/g, ""));
		const toolIndex = words.findIndex((word) =>
			POSITIONAL_NETWORK_TOOLS.has(word.replace(/^.*[/\\]/, "").toLowerCase()),
		);
		if (toolIndex < 0) continue;
		const tool = words[toolIndex]!.replace(/^.*[/\\]/, "").toLowerCase();
		const multiTarget = tool === "nmap" || tool === "masscan" || tool === "rustscan";
		for (let index = toolIndex + 1; index < words.length; index++) {
			let token = words[index] ?? "";
			const option = token.toLowerCase();
			if (option.startsWith("-")) {
				if (NETWORK_OPTIONS_WITH_VALUE.has(option) && !option.includes("=")) index++;
				continue;
			}
			token = token.replace(/^.*@/, "").replace(/^\[|\]$/g, "");
			if (/^[a-z][a-z0-9_-]*$/i.test(token) || /^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(token)) {
				hosts.add(token.toLowerCase());
				if (!multiTarget) break;
				continue;
			}
			if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(token)) {
				const ext = token.slice(token.lastIndexOf(".") + 1).toLowerCase();
				if (!FILE_EXTENSIONS.has(ext)) {
					hosts.add(token.toLowerCase());
					if (!multiTarget) break;
				}
			}
		}
	}
	return [...hosts];
}

/** Bind every network-bearing managed-session command to its declared destination. */
export function commandTargetViolation(command: string, target: string): string | undefined {
	const activeCommand = command.replace(/\s+#.*$/gm, " ");
	if (/\b(?:ba|z|fi|c|k)?sh\s+-c\b|\beval\b/i.test(activeCommand)) {
		return "managed-session network commands may not use nested shell evaluation; provide the destination directly";
	}
	if (!commandUsesNetworkTool(activeCommand)) return undefined;
	const discovered = [...new Set([...extractHosts(activeCommand), ...positionalNetworkHosts(activeCommand)])];
	if (discovered.some((host) => !targetCoversHost(target, host))) {
		return `managed-session command references a host outside its declared target "${target}"`;
	}
	if (discovered.some((host) => targetCoversHost(target, host))) return undefined;
	const normalizedTarget = target.trim().toLowerCase();
	const targetTokens = new Set<string>([normalizedTarget]);
	try {
		targetTokens.add(
			new URL(
				normalizedTarget.includes("://") ? normalizedTarget : `tcp://${normalizedTarget}`,
			).hostname.toLowerCase(),
		);
	} catch {
		// Raw target remains the only accepted token.
	}
	const words = activeCommand
		.toLowerCase()
		.split(/\s+/)
		.map((token) => token.replace(/^['"]|['",;]$/g, "").replace(/^.*@/, ""));
	if ([...targetTokens].some((candidate) => words.includes(candidate))) return undefined;
	return `managed-session network command does not match its declared target "${target}"`;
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
		if (event.toolName === "bash" || event.toolName === "run_via_session") {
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

/**
 * F29: the operator-authorization gate layered OVER the synchronous policy
 * hook. Hard blocks (`.ctf/` access, fork bombs, scope violations) still deny
 * instantly; a command that merely needs authorization (brute-force classes)
 * hangs on the operator's answer — approve executes it, deny blocks with the
 * operator's note as the reason. No service attached → auto-deny (tests).
 */
export function createAuthGateHook(
	policy: ReturnType<typeof createPolicyHook>,
	operator: OperatorRequestService | undefined,
	agentID: string,
): (event: {
	toolName: string;
	input: Record<string, unknown>;
}) => Promise<{ block: boolean; reason: string } | undefined> {
	return async (event) => {
		const blocked = policy(event);
		if (blocked !== undefined) return blocked;
		if (event.toolName !== "bash" && event.toolName !== "run_via_session") return undefined;
		const command = String(event.input.command ?? "");
		const classified = classifyDangerous(command);
		if (classified === undefined) return undefined;
		if (operator === undefined) {
			return {
				block: true,
				reason: `${classified.label} requires operator authorization and no operator channel is attached`,
			};
		}
		const answer = await operator.requestAuth(agentID, command);
		if (answer.approved) return undefined;
		return {
			block: true,
			reason:
				`operator denied ${classified.label} against ${extractCommandTarget(command)}` +
				(answer.note !== undefined ? `: ${answer.note}` : " — pick another lane or file exhaustion"),
		};
	};
}

const SECRET_OPERATOR_REQUEST =
	/(?:\b(?:credentials?|creds?|password|passwd|pass[- ]?phrase|passcode|pin|otp|api[- ]?key|private[- ]?key|ssh[- ]?key|access[- ]?(?:token|code)|refresh[- ]?token|bearer(?:[- ]?token)?|jwt|secret|session[- ]?cookie|auth(?:entication|orization)?[- ]?(?:token|cookie|details?|info|data|material)|login[- ]?(?:details?|info|data)|username\s+(?:and|with)\s+(?:a\s+)?password)\b|[凭憑]\s*[证證]|密\s*[码碼]|口\s*令|通行\s*[码碼]|验\s*证\s*[码碼]|私\s*[钥鑰]|[密秘]\s*[钥鑰]|令\s*牌|權\s*杖|(?:登录|登入|認證|认证|鉴权|鑑權|账号|賬號|账户|賬戶)\s*(?:信息|資訊|详情|詳情|资料|資料|密码|密碼|口令)|用户名.{0,12}(?:密码|密碼|口令))/iu;

/** F29: the tree agent's non-secret "ask the operator" channel. */
export function createRequestOperatorTool(): CtfTool<typeof RequestOperatorSchema, { answered: boolean }> {
	return {
		name: "request_operator",
		label: "Ask the operator",
		description:
			"Ask the human operator for non-secret guidance such as a wordlist path, missing tool, or judgement call. " +
			"Never request credentials, tokens, cookies, or private keys here: those must enter through a host-issued " +
			"secretHandle and register_credential so plaintext cannot enter the durable model session.",
		parameters: RequestOperatorSchema,
		execute: async (_toolCallId, params, signal, _onUpdate, context) => {
			if (context.operator === undefined) throw new Error("request_operator: no operator channel is attached");
			const question =
				params.context !== undefined && params.context.trim() !== ""
					? `${params.question}\n(context: ${params.context})`
					: params.question;
			if (SECRET_OPERATOR_REQUEST.test(question)) {
				throw new Error(
					"request_operator: secret material is forbidden in durable chat; use a host-issued secretHandle with register_credential",
				);
			}
			const answer = await context.operator.askQuestion(context.agentID, question, signal);
			return {
				content: [{ type: "text" as const, text: `<operator-answer>\n${answer}\n</operator-answer>` }],
				details: { answered: true },
			};
		},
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
/** Protocol/coordination results must not be persisted as generic output logs. */
const TOOL_RESULT_SPILL_EXEMPT = new Set(["submit_turn_result", "load_skill", "request_operator"]);

/** Keep credentials out of durable, forest-wide tool evidence. */
function redactToolEvidence(value: string): string {
	return (
		value
			// URL userinfo (`scheme://user:pass@host`).
			.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[REDACTED]:[REDACTED]@")
			// curl-style basic-auth arguments (`-u user:pass`, `--user=user:pass`).
			.replace(/((?:^|\s)(?:-u|--user)(?:=|\s+))(?:\\?["'])?[^\s"':\\]+:[^\s"'\\]+/gi, "$1[REDACTED]")
			// HTTP authorization and cookie headers, up to the quote/newline that terminates the header value.
			.replace(/((?:proxy-)?authorization\s*:\s*)[^\r\n"'\\]+/gi, "$1[REDACTED]")
			.replace(/((?:set-)?cookie\s*:\s*)[^\r\n"'\\]+/gi, "$1[REDACTED]")
			// Sensitive URL query parameters while preserving the key for diagnostic value.
			.replace(
				/([?&](?:access[_-]?token|refresh[_-]?token|api[_-]?key|password|passwd|passphrase|secret|session|auth|jwt)=)[^&#\s"'\\]+/gi,
				"$1[REDACTED]",
			)
			// Structured/log-style secret fields (`token: x`, `"password"="x"`).
			.replace(
				/(authorization|token|password|passwd|passphrase|secret|cookie|private[_-]?key|api[_-]?key)(["'\s:=]+)[^\s,"'}\\]+/gi,
				"$1$2[REDACTED]",
			)
	);
}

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

const TOOL_QUANTUM_EXEMPT = new Set(["submit_turn_result", "load_skill", "request_operator"]);

/** Per-turn execution quantum. A checkpoint lets the engine merge evidence and re-plan before more work. */
export interface TurnToolQuantum {
	readonly used: () => number;
	readonly reset: () => void;
	readonly guard: (event: { readonly toolName: string }) => { block: true; reason: string } | undefined;
}

export function createTurnToolQuantum(maxToolCalls: number): TurnToolQuantum {
	const limit = Math.max(1, Math.floor(maxToolCalls));
	let used = 0;
	return {
		used: () => used,
		reset: () => {
			used = 0;
		},
		guard: (event) => {
			if (TOOL_QUANTUM_EXEMPT.has(event.toolName)) return undefined;
			if (used >= limit) {
				return {
					block: true,
					reason:
						`turn execution quantum exhausted after ${limit} tool calls; ` +
						"submit_turn_result with partial evidence so the scheduler can re-plan and continue",
				};
			}
			used += 1;
			return undefined;
		},
	};
}

export function selectAutoRoutedSkills(
	scope: ConfirmedScope,
	promptText: string,
	skills: readonly Skill[],
	alreadyLoaded: ReadonlySet<string>,
	maxSkills = 2,
): readonly Skill[] {
	const routed = routeSkillNames(scope, [promptText], { maxSkills: 8 });
	return routed
		.map((name) => skills.find((skill) => skill.name === name))
		.filter((skill): skill is Skill => skill !== undefined && !alreadyLoaded.has(skill.name))
		.slice(0, Math.max(0, Math.floor(maxSkills)));
}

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
	quantum: TurnToolQuantum;
	readonly autoLoadedSkills: Set<string>;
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
	/**
	 * F29 operator channel: dangerous bash commands hang for operator
	 * authorization and agents gain the request_operator tool. Absent → the
	 * gate auto-denies and the tool is not offered (tests).
	 */
	readonly operator?: OperatorRequestService;
	/** Per-run encrypted credential/session runtime. Omit to hide its tools. */
	readonly accessRuntime?: RunAccessRuntime;
	readonly resolveSecretHandle?: SecretHandleResolver;
	readonly credentialUse?: CredentialUseExecutor;
}

export type TargetToolGuard = (
	agentID: string,
	event: { readonly toolName: string; readonly input: Record<string, unknown> },
) => Promise<{ block: true; reason: string } | undefined>;

export type TargetToolTurnStart = (agentID: string) => void;

export class AgentRunner {
	private readonly handles = new Map<string, AgentHandle>();
	private readonly pendingHarnessShutdowns = new Set<Promise<void>>();
	private readonly pendingAccessReleases = new Set<Promise<unknown>>();
	private readonly deps: AgentRunnerDeps;
	private budgets: Budgets;
	private targetToolGuard?: TargetToolGuard;
	private targetToolTurnStart?: TargetToolTurnStart;

	constructor(deps: AgentRunnerDeps) {
		this.deps = deps;
		this.budgets = deps.budgets;
	}

	async updateBudgets(budgets: Budgets): Promise<void> {
		this.budgets = budgets;
		await Promise.all(
			[...this.handles.values()].map((handle) =>
				handle.harness.setStreamOptions({
					...handle.harness.getStreamOptions(),
					timeoutMs: budgets.agentTurnTimeoutSec * 1000,
				}),
			),
		);
	}

	setTargetToolGuard(guard: TargetToolGuard | undefined, onTurnStart?: TargetToolTurnStart): void {
		this.targetToolGuard = guard;
		this.targetToolTurnStart = onTurnStart;
	}

	/** Persistent harness per agent (§14.1); created on first use. */
	async handleFor(agent: TreeAgent): Promise<AgentHandle> {
		await this.deps.accessRuntime?.sessions.expireLeases();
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
			...(deps.operator !== undefined ? { operator: deps.operator } : {}),
		};
		// Mixed context types across built-in and engine tools: the harness
		// binds `toolContext` per turn; the union collapses to any here.
		const policy = createPolicyHook(deps.scope);
		const tools: AgentHarnessTool<any, any, any>[] = [
			viaWorker === undefined ? createIsolatedBashTool(deps.scope, deps.worktree, workDir) : createBashTool(),
			createReadTool(),
			createWriteTool(),
			createEditTool(),
			createSubmitTurnResultTool(),
			createLoadSkillTool(),
			createSaveArtifactTool(),
			createQueryBlackboardTool(),
			...(deps.accessRuntime === undefined
				? []
				: createAccessRuntimeTools({
						runtime: deps.accessRuntime,
						...(deps.resolveSecretHandle === undefined ? {} : { resolveSecretHandle: deps.resolveSecretHandle }),
						...(deps.credentialUse === undefined ? {} : { credentialUse: deps.credentialUse }),
						authorizeTarget: (target) => targetViolation(target, deps.scope) === undefined,
						validateCommand: (command, target) =>
							policy({ toolName: "bash", input: { command } })?.reason ??
							commandTargetViolation(command, target),
					})),
			// F29: only when the run carries an operator channel.
			...(deps.operator !== undefined ? [createRequestOperatorTool()] : []),
		];
		const streamOptions: AgentHarnessStreamOptions = {
			timeoutMs: this.budgets.agentTurnTimeoutSec * 1000,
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
			quantum: createTurnToolQuantum(this.budgets.maxAgentToolCallsPerTurn),
			autoLoadedSkills: new Set(),
		};

		// F29: the auth gate wraps the sync policy — dangerous bash commands hang
		// on the operator's answer instead of executing (or being hard-blocked).
		const gate = createAuthGateHook(policy, deps.operator, agent.id);
		handle.harness.on("tool_call", async (event) => {
			const policyDecision = await gate(event);
			if (policyDecision !== undefined) return policyDecision;
			const quantumDecision = handle.quantum.guard(event);
			if (quantumDecision !== undefined) return quantumDecision;
			return this.targetToolGuard?.(agent.id, event);
		});
		handle.harness.on("tool_result", (event) => {
			if (event.toolName === "load_skill") {
				const loaded = event.details as { name?: unknown; found?: unknown } | undefined;
				if (loaded?.found === true && typeof loaded.name === "string") handle.autoLoadedSkills.add(loaded.name);
			}
			if (
				event.toolName !== "submit_turn_result" &&
				event.toolName !== "load_skill" &&
				event.toolName !== "request_operator"
			) {
				const output = event.content
					.map((item) => (item.type === "text" ? item.text : "[image output]"))
					.join("\n");
				const details = event.details as { fullOutputPath?: unknown } | undefined;
				handle.toolEvidence.push({
					tool: event.toolName,
					input: redactToolEvidence(JSON.stringify(event.input)).slice(0, 1024),
					outputPreview: redactToolEvidence(output).slice(0, 2048),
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
		// A respawn is a fresh execution attempt. Reset only the ephemeral
		// same-turn duplicate set; the durable forest-wide lease still prevents
		// sibling agents from racing the same semantic work.
		this.targetToolTurnStart?.(handle.agentID);
		const budgetTimeout = this.budgets.agentTurnTimeoutSec * 1000;
		const effectiveTimeout = timeoutMs ?? budgetTimeout;
		handle.captured = undefined;
		handle.validateSubmission = validateSubmission;
		handle.submitCount = 0;
		handle.rejections = [];
		handle.toolEvidence = [];
		handle.quantum = createTurnToolQuantum(this.budgets.maxAgentToolCallsPerTurn);
		const turnPrompt = this.withAutoLoadedSkills(handle, this.withManagedAccessContext(promptText));
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			this.deps.operator?.abortAgent(handle.agentID, `agent turn timeout after ${effectiveTimeout}ms`);
			void handle.harness.abort();
		}, effectiveTimeout);
		try {
			let message = await handle.harness.prompt(turnPrompt);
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

	/** Deterministically route and preload at most two not-yet-seen skills into this durable session. */
	private withAutoLoadedSkills(handle: AgentHandle, promptText: string): string {
		const selected = selectAutoRoutedSkills(this.deps.scope, promptText, this.deps.skills, handle.autoLoadedSkills);
		if (selected.length === 0) return promptText;
		for (const skill of selected) handle.autoLoadedSkills.add(skill.name);
		const bodies = selected
			.map(
				(skill) =>
					`<auto-loaded-skill name="${skill.name}" location="${skill.filePath}">\n${skill.content}\n</auto-loaded-skill>`,
			)
			.join("\n\n");
		return `${promptText}\n\n## Deterministically routed skill guidance\n${bodies}`;
	}

	/** Cross-tree reusable footholds are state, not hidden reasoning; project a small secret-free registry digest. */
	private withManagedAccessContext(promptText: string): string {
		const runtime = this.deps.accessRuntime;
		if (runtime === undefined) return promptText;
		const sessions = runtime.sessions
			.listSessions()
			.filter((session) => session.status !== "closed")
			.slice(0, 16);
		const routes = runtime.sessions
			.listRoutes()
			.filter((route) => route.status !== "closed")
			.slice(0, 16);
		if (sessions.length === 0 && routes.length === 0) return promptText;
		const lines = [
			"## Managed access registry (forest-wide; reuse before re-exploitation)",
			...sessions.map(
				(session) =>
					`- ${session.handle} ${session.kind} ${session.host} ${session.status}/${session.liveness}` +
					`${session.principal === undefined ? "" : ` principal=${session.principal}`}` +
					`${session.owner === undefined ? " unleased" : ` leasedBy=${session.owner} until=${session.leaseExpiresAt}`}`,
			),
			...routes.map(
				(route) =>
					`- route ${route.id} ${route.source} -> ${route.destination} via=${route.sessionHandle} status=${route.status}`,
			),
			"Claim an unleased/expired handle, check health, then use run_via_session. Do not repeat the external exploit that created it.",
		];
		return `${promptText}\n\n${lines.join("\n")}`;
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
			if (outcome.type === "records" || respawns >= this.budgets.maxAgentRespawns) {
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
		this.deps.operator?.abortAgent(agentID, "agent harness shut down");
		handle.harness.requestShutdown();
		this.handles.delete(agentID);
		const stopped = handle.harness.waitForShutdown().catch(() => undefined);
		this.pendingHarnessShutdowns.add(stopped);
		void stopped.finally(() => this.pendingHarnessShutdowns.delete(stopped));
		if (this.deps.accessRuntime !== undefined) {
			// Keep the session lease fenced until the old harness has actually
			// stopped; releasing it immediately could let a new owner overlap an
			// in-flight command that still holds credential capability.
			const release = stopped
				.then(() => this.deps.accessRuntime?.sessions.releaseSessionsByOwner(agentID))
				.catch(() => undefined);
			this.pendingAccessReleases.add(release);
			void release.then(() => this.pendingAccessReleases.delete(release));
		}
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
		await Promise.all([...this.pendingHarnessShutdowns]);
		await Promise.all([...this.pendingAccessReleases]);
	}
}

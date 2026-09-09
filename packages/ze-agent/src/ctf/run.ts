/**
 * run.ts — the engine's interactive run session (§14.19, §16/F4).
 *
 * After the intake confirms a scope, `executeRun` assembles the live engine
 * stack (store → AgentRunner → MainAgent → Engine) and drives it:
 *
 * - the INPUT LAYER (`InteractiveConsole`) owns the user's line stream for
 *   the whole run. It intercepts `revive <recordID> <reason>` BEFORE any
 *   prompt dispatch (§14.19): the line is validated and applied through
 *   `Engine.revive` → `reviveIdea` → the owner is woken (§5.6); unknown or
 *   alive records are rejected with an explanation. The §14.9/F12 operator
 *   commands (`flag`, `flag accept <recordID> [slot]`, `flag reject <recordID>
 *   [reason]`) drive the flag confirmation queue through `Engine.confirmFlag`/
 *   `rejectFlag` (F13 multi-slot: accept fills one slot, the run ends only
 *   when every slot is confirmed). `quit` aborts via the root AbortController
 *   (§7). Anything
 *   else gets a usage hint — tree agents never take direct user prompts.
 * - the §14.17 empty-seed path asks the user THROUGH the same console, so a
 *   pending question always wins the next line over command dispatch.
 * - a ws(s):// primary target is fronted by a wsrx tunnel before the stack
 *   starts (F9, §14.28); the enforced scope is rewritten to the loopback
 *   endpoint and the tunnel dies with the run's abort tree.
 * - live models come from the environment (ZE_* first, the P0/F3 smoke's
 *   SPIKE_* as fallback); the full pi model-registry wiring lands with the
 *   F5 configuration pass (§12.1, §14.18).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CredentialUseExecutor, SecretHandleResolver } from "./access-runtime/access-tools.ts";
import type { ManagedSessionExecutors, TrustedSessionEndpointAlias } from "./access-runtime/managed-sessions.ts";
import { openRunAccessRuntime, type RunAccessRuntime } from "./access-runtime/runtime.ts";
import { generateSecretVaultKey } from "./access-runtime/secret-vault.ts";
import { AgentRunner } from "./agent-runner.ts";
import { BlackboardStore, type RunInfo } from "./blackboard.ts";
import { Engine, type EngineResult } from "./engine.ts";
import type { ConfirmedScope } from "./intake.ts";
import { MainAgent } from "./main-agent.ts";
import { OperatorRequestService } from "./operator-requests.ts";
import {
	type AgentHarness,
	type Api,
	anthropicMessagesApi,
	createModels,
	createProvider,
	type FetchFunction,
	type Model,
	type Models,
	openAICompletionsApi,
	type ProviderStreams,
	type Skill,
} from "./pi.ts";
import { renderProgress } from "./progress.ts";
import { runTerminalPhase } from "./terminal.ts";
import type { ToolWorkerManager } from "./tool-worker/manager.ts";
import type { Budgets, FlagSlot, PendingFlag, RejectedFlag } from "./tree/types.ts";
import { isWebSocketTarget, scopeViaTunnel, startWsrxTunnel, type TunnelHandle } from "./tunnel.ts";
import type { LiveAgentRef } from "./web/live.ts";
import type { WebControlPlane } from "./web/server.ts";

// ---------------------------------------------------------------------------
// The §14.19 revive command line
// ---------------------------------------------------------------------------

export type ReviveCommand = { readonly recordID: string; readonly reason: string };

/**
 * Parse one input line. Returns the command, "invalid" for a malformed
 * `revive` line, or undefined when the line is not a revive command.
 */
export function parseReviveCommand(line: string): ReviveCommand | "invalid" | undefined {
	const trimmed = line.trim();
	if (!/^revive(?:\s|$)/i.test(trimmed)) return undefined;
	const match = /^revive\s+(\S+)\s+(\S.*)$/i.exec(trimmed);
	if (!match) return "invalid";
	return { recordID: match[1], reason: match[2].trim() };
}

/**
 * F15: parse one input line. Returns the target agent ID, "invalid" for a
 * malformed `kill` line, or undefined when the line is not a kill command.
 */
export function parseKillCommand(line: string): string | "invalid" | undefined {
	const trimmed = line.trim();
	if (!/^kill(?:\s|$)/i.test(trimmed)) return undefined;
	const match = /^kill\s+(\S+)\s*$/i.exec(trimmed);
	if (!match) return "invalid";
	return match[1];
}

export function parseWakeCommand(line: string): string | "invalid" | undefined {
	const trimmed = line.trim();
	if (!/^wake(?:\s|$)/i.test(trimmed)) return undefined;
	const match = /^wake\s+(\S+)\s*$/i.exec(trimmed);
	if (!match) return "invalid";
	return match[1];
}

/** The revival entry the input layer dispatches to (satisfied by Engine). */
export interface ReviveTarget {
	revive(recordID: string, reason: string): Promise<{ ok: boolean; error?: string }>;
	steer(text: string, tree?: string): Promise<{ ok: boolean; error?: string; directionId?: string }>;
	wake?(agentID: string): Promise<{ ok: boolean; error?: string }>;
	/** F15: operator shutdown — kill one agent and its whole descendant subtree. */
	killAgent(agentID: string): Promise<{ ok: boolean; killed?: string[]; error?: string }>;
	/** §14.9/F12 operator queue entries (same implementations as the web API). */
	confirmFlag(recordId: string, slot?: string): Promise<{ ok: boolean; error?: string }>;
	rejectFlag(recordId: string, reason: string): Promise<{ ok: boolean; error?: string }>;
	flagQueue(): {
		flag?: string;
		pending: readonly PendingFlag[];
		rejected: readonly RejectedFlag[];
		flagCount: number;
		slots: readonly FlagSlot[];
		/** F14: every tree root — per-tree slot grouping shows untouched trees too. */
		trees: readonly string[];
	};
}

// ---------------------------------------------------------------------------
// The §14.9/F12 operator flag commands
// ---------------------------------------------------------------------------

export type FlagCommand =
	| { readonly action: "list" }
	| { readonly action: "accept"; readonly recordId: string; readonly slot?: string }
	| { readonly action: "reject"; readonly recordId: string; readonly reason: string };

/**
 * Parse one input line: `flag` lists the operator queue, `flag accept
 * <recordID> [slot]` confirms a pending candidate (F13 multi-slot: the slot
 * may be given explicitly, else the candidate's declared slot is used),
 * `flag reject <recordID> [reason]` bounces it back to the author. Returns
 * "invalid" for a malformed flag line, undefined when the line is not a flag
 * command.
 */
export function parseFlagCommand(line: string): FlagCommand | "invalid" | undefined {
	const trimmed = line.trim();
	if (!/^flag(?:\s|$)/i.test(trimmed)) return undefined;
	const rest = trimmed.replace(/^flag/i, "").trim();
	if (rest === "") return { action: "list" };
	const accept = /^accept\s+(\S+)(?:\s+(\S+))?\s*$/i.exec(rest);
	if (accept !== null) {
		return { action: "accept", recordId: accept[1], ...(accept[2] !== undefined ? { slot: accept[2] } : {}) };
	}
	const reject = /^reject\s+(\S+)(?:\s+(\S.*))?$/i.exec(rest);
	if (reject !== null) {
		return { action: "reject", recordId: reject[1], reason: reject[2]?.trim() || "no reason given" };
	}
	return "invalid";
}

/** F14: one soft-context summary (`host:port service vuln`); "" when nothing is known. */
function flagContext(entry: { target?: string; port?: string; service?: string; vuln?: string }): string {
	const where = `${entry.target ?? ""}${entry.port !== undefined ? `:${entry.port}` : ""}`;
	return [where !== "" ? where : undefined, entry.service, entry.vuln].filter((part) => part !== undefined).join(" ");
}

/** The `flag` list view: accepted flag, per-tree slot occupancy (F13/F14), pending candidates, sticky rejections. */
export function renderFlagQueue(queue: {
	flag?: string;
	pending: readonly PendingFlag[];
	rejected: readonly RejectedFlag[];
	flagCount: number;
	slots: readonly FlagSlot[];
	trees?: readonly string[];
}): string {
	const multiSlot = queue.flagCount > 1;
	const auto = queue.flagCount === 0; // F25: open-ended free-form slots
	const lines: string[] = [];
	if (auto) {
		// F25: auto mode never self-terminates — the operator ends the run.
		lines.push("flag slots by tree (auto — open-ended; confirmations never end the run, end it with quit):");
		const byTree = new Map<string, Map<string, FlagSlot>>();
		for (const entry of queue.slots) {
			const slots = byTree.get(entry.tree) ?? new Map<string, FlagSlot>();
			slots.set(entry.slot, entry);
			byTree.set(entry.tree, slots);
		}
		const trees = [
			...new Set([
				...(queue.trees ?? []),
				...queue.slots.map((entry) => entry.tree),
				...queue.pending.map((entry) => entry.tree),
			]),
		];
		for (const tree of trees) {
			const filled = byTree.get(tree);
			if (filled === undefined || filled.size === 0) {
				lines.push(`  ${tree}: (none confirmed yet)`);
				continue;
			}
			const parts = [...filled.entries()].map(([slot, entry]) => {
				const context = flagContext(entry);
				return `${slot}: confirmed — ${entry.flag.slice(0, 40)}${context !== "" ? ` (${context})` : ""}`;
			});
			lines.push(`  ${tree}: ${parts.join("; ")}`);
		}
	} else if (multiSlot) {
		// F14: slots live in a PER-TREE namespace — group occupancy by tree;
		// trees with nothing confirmed yet still show their open slots.
		lines.push("flag slots by tree (the run ends when every tree's slots are confirmed):");
		const byTree = new Map<string, Map<string, FlagSlot>>();
		for (const entry of queue.slots) {
			const slots = byTree.get(entry.tree) ?? new Map<string, FlagSlot>();
			slots.set(entry.slot, entry);
			byTree.set(entry.tree, slots);
		}
		const trees = [
			...new Set([
				...(queue.trees ?? []),
				...queue.slots.map((entry) => entry.tree),
				...queue.pending.map((entry) => entry.tree),
			]),
		];
		for (const tree of trees) {
			const filled = byTree.get(tree);
			const parts: string[] = [];
			for (let index = 1; index <= queue.flagCount; index++) {
				const slot = `flag${index}`;
				const entry = filled?.get(slot);
				if (entry === undefined) {
					parts.push(`${slot}: open`);
				} else {
					const context = flagContext(entry);
					parts.push(`${slot}: confirmed — ${entry.flag.slice(0, 40)}${context !== "" ? ` (${context})` : ""}`);
				}
			}
			lines.push(`  ${tree}: ${parts.join("; ")}`);
		}
	} else {
		lines.push(`accepted flag: ${queue.flag ?? "(none yet — candidates wait for your confirmation)"}`);
	}
	if (queue.pending.length === 0) {
		lines.push("pending candidates: (none)");
	} else {
		lines.push(
			'pending candidates — decide with "flag accept <recordID> [slot]" / "flag reject <recordID> [reason]":',
		);
		for (const entry of queue.pending) {
			const context = flagContext(entry);
			lines.push(
				`  ${entry.recordId} [${entry.tree}]${entry.slot !== undefined ? ` (slot ${entry.slot})` : ""} "${entry.candidateFlag}"${context !== "" ? ` (${context})` : ""} — proof command: ${entry.command}`,
			);
		}
	}
	if (queue.rejected.length > 0) {
		lines.push("rejected candidates (the same string never pends again):");
		for (const entry of queue.rejected) lines.push(`  ${entry.recordId} "${entry.candidateFlag}" — ${entry.reason}`);
	}
	return lines.join("\n");
}

/**
 * The engine's input layer during a run. One instance owns the line stream;
 * a pending `ask` (the §14.17 user-direction question) always consumes the
 * next line before command dispatch — the question and its answer can never
 * be stolen by the command path.
 */
export class InteractiveConsole {
	private pendingAsk?: (line: string) => void;
	private readonly nextLine: () => Promise<string | undefined>;
	private readonly engine: ReviveTarget;
	private readonly ctl: AbortController;
	private readonly print: (text: string) => void;
	private readonly onAsk?: (question: string | undefined) => void;
	private readonly operator?: OperatorRequestService;

	constructor(
		nextLine: () => Promise<string | undefined>,
		engine: ReviveTarget,
		ctl: AbortController,
		print: (text: string) => void,
		onAsk?: (question: string | undefined) => void,
		operator?: OperatorRequestService,
	) {
		this.nextLine = nextLine;
		this.engine = engine;
		this.ctl = ctl;
		this.print = print;
		this.onAsk = onAsk;
		this.operator = operator;
	}

	/** §14.17: route the engine's question to the user; the next line answers it. */
	ask(question: string): Promise<string> {
		this.print(question);
		return new Promise((resolve) => {
			if (this.ctl.signal.aborted) {
				resolve("");
				return;
			}
			const close = (answer: string) => {
				this.onAsk?.(undefined);
				resolve(answer);
			};
			const onAbort = () => {
				this.pendingAsk = undefined;
				close(""); // an empty answer aborts the seed phase (§14.17)
			};
			this.ctl.signal.addEventListener("abort", onAbort, { once: true });
			this.onAsk?.(question);
			this.pendingAsk = (line: string) => {
				this.ctl.signal.removeEventListener("abort", onAbort);
				close(line);
			};
		});
	}

	/** Consume lines until EOF or abort. Returns when the loop ends. */
	async run(): Promise<void> {
		const signal = this.ctl.signal;
		let onAbort: () => void = () => undefined;
		const aborted = new Promise<undefined>((resolve) => {
			onAbort = () => resolve(undefined);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			for (;;) {
				if (signal.aborted) return;
				const line = await Promise.race([this.nextLine(), aborted]);
				if (line === undefined || signal.aborted) return;
				if (this.pendingAsk !== undefined && !/^(?:revive|flag|kill|wake|answer)(?:\s|$)/i.test(line.trim())) {
					const answer = this.pendingAsk;
					this.pendingAsk = undefined;
					answer(line);
					continue;
				}
				const reviveCommand = parseReviveCommand(line);
				if (reviveCommand === "invalid") {
					this.print("usage: revive <recordID> <reason> — e.g. revive t2/r7 a WAF bypass exists");
					continue;
				}
				if (reviveCommand !== undefined) {
					const result = await this.engine.revive(reviveCommand.recordID, reviveCommand.reason);
					this.print(
						result.ok
							? `revived ${reviveCommand.recordID} — the owner resumes with your reason.`
							: `revival rejected: ${result.error ?? "unknown error"}`,
					);
					continue;
				}
				const flagCommand = parseFlagCommand(line);
				if (flagCommand === "invalid") {
					this.print("usage: flag · flag accept <recordID> [slot] · flag reject <recordID> [reason]");
					continue;
				}
				if (flagCommand !== undefined) {
					if (flagCommand.action === "list") {
						this.print(renderFlagQueue(this.engine.flagQueue()));
						continue;
					}
					const result =
						flagCommand.action === "accept"
							? await this.engine.confirmFlag(flagCommand.recordId, flagCommand.slot)
							: await this.engine.rejectFlag(flagCommand.recordId, flagCommand.reason);
					if (!result.ok) {
						// the engine's error already names the open slots (F13)
						this.print(`flag ${flagCommand.action} rejected: ${result.error ?? "unknown error"}`);
					} else if (flagCommand.action === "accept") {
						const queue = this.engine.flagQueue();
						const filled = queue.slots.length;
						this.print(
							queue.flagCount === 0
								? `slot confirmed — ${filled} slot(s) confirmed; auto mode: the run continues until you end it (quit).`
								: queue.flagCount > 1 && filled < queue.flagCount
									? `slot confirmed — ${filled}/${queue.flagCount} flag slots filled; the run continues.`
									: `flag confirmed — the run halts and enters the terminal phase.`,
						);
					} else {
						this.print(`candidate rejected — the author resumes with your reason.`);
					}
					continue;
				}
				const killTarget = parseKillCommand(line);
				if (killTarget === "invalid") {
					this.print(
						"usage: kill <agentID> — shuts the agent and its whole subtree down (revive brings records back)",
					);
					continue;
				}
				if (killTarget !== undefined) {
					const result = await this.engine.killAgent(killTarget);
					const descendants = (result.killed?.length ?? 1) - 1;
					this.print(
						result.ok
							? `shut down ${killTarget}${descendants > 0 ? ` (+${descendants} descendants)` : ""} — revive the idea records to bring any of them back.`
							: `shutdown rejected: ${result.error ?? "unknown error"}`,
					);
					continue;
				}
				const wakeTarget = parseWakeCommand(line);
				if (wakeTarget === "invalid") {
					this.print("usage: wake <agentID> — schedules a manual wake turn for a live agent");
					continue;
				}
				if (wakeTarget !== undefined) {
					const result =
						this.engine.wake === undefined
							? { ok: false, error: "manual wake is unavailable" }
							: await this.engine.wake(wakeTarget);
					this.print(
						result.ok ? `manually waking ${wakeTarget}.` : `wake rejected: ${result.error ?? "unknown error"}`,
					);
					continue;
				}
				const answerCommand = /^answer\s+(q\d+)\s+([\s\S]+)$/i.exec(line.trim());
				if (/^answer(?:\s|$)/i.test(line.trim()) && answerCommand === null) {
					this.print("usage: answer <qN> allow [target] · answer <qN> deny [reason] · answer <qN> <free text>");
					continue;
				}
				if (answerCommand !== null) {
					if (this.operator === undefined) {
						this.print("no operator channel on this run.");
						continue;
					}
					const [, requestID, body] = answerCommand;
					const payload = /^(allow|deny)\b/i.exec(body!.trim());
					const result =
						payload !== null
							? this.operator.answer(requestID!, {
									approved: payload[1]!.toLowerCase() === "allow",
									scope: /\btarget\b/i.test(body!) ? "target" : "once",
									note: body!
										.replace(/^(allow|deny)\b/i, "")
										.replace(/\btarget\b/i, "")
										.trim(),
								})
							: this.operator.answer(requestID!, { text: body! });
					this.print(result.ok ? `operator request ${requestID} answered.` : `answer rejected: ${result.error}`);
					continue;
				}
				const command = line.trim().toLowerCase();
				if (command === "") continue;
				if (command === "quit" || command === "exit" || command === "abort" || command === "q") {
					this.print("aborting the run — agent sessions stay on disk (§14.16)…");
					this.ctl.abort();
					return;
				}
				const explicitSteer = /^steer(?:\s+(t\d+\/a0))?\s+(.+)$/i.exec(line.trim());
				if (/^steer(?:\s|$)/i.test(line.trim()) && explicitSteer === null) {
					this.print("usage: steer [tN/a0] <direction>");
					continue;
				}
				const direction = explicitSteer?.[2] ?? line.trim();
				const result = await this.engine.steer(direction, explicitSteer?.[1]);
				this.print(
					result.ok
						? `steering applied as ${result.directionId ?? "a new direction"}: ${direction}`
						: `steering rejected: ${result.error ?? "unknown error"}`,
				);
			}
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}
}

// ---------------------------------------------------------------------------
// Live model wiring
// ---------------------------------------------------------------------------

/** Endpoint/credential overrides from ze-agent.json (§14.18). */
export interface LiveApiConfig {
	readonly baseUrl?: string;
	/** "exact" treats baseUrl as the complete request URL and appends no protocol path. */
	readonly baseUrlMode?: "base" | "exact";
	/** Wire protocol for the endpoint: "anthropic" (default) or "openai" (chat/completions-compatible). */
	readonly api?: "openai" | "anthropic";
	readonly token?: string;
	readonly credentials?: string;
}

export function exactEndpointFetch(endpoint: string, transport: FetchFunction = globalThis.fetch): FetchFunction {
	return (_input, init) => transport(endpoint, init);
}

function withExactEndpoint(api: ProviderStreams, endpoint: string): ProviderStreams {
	return {
		stream: (model, context, options) =>
			api.stream(model, context, { ...options, fetch: exactEndpointFetch(endpoint, options?.fetch) }),
		streamSimple: (model, context, options) =>
			api.streamSimple(model, context, { ...options, fetch: exactEndpointFetch(endpoint, options?.fetch) }),
	};
}

function loadAccessToken(api?: LiveApiConfig): string | undefined {
	const direct = api?.token ?? process.env.ZE_KIMI_TOKEN ?? process.env.SPIKE_KIMI_TOKEN;
	if (direct) return direct;
	const credPath =
		api?.credentials ??
		process.env.ZE_KIMI_CREDENTIALS ??
		process.env.SPIKE_KIMI_CREDENTIALS ??
		join(homedir(), ".kimi-code", "credentials", "kimi-code.json");
	try {
		const cred = JSON.parse(readFileSync(credPath, "utf8")) as { access_token?: string; expires_at?: number };
		if (!cred.access_token) return undefined;
		if (cred.expires_at && cred.expires_at * 1000 < Date.now()) return undefined;
		return cred.access_token;
	} catch {
		return undefined;
	}
}

/**
 * §14.18 wire protocol for the configured endpoint: config `api` > `ZE_API`
 * env > "anthropic". An unrecognized `ZE_API` value falls back to anthropic
 * (zero regression for an unset or misspelled env).
 */
function resolveWireProtocol(api?: LiveApiConfig): "anthropic" | "openai" {
	const raw = api?.api ?? process.env.ZE_API;
	return raw === "openai" ? "openai" : "anthropic";
}

/**
 * Build the live Models registry from the endpoint configured through
 * ze-agent.json (`model`, `baseUrl`, `api`, `token`, `credentials`, and the
 * role overrides) with ZE_* env as the next fallback (§14.18). The endpoint
 * speaks either the Anthropic messages protocol (default, e.g. the shipped
 * Kimi endpoint) or the OpenAI chat/completions protocol (`api: "openai"`,
 * e.g. DeepSeek/OpenRouter/vLLM/OneAPI). Role overrides currently support
 * `kimi/<model>` only; a provider-neutral credential/model registry is
 * deferred until a provider other than the shipped endpoint is enabled.
 */
export interface RoleModelNames {
	readonly default?: string;
	readonly main?: string;
	readonly tree?: string;
	readonly verify?: string;
}

export interface LiveRoleModels {
	readonly models: Models;
	readonly mainModel: Model<Api>;
	readonly treeModel: Model<Api>;
	readonly verifyModel: Model<Api>;
}

function splitModelName(value: string | undefined, fallback: string): { provider: string; id: string } {
	const selected = value ?? fallback;
	const slash = selected.indexOf("/");
	return slash === -1
		? { provider: "kimi", id: selected }
		: { provider: selected.slice(0, slash), id: selected.slice(slash + 1) };
}

export function createLiveModelsFromEnv(
	roleModels: RoleModelNames = {},
	api?: LiveApiConfig,
): LiveRoleModels | undefined {
	const token = loadAccessToken(api);
	if (token === undefined) return undefined;
	const baseUrl =
		api?.baseUrl ?? process.env.ZE_BASE_URL ?? process.env.SPIKE_BASE_URL ?? "https://api.kimi.com/coding";
	const fallback = roleModels.default ?? process.env.ZE_MODEL ?? process.env.SPIKE_MODEL ?? "k3";
	const selected = {
		main: splitModelName(roleModels.main, fallback),
		tree: splitModelName(roleModels.tree, fallback),
		verify: splitModelName(roleModels.verify, fallback),
	};
	if (Object.values(selected).some(({ provider }) => provider !== "kimi")) return undefined;
	// The protocol is chosen by config `api` (or ZE_API), never inferred from
	// the model name: third-party endpoints carry their own bare model ids.
	const protocol = resolveWireProtocol(api);
	const baseUrlMode = api?.baseUrlMode ?? (process.env.ZE_BASE_URL_MODE === "exact" ? "exact" : "base");
	const providerId = protocol === "openai" ? "openai-compatible" : "kimi";
	const modelById = new Map<string, Model<Api>>();
	for (const { id } of Object.values(selected)) {
		if (id === "") return undefined;
		modelById.set(id, {
			id,
			name: `${id} (ze-agent live)`,
			api: protocol === "openai" ? "openai-completions" : "anthropic-messages",
			provider: providerId,
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 262_144,
			maxTokens: 8_192,
		});
	}
	const models = createModels();
	const wireApi = protocol === "openai" ? openAICompletionsApi() : anthropicMessagesApi();
	models.setProvider(
		createProvider({
			id: providerId,
			name:
				protocol === "openai"
					? "OpenAI-compatible endpoint (ze-agent live)"
					: "Kimi coding endpoint (ze-agent live)",
			baseUrl,
			auth: {
				apiKey: {
					name: "endpoint access token",
					// Re-resolve on every request: the OAuth credential file rotates
					// under long runs (refreshed externally), so the token captured at
					// startup must not be pinned for the process lifetime.
					resolve: async () => {
						const current = loadAccessToken(api) ?? token;
						return { auth: { headers: { Authorization: `Bearer ${current}` } }, source: "env" };
					},
				},
			},
			models: [...modelById.values()],
			api: baseUrlMode === "exact" ? withExactEndpoint(wireApi, baseUrl) : wireApi,
		}),
	);
	return {
		models,
		mainModel: modelById.get(selected.main.id)!,
		treeModel: modelById.get(selected.tree.id)!,
		verifyModel: modelById.get(selected.verify.id)!,
	};
}

// ---------------------------------------------------------------------------
// The run itself
// ---------------------------------------------------------------------------

export interface ExecuteRunOptions {
	readonly run: RunInfo;
	readonly scope: ConfirmedScope;
	readonly budgets: Budgets;
	readonly skills: readonly Skill[];
	readonly nextLine: () => Promise<string | undefined>;
	readonly print: (text: string) => void;
	readonly roleModels?: RoleModelNames;
	readonly liveApi?: LiveApiConfig;
	readonly controlPlane?: WebControlPlane;
	/** Model injection point (tests/offline); defaults to the environment. */
	readonly live?: LiveRoleModels | { models: Models; model: Model<Api> };
	/** §14.17 question lifecycle hook (the supervisor renders pending questions). */
	readonly onAsk?: (question: string | undefined) => void;
	/** Set false when the caller owns SIGINT (the supervisor aborts all runs itself). */
	readonly handleSigint?: boolean;
	/** External abort signal (the supervisor's per-run AbortController, §13.9). */
	readonly signal?: AbortSignal;
	/**
	 * Tool-worker layer (docker-worker-plan): when set, run bash goes through
	 * the resolved worker (docker container when enabled) instead of the host.
	 */
	readonly workers?: ToolWorkerManager;
	/** Live agent stream taps (the web 实况 view); both are observer-only. */
	readonly onAgentHarness?: (ref: LiveAgentRef, harness: AgentHarness<any>) => void;
	readonly onAgentHarnessClosed?: (agentID: string) => void;
	/**
	 * F23: the execution workspace — chat-launched runs inherit the session's
	 * bound workspace so the tools' cwd and the docker worker's /workspace
	 * mount are the selected folder (old runs under the supervisor worktree
	 * stay out of reach). Defaults to run.worktree. The run directory and the
	 * run registry stay under the supervisor worktree unchanged.
	 */
	readonly execWorktree?: string;
	/** Optional host integrations for the per-run encrypted credential/session layer. */
	readonly accessRuntime?: RunAccessRuntime;
	readonly accessExecutors?: ManagedSessionExecutors;
	/** Host-owned aliases for logical targets whose executor transport endpoint has a different address. */
	readonly trustedAccessEndpointAliases?: readonly TrustedSessionEndpointAlias[];
	readonly resolveSecretHandle?: SecretHandleResolver;
	readonly credentialUse?: CredentialUseExecutor;
}

function normalizeLiveModels(live: ExecuteRunOptions["live"]): LiveRoleModels | undefined {
	if (live === undefined) return undefined;
	if ("model" in live) {
		return { models: live.models, mainModel: live.model, treeModel: live.model, verifyModel: live.model };
	}
	return live;
}

function renderResult(result: EngineResult, runDir: string): string {
	const lines = [
		"",
		`run ended: ${result.end ?? "unknown"}`,
		...(result.flag !== undefined ? [`  flag: ${result.flag}`] : []),
		...Object.entries(result.trees).map(
			([root, tree]) =>
				`  ${root}: ${tree.dead ? "dead" : "alive"} — ${tree.agents} agents, ${tree.records} records`,
		),
		`  artifacts: ${runDir} (blackboards, agent sessions)`,
	];
	return lines.join("\n");
}

/** Compact elapsed time for the CLI timing lines: `3s` / `2m 41s` / `1h 07m`. */
function formatElapsed(ms: number): string {
	let sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const hr = Math.floor(sec / 3600);
	sec -= hr * 3600;
	const min = Math.floor(sec / 60);
	sec -= min * 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	if (hr > 0) return `${hr}h ${pad(min)}m`;
	return `${min}m ${pad(sec)}s`;
}

/**
 * Assemble the engine stack over an intake-created run directory and drive
 * it to its end (flag / exhausted / aborted). Ctrl+C and `quit` abort via
 * the root AbortController (§7, §14.16).
 */
export async function executeRun(options: ExecuteRunOptions): Promise<EngineResult | undefined> {
	const { run, scope, budgets, skills, nextLine, print } = options;
	const live = normalizeLiveModels(options.live) ?? createLiveModelsFromEnv(options.roleModels, options.liveApi);
	if (live === undefined) {
		print(
			"no live model configured — set ZE_KIMI_TOKEN (or ZE_KIMI_CREDENTIALS); " +
				"optional overrides: ZE_BASE_URL, ZE_MODEL. The run directory is kept for inspection.",
		);
		return undefined;
	}

	const ctl = new AbortController();
	const onExternalAbort = () => ctl.abort();
	if (options.signal !== undefined) {
		if (options.signal.aborted) ctl.abort();
		else options.signal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const ownsAccessRuntime = options.accessRuntime === undefined;
	const onSigint = () => ctl.abort();
	let accessRuntime: RunAccessRuntime | undefined;
	let consoleDone: Promise<void> | undefined;
	let registrationAttempted = false;
	let sigintInstalled = false;
	try {
		// F9/§14.28: a ws(s):// primary target is fronted by a local wsrx tunnel;
		// the forest attacks the loopback endpoint, the remote URL stays visible
		// as a scope constraint, and the tunnel dies with the run's abort tree.
		let effectiveScope = scope;
		if (scope.target !== undefined && isWebSocketTarget(scope.target)) {
			const tunnel: TunnelHandle = await startWsrxTunnel(scope.target, { signal: ctl.signal });
			effectiveScope = scopeViaTunnel(scope, tunnel);
			print(`WebSocket target — tunneling via wsrx: ${scope.target} → ${tunnel.localUrl}`);
		}

		const store = BlackboardStore.open(run.runDir);
		// F23: chat-launched runs execute in the chat session's bound workspace;
		// wizard/CLI runs keep the supervisor worktree.
		const execWorktree = options.execWorktree ?? run.worktree;
		accessRuntime =
			options.accessRuntime ??
			(await openRunAccessRuntime({
				runID: run.runID,
				runDir: run.runDir,
				// The default key is process-memory-only: every agent can inspect the
				// challenge workspace, so no key file may live under that filesystem.
				// Hosts that need restart persistence inject a pre-opened accessRuntime
				// backed by their OS credential store.
				encryptionKey: generateSecretVaultKey(),
				executors: options.accessExecutors ?? {},
				...(options.trustedAccessEndpointAliases === undefined
					? {}
					: { trustedEndpointAliases: options.trustedAccessEndpointAliases }),
			}));
		if (accessRuntime.vault.runID !== run.runID || accessRuntime.sessions.runID !== run.runID)
			throw new Error(`access runtime does not belong to run "${run.runID}"`);

		// F29: the per-run operator channel — dangerous commands hang for
		// authorization, agents can ask for missing resources. Requests print to
		// the CLI console and publish to the web console; abort denies everything.
		const operator = new OperatorRequestService({
			notify: (request) => {
				const headline =
					request.kind === "auth"
						? `[operator request ${request.id}] ${request.agentID} 请求授权：${request.summary}\n  命令: ${request.command ?? ""}\n  回答: "answer ${request.id} allow [target]" 或 "answer ${request.id} deny [原因]"`
						: `[operator request ${request.id}] ${request.agentID} 求助: ${request.summary}\n  回答: "answer ${request.id} <文本>"`;
				print(headline);
				options.controlPlane?.publishConsoleLine(run.runID, headline);
			},
		});
		ctl.signal.addEventListener("abort", () => operator.abortAll(), { once: true });
		const runner = new AgentRunner({
			worktree: execWorktree,
			runDir: run.runDir,
			scope: effectiveScope,
			skills,
			models: live.models,
			model: live.treeModel,
			budgets,
			operator,
			accessRuntime,
			...(options.resolveSecretHandle === undefined ? {} : { resolveSecretHandle: options.resolveSecretHandle }),
			...(options.credentialUse === undefined ? {} : { credentialUse: options.credentialUse }),
			...(options.workers !== undefined ? { workers: options.workers } : {}),
			...(options.onAgentHarness !== undefined ? { onAgentHarness: options.onAgentHarness } : {}),
			...(options.onAgentHarnessClosed !== undefined ? { onAgentHarnessClosed: options.onAgentHarnessClosed } : {}),
		});
		const mainAgent = new MainAgent({
			worktree: execWorktree,
			runDir: run.runDir,
			scope: effectiveScope,
			skills,
			models: live.models,
			model: live.mainModel,
			budgets,
			operator,
			...(options.workers !== undefined ? { workers: options.workers } : {}),
			...(options.onAgentHarness !== undefined ? { onAgentHarness: options.onAgentHarness } : {}),
			...(options.onAgentHarnessClosed !== undefined ? { onAgentHarnessClosed: options.onAgentHarnessClosed } : {}),
		});
		let engine: Engine;
		engine = await Engine.open({
			store,
			runner,
			budgets,
			scope: effectiveScope,
			onEvent: (event) => {
				print(renderProgress(event, engine.state, engine.state.budgets));
				options.controlPlane?.publishEngineEvent(run.runID, event);
			},
		});
		if (options.controlPlane !== undefined) {
			registrationAttempted = true;
			options.controlPlane.registerRun({ run, scope: effectiveScope, store, engine, abort: ctl, operator });
		}

		if (options.handleSigint !== false) {
			process.once("SIGINT", onSigint);
			sigintInstalled = true;
		}
		const inputConsole = new InteractiveConsole(nextLine, engine, ctl, print, options.onAsk, operator);
		const startedAt = engine.state.startedAt ?? Date.now();
		print(`run started: ${new Date(startedAt).toLocaleString()}`);
		print(
			'the forest is running. Enter free text to steer globally, or "steer [tN/a0] <direction>". Commands: "revive <recordID> <reason>", "flag", "flag accept <recordID> [slot]" ' +
				'(declared slot taken? name an open one), "flag reject <recordID> [reason]", "kill <agentID>", "quit". Ctrl+C aborts.',
		);
		consoleDone = inputConsole.run();
		const result = await engine.runForest({
			mainAgent,
			signal: ctl.signal,
			askUser: (question) => inputConsole.ask(question),
		});
		await engine.enterTerminalPhase(result.end ?? "forest execution ended");
		print("terminal phase: verifying evidence and writing the final report…");
		const terminal = await runTerminalPhase({
			worktree: execWorktree,
			runDir: run.runDir,
			scope: effectiveScope,
			skills,
			models: live.models,
			model: live.verifyModel,
			budgets: engine.state.budgets,
			forest: engine.state,
			...(options.workers !== undefined ? { workers: options.workers } : {}),
		});
		print(`terminal verdict: ${terminal.verification.verdict}; writeup: ${terminal.writeupPath}`);
		await engine.completeCampaign(result.end === "aborted");
		const finishedAt = engine.state.finishedAt ?? Date.now();
		print(`run finished: ${new Date(finishedAt).toLocaleString()} — total ${formatElapsed(finishedAt - startedAt)}`);
		const finalResult: EngineResult =
			terminal.verification.verdict !== "unresolved"
				? result
				: { trees: result.trees, end: result.end === "flag" ? "finished" : result.end };
		print(renderResult(finalResult, run.runDir));
		return finalResult;
	} finally {
		ctl.abort(); // ends the input loop; idempotent after a normal end
		try {
			if (registrationAttempted) options.controlPlane?.unregisterRun(run.runID);
		} finally {
			if (sigintInstalled) process.removeListener("SIGINT", onSigint);
			options.signal?.removeEventListener("abort", onExternalAbort);
			try {
				await consoleDone;
			} finally {
				if (ownsAccessRuntime) accessRuntime?.vault.close();
			}
		}
	}
}

/**
 * engine.ts — the F3/F4 orchestrator: scheduler, percolation driver, seed
 * flow, patrol loop (§3.1, §5, §7, §9, §13.2, §14.7, §14.13, §14.14).
 *
 * The engine holds the in-memory Forest (authoritative) and mirrors every
 * mutation to disk through the store's merge queue (§14.13). All in-memory
 * mutations are serialized through an internal apply chain so concurrent
 * turn completions never race each other.
 *
 * Scheduler (§7): a priority queue — refill turns first (they are on the
 * death path), then newly spawned agents in FIFO spawn order, then wake
 * turns (revival resumes ride the wake tier) — drained by a worker pool of
 * `maxConcurrentAgents`, with a per-agent mutex (one turn in flight per
 * agent; the harness `busy` semantics are the backstop, §14.1).
 *
 * Percolation driver (§5): death is an AND over the subtree, evaluated with
 * the tree module's pure functions. `driveDeath` runs when an idea's child
 * set may have become all-dead: ask the capped refill question, or flip the
 * idea and recurse upward. A valid exhaustion report doubles as a "no new
 * idea" answer and flips the reporter's idea immediately (§5.1).
 *
 * Main-agent loop (F4, §3.1/§7): `runForest` runs the seed phase (proposals
 * → §3.1 priority truncation → plant winners, keep leftovers) and then the
 * patrol loop — archive dead trees, build the digest, ask the main agent
 * for a patrol decision (wakes / leftover planting / finish), sleep an
 * abort-aware interval. The §14.17 empty-seed path re-asks once, then asks
 * the user. `revive` is the §5.6 user-revival entry.
 */

import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { AgentRunner, CapturedToolEvidence, TurnOutcome, ValidateSubmission } from "./agent-runner.ts";
import { agentWorkDir, type BlackboardStore } from "./blackboard.ts";
import { controlCampaign } from "./campaign-control.ts";
import { categoryProtocol } from "./category-protocol.ts";
import { detectHardWall } from "./hard-wall.ts";
import type { ConfirmedScope } from "./intake.ts";
import { claimedSurfaceLines, forestDigest, type MainAgent, type PatrolDecision, selectSeeds } from "./main-agent.ts";
import { normalizeTurnOutput } from "./output.ts";
import { renderRefillTurn, renderRevivalResumeTurn, renderTaskTurn, renderWakeTurn } from "./prompts.ts";
import { childrenDead, ideaDead, killIdea, ownerOfIdea, reviveIdea } from "./tree/death.ts";
import { normalizeIdeaKey } from "./tree/fingerprint.ts";
import { flagProofProblem } from "./tree/flag.ts";
import { findFlagSightings, knownFlagCandidates, synthesizeSightingRecords } from "./tree/flag-sighting.ts";
import { agentId, parseAgentId, parseRecordId, recordId } from "./tree/ids.ts";
import {
	citesWorkerInfra,
	INFRA_OUTAGE_DIRECTION,
	INFRA_OUTAGE_GUARD_MS,
	INFRA_RECOVERY_LINE,
	turnHasWorkerInfraError,
} from "./tree/infra.ts";
import { mergeRecords, validateRecord } from "./tree/merge.ts";
import { projectionFor, wakeTarget } from "./tree/projection.ts";
import { promoteSharedFacts } from "./tree/shared-facts.ts";
import { synthesisEvidence, synthesisViable } from "./tree/synthesis.ts";
import {
	accessForHost,
	advanceTargetPhase,
	completeTargetAttempt,
	coverHostDoors,
	findTarget,
	hostOf,
	incrementTargetFlags,
	markTargetState,
	normalizeTargetRef,
	registerTargetAliases,
	releaseAgentClaims,
	releaseExpiredTargetClaims,
	releaseTargetClaim,
	type TargetAttemptCompletion,
	type TargetAttemptRef,
	type TargetClaimResult,
	type TargetRef,
	targetAttemptFingerprint,
	targetFromText,
	targetKeyOf,
	targetsShareHost,
	tryClaimTarget,
	tryStartTargetAttempt,
} from "./tree/targets.ts";
import type {
	AccessEntry,
	BlackboardRecord,
	Budgets,
	FlagSlot,
	Forest,
	IdeaPayload,
	IdeaPurpose,
	PendingFlag,
	RejectedFlag,
	SeedProposal,
	SharedFact,
	TargetPhase,
	Tree,
	TreeAgent,
} from "./tree/types.ts";
import { DEFAULT_PROJECTION_CAPS } from "./tree/types.ts";
import { canonicalSeedFingerprint } from "./triage.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Seed {
	readonly title: string;
	readonly prompt: string;
	/** F27: engine-planted lateral trees carry their host + purpose onto the seed idea. */
	readonly target?: string;
	readonly port?: string;
	readonly purpose?: IdeaPurpose;
}

export type TurnKind = "task" | "continue" | "refill" | "wake" | "revive";

interface ScheduledTurn {
	readonly agentID: string;
	readonly tree: string;
	readonly kind: TurnKind;
	readonly priority: number; // 0 refill (death path) > 1 spawn FIFO > 2 wake/revive (§7)
	readonly seq: number;
	readonly note?: string; // wake reason / revival reason rendered into the turn prompt
}

export interface EngineDeps {
	readonly store: BlackboardStore;
	readonly runner: AgentRunner;
	readonly budgets: Budgets;
	readonly scope: ConfirmedScope;
	readonly now?: () => number;
	/** Progress/events (§14.22 minimal form; the F5 renderer consumes the same feed). */
	readonly onEvent?: (event: EngineEvent) => void;
}

export interface EngineEvent {
	readonly type:
		| "seeds"
		| "plant"
		| "archive"
		| "wake"
		| "steer"
		| "kill"
		| "patrol"
		| "revive"
		| "turn"
		| "rejection"
		| "refill"
		| "flag"
		| "finish"
		| "error";
	readonly message: string;
}

export type RunEnd = "flag" | "finished" | "aborted" | "no-seeds";

export interface EngineResult {
	readonly flag?: string;
	readonly trees: Record<string, { dead: boolean; agents: number; records: number }>;
	/** Why `runForest` returned (absent for `runUntilQuiescent`). */
	readonly end?: RunEnd;
}

type SeedAdmission =
	| { readonly ok: true; readonly root: string }
	| {
			readonly ok: false;
			readonly reason: "live-tree-capacity" | "node-budget" | "duplicate" | "target-unavailable";
	  };

interface PreparedTurnWork {
	readonly allowed: boolean;
	readonly fingerprint?: string;
	readonly parentIdea?: string;
}

const PRIORITY: Record<TurnKind, number> = { refill: 0, task: 1, continue: 1, wake: 2, revive: 2 };
const TURN_KIND_PRECEDENCE: Record<TurnKind, number> = { task: 0, continue: 1, wake: 2, revive: 3, refill: 4 };
/** One productive turn may earn at most this many immediate follow-up slices. */

function ideaOf(record: BlackboardRecord | undefined): IdeaPayload | undefined {
	return record?.kind === "idea" ? (record.payload as unknown as IdeaPayload) : undefined;
}

const TARGET_EXECUTION_TOOLS = new Set(["bash", "run_via_session", "session_health", "use_credential"]);

function inputObject(input: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(input);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function inputString(input: Record<string, unknown> | undefined, ...keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = input?.[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
	return undefined;
}

function directTarget(raw: string | undefined): TargetRef | undefined {
	const value = raw?.trim();
	if (!value) return undefined;
	const extracted = targetFromText(value);
	if (extracted !== undefined) return extracted;
	if (!/^[a-z\d][a-z\d._-]*(?::\d{1,5})?$/i.test(value)) return undefined;
	return normalizeTargetRef({ target: value });
}

function commandOf(evidence: CapturedToolEvidence): string {
	const input = inputObject(evidence.input);
	return inputString(input, "command", "cmd", "action") ?? "";
}

function semanticTechnique(text: string, fallback: string): string {
	const normalized = text.normalize("NFKC").toLowerCase();
	const techniques: readonly [RegExp, string][] = [
		[/\b(sqlmap|sql\s*injection|sqli|boolean[- ]blind|time[- ]blind)\b/, "sql-injection"],
		[/\b(ffuf|feroxbuster|gobuster|dirsearch|dirb|content discovery|directory brute)\b/, "content-discovery"],
		[/\b(nmap|masscan|naabu|rustscan|port scan|service enum)\b/, "service-scan"],
		[/\b(httpx|curl|wget|http probe|web endpoint|web request)\b/, "http-probe"],
		[/\b(hydra|medusa|ncrack|credential test|password spray|brute force)\b/, "credential-testing"],
		[/\b(hashcat|john(?: the ripper)?|credential crack|password crack)\b/, "credential-cracking"],
		[/\b(netexec|crackmapexec|smbclient|smb enum)\b/, "smb-access"],
		[/\b(ssh|scp|sftp)\b/, "ssh-access"],
		[/\b(nc|netcat|socat|tcp probe)\b/, "tcp-probe"],
		[/\b(ping|host discovery|arp[- ]scan)\b/, "host-discovery"],
		[/\b(privilege escalation|privesc|sudo|suid|linpeas|winpeas)\b/, "privilege-escalation"],
		[/\b(reverse shell|webshell|exploit|payload|rop|shellcode)\b/, "exploit-execution"],
		[/\b(whoami|uname|ip route|ifconfig|netstat|hostname|local enum)\b/, "local-enumeration"],
	];
	for (const [pattern, technique] of techniques) {
		if (pattern.test(normalized)) return technique;
	}
	return fallback;
}

function semanticScope(text: string): string | undefined {
	const url = /https?:\/\/[^\s"'<>]+/i.exec(text)?.[0];
	if (url !== undefined) {
		try {
			const parsed = new URL(url);
			const queryKeys = [...new Set(parsed.searchParams.keys())].sort();
			const queryShape =
				queryKeys.length === 0
					? ""
					: ` query-keys=${queryKeys.length}:${createHash("sha256").update(queryKeys.join("\0")).digest("hex").slice(0, 16)}`;
			return `url ${parsed.pathname || "/"}${queryShape}`.slice(0, 240);
		} catch {
			// A malformed URL still falls through to the other stable dimensions.
		}
	}
	const ports = /(?:^|\s)-p\s*([\d,-]+)/i.exec(text)?.[1];
	if (ports !== undefined) return `ports ${ports.split(",").sort().join(",")}`.slice(0, 160);
	const method = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.exec(text)?.[1];
	const field = /\b(?:param(?:eter)?|field|cookie|header|body|username)\s*[:=]?\s*([\w.-]+)/i.exec(text)?.[1];
	if (method !== undefined || field !== undefined) return `${method ?? "request"} ${field ?? "default"}`;
	return undefined;
}

/** Secret-free fallback when a command has no structured URL/port/request scope. */
function commandShapeScope(command: string, tool: string): string {
	const executable = /^\s*(?:sudo\s+)?(?:\.\/)?([^\s/\\]+)/.exec(command)?.[1]?.toLowerCase();
	const safeExecutable = executable !== undefined && /^[a-z\d_.+-]{1,64}$/i.test(executable) ? executable : tool;
	const shape = createHash("sha256").update(command.normalize("NFKC").trim().replace(/\s+/g, " ")).digest("hex");
	return `tool ${safeExecutable} shape ${shape.slice(0, 16)}`;
}

function attemptTarget(
	step: IdeaPayload | undefined,
	category: ConfirmedScope["category"],
	evidence?: CapturedToolEvidence,
): TargetRef | undefined {
	const input = evidence === undefined ? undefined : inputObject(evidence.input);
	const explicit = inputString(input, "target", "host", "url", "endpoint", "address");
	const commandTarget = evidence === undefined ? undefined : targetFromText(commandOf(evidence), category);
	const stepTarget =
		directTarget(step?.target) ?? targetFromText(`${step?.title ?? ""}\n${step?.prompt ?? ""}`, category);
	const selected = directTarget(explicit) ?? commandTarget ?? stepTarget;
	if (selected === undefined) return undefined;
	const port = inputString(input, "port") ?? selected.port ?? step?.port;
	const service = inputString(input, "service", "protocol");
	return normalizeTargetRef({
		target: selected.target,
		...(port !== undefined ? { port } : {}),
		...(service !== undefined ? { service } : {}),
	});
}

function plannedAttemptRef(
	step: IdeaPayload | undefined,
	category: ConfirmedScope["category"],
): TargetAttemptRef | undefined {
	const target = attemptTarget(step, category);
	if (target === undefined || step === undefined) return undefined;
	const source = `${step.title}\n${step.prompt}`;
	const technique = semanticTechnique(source, "target-investigation");
	const inferredService =
		target.service ??
		(technique === "http-probe" ? (target.port === "443" ? "https" : "http") : undefined) ??
		(technique === "ssh-access" ? "ssh" : undefined) ??
		(technique === "smb-access" ? "smb" : undefined);
	const stableScope = semanticScope(source);
	const scope = stableScope ?? step.title.slice(0, 240);
	return {
		...target,
		...(inferredService !== undefined ? { service: inferredService } : {}),
		technique,
		...(scope !== undefined && scope.trim() !== "" ? { scope } : {}),
	};
}

function toolAttemptRef(
	step: IdeaPayload | undefined,
	evidence: CapturedToolEvidence,
	category: ConfirmedScope["category"],
	service?: string,
): TargetAttemptRef | undefined {
	if (!TARGET_EXECUTION_TOOLS.has(evidence.tool)) return undefined;
	const input = inputObject(evidence.input);
	const explicit = inputString(input, "target", "host", "url", "endpoint", "address");
	const selected = directTarget(explicit) ?? targetFromText(commandOf(evidence), category);
	if (selected === undefined) return undefined;
	const port = inputString(input, "port") ?? selected.port;
	const target = normalizeTargetRef({
		target: selected.target,
		...(port !== undefined ? { port } : {}),
		...(inputString(input, "service", "protocol") !== undefined
			? { service: inputString(input, "service", "protocol") }
			: {}),
	});
	if (target === undefined) return undefined;
	const command = commandOf(evidence);
	const technique = semanticTechnique(`${evidence.tool}\n${command}\n${step?.title ?? ""}`, evidence.tool);
	const scope = semanticScope(command) ?? commandShapeScope(command, evidence.tool);
	return {
		...target,
		...(target.service === undefined && service !== undefined ? { service } : {}),
		technique,
		scope,
	};
}

function completionForTool(
	evidence: CapturedToolEvidence,
	ref: TargetAttemptRef,
	recordID: string,
): TargetAttemptCompletion {
	const preview = evidence.outputPreview.trim();
	const evidenceRefs = [recordID];
	if (evidence.isError) {
		return { outcome: "error", summary: `${evidence.tool} failed during ${ref.technique}`, evidence: evidenceRefs };
	}
	const negative =
		/\b(?:0|no)\s+(?:hosts? up|open ports?|matches?|results?|findings?|vulnerabilit(?:y|ies))\b/i.test(preview) ||
		/\b(?:not vulnerable|all \d+ scanned ports .* closed)\b/i.test(preview) ||
		/\b(?:not authenticated|authentication failed|login failed|invalid credentials?|access denied|unauthorized)\b/i.test(
			preview,
		);
	if (negative) {
		return {
			outcome: "negative",
			summary: `${evidence.tool} produced evidence-backed negative coverage for ${ref.technique}`,
			evidence: evidenceRefs,
			negative: {
				conclusion: `${ref.technique} returned no matching result for ${ref.scope ?? "the claimed scope"}`,
				evidence: evidenceRefs,
			},
		};
	}
	const positive =
		/\b\d+\/(?:tcp|udp)\s+open\b/i.test(preview) ||
		/\b(?:authenticated|login successful|appears to be injectable|is vulnerable|session active)\b/i.test(preview) ||
		(evidence.tool === "run_via_session" && /\buid=\d+\b/i.test(preview));
	return {
		outcome: positive ? "positive" : "inconclusive",
		summary: `${evidence.tool} completed ${ref.technique}`,
		evidence: evidenceRefs,
	};
}

function factSupportsTechnique(record: BlackboardRecord, technique: string): boolean {
	if (record.kind !== "fact") return false;
	const payload = record.payload as unknown as SharedFact["payload"];
	switch (technique) {
		case "host-discovery":
			return payload.factType === "asset" || payload.factType === "service";
		case "service-scan":
		case "http-probe":
			return payload.factType === "service";
		case "credential-testing":
		case "ssh-access":
		case "smb-access":
			return (
				(payload.factType === "credential" && payload.credentialStatus === "valid") ||
				(payload.factType === "session" && payload.sessionStatus === "active") ||
				(payload.factType === "access" && payload.reentryProven === true)
			);
		case "exploit-execution":
			return (
				(payload.factType === "finding" && payload.status === "exploited") ||
				(payload.factType === "session" && payload.sessionStatus === "active") ||
				(payload.factType === "access" && payload.reentryProven === true)
			);
		case "privilege-escalation":
			return (
				payload.factType === "access" &&
				payload.reentryProven === true &&
				(payload.level === "root" || payload.level === "system" || payload.level === "admin")
			);
		default:
			return false;
	}
}

function refsShareAttemptSurface(
	forest: Forest,
	planned: Pick<TargetAttemptRef, "target" | "port" | "service" | "technique">,
	actual: Pick<TargetAttemptRef, "target" | "port" | "service" | "technique">,
): boolean {
	if (!targetsShareHost(forest.targets ?? [], planned.target, actual.target)) return false;
	const normalizedPlanned = normalizeTargetRef(planned);
	const normalizedActual = normalizeTargetRef(actual);
	if (normalizedPlanned.port !== undefined && normalizedActual.port !== normalizedPlanned.port) return false;
	if (normalizedPlanned.service !== undefined && normalizedActual.service !== normalizedPlanned.service) return false;
	return planned.technique.normalize("NFKC").toLowerCase() === actual.technique.normalize("NFKC").toLowerCase();
}

function factSupportsAttempt(forest: Forest, record: BlackboardRecord, planned: TargetAttemptRef): boolean {
	if (!factSupportsTechnique(record, planned.technique) || record.kind !== "fact") return false;
	const payload = record.payload as unknown as SharedFact["payload"];
	const actual = factTarget(payload.address ?? payload.asset ?? payload.endpoint, payload.port, payload.service);
	if (actual === undefined) return false;
	return refsShareAttemptSurface(forest, planned, { ...actual, technique: planned.technique });
}

function factTarget(raw: string | undefined, port?: number, service?: string): TargetRef | undefined {
	const target = directTarget(raw);
	if (target === undefined) return undefined;
	return normalizeTargetRef({
		target: target.target,
		...(port !== undefined ? { port: String(port) } : target.port !== undefined ? { port: target.port } : {}),
		...(service !== undefined ? { service } : {}),
	});
}

export class Engine {
	private forest: Forest;
	private readonly queue: ScheduledTurn[] = [];
	private readonly running = new Set<string>();
	private readonly queuedAgents = new Set<string>();
	private seq = 0;
	private halted = false;
	private paused = false;
	private operatorPaused = false;
	private finished = false;
	private endReason?: RunEnd;
	private applyChain: Promise<unknown> = Promise.resolve();
	private quiescenceWaiters: (() => void)[] = [];
	private pokeWaiter: (() => void) | undefined;
	private pauseWaiters: (() => void)[] = [];
	private flagTemplateWarned = false;
	/** F26: (agentID|candidate) pairs already steered for a duplicate submission — one wake each, never a loop. */
	private readonly dupSteered = new Set<string>();
	/** F27: lateral-tree seeds queued by the access-graph hook; planted AFTER the apply critical section. */
	private pendingLateralSeeds: Seed[] = [];
	/** F28: consecutive turns carrying worker-outage tool errors; >=3 announces a forest-wide infra outage. */
	private workerInfraStreak = 0;
	/** F28: while true, exhaustion reports blaming the worker outage cannot kill ideas. */
	private infraOutageSince?: number;
	/** Consecutive engine-granted continuation slices, bounded per agent. */
	private readonly autoContinuations = new Map<string, number>();
	/** Actual semantic tool attempts admitted in the agent's current turn. */
	private readonly guardedToolAttempts = new Map<string, Set<string>>();
	private readonly now: () => number;
	private readonly deps: EngineDeps;
	private budgets: Budgets;
	private activeMainAgent?: MainAgent;

	private constructor(forest: Forest, deps: EngineDeps) {
		this.forest = forest;
		this.deps = deps;
		this.budgets = deps.budgets;
		this.now = deps.now ?? (() => Date.now());
	}

	/** Open the engine over an existing run's store. */
	static async open(deps: EngineDeps): Promise<Engine> {
		const engine = new Engine(await deps.store.loadForest(), deps);
		deps.runner.setTargetToolGuard(
			(agentID, event) => engine.guardTargetToolAttempt(agentID, event),
			(agentID) => engine.guardedToolAttempts.set(agentID, new Set()),
		);
		return engine;
	}

	get state(): Forest {
		return this.forest;
	}

	async enterTerminalPhase(reason = "forest execution ended"): Promise<void> {
		if (this.forest.campaign?.phase === "aborted") return;
		await this.setCampaignPhase("terminal", reason);
	}

	async completeCampaign(aborted = false): Promise<void> {
		await this.setCampaignPhase(
			aborted ? "aborted" : "finished",
			aborted ? "operator aborted" : "terminal phase complete",
		);
	}

	private emit(type: EngineEvent["type"], message: string): void {
		this.deps.onEvent?.({ type, message });
	}

	private async setCampaignPhase(phase: NonNullable<Forest["campaign"]>["phase"], reason?: string): Promise<void> {
		await this.apply(async () => {
			this.forest = {
				...this.forest,
				campaign: { phase, changedAt: this.now(), ...(reason !== undefined ? { reason } : {}) },
			};
			await this.deps.store.saveForest(this.forest);
		});
	}

	private claimWorkTarget(
		forest: Forest,
		ref: TargetRef,
		agentID: string,
		purpose: IdeaPurpose | undefined,
		discoveredVia?: string,
		handoffFrom?: string,
	): TargetClaimResult {
		const claim = () =>
			tryClaimTarget(
				forest,
				ref,
				{
					claimedBy: agentID,
					...(purpose !== undefined ? { purpose } : {}),
					...(discoveredVia !== undefined ? { discoveredVia } : {}),
				},
				this.now(),
			);
		let result = claim();
		if (result.reason === "held-by-other" && result.entry.claimedBy !== handoffFrom) {
			// The target card is only a coarse service summary. Distinct semantic
			// techniques/scopes share the door and arbitrate at attempt start.
			return { ...result, acquired: true, reason: "refreshed" };
		}
		if (result.reason !== "held-by-other" || handoffFrom === undefined) {
			return result;
		}
		forest = releaseTargetClaim(forest, ref, handoffFrom, this.now());
		result = claim();
		return result;
	}

	private phaseTarget(ref: TargetRef, phase: TargetPhase): void {
		const canonicalHost = targetKeyOf(ref.target).split("|")[0];
		const matching = (this.forest.targets ?? []).filter((entry) => {
			if (hostOf(entry) !== canonicalHost) return false;
			return ref.port === undefined || targetKeyOf(entry.target, entry.port) === targetKeyOf(ref.target, ref.port);
		});
		if (matching.length === 0) {
			this.forest = advanceTargetPhase(this.forest, ref, phase, this.now());
			return;
		}
		for (const entry of matching) {
			this.forest = advanceTargetPhase(
				this.forest,
				{
					target: entry.canonicalTarget ?? entry.target,
					...(entry.port !== undefined ? { port: entry.port } : {}),
					...(ref.service !== undefined
						? { service: ref.service }
						: entry.service !== undefined
							? { service: entry.service }
							: {}),
				},
				phase,
				this.now(),
			);
		}
	}

	/** Structured facts are the only evidence allowed to move penetration phases. */
	private advancePhases(facts: readonly SharedFact[]): void {
		for (const fact of facts) {
			const payload = fact.payload;
			const asset = factTarget(payload.asset, payload.port, payload.service);
			const address = factTarget(payload.address, payload.port, payload.service);
			if (
				asset !== undefined &&
				address !== undefined &&
				targetKeyOf(asset.target) !== targetKeyOf(address.target)
			) {
				this.forest = registerTargetAliases(this.forest, asset.target, [address.target], this.now());
			}
			const target = address ?? asset ?? factTarget(payload.endpoint, payload.port, payload.service);
			switch (payload.factType) {
				case "asset":
					if (target !== undefined) this.phaseTarget(target, "discovery");
					break;
				case "service":
					if (target !== undefined) this.phaseTarget(target, "service-enum");
					break;
				case "finding":
					if (target !== undefined && (payload.status === "confirmed" || payload.status === "exploited"))
						this.phaseTarget(target, payload.status === "exploited" ? "initial-access" : "service-enum");
					break;
				case "access":
					if (target !== undefined && payload.reentryProven === true)
						this.phaseTarget(
							target,
							payload.level === "root" || payload.level === "system" ? "privesc" : "initial-access",
						);
					break;
				case "session":
					if (target !== undefined && payload.sessionStatus === "active")
						this.phaseTarget(target, "initial-access");
					break;
				case "credential":
					if (target !== undefined && payload.credentialStatus === "valid") this.phaseTarget(target, "credential");
					break;
				case "route": {
					if (payload.relation !== "reachable") break;
					const from = factTarget(payload.from ?? payload.asset);
					const to = factTarget(payload.to);
					if (from !== undefined) this.phaseTarget(from, "pivot");
					if (to !== undefined) this.phaseTarget(to, "lateral");
					break;
				}
			}
		}
	}

	private recordToolAttempts(
		step: IdeaPayload | undefined,
		agentID: string,
		evidence: readonly CapturedToolEvidence[],
		records: readonly BlackboardRecord[],
	): void {
		for (const [index, event] of evidence.entries()) {
			if (
				event.isError &&
				/duplicate semantic attempt|semantic attempt already covered or in flight/i.test(event.outputPreview)
			) {
				continue;
			}
			const record = records[index];
			if (record === undefined) continue;
			const rawTarget = attemptTarget(step, this.deps.scope.category, event);
			const known =
				rawTarget === undefined
					? undefined
					: findTarget(this.forest.targets ?? [], rawTarget.target, rawTarget.port);
			const ref = toolAttemptRef(step, event, this.deps.scope.category, known?.service);
			if (ref === undefined) continue;
			const started = tryStartTargetAttempt(
				this.forest,
				ref,
				{
					claimedBy: agentID,
					...(step?.purpose !== undefined ? { purpose: step.purpose } : {}),
				},
				this.now(),
			);
			if (!started.acquired || started.attempt === undefined) {
				this.emit(
					"patrol",
					`${agentID} semantic attempt not duplicated: ${ref.technique} on ${ref.target}${ref.port !== undefined ? `:${ref.port}` : ""} (${started.reason})`,
				);
				continue;
			}
			this.forest = started.forest;
			this.forest = completeTargetAttempt(
				this.forest,
				started.attempt.fingerprint,
				agentID,
				completionForTool(event, ref, record.id),
				this.now(),
			);
		}
	}

	/**
	 * Claim the concrete tool attempt before execution. The planned idea claim
	 * alone is not sufficient because an agent can change target, technique, or
	 * parameters while working. This hook is serialized with outcome handling,
	 * so two agents cannot both launch equivalent work and discover the clash
	 * only after the commands have already run.
	 */
	private async guardTargetToolAttempt(
		agentID: string,
		event: { readonly toolName: string; readonly input: Record<string, unknown> },
	): Promise<{ block: true; reason: string } | undefined> {
		if (!TARGET_EXECUTION_TOOLS.has(event.toolName)) return undefined;
		return this.apply(async () => {
			if (this.halted) return { block: true as const, reason: "the run has ended" };
			const tree = Object.values(this.forest.trees).find((candidate) => candidate.agents[agentID] !== undefined);
			const agent = tree?.agents[agentID];
			if (tree === undefined || agent === undefined || tree.dead || agent.state === "dead") {
				return { block: true as const, reason: `agent ${agentID} is no longer active` };
			}
			const step = ideaOf(tree.records[agent.ideaRecord]);
			const evidence: CapturedToolEvidence = {
				tool: event.toolName,
				input: JSON.stringify(event.input),
				outputPreview: "",
				outputSha256: "",
				isError: false,
			};
			const rawTarget = attemptTarget(step, this.deps.scope.category, evidence);
			const known =
				rawTarget === undefined
					? undefined
					: findTarget(this.forest.targets ?? [], rawTarget.target, rawTarget.port);
			const ref = toolAttemptRef(step, evidence, this.deps.scope.category, known?.service);
			if (ref === undefined) return undefined;
			const fingerprint = targetAttemptFingerprint(ref);
			const turnAttempts = this.guardedToolAttempts.get(agentID) ?? new Set<string>();
			this.guardedToolAttempts.set(agentID, turnAttempts);
			if (turnAttempts.has(fingerprint)) {
				return {
					block: true as const,
					reason: `duplicate semantic attempt in this turn: ${ref.technique} on ${ref.target}${ref.port !== undefined ? `:${ref.port}` : ""}`,
				};
			}
			const started = tryStartTargetAttempt(
				this.forest,
				ref,
				{
					claimedBy: agentID,
					...(step?.purpose !== undefined ? { purpose: step.purpose } : {}),
				},
				this.now(),
			);
			if (!started.acquired || started.attempt === undefined) {
				return {
					block: true as const,
					reason: `semantic attempt already covered or in flight: ${ref.technique} on ${ref.target}${ref.port !== undefined ? `:${ref.port}` : ""} (${started.reason})`,
				};
			}
			this.forest = started.forest;
			turnAttempts.add(started.attempt.fingerprint);
			await this.deps.store.saveForest(this.forest);
			return undefined;
		});
	}

	private completePlannedAttempt(
		fingerprint: string | undefined,
		agentID: string,
		_action: string,
		next: Tree,
		records: readonly BlackboardRecord[],
		toolEvidence: readonly CapturedToolEvidence[],
	): void {
		if (fingerprint === undefined) return;
		const planned = (this.forest.targetAttempts ?? []).find((attempt) => attempt.fingerprint === fingerprint);
		if (planned === undefined) return;
		const accepted = records.filter((record) => next.records[record.id] !== undefined);
		const matchingFacts = accepted.filter((record) => factSupportsAttempt(this.forest, record, planned));
		const toolRecords = records.filter((record) => record.kind === "tool-evidence");
		const currentAgent = next.agents[agentID];
		const step = ideaOf(currentAgent === undefined ? undefined : next.records[currentAgent.ideaRecord]);
		const matchingTools = toolEvidence.flatMap((entry, index) => {
			if (!TARGET_EXECUTION_TOOLS.has(entry.tool)) return [];
			const record = toolRecords[index];
			if (record === undefined || next.records[record.id] === undefined) return [];
			const rawTarget = attemptTarget(step, this.deps.scope.category, entry);
			const known =
				rawTarget === undefined
					? undefined
					: findTarget(this.forest.targets ?? [], rawTarget.target, rawTarget.port);
			const actual = toolAttemptRef(step, entry, this.deps.scope.category, known?.service);
			if (actual === undefined || !refsShareAttemptSurface(this.forest, planned, actual)) return [];
			return [{ record, completion: completionForTool(entry, actual, record.id) }];
		});
		const evidence = [
			...new Set([...matchingFacts.map((record) => record.id), ...matchingTools.map(({ record }) => record.id)]),
		];
		const toolOutcomes = matchingTools.map(({ completion }) => completion);
		const hasPositiveRecord = matchingFacts.length > 0;
		let completion: TargetAttemptCompletion;
		if (hasPositiveRecord || toolOutcomes.some((entry) => entry.outcome === "positive")) {
			completion = {
				outcome: "positive",
				summary: "the turn produced positive evidence",
				...(evidence.length > 0 ? { evidence } : {}),
			};
		} else if (
			evidence.length > 0 &&
			toolOutcomes.length > 0 &&
			toolOutcomes.every((entry) => entry.outcome === "negative")
		) {
			completion = {
				outcome: "negative",
				summary: "every target execution returned evidence-backed negative coverage",
				evidence,
				negative: { conclusion: "the planned technique returned no matching result", evidence },
			};
		} else if (toolOutcomes.length > 0 && toolOutcomes.every((entry) => entry.outcome === "error")) {
			completion = {
				outcome: "error",
				summary: "every target execution failed",
				...(evidence.length > 0 ? { evidence } : {}),
			};
		} else {
			completion = {
				outcome: "inconclusive",
				summary: "the turn ended without conclusive target coverage",
				...(evidence.length > 0 ? { evidence } : {}),
			};
		}
		this.forest = completeTargetAttempt(this.forest, fingerprint, agentID, completion, this.now());
	}

	// -- seeds ------------------------------------------------------------------

	/**
	 * Plant one seed as a new tree: root agent + seed idea record + blackboard,
	 * then schedule the root's first turn. Returns the root agent ID, or
	 * undefined when the planting is refused — the live-tree budget
	 * (`maxTrees` counts live trees; a dead tree frees its slot so leftovers
	 * can replace it, §3.1/§11) or `maxTotalNodes` is reached, or a starting
	 * point materially identical to an existing tree (§2.1 fingerprint dedup
	 * across trees).
	 */
	private async admitSeed(seed: Seed): Promise<SeedAdmission> {
		return this.apply(async () => {
			const budgets = this.budgets;
			const liveTrees = Object.values(this.forest.trees).filter((tree) => !tree.dead).length;
			if (liveTrees >= budgets.maxTrees) return { ok: false, reason: "live-tree-capacity" };
			let total = 0;
			for (const tree of Object.values(this.forest.trees)) {
				total += Object.keys(tree.agents).length;
			}
			if (total >= budgets.maxTotalNodes) return { ok: false, reason: "node-budget" };
			const explicitTarget = directTarget(seed.target);
			const inferredTarget = targetFromText(`${seed.title}\n${seed.prompt}`, this.deps.scope.category);
			const selectedTarget = explicitTarget ?? inferredTarget;
			const seedTarget =
				selectedTarget === undefined
					? undefined
					: normalizeTargetRef({
							target: selectedTarget.target,
							...(seed.port !== undefined
								? { port: seed.port }
								: selectedTarget.port !== undefined
									? { port: selectedTarget.port }
									: {}),
							...(selectedTarget.service !== undefined ? { service: selectedTarget.service } : {}),
						});
			const fingerprint = canonicalSeedFingerprint({
				title: seed.title,
				prompt: seed.prompt,
				...(seedTarget !== undefined ? { target: seedTarget.target } : {}),
				...(seedTarget?.port !== undefined ? { port: seedTarget.port } : {}),
			});
			for (const tree of Object.values(this.forest.trees)) {
				const existing = ideaOf(tree.records[tree.seedIdea]);
				if (existing === undefined) continue;
				const existingSelectedTarget =
					directTarget(existing.target) ??
					targetFromText(`${existing.title}\n${existing.prompt}`, this.deps.scope.category);
				const existingTarget =
					existingSelectedTarget === undefined
						? undefined
						: normalizeTargetRef({
								target: existingSelectedTarget.target,
								...(existing.port !== undefined
									? { port: existing.port }
									: existingSelectedTarget.port !== undefined
										? { port: existingSelectedTarget.port }
										: {}),
							});
				if (
					canonicalSeedFingerprint({
						title: existing.title,
						prompt: existing.prompt,
						...(existingTarget !== undefined ? { target: existingTarget.target } : {}),
						...(existingTarget?.port !== undefined ? { port: existingTarget.port } : {}),
					}) === fingerprint
				) {
					return { ok: false, reason: "duplicate" }; // §2.1: never two trees with the same starting point
				}
			}
			let treeSeq = 0;
			for (const root of Object.keys(this.forest.trees)) {
				treeSeq = Math.max(treeSeq, parseAgentId(root)?.treeSeq ?? 0);
			}
			treeSeq += 1;

			const root = agentId(treeSeq, 0);
			const targetWasNew =
				seedTarget !== undefined &&
				findTarget(this.forest.targets ?? [], seedTarget.target, seedTarget.port) === undefined;
			if (seedTarget !== undefined) {
				const claim = this.claimWorkTarget(this.forest, seedTarget, root, seed.purpose);
				if (!claim.acquired) {
					this.emit(
						"plant",
						`seed "${seed.title}" refused: ${seedTarget.target}${seedTarget.port !== undefined ? `:${seedTarget.port}` : ""} is unavailable (${claim.reason})`,
					);
					return { ok: false, reason: "target-unavailable" };
				}
				this.forest = claim.forest;
			}
			const seedIdeaID = recordId(treeSeq, 1);
			const seedIdea: BlackboardRecord = {
				id: seedIdeaID,
				tree: root,
				lineage: [root],
				author: "main",
				kind: "idea",
				ts: this.now(),
				refs: [],
				payload: {
					title: seed.title,
					prompt: seed.prompt,
					fingerprint: normalizeIdeaKey(seed.title + seed.prompt),
					parentStep: "",
					status: "alive",
					...(seedTarget !== undefined ? { target: seedTarget.target } : {}),
					...(seedTarget?.port !== undefined ? { port: seedTarget.port } : {}),
					...(seed.purpose !== undefined ? { purpose: seed.purpose } : {}),
				} satisfies IdeaPayload as unknown as Record<string, unknown>,
			};
			const rootAgent: TreeAgent = {
				id: root,
				tree: root,
				lineage: [root],
				ideaRecord: seedIdeaID,
				children: [],
				refills: 0,
				respawns: 0,
				consecutiveFailures: 0,
				state: "waiting",
				lastTurnAt: this.now(),
			};
			const tree: Tree = {
				root,
				seedIdea: seedIdeaID,
				agents: { [root]: rootAgent },
				records: { [seedIdeaID]: seedIdea },
				dead: false,
			};
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [root]: tree } };
			// blackboard + manifest entry in one queue slot (crash recovery can
			// never see a tree on disk that the manifest does not list, §14.10)
			await this.deps.store.addTree(tree);
			if (seedTarget !== undefined) {
				await this.deps.store.saveForest(this.forest);
				if (targetWasNew) {
					this.emit(
						"plant",
						`target ledger: ${seedTarget.target}${seedTarget.port !== undefined ? `:${seedTarget.port}` : ""} claimed by ${root}`,
					);
				}
			}
			this.schedule(root, root, "task");
			return { ok: true, root };
		});
	}

	async plantSeed(seed: Seed): Promise<string | undefined> {
		const result = await this.admitSeed(seed);
		return result.ok ? result.root : undefined;
	}

	// -- scheduling (§7) --------------------------------------------------------

	private schedule(tree: string, agentID: string, kind: TurnKind, note?: string): void {
		if (this.halted) return;
		const queuedIndex = this.queue.findIndex((turn) => turn.agentID === agentID);
		if (queuedIndex >= 0) {
			// Keep one queued turn per agent, but never discard a later signal. A
			// foothold, operator steer, or session event arriving behind an older
			// continuation is folded into that turn and the stronger prompt kind
			// wins. The earliest priority/sequence keep scheduling deterministic.
			const queued = this.queue[queuedIndex]!;
			const notes = [...new Set([queued.note, note].filter((entry): entry is string => entry !== undefined))];
			const mergedKind = TURN_KIND_PRECEDENCE[kind] > TURN_KIND_PRECEDENCE[queued.kind] ? kind : queued.kind;
			this.queue[queuedIndex] = {
				...queued,
				kind: mergedKind,
				priority: Math.min(queued.priority, PRIORITY[kind]),
				...(notes.length > 0 ? { note: notes.join("\n\n").slice(0, 4000) } : {}),
			};
			this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
			return;
		}
		if (this.queuedAgents.has(agentID)) return; // defensive: queue/set must agree
		// A turn for a RUNNING agent may still be queued (e.g. the refill
		// re-evaluation in applyOutcome): pump holds it until the agent's
		// in-flight turn settles (per-agent mutex, §14.1).
		this.queuedAgents.add(agentID);
		this.queue.push({ agentID, tree, kind, priority: PRIORITY[kind], seq: this.seq++, ...(note ? { note } : {}) });
		this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
		this.pump();
	}

	private pump(): void {
		while (
			!this.halted &&
			!this.paused &&
			!this.operatorPaused &&
			this.running.size < this.budgets.maxConcurrentAgents
		) {
			// First queued turn whose agent is free. A turn waiting on a running
			// agent (e.g. a §7 wake queued mid-turn) must not block other agents'
			// turns — the per-agent mutex still holds because each agent queues at
			// most one turn, and every completion re-pumps.
			const index = this.queue.findIndex((turn) => !this.running.has(turn.agentID));
			if (index === -1) return;
			const [turn] = this.queue.splice(index, 1);
			if (turn === undefined) return; // unreachable: index came from findIndex
			this.queuedAgents.delete(turn.agentID);
			this.running.add(turn.agentID);
			void this.executeTurn(turn)
				.catch((error) => this.failUnexpectedTurn(turn, error))
				.catch(() => undefined) // persistence may also be unavailable; never crash the pump
				.finally(() => {
					this.running.delete(turn.agentID);
					this.pump();
					// Patrol is event-driven at quiescence. The periodic timer remains a
					// backstop, but useful work no longer sits parked for a full interval.
					if (this.queue.length === 0 && this.running.size === 0) this.poke();
					this.checkQuiescence();
				});
		}
	}

	private async failUnexpectedTurn(turn: ScheduledTurn, error: unknown): Promise<void> {
		const reason = `unexpected turn failure: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
		await this.apply(async () => {
			const tree = this.forest.trees[turn.tree];
			const agent = tree?.agents[turn.agentID];
			this.forest = releaseAgentClaims(this.forest, turn.agentID, this.now(), reason);
			if (tree === undefined || agent === undefined) {
				await this.deps.store.saveForest(this.forest);
				return;
			}
			const next: Tree = {
				...tree,
				agents: {
					...tree.agents,
					[agent.id]: {
						...agent,
						state: ideaDead(tree, agent.ideaRecord) ? "dead" : "failed",
						consecutiveFailures: agent.consecutiveFailures + 1,
						lastTurnAt: this.now(),
					},
				},
			};
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
			await this.persist(next);
		});
		this.emit("rejection", `${turn.agentID}: ${reason}; claims released`);
	}

	private checkQuiescence(): void {
		if (this.queue.length > 0 || this.running.size > 0) return;
		for (const waiter of this.quiescenceWaiters.splice(0)) waiter();
	}

	/** Resolves when the queue is drained and no turn is running (§19.7). */
	runUntilQuiescent(): Promise<EngineResult> {
		this.pump();
		if (this.queue.length === 0 && this.running.size === 0) return Promise.resolve(this.result());
		return new Promise((resolve) => {
			this.quiescenceWaiters.push(() => resolve(this.result()));
		});
	}

	private result(): EngineResult {
		const trees: EngineResult["trees"] = {};
		for (const [root, tree] of Object.entries(this.forest.trees)) {
			trees[root] = {
				dead: tree.dead,
				agents: Object.keys(tree.agents).length,
				records: Object.keys(tree.records).length,
			};
		}
		const result: EngineResult = { trees };
		if (this.forest.flag !== undefined) return { ...result, flag: this.forest.flag };
		return result;
	}

	/** §14.16: halt scheduling and abort in-flight turns; sessions stay on disk. */
	async shutdown(): Promise<void> {
		this.halted = true;
		this.queue.length = 0;
		for (const waiter of this.pauseWaiters.splice(0)) waiter();
		this.poke();
		await this.deps.runner.shutdownAll();
		await this.apply(async () => {
			for (const tree of Object.values(this.forest.trees)) {
				for (const agent of Object.values(tree.agents)) {
					this.forest = releaseAgentClaims(this.forest, agent.id, this.now(), "engine shutdown");
				}
			}
			await this.deps.store.saveForest(this.forest);
		});
		this.guardedToolAttempts.clear();
		this.deps.runner.setTargetToolGuard(undefined);
		this.checkQuiescence();
	}

	/** F12 run timing: stamp the run's end once — an existing value is kept. */
	private async markFinished(): Promise<void> {
		if (this.forest.finishedAt !== undefined) return;
		await this.apply(async () => {
			if (this.forest.finishedAt !== undefined) return;
			this.forest = { ...this.forest, finishedAt: this.now() };
			await this.deps.store.saveForest(this.forest);
		});
	}

	// -- the main-agent loop (§3.1, §7) ------------------------------------------

	/** Wake the patrol sleeper early (revival, shutdown, external events). */
	private poke(): void {
		const waiter = this.pokeWaiter;
		this.pokeWaiter = undefined;
		waiter?.();
	}

	/** Abort-aware, poke-able patrol sleep (§14.5); timers are always cleaned up. */
	private patrolSleep(ms: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				if (this.pokeWaiter === done) this.pokeWaiter = undefined;
				resolve();
			};
			const timer = setTimeout(done, ms);
			this.pokeWaiter = done;
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	private waitWhileOperatorPaused(signal?: AbortSignal): Promise<void> {
		if (!this.operatorPaused || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				signal?.removeEventListener("abort", done);
				resolve();
			};
			this.pauseWaiters.push(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	async pause(): Promise<{ ok: boolean; error?: string }> {
		if (this.halted || this.finished) return { ok: false, error: "the run has ended" };
		if (this.operatorPaused) return { ok: true };
		this.operatorPaused = true;
		await this.setCampaignPhase("paused-operator", "operator paused scheduling");
		this.emit("patrol", "operator paused scheduling; in-flight turns may finish but no new turns will start");
		this.poke();
		return { ok: true };
	}

	async resume(): Promise<{ ok: boolean; error?: string }> {
		if (this.halted || this.finished) return { ok: false, error: "the run has ended" };
		if (!this.operatorPaused) return { ok: true };
		this.operatorPaused = false;
		const hardWallActive = (this.forest.hardWalls ?? []).some((entry) => entry.status === "active");
		await this.setCampaignPhase(
			hardWallActive ? "paused-hard-wall" : "running",
			hardWallActive ? "operator resumed; hard wall still active" : "operator resumed scheduling",
		);
		for (const waiter of this.pauseWaiters.splice(0)) waiter();
		this.emit("patrol", "operator resumed scheduling");
		this.pump();
		this.poke();
		return { ok: true };
	}

	/**
	 * The F4 run: seed phase (§3.1.1) then the patrol loop (§7) until a
	 * verified flag, the main agent's finish decision (§14.11), or abort.
	 * Ends with `shutdown()` either way — every harness is aborted and every
	 * session stays on disk (§14.16).
	 */
	async runForest(options: {
		readonly mainAgent: MainAgent;
		readonly signal?: AbortSignal;
		/** §14.17: ask the user for direction when the main agent comes up empty. */
		readonly askUser?: (question: string) => Promise<string>;
		/** Patrol cadence override (tests); defaults to budgets.patrolIntervalSec. */
		readonly tickDelayMs?: number;
	}): Promise<EngineResult> {
		const { mainAgent, signal, askUser } = options;
		this.activeMainAgent = mainAgent;
		let end: RunEnd = "finished";
		try {
			if (!this.forest.flag && Object.keys(this.forest.trees).length === 0) {
				if (!(await this.seedPhase(mainAgent, askUser, signal))) {
					return { ...this.result(), end: "no-seeds" };
				}
			}
			await this.setCampaignPhase("running", "forest scheduler active");
			while (!this.halted && !this.finished && !signal?.aborted) {
				await this.waitWhileOperatorPaused(signal);
				if (this.halted || this.finished || signal?.aborted) break;
				await this.patrolTick(mainAgent, askUser);
				if (this.halted || this.finished || signal?.aborted) break;
				await this.patrolSleep(options.tickDelayMs ?? this.budgets.patrolIntervalSec * 1000, signal);
			}
			end =
				this.endReason ??
				(this.forest.flag !== undefined || this.allTreesSlotsComplete()
					? "flag"
					: signal?.aborted
						? "aborted"
						: "finished");
			return { ...this.result(), end };
		} finally {
			await this.markFinished(); // every end — flag, finished, aborted, no-seeds
			await this.shutdown();
			await mainAgent.shutdown();
			if (this.activeMainAgent === mainAgent) this.activeMainAgent = undefined;
		}
	}

	/**
	 * The §3.1.1 seed phase with the §14.17 failure path: an empty answer is
	 * re-asked once with a stricter prompt; still empty → the user is asked
	 * for direction; still empty → the run does not start.
	 */
	private async seedPhase(
		mainAgent: MainAgent,
		askUser: ((question: string) => Promise<string>) | undefined,
		signal?: AbortSignal,
	): Promise<boolean> {
		let direction: string | undefined;
		for (let attempt = 0; attempt < 3; attempt++) {
			await this.waitWhileOperatorPaused(signal);
			if (signal?.aborted) return false;
			const generated = await mainAgent.generateSeeds({
				strict: attempt > 0,
				...(direction !== undefined ? { direction } : {}),
				// F14: never seed ground the forest has already claimed (usually
				// empty this early — the Scout prompt drops the section then).
				claimed: claimedSurfaceLines(this.forest),
			});
			const seeds = generated?.seeds ?? [];
			for (const note of generated?.rejected ?? []) this.emit("seeds", `seed rejected: ${note}`);
			if (seeds.length > 0) {
				const { winners, leftovers } = selectSeeds(seeds, this.budgets.maxTrees, this.deps.scope.category);
				let planted = 0;
				for (const seed of winners) {
					const root = await this.plantSeed(seed);
					if (root !== undefined) planted++;
					else this.emit("seeds", `seed refused at planting (budget or duplicate): "${seed.title}"`);
				}
				await this.setLeftoverSeeds(leftovers);
				this.emit(
					"seeds",
					`planted ${planted}/${winners.length} winning seeds; ${leftovers.length} leftovers kept for later planting`,
				);
				if (planted > 0) return true;
				// every winner was refused — fall through as a failed attempt
			}
			if (attempt === 1) {
				if (askUser === undefined) return false;
				const answer = await askUser(
					"The main agent produced no valid seeds twice. Describe a starting point to steer it (empty aborts the run):",
				);
				if (answer.trim() === "") return false;
				direction = answer.trim();
			}
		}
		return false;
	}

	/**
	 * One §7 patrol tick: archive dead trees (read-only flip), then hand the
	 * digest to the main agent and apply its decision (wakes / plants /
	 * finish). A failed main-agent turn is a no-op tick, never evidence.
	 */
	private async patrolTick(mainAgent: MainAgent, askUser?: (question: string) => Promise<string>): Promise<void> {
		await this.apply(async () => {
			const beforeRelease = this.forest;
			this.forest = releaseExpiredTargetClaims(this.forest, this.now());
			if (this.forest !== beforeRelease) {
				await this.deps.store.saveForest(this.forest);
				this.emit("patrol", "target ledger reclaimed expired service leases");
			}
			for (const tree of Object.values(this.forest.trees)) {
				if (!tree.dead || tree.archived === true) continue;
				const archived: Tree = { ...tree, archived: true };
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: archived } };
				await this.persist(archived);
				this.emit("archive", `tree ${tree.root} archived (seed idea dead; blackboard read-only, §5.4)`);
			}
		});
		if (this.halted || this.forest.flag !== undefined) return;
		if (Object.keys(this.forest.trees).length === 0) return;
		if ((this.forest.hardWalls ?? []).some((entry) => entry.status === "active")) return;
		const pendingDirection = (this.forest.directions ?? []).find((entry) => entry.seededAt === undefined);
		if (pendingDirection !== undefined) {
			const generated = await mainAgent.generateSeeds({
				direction: pendingDirection.text,
				claimed: claimedSurfaceLines(this.forest),
			});
			if (generated !== undefined) {
				for (const note of generated.rejected)
					this.emit("seeds", `direction ${pendingDirection.id} seed rejected: ${note}`);
				const liveTrees = Object.values(this.forest.trees).filter((tree) => !tree.dead).length;
				const available = Math.max(0, this.budgets.maxTrees - liveTrees);
				const { winners, leftovers } = selectSeeds(generated.seeds, available, this.deps.scope.category);
				const deferred = [...(this.forest.leftoverSeeds ?? []), ...leftovers];
				for (const seed of winners) {
					const result = await this.admitSeed(seed);
					if (result.ok)
						this.emit("plant", `direction ${pendingDirection.id} planted tree ${result.root}: "${seed.title}"`);
					else if (result.reason === "live-tree-capacity") deferred.push(seed);
					else
						this.emit("plant", `direction ${pendingDirection.id} seed "${seed.title}" refused: ${result.reason}`);
				}
				await this.apply(async () => {
					this.forest = {
						...this.forest,
						leftoverSeeds: selectSeeds(deferred, 0, this.deps.scope.category).leftovers,
						directions: (this.forest.directions ?? []).map((entry) =>
							entry.id === pendingDirection.id ? { ...entry, seededAt: this.now() } : entry,
						),
					};
					await this.deps.store.saveForest(this.forest);
				});
				this.emit("seeds", `direction ${pendingDirection.id} reseeding pass completed`);
			}
		}
		const knownWallSignatures = new Set((this.forest.hardWalls ?? []).map((entry) => entry.signature));
		const wall = detectHardWall(this.forest, this.now(), knownWallSignatures);
		if (wall !== undefined) {
			await this.apply(async () => {
				this.paused = true;
				this.forest = {
					...this.forest,
					hardWalls: [...(this.forest.hardWalls ?? []), wall],
					campaign: { phase: "paused-hard-wall", changedAt: this.now(), reason: wall.signature },
				};
				await this.deps.store.saveForest(this.forest);
			});
			this.emit(
				"patrol",
				`hard wall ${wall.signature} detected across ${wall.trees.join(", ")} — scheduling paused`,
			);
			if (askUser !== undefined) {
				const answer = await askUser(
					`Hard wall detected (${wall.kind} on ${wall.asset}). Reply continue, abort, or provide a steering direction:`,
				);
				const normalized = answer.trim();
				if (/^abort$/i.test(normalized)) await this.resolveHardWall("abort");
				else if (/^continue$/i.test(normalized) || normalized === "") await this.resolveHardWall("continue");
				else await this.resolveHardWall("steer", normalized.replace(/^steer\s+/i, ""));
			}
			return;
		}

		// The strategic model used to patrol even while useful worker turns were
		// running, contending for provider capacity without being able to shorten
		// their serial exploit chains. Deterministic control remains available,
		// while the LLM patrol waits for a quiescent/event boundary.
		if (this.queue.length > 0 || this.running.size > 0) {
			const controlled = controlCampaign(this.forest, undefined, this.budgets, this.now(), {
				queuedAgentIDs: new Set(this.queue.map((turn) => turn.agentID)),
				runningAgentIDs: this.running,
			});
			for (const note of controlled.notes) this.emit("patrol", note);
			await this.applyDecision(controlled.decision);
			return;
		}

		const digest = forestDigest(this.forest, this.now(), this.budgets.patrolIntervalSec, this.flagCount());
		const parsed = await mainAgent.patrolDecision(digest);
		if (parsed === undefined) this.emit("patrol", "main-agent patrol turn failed — deterministic control continues");
		for (const note of parsed?.rejected ?? []) this.emit("patrol", `patrol decision entry rejected: ${note}`);
		const controlled = controlCampaign(this.forest, parsed?.decision, this.budgets, this.now(), {
			queuedAgentIDs: new Set(this.queue.map((turn) => turn.agentID)),
			runningAgentIDs: this.running,
		});
		for (const note of controlled.notes) this.emit("patrol", note);
		await this.applyDecision(controlled.decision);
	}

	/** Every tree dead and no turn queued or running — the §14.11 end barrier. */
	private allTreesDeadAndQuiet(): boolean {
		return (
			Object.values(this.forest.trees).every((tree) => tree.dead) &&
			this.queue.length === 0 &&
			this.running.size === 0
		);
	}

	/**
	 * Apply the main agent's patrol decision. Wakes are validated (live tree,
	 * non-dead agent, never a running agent — §7); plants go through
	 * `plantSeed` admission; finish is honored only at the §14.11 barrier.
	 * An all-dead-and-quiet forest with nothing planted is the main agent
	 * declining to plant — the forest ends (§14.11).
	 */
	private async applyDecision(decision: PatrolDecision): Promise<void> {
		for (const agentID of decision.wakes) {
			const treeSeq = parseAgentId(agentID)?.treeSeq;
			const tree = Object.values(this.forest.trees).find(
				(candidate) => parseAgentId(candidate.root)?.treeSeq === treeSeq,
			);
			const agent = tree?.agents[agentID];
			if (!tree || !agent) {
				this.emit("wake", `wake skipped: unknown agent ${agentID}`);
				continue;
			}
			if (tree.dead || agent.state === "dead") {
				this.emit("wake", `wake skipped: ${agentID} is dead`);
				continue;
			}
			if (this.running.has(agentID)) {
				this.emit("wake", `wake skipped: ${agentID} is currently running (§7)`);
				continue;
			}
			if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
				this.emit("wake", `wake skipped: ${agentID} circuit open after ${agent.consecutiveFailures} failures`);
				continue;
			}
			this.emit("wake", `waking ${agentID}`);
			this.schedule(tree.root, agentID, "wake");
		}

		let planted = 0;
		for (const plant of decision.plants) {
			if (plant.kind === "leftover") {
				const seed = this.forest.leftoverSeeds?.[plant.index];
				if (seed === undefined) {
					this.emit("plant", `plant skipped: no leftover seed at index ${plant.index}`);
					continue;
				}
				const result = await this.admitSeed(seed);
				if (!result.ok) {
					if (result.reason !== "live-tree-capacity") await this.removeLeftoverSeed(plant.index);
					this.emit(
						"plant",
						result.reason === "live-tree-capacity"
							? `leftover [${plant.index}] "${seed.title}" retained after transient live-tree capacity refusal`
							: `leftover [${plant.index}] "${seed.title}" discarded after permanent ${result.reason} refusal`,
					);
					continue;
				}
				await this.removeLeftoverSeed(plant.index);
				planted++;
				this.emit("plant", `planted leftover [${plant.index}] as tree ${result.root}: "${seed.title}"`);
			} else {
				const root = await this.plantSeed(plant.seed);
				if (root === undefined) {
					this.emit("plant", `new seed "${plant.seed.title}" refused (live-tree budget or duplicate)`);
					continue;
				}
				planted++;
				this.emit("plant", `planted new seed as tree ${root}: "${plant.seed.title}"`);
			}
		}

		// §14.9/F12: an unanswered operator queue blocks every finish path —
		// the run owes the operator a decision and must not end. F13/F14
		// multi-slot: an exhausted finish is still allowed with open slots; the
		// emit notes the per-tree confirmation progress.
		const operatorPending = (this.forest.pendingFlags ?? []).length > 0;
		const slotNote = this.multiSlotMode()
			? ` — flag slots by tree: ${Object.keys(this.forest.trees)
					.map(
						(root) =>
							`${root} ${this.filledSlotNames(root).length}/${this.flagAuto() ? "auto" : this.flagCount()}`,
					)
					.join(", ")}`
			: "";
		if (decision.finish) {
			if (operatorPending) {
				this.emit("finish", "finish refused: a flag candidate awaits operator confirmation (§14.9/F12)");
			} else if (this.allTreesDeadAndQuiet()) {
				this.finished = true;
				this.emit("finish", `main agent declines to plant more — the forest is exhausted (§14.11)${slotNote}`);
			} else {
				this.emit("finish", "finish ignored: trees are still alive (§14.11)");
			}
		} else if (!operatorPending && planted === 0 && this.allTreesDeadAndQuiet()) {
			this.finished = true;
			this.emit("finish", `all trees dead and nothing planted — the forest is exhausted (§14.11)${slotNote}`);
		}
		if (decision.note) this.emit("patrol", `main-agent note: ${decision.note}`);
	}

	/** Persist the leftover-seed list (the run record's planting backlog, §3.1). */
	private async setLeftoverSeeds(leftovers: readonly SeedProposal[]): Promise<void> {
		await this.apply(async () => {
			this.forest = { ...this.forest, leftoverSeeds: leftovers };
			await this.deps.store.saveForest(this.forest);
		});
	}

	private async removeLeftoverSeed(index: number): Promise<void> {
		await this.apply(async () => {
			const leftovers = this.forest.leftoverSeeds ?? [];
			this.forest = { ...this.forest, leftoverSeeds: leftovers.filter((_, i) => i !== index) };
			await this.deps.store.saveForest(this.forest);
		});
	}

	// -- user-initiated revival (§5.6, §14.19) -------------------------------------

	/**
	 * The §5.6 user revival entry (the input layer's `revive <recordID>
	 * <reason>` lands here, §14.19): validate against the record, flip it back
	 * to alive through `reviveIdea`, and wake the owner with a revival-resume
	 * turn. Seed-idea revival un-archives the tree and resumes patrol
	 * coverage. Unknown or alive records are rejected with an explanation.
	 */
	async revive(recordID: string, reason: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — revival is no longer possible" };
		const treeSeq = parseRecordId(recordID)?.treeSeq;
		const tree = Object.values(this.forest.trees).find(
			(candidate) => parseAgentId(candidate.root)?.treeSeq === treeSeq,
		);
		if (!tree || treeSeq === undefined) {
			return { ok: false, error: `unknown record "${recordID}" — no tree carries it` };
		}
		const owner = ownerOfIdea(tree, recordID);
		let revivedTree: Tree | undefined;
		try {
			await this.apply(async () => {
				// revive the CURRENT tree state, not the pre-apply snapshot
				const current = this.forest.trees[tree.root] ?? tree;
				const next = reviveIdea(current, recordID, reason, this.now());
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
				await this.persist(next);
				revivedTree = next;
			});
		} catch (error) {
			return { ok: false, error: (error as Error).message };
		}
		if (owner) {
			if ((revivedTree ?? tree).dead) {
				this.emit(
					"revive",
					`${recordID} revived; tree ${tree.root} stays archived — revive its seed idea ${tree.seedIdea} to resume the tree (§5.6)`,
				);
			} else {
				this.schedule(tree.root, owner.id, "revive", reason);
				this.emit("revive", `${recordID} revived (reason: ${reason}); ${owner.id} woken to resume the chain`);
			}
		} else {
			this.emit("revive", `${recordID} revived (reason: ${reason}); no live agent owns it — nothing to wake`);
		}
		this.poke();
		return { ok: true };
	}

	/** Queue the same wake turn used by patrol, attributed to a manual action. */
	async wake(agentID: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — wake is no longer possible" };
		const tree = Object.values(this.forest.trees).find((candidate) => candidate.agents[agentID] !== undefined);
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return { ok: false, error: `unknown agent "${agentID}"` };
		if (tree.dead || agent.state === "dead") return { ok: false, error: `${agentID} is dead` };
		if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
			const error = `${agentID} circuit open after ${agent.consecutiveFailures} consecutive failures`;
			this.emit("wake", `manual wake refused: ${error}`);
			return { ok: false, error };
		}
		if (this.running.has(agentID)) return { ok: false, error: `${agentID} is currently running` };
		this.schedule(tree.root, agentID, "wake", "Manual wake requested from the web control plane.");
		this.emit("wake", `manually waking ${agentID}`);
		this.poke();
		return { ok: true };
	}

	async steer(text: string, tree?: string): Promise<{ ok: boolean; error?: string; directionId?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — steering is no longer possible" };
		const direction = text.trim();
		if (direction === "") return { ok: false, error: "direction must be non-empty" };
		if (tree !== undefined && this.forest.trees[tree] === undefined)
			return { ok: false, error: `unknown tree "${tree}"` };
		let id = "";
		await this.apply(async () => {
			id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
			this.forest = {
				...this.forest,
				directions: [
					...(this.forest.directions ?? []),
					{ id, text: direction, ...(tree ? { tree } : {}), at: this.now() },
				],
			};
			await this.deps.store.saveForest(this.forest);
		});
		for (const targetTree of Object.values(this.forest.trees)) {
			if (targetTree.dead || (tree !== undefined && targetTree.root !== tree)) continue;
			const target = wakeTarget(targetTree, this.budgets.maxConsecutiveAgentFailures);
			if (target !== undefined)
				this.schedule(targetTree.root, target, "wake", `Operator direction ${id}: ${direction}`);
		}
		this.emit("steer", `${id} applied${tree ? ` to ${tree}` : " globally"}: ${direction}`);
		this.poke();
		return { ok: true, directionId: id };
	}

	async resolveHardWall(
		action: "continue" | "steer" | "abort",
		direction?: string,
	): Promise<{ ok: boolean; error?: string }> {
		const active = [...(this.forest.hardWalls ?? [])].reverse().find((entry) => entry.status === "active");
		if (active === undefined) return { ok: false, error: "no active hard wall" };
		if (action === "steer" && (direction === undefined || direction.trim() === "")) {
			return { ok: false, error: "steer requires a non-empty direction" };
		}
		await this.apply(async () => {
			this.forest = {
				...this.forest,
				hardWalls: (this.forest.hardWalls ?? []).map((entry) =>
					entry.signature === active.signature
						? {
								...entry,
								status: action === "continue" ? "continued" : action === "steer" ? "steered" : "aborted",
								...(direction ? { direction: direction.trim() } : {}),
							}
						: entry,
				),
				campaign: {
					phase: action === "abort" ? "aborted" : "running",
					changedAt: this.now(),
					reason: `hard wall ${active.signature}: ${action}`,
				},
			};
			await this.deps.store.saveForest(this.forest);
		});
		if (action === "abort") {
			this.endReason = "aborted";
			this.finished = true;
			this.emit("finish", `operator aborted at hard wall ${active.signature}`);
		} else {
			this.paused = false;
			if (action === "steer") await this.steer(direction ?? "");
			this.emit("patrol", `hard wall ${active.signature} resolved: ${action}`);
			this.pump();
		}
		this.poke();
		return { ok: true };
	}

	/**
	 * F15: operator shutdown — kill one agent and its whole descendant
	 * subtree. In-flight turns are aborted and queued turns dropped first,
	 * then the ideas flip leaf-first (killIdea's childrenDead guard demands
	 * post-order), which flips every subtree agent's state to dead. Killing
	 * the root kills the seed idea and with it the tree (§5.4). A turn
	 * landing after the shutdown can neither resurrect the agent (the
	 * failure/waiting landing paths respect the dead idea) nor spawn children
	 * from it. Every killed record can be brought back individually with
	 * revive (§5.6) — the cascade never deletes anything.
	 */
	async killAgent(agentID: string): Promise<{ ok: boolean; killed?: string[]; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — shutdown is no longer possible" };
		const tree = Object.values(this.forest.trees).find((candidate) => candidate.agents[agentID] !== undefined);
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return { ok: false, error: `unknown agent "${agentID}"` };
		if (tree.dead || agent.state === "dead") return { ok: false, error: `${agentID} is already dead` };
		const subtree: string[] = [];
		const collect = (id: string): void => {
			subtree.push(id);
			for (const child of tree.agents[id]?.children ?? []) collect(child);
		};
		collect(agentID);
		const doomed = new Set(subtree);
		for (const id of subtree) this.deps.runner.shutdown(id);
		for (let i = this.queue.length - 1; i >= 0; i--) {
			const turn = this.queue[i];
			if (doomed.has(turn.agentID)) {
				this.queuedAgents.delete(turn.agentID);
				this.queue.splice(i, 1);
			}
		}
		this.checkQuiescence(); // the dropped turns may have been the last ones
		await this.apply(async () => {
			let current = this.forest.trees[tree.root] ?? tree;
			for (const id of [...subtree].reverse()) {
				const ideaID = current.agents[id]?.ideaRecord;
				if (ideaID === undefined || ideaDead(current, ideaID)) continue;
				current = killIdea(current, ideaID, { reason: "operator shutdown", evidence: [], at: this.now() });
			}
			for (const id of subtree) {
				this.forest = releaseAgentClaims(this.forest, id, this.now(), "operator shutdown");
			}
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [current.root]: current } };
			await this.persist(current);
		});
		const descendants = subtree.length - 1;
		this.emit(
			"kill",
			`operator shut down ${agentID}${descendants > 0 ? ` (+${descendants} descendants)` : ""}: ${subtree.join(", ")}`,
		);
		this.poke();
		return { ok: true, killed: subtree };
	}

	// -- the operator flag queue (§14.9/F12) --------------------------------------

	/**
	 * The scope flag template, checked once: a template that does not compile
	 * warns ONCE (not per record) and then fails every candidate at the gate.
	 */
	private flagTemplate(): string | undefined {
		const template = this.deps.scope.flagTemplate;
		if (template === undefined) return undefined;
		if (!this.flagTemplateWarned) {
			try {
				new RegExp(`^(?:${template})$`);
			} catch {
				this.flagTemplateWarned = true;
				this.emit(
					"flag",
					`warning: the scope flag template /${template}/ does not compile — every candidate fails the gate`,
				);
			}
		}
		return template;
	}

	// -- F13 multi-slot flag helpers -------------------------------------------

	/** F13: the number of operator-confirmed flag slots this run collects. */
	private flagCount(): number {
		return this.deps.scope.flagCount ?? 1;
	}

	/**
	 * F25: flagCount 0 = auto — open-ended per-tree slots (free-form names,
	 * engine-assigned flagN when undeclared); a confirmation never halts the
	 * run, the operator ends it (abort) when enough flags are collected.
	 */
	private flagAuto(): boolean {
		return this.flagCount() === 0;
	}

	/** F13/F14/F25: multi-slot behavior — fixed flag1..flagN per tree, or auto open-ended. */
	private multiSlotMode(): boolean {
		return this.flagAuto() || this.flagCount() > 1;
	}

	/** The slot names for this run: ["flag1", …, "flagN"] (same namespace per tree). */
	private slotNames(): string[] {
		return Array.from({ length: this.flagCount() }, (_, index) => `flag${index + 1}`);
	}

	/** F14: slots live in a PER-TREE namespace — uniqueness is (tree, slot). */
	private filledSlotNames(tree: string): string[] {
		return (this.forest.flagSlots ?? []).filter((entry) => entry.tree === tree).map((entry) => entry.slot);
	}

	/** Slots of one tree still awaiting an operator confirmation. */
	private openSlots(tree: string): string[] {
		const filled = new Set(this.filledSlotNames(tree));
		return this.slotNames().filter((slot) => !filled.has(slot));
	}

	/** F14 multi-slot mode only: every slot of one tree is operator-confirmed. F25 auto: never complete. */
	private treeSlotsComplete(tree: string): boolean {
		if (this.flagAuto()) return false;
		return this.flagCount() > 1 && this.openSlots(tree).length === 0;
	}

	/** F14: every tree in the forest has all of its slots operator-confirmed. F25 auto: never complete. */
	private allTreesSlotsComplete(): boolean {
		if (this.flagAuto() || this.flagCount() <= 1) return false;
		const roots = Object.keys(this.forest.trees);
		return roots.length > 0 && roots.every((root) => this.treeSlotsComplete(root));
	}

	private recordFlagVerification(recordId: string, tree: string, status: "passed" | "failed", reason?: string): void {
		if ((this.forest.flagVerifications ?? []).some((entry) => entry.recordId === recordId)) return;
		this.forest = {
			...this.forest,
			flagVerifications: [
				...(this.forest.flagVerifications ?? []),
				{ recordId, tree, status, ...(reason !== undefined ? { reason } : {}), at: this.now() },
			],
		};
	}

	/** F20: true when some direction already names this candidate (anti-spam). */
	private directionMentions(candidate: string): boolean {
		return (this.forest.directions ?? []).some((entry) => entry.text.includes(candidate));
	}

	/**
	 * F20: append an engine-authored steering direction to one tree and wake
	 * it. Runs INSIDE applyOutcome's apply() critical section, so this never
	 * goes through steer() (which would re-enter apply and deadlock); the
	 * direction carries seededAt so the main agent's reseeding pass (which
	 * only picks up directions with seededAt undefined) leaves it alone. The
	 * forest is persisted by applyOutcome's persist call right after.
	 */
	private appendSightingDirection(tree: Tree, text: string): void {
		const id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
		this.forest = {
			...this.forest,
			directions: [
				...(this.forest.directions ?? []),
				{ id, text, tree: tree.root, at: this.now(), seededAt: this.now() },
			],
		};
		if (tree.dead) return;
		const target = wakeTarget(tree, this.budgets.maxConsecutiveAgentFailures);
		if (target !== undefined) this.schedule(tree.root, target, "wake", `flag sighting ${id}`);
	}

	/**
	 * F26: the first live agent (any tree) holding an idea of `purpose` for the
	 * given target — the dedup guard for confirm-flag derivation. Waiting and
	 * active agents count; failed agents still hold their (alive) idea; dead
	 * agents release the slot.
	 */
	private liveDerivedAgent(purpose: IdeaPurpose, target: string, port?: string): string | undefined {
		for (const tree of Object.values(this.forest.trees)) {
			if (tree.dead) continue;
			for (const agent of Object.values(tree.agents)) {
				if (agent.state === "dead") continue;
				const idea = ideaOf(tree.records[agent.ideaRecord]);
				if (
					idea?.purpose === purpose &&
					idea.target !== undefined &&
					idea.port === port &&
					targetsShareHost(this.forest.targets ?? [], idea.target, target)
				) {
					return agent.id;
				}
			}
		}
		return undefined;
	}

	/**
	 * F26: an internal lead visible from a tree's foothold — the newest
	 * asset/service/route fact naming an IP that is neither the confirmed
	 * target nor already on the ledger. Requires a real foothold first (an
	 * access/session fact from this tree); without one there is nothing to
	 * pivot from. Returns undefined when there is no new lead.
	 */
	private internalLeadFor(tree: Tree, confirmedTarget: string): { target: string; via: string } | undefined {
		const facts = this.forest.sharedFacts ?? [];
		const hasFoothold = facts.some(
			(fact) =>
				fact.tree === tree.root && (fact.payload.factType === "access" || fact.payload.factType === "session"),
		);
		if (!hasFoothold) return undefined;
		const confirmedHost = targetKeyOf(confirmedTarget).split("|")[0];
		const seen = new Set(
			(this.forest.targets ?? []).map((entry) => targetKeyOf(entry.target, entry.port).split("|")[0]),
		);
		seen.add(confirmedHost);
		const lead = [...facts]
			.sort((a, b) => b.ts - a.ts)
			.find((fact) => {
				if (!["asset", "service", "route"].includes(fact.payload.factType)) return false;
				const host = fact.payload.address ?? fact.payload.asset ?? fact.payload.to ?? "";
				const match = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(host);
				return match?.[1] !== undefined && !seen.has(match[1].toLowerCase());
			});
		if (lead === undefined) return undefined;
		const host = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(
			lead.payload.address ?? lead.payload.asset ?? lead.payload.to ?? "",
		);
		if (host?.[1] === undefined) return undefined;
		return { target: host[1], via: `${lead.tree}/${lead.recordId}` };
	}

	/**
	 * F27: the first live tree planted as the lateral/post-exploitation base for
	 * `host` (its seed idea carries purpose "lateral" + target) — the dedup
	 * guard for access-driven tree planting. Dead trees release the slot.
	 */
	private lateralTreeFor(host: string): string | undefined {
		for (const tree of Object.values(this.forest.trees)) {
			if (tree.dead) continue;
			const seed = ideaOf(tree.records[tree.seedIdea]);
			if (seed?.purpose !== "lateral" || seed.target === undefined) continue;
			if (targetsShareHost(this.forest.targets ?? [], seed.target, host)) return tree.root;
		}
		return undefined;
	}

	/**
	 * F26: engine-authored derivation spawn — merge an idea record under
	 * `parent` (authored in the parent's name, parentStep satisfied) and spawn
	 * its child agent, all budget-guarded by admitChild. Runs INSIDE an apply
	 * critical section; the caller schedules the returned child afterwards.
	 */
	private async deriveSpawn(
		tree: Tree,
		parent: TreeAgent,
		idea: {
			title: string;
			prompt: string;
			target?: string;
			port?: string;
			purpose: IdeaPurpose;
			discoveredVia?: string;
		},
	): Promise<{ tree: Tree; childID: string } | undefined> {
		const childID = this.admitChild(tree, parent);
		if (childID === undefined) return undefined;
		const parentStep = ideaOf(tree.records[parent.ideaRecord])?.title ?? "";
		const seq = Object.keys(tree.records).reduce((max, id) => Math.max(max, parseRecordId(id)?.recordSeq ?? 0), 0);
		const ideaRecord: BlackboardRecord = {
			id: recordId(parseAgentId(tree.root)?.treeSeq ?? 0, seq + 1),
			tree: tree.root,
			lineage: parent.lineage,
			author: parent.id,
			kind: "idea",
			ts: this.now(),
			refs: [],
			payload: {
				title: idea.title,
				prompt: idea.prompt,
				fingerprint: normalizeIdeaKey(idea.title + idea.prompt),
				parentStep,
				status: "alive",
				...(idea.target !== undefined ? { target: idea.target } : {}),
				...(idea.port !== undefined ? { port: idea.port } : {}),
				purpose: idea.purpose,
			} satisfies IdeaPayload as unknown as Record<string, unknown>,
		};
		let next = mergeRecords(tree, [ideaRecord]);
		if (next.records[ideaRecord.id] === undefined) return undefined; // rejected (duplicate fingerprint etc.)
		let targetWasNew = false;
		if (idea.target !== undefined) {
			const ref = { target: idea.target, ...(idea.port !== undefined ? { port: idea.port } : {}) };
			targetWasNew = findTarget(this.forest.targets ?? [], ref.target, ref.port) === undefined;
			const claim = this.claimWorkTarget(this.forest, ref, childID, idea.purpose, idea.discoveredVia, parent.id);
			if (!claim.acquired) {
				this.emit(
					"plant",
					`derived ${idea.purpose} child refused: ${idea.target}${idea.port !== undefined ? `:${idea.port}` : ""} unavailable (${claim.reason})`,
				);
				return undefined;
			}
			this.forest = claim.forest;
		}
		const child: TreeAgent = {
			id: childID,
			tree: next.root,
			lineage: [...parent.lineage, childID],
			parent: parent.id,
			ideaRecord: ideaRecord.id,
			children: [],
			refills: 0,
			respawns: 0,
			consecutiveFailures: 0,
			state: "waiting",
			lastTurnAt: this.now(),
		};
		next = {
			...next,
			agents: {
				...next.agents,
				[childID]: child,
				[parent.id]: { ...next.agents[parent.id], children: [...next.agents[parent.id].children, childID] },
			},
		};
		if (targetWasNew && idea.target !== undefined)
			this.emit("plant", `target ledger: ${idea.target} claimed by ${childID} (${idea.purpose})`);
		this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
		await this.persist(next);
		return { tree: next, childID };
	}

	/**
	 * F26: a duplicate submission (already confirmed / already queued) is
	 * auto-passed by the gate — steer the SUBMITTER away: append a tree
	 * direction (projection-persistent, anti-spam via directionMentions) and
	 * queue a wake so the message is read immediately instead of waiting on
	 * the patrol. The agent's idea then dies by its own exhaustion report —
	 * never a hard kill (it may hold other live work).
	 */
	private steerDuplicateSubmitter(tree: Tree, agentID: string, candidate: string, claimedWhere: string): void {
		const text =
			`The flag "${candidate}" is already claimed (${claimedWhere}) — never resubmit it. ` +
			"Move to semantically uncovered ground: target cards and claimedBy only coordinate; check the attempt ledger for a new target + service + technique + scope, " +
			"or file exhaustion for your step (with what you tried) when no open direction remains.";
		if (!this.directionMentions(candidate)) {
			const id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
			this.forest = {
				...this.forest,
				directions: [
					...(this.forest.directions ?? []),
					{ id, text, tree: tree.root, at: this.now(), seededAt: this.now() },
				],
			};
		}
		// One steering wake per (agent, candidate): an agent that resubmits the
		// same already-claimed string after being told is auto-passed silently —
		// the persistent direction stays on the blackboard for its projection.
		const key = `${agentID}|${candidate}`;
		if (this.dupSteered.has(key)) return;
		this.dupSteered.add(key);
		this.schedule(tree.root, agentID, "wake", text);
		this.emit("flag", `${agentID} steered away from the already-claimed "${candidate}"`);
	}

	/** Read-only view of the §14.9/F12 operator queue for the input layer/API. */
	flagQueue(): {
		flag?: string;
		pending: readonly PendingFlag[];
		rejected: readonly RejectedFlag[];
		flagCount: number;
		slots: readonly FlagSlot[];
		trees: readonly string[];
	} {
		return {
			...(this.forest.flag !== undefined ? { flag: this.forest.flag } : {}),
			pending: this.forest.pendingFlags ?? [],
			rejected: this.forest.rejectedFlags ?? [],
			flagCount: this.flagCount(),
			slots: this.forest.flagSlots ?? [],
			trees: Object.keys(this.forest.trees),
		};
	}

	/**
	 * §14.9/F12 stage two — the operator confirms a pending candidate. Single
	 * slot (flagCount 1): the flag is set, the queue drains, scheduling halts,
	 * and the run proceeds to the terminal phase. F13/F14 multi-slot: slots
	 * live in the candidate's TREE namespace — the target slot (argument, else
	 * the candidate's declared slot) is filled for that tree and the run KEEPS
	 * GOING; rival pendings for the same (tree, slot) are superseded (dequeued,
	 * not rejected). Only when every tree's slots are complete AND the operator
	 * queue is empty does the confirmation halt the run. F25 auto (flagCount 0):
	 * slots are open-ended, the halt block below is unreachable — the operator
	 * ends the run. Unknown records and an ended run are refused.
	 */
	async confirmFlag(recordId: string, slot?: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — confirmation is no longer possible" };
		const pending = (this.forest.pendingFlags ?? []).find((entry) => entry.recordId === recordId);
		if (pending === undefined) {
			return { ok: false, error: `no pending flag candidate for record "${recordId}"` };
		}
		if (!this.multiSlotMode()) {
			// single-slot mode: unchanged — a declared slot on the candidate is ignored
			await this.apply(async () => {
				this.forest = {
					...this.forest,
					flag: pending.candidateFlag,
					pendingFlags: (this.forest.pendingFlags ?? []).filter((entry) => entry.recordId !== recordId),
					campaign: { phase: "awaiting-operator", changedAt: this.now(), reason: `flag ${recordId} confirmed` },
				};
				await this.deps.store.saveForest(this.forest);
			});
			this.emit("flag", `operator confirmed ${recordId} — flag: ${pending.candidateFlag}`);
			this.halted = true;
			this.queue.length = 0;
			void this.deps.runner.shutdownAll();
			this.poke(); // the patrol sleeper must not doze past the operator's decision
			return { ok: true };
		}

		// F14 multi-slot mode: fill exactly one slot in the candidate's tree
		// namespace, keep the run alive. F25 auto: slot names are free-form; an
		// undeclared candidate lands on the next free flagN of its tree.
		let target = (slot !== undefined && slot.trim() !== "" ? slot.trim() : pending.slot) ?? "";
		const treeOpen = this.openSlots(pending.tree);
		if (this.flagAuto() && target === "") {
			const taken = new Set(this.filledSlotNames(pending.tree));
			let next = 1;
			while (taken.has(`flag${next}`)) next++;
			target = `flag${next}`;
		}
		if (target === "") {
			return {
				ok: false,
				error: `no flag slot given and the candidate declares none — open slots for ${pending.tree}: ${treeOpen.join(", ")}`,
			};
		}
		if (!this.flagAuto() && !this.slotNames().includes(target)) {
			return {
				ok: false,
				error: `unknown flag slot "${target}" — open slots for ${pending.tree}: ${treeOpen.join(", ")}`,
			};
		}
		if (this.filledSlotNames(pending.tree).includes(target)) {
			return {
				ok: false,
				error: `flag slot "${target}" is already filled in ${pending.tree} — open slots: ${treeOpen.join(", ")}`,
			};
		}
		// Rivals for the same (tree, slot) are superseded: dequeued WITHOUT a
		// rejection — the string stays submittable for another slot, the author
		// is not woken.
		const superseded = (this.forest.pendingFlags ?? []).filter(
			(entry) => entry.recordId !== recordId && entry.tree === pending.tree && entry.slot === target,
		);
		// F26 derivation results: scheduled after the apply critical section.
		const derivedSpawns: { tree: string; childID: string }[] = [];
		const derivedWakes: { tree: string; agentID: string; note: string }[] = [];
		await this.apply(async () => {
			const pendingFlags = (this.forest.pendingFlags ?? []).filter(
				(entry) => entry.recordId !== recordId && !(entry.tree === pending.tree && entry.slot === target),
			);
			this.forest = {
				...this.forest,
				flagSlots: [
					...(this.forest.flagSlots ?? []),
					{
						slot: target,
						flag: pending.candidateFlag,
						tree: pending.tree,
						recordId,
						...(pending.target !== undefined ? { target: pending.target } : {}),
						...(pending.port !== undefined ? { port: pending.port } : {}),
						...(pending.service !== undefined ? { service: pending.service } : {}),
						...(pending.vuln !== undefined ? { vuln: pending.vuln } : {}),
						at: this.now(),
					},
				],
				pendingFlags,
				campaign: {
					phase: pendingFlags.length > 0 ? "awaiting-operator" : "running",
					changedAt: this.now(),
					reason: `${pending.tree} ${target} confirmed`,
				},
			};
			// F26 derivation hooks — deterministic, engine-run (never the LLM's
			// call): the author pivots lateral, a re-exploration agent checks
			// the target for more flags, and a lateral agent probes any
			// internal lead the foothold exposed. The ledger's flagsConfirmed
			// increment runs AFTER the derivation so an entry created by the
			// derivation's own claim also counts this flag.
			const tree = this.forest.trees[pending.tree];
			const authorID = tree?.records[pending.recordId]?.author;
			const author = authorID !== undefined ? tree?.agents[authorID] : undefined;
			// A dead author idea is a dying branch — never graft derivation onto
			// it (a live child under a dead idea would violate forward-only growth).
			if (
				tree !== undefined &&
				!tree.dead &&
				author !== undefined &&
				author.state !== "dead" &&
				!ideaDead(tree, author.ideaRecord)
			) {
				const where = `${pending.target ?? ""}${pending.port !== undefined ? `:${pending.port}` : ""}`;
				if (
					pending.target !== undefined &&
					this.liveDerivedAgent("reexplore", pending.target, pending.port) === undefined
				) {
					// F27: flags belong to the HOST, not the port — hand the
					// re-exploration agent every access the forest already holds on
					// this host so it enumerates from inside instead of re-breaking
					// doors from zero.
					const hostKey = targetKeyOf(pending.target).split("|")[0] ?? "";
					const hostAccess = accessForHost(this.forest.access ?? [], hostKey, this.forest.targets ?? []);
					const accessNote =
						hostAccess.length > 0
							? `The forest ALREADY holds access on this host — reuse it, never re-exploit from zero:\n${hostAccess
									.map((access) => `- [${access.recordId}] ${access.accessKind}: ${access.usage}`)
									.join("\n")}\n`
							: "";
					const spawned = await this.deriveSpawn(tree, author, {
						title: `Re-explore ${where} for more flags`,
						prompt:
							`The flag "${pending.candidateFlag}" (record ${recordId}) was operator-CONFIRMED on ${where} — that ground is claimed; never resubmit that string. ` +
							`This HOST may hold MORE flags (other services, other users, privilege escalation to root, other flag file locations) — flags belong to the host, not to the port that yielded this one. ` +
							accessNote +
							`Enumerate from INSIDE wherever access exists (flag files, configs, databases, other users, local services); only sweep ports/services from outside for doors nobody entered yet. ` +
							`Submit every NEW flag you find with its own slot and soft context. ` +
							`If after genuine attempts nothing new exists, file exhaustion with the four mandatory fields listing exactly what you tried — the engine marks the target exhausted ONLY on an evidenced exhaustion report, and the claim re-opens when fresh work disproves it.`,
						target: pending.target,
						...(pending.port !== undefined ? { port: pending.port } : {}),
						purpose: "reexplore",
					});
					if (spawned !== undefined) {
						derivedSpawns.push({ tree: spawned.tree.root, childID: spawned.childID });
						this.emit(
							"flag",
							`derived re-exploration agent ${spawned.childID} for ${where} (more flags possible)`,
						);
					}
				}
				const lead = pending.target !== undefined ? this.internalLeadFor(tree, pending.target) : undefined;
				if (lead !== undefined && this.liveDerivedAgent("lateral", lead.target) === undefined) {
					const spawned = await this.deriveSpawn(tree, author, {
						title: `Lateral recon of internal host ${lead.target}`,
						prompt:
							`Your tree's foothold exposed an internal lead: ${lead.target} (surfaced by record ${lead.via}). ` +
							`Enumerate this host from your foothold: reachability, port scan, service identification, then exploitation hypotheses. ` +
							`This host is YOURS — the target ledger claims it for you; other agents steer away. ` +
							`Submit any flag it yields with slot + soft context (target ${lead.target}), and decompose follow-up children per discovered service. ` +
							`Stay inside the confirmed scope — if the host proves unreachable or out of scope, file exhaustion with what you tried.`,
						target: lead.target,
						purpose: "lateral",
						discoveredVia: lead.via,
					});
					if (spawned !== undefined) {
						derivedSpawns.push({ tree: spawned.tree.root, childID: spawned.childID });
						this.emit(
							"flag",
							`derived lateral agent ${spawned.childID} for internal lead ${lead.target} (via ${lead.via})`,
						);
					}
				}
				derivedWakes.push({
					tree: tree.root,
					agentID: author.id,
					note:
						`Your flag "${pending.candidateFlag}" was CONFIRMED on ${where !== "" ? where : "your target"}. ` +
						"Pivot now: enumerate this host's remaining services, and probe internal reachability (arp, routes, /etc/hosts, looted credentials — inside the confirmed scope). " +
						'For EVERY newly reachable host:port, decompose a child idea with its target/port set and purpose "lateral". ' +
						"Use target cards as coordination hints and the target + service + technique + scope attempt ledger as the duplicate boundary.",
				});
			}
			if (pending.target !== undefined) {
				this.forest = incrementTargetFlags(this.forest, pending.target, pending.port, this.now());
			}
			await this.deps.store.saveForest(this.forest);
		});
		for (const spawn of derivedSpawns) this.schedule(spawn.tree, spawn.childID, "task");
		for (const wake of derivedWakes) this.schedule(wake.tree, wake.agentID, "wake", wake.note);
		for (const entry of superseded) {
			this.emit(
				"flag",
				`${entry.recordId} ("${entry.candidateFlag}") superseded by ${recordId} for ${pending.tree} slot ${target} — not a rejection; the string may still earn another slot`,
			);
		}
		const trees = Object.keys(this.forest.trees);
		const completeTrees = trees.filter((root) => this.treeSlotsComplete(root)).length;
		this.emit(
			"flag",
			this.flagAuto()
				? `${pending.tree} slot ${target} confirmed (${this.filledSlotNames(pending.tree).length} filled in this tree) — auto mode: the run keeps going until you end it`
				: `${pending.tree} slot ${target} confirmed — tree ${this.filledSlotNames(pending.tree).length}/${this.flagCount()} slots filled; forest ${completeTrees}/${trees.length} trees complete`,
		);
		const queueLeft = (this.forest.pendingFlags ?? []).length;
		if (!this.allTreesSlotsComplete() || queueLeft > 0) {
			if (this.allTreesSlotsComplete() && queueLeft > 0) {
				this.emit("flag", `every tree's slots are confirmed — ${queueLeft} candidate(s) still await your decision`);
			}
			return { ok: true };
		}
		this.emit("flag", `every tree's ${this.flagCount()} flag slots confirmed — the run ends`);
		this.halted = true;
		this.queue.length = 0;
		void this.deps.runner.shutdownAll();
		this.poke(); // the patrol sleeper must not doze past the operator's decision
		return { ok: true };
	}

	/**
	 * §14.9/F12 stage two — the operator rejects a pending candidate: it moves
	 * to rejectedFlags (the same string never pends again) and the author is
	 * bounced back to work with the reason (the patrol wake validation rules:
	 * live tree, non-dead agent, never a running agent, circuit check, §7).
	 */
	async rejectFlag(recordId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — rejection is no longer possible" };
		const pending = (this.forest.pendingFlags ?? []).find((entry) => entry.recordId === recordId);
		if (pending === undefined) {
			return { ok: false, error: `no pending flag candidate for record "${recordId}"` };
		}
		const text = reason.trim() === "" ? "no reason given" : reason.trim();
		await this.apply(async () => {
			const pendingFlags = (this.forest.pendingFlags ?? []).filter((entry) => entry.recordId !== recordId);
			this.forest = {
				...this.forest,
				pendingFlags,
				rejectedFlags: [
					...(this.forest.rejectedFlags ?? []),
					{ recordId, candidateFlag: pending.candidateFlag, reason: text, at: this.now() },
				],
				campaign: {
					phase: pendingFlags.length > 0 ? "awaiting-operator" : "running",
					changedAt: this.now(),
					reason: `flag ${recordId} rejected`,
				},
			};
			await this.deps.store.saveForest(this.forest);
		});
		this.emit("flag", `operator rejected ${recordId} ("${pending.candidateFlag}"): ${text}`);
		const tree = this.forest.trees[pending.tree];
		const author = tree?.records[pending.recordId]?.author;
		const agent = author !== undefined ? tree?.agents[author] : undefined;
		if (tree === undefined || author === undefined || agent === undefined) {
			this.emit("flag", `${recordId} rejection recorded; the author is gone — nothing to wake`);
		} else if (tree.dead || agent.state === "dead") {
			this.emit("flag", `${recordId} rejection recorded; author ${author} is dead — nothing to wake`);
		} else if (this.running.has(author)) {
			this.emit("flag", `${recordId} rejection recorded; author ${author} is currently running (§7) — wake skipped`);
		} else if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
			this.emit(
				"flag",
				`${recordId} rejection recorded; author ${author} circuit open after ${agent.consecutiveFailures} failures — nothing to wake`,
			);
		} else {
			this.schedule(
				tree.root,
				author,
				"wake",
				`The operator REJECTED your flag candidate "${pending.candidateFlag}" — reason: ${text}. ` +
					"It does not count as verified. Keep working: re-examine your evidence or try a different approach.",
			);
			this.emit("flag", `${author} woken to keep working after the rejection`);
		}
		this.poke();
		return { ok: true };
	}

	/** Apply runtime budget overrides to subsequent admission and scheduling decisions. */
	async updateBudgets(overrides: Partial<Budgets>): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — budgets are read-only" };
		const budgets = { ...this.budgets, ...overrides };
		if (budgets.maxNodesPerTree > budgets.maxTotalNodes) {
			return { ok: false, error: "maxNodesPerTree cannot exceed maxTotalNodes" };
		}
		this.budgets = budgets;
		await Promise.all([this.deps.runner.updateBudgets(budgets), this.activeMainAgent?.updateBudgets(budgets)]);
		await this.apply(async () => {
			this.forest = { ...this.forest, budgets };
			await this.deps.store.saveForest(this.forest);
		});
		this.emit("patrol", "runtime budgets updated from the web control plane");
		this.pump();
		this.poke();
		return { ok: true };
	}

	// -- turn execution ---------------------------------------------------------

	private async prepareTurnWork(
		turn: ScheduledTurn,
		agent: TreeAgent,
		step: IdeaPayload | undefined,
	): Promise<PreparedTurnWork> {
		const planned = plannedAttemptRef(step, this.deps.scope.category);
		if (planned === undefined) return { allowed: true };
		const prepared = await this.apply<PreparedTurnWork>(async () => {
			const known = findTarget(this.forest.targets ?? [], planned.target, planned.port);
			const ref: TargetAttemptRef = {
				...planned,
				...(planned.service === undefined && known?.service !== undefined ? { service: known.service } : {}),
			};
			const started = tryStartTargetAttempt(
				this.forest,
				ref,
				{
					claimedBy: agent.id,
					...(step?.purpose !== undefined ? { purpose: step.purpose } : {}),
				},
				this.now(),
			);
			if (started.acquired && started.attempt !== undefined) {
				this.forest = started.forest;
				await this.deps.store.saveForest(this.forest);
				return { allowed: true as const, fingerprint: started.attempt.fingerprint };
			}
			if (
				(started.reason === "covered-negative" || started.reason === "covered-positive") &&
				started.attempt?.claimedBy === agent.id
			) {
				// A durable session may need another slice after its own result (for
				// example, enumerate after a successful foothold). Cross-agent repeats
				// are suppressed below; the original owner may continue without
				// overwriting its evidence-backed coverage record.
				await this.deps.store.saveForest(this.forest);
				return { allowed: true as const };
			}

			const terminal =
				started.reason === "covered-negative" ||
				started.reason === "covered-positive" ||
				started.reason === "target-terminal";
			let killed = false;
			let next = this.forest.trees[turn.tree];
			if (
				terminal &&
				next !== undefined &&
				!ideaDead(next, agent.ideaRecord) &&
				childrenDead(next, agent.ideaRecord)
			) {
				const evidence = started.attempt?.evidence ?? started.attempt?.negative?.evidence ?? [];
				next = killIdea(next, agent.ideaRecord, {
					reason: `semantic attempt already covered (${started.reason})`,
					evidence,
					at: this.now(),
				});
				killed = true;
			}
			this.forest = releaseAgentClaims(this.forest, agent.id, this.now(), `turn skipped: ${started.reason}`);
			if (next !== undefined) {
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
				await this.persist(next);
			} else {
				await this.deps.store.saveForest(this.forest);
			}
			this.emit(
				"turn",
				`${agent.id} skipped covered/in-flight semantic attempt ${ref.technique} on ${ref.target}${ref.port !== undefined ? `:${ref.port}` : ""} (${started.reason})`,
			);
			return {
				allowed: false as const,
				...(killed
					? { parentIdea: next === undefined ? undefined : this.parentIdeaOf(next, agent.ideaRecord) }
					: {}),
			};
		});
		const parentIdea = prepared.parentIdea;
		if (parentIdea !== undefined) {
			await this.apply(() => {
				const current = this.forest.trees[turn.tree];
				return current === undefined ? undefined : this.driveDeath(current, parentIdea);
			});
		}
		return prepared;
	}

	private async executeTurn(turn: ScheduledTurn): Promise<void> {
		const tree = this.forest.trees[turn.tree];
		const agent = tree?.agents[turn.agentID];
		if (!tree || !agent || tree.dead || agent.state === "dead") return;
		// Failed agents are only eligible for wake/revive turns (§14.14: the
		// main agent may wake a blocked agent; the wake resets it to active).
		if (agent.state === "failed" && turn.kind !== "wake" && turn.kind !== "revive") return;

		const step = ideaOf(tree.records[agent.ideaRecord]);
		const prepared = await this.prepareTurnWork(turn, agent, step);
		if (!prepared.allowed) return;
		const projection = projectionFor(tree, agent.id, DEFAULT_PROJECTION_CAPS, this.forest);
		// F17: re-ensure the agent's scratch directory every turn (idempotent;
		// the harness creation point creates it first).
		await mkdir(agentWorkDir(this.deps.store.run.runDir, agent.id), { recursive: true });
		// F14: multi-slot turns carry the forest's claimed attack surface so
		// agents steer away from earned ground; single-slot prompts stay
		// byte-identical to the pre-F14 shape.
		const claimed = this.multiSlotMode() ? claimedSurfaceLines(this.forest) : [];
		const ctx = {
			agent,
			stepTitle: step?.title ?? agent.ideaRecord,
			stepPrompt: step?.prompt ?? "",
			projection,
			depthLeft: this.budgets.maxDepth - agent.lineage.length,
			ideasPerTurn: this.budgets.maxIdeasPerTurn,
			claimed,
		};
		const promptText =
			turn.kind === "refill"
				? renderRefillTurn(ctx, this.budgets.maxRefillsPerIdea - agent.refills, turn.note)
				: turn.kind === "wake" || turn.kind === "continue"
					? renderWakeTurn(ctx, turn.note ?? "Your chain stalled — no new records within the patrol window.")
					: turn.kind === "revive"
						? renderRevivalResumeTurn(ctx, turn.note ?? "the user revived your step")
						: renderTaskTurn(ctx);

		await this.apply(async () => {
			await this.updateAgent(turn.tree, turn.agentID, { state: "active", lastTurnAt: this.now() });
		});
		const validateSubmission: ValidateSubmission = (details) => {
			const currentTree = this.forest.trees[turn.tree] ?? tree;
			const expectedProofSource = categoryProtocol(this.deps.scope).proofSource;
			const normalized = normalizeTurnOutput(details, {
				tree: currentTree,
				author: agent.id,
				lineage: agent.lineage,
				now: this.now(),
			});
			const rejections = normalized.rejected.map((entry) => `${entry.collection}[${entry.index}]: ${entry.reason}`);
			if (!normalized.ok) rejections.unshift(normalized.reason);
			const synthesisRefs = new Set(
				turn.kind === "refill" ? synthesisEvidence(currentTree, agent.id).map((record) => record.id) : [],
			);
			const submittedIdeas = normalized.records.filter((record) => record.kind === "idea");
			if (turn.kind === "refill" && submittedIdeas.length > 1) {
				rejections.push("synthesis turn may submit at most one idea");
			}
			const batchFingerprints = new Set<string>();
			// Records accepted earlier in this submission resolve as evidence for
			// later ones — output.ts files {quote} evidence as fresh observation
			// records positioned just before the fact that cites them.
			const batchRecords = new Map<string, BlackboardRecord>();
			for (const record of normalized.records) {
				if (record.kind === "exhaustion") continue;
				if (record.kind === "flag" && record.payload.source !== expectedProofSource) {
					rejections.push(`flag ${record.id}: proof source must be "${expectedProofSource}" for this challenge`);
					continue;
				}
				const problem = validateRecord(currentTree, record, batchFingerprints, batchRecords);
				if (problem) {
					rejections.push(`${record.kind} ${record.id}: ${problem}`);
					continue;
				}
				batchRecords.set(record.id, record);
				if (record.kind === "idea") {
					if (turn.kind === "refill" && record.refs.length === 0) {
						rejections.push(`idea ${record.id}: synthesis idea must cite descendant-chain evidence`);
						continue;
					}
					if (turn.kind === "refill" && record.refs.some((ref) => !synthesisRefs.has(ref))) {
						rejections.push(`idea ${record.id}: synthesis evidence must come from the author's descendant chain`);
						continue;
					}
					const fingerprint = String(record.payload.fingerprint ?? "");
					if (fingerprint) batchFingerprints.add(fingerprint);
				}
			}
			return { rejections };
		};
		this.guardedToolAttempts.set(agent.id, new Set());
		const { outcome, respawns } = await (async () => {
			try {
				return await this.deps.runner.runAgentTurn(agent, promptText, undefined, validateSubmission);
			} finally {
				this.guardedToolAttempts.delete(agent.id);
			}
		})();
		await this.apply(() => this.applyOutcome(turn, agent.id, outcome, respawns, prepared.fingerprint));
		// F27: plant access-driven lateral trees OUTSIDE the apply critical
		// section (plantSeed re-enters apply; calling it inside would deadlock).
		const lateralSeeds = this.pendingLateralSeeds.splice(0);
		for (const seed of lateralSeeds) {
			const root = await this.plantSeed(seed);
			this.emit(
				"plant",
				root !== undefined
					? `lateral tree ${root} planted for OWNED host ${seed.target} (enters via persisted access)`
					: `lateral tree for ${seed.target} refused by admission (budget/duplicate)`,
			);
		}
	}

	/** Serialized in-memory mutation (mirrors the store's merge queue, §14.13). */
	private apply<T>(fn: () => T | Promise<T>): Promise<T> {
		const result = this.applyChain.then(fn);
		this.applyChain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async updateAgent(treeID: string, agentID: string, patch: Partial<TreeAgent>): Promise<void> {
		const tree = this.forest.trees[treeID];
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return;
		const next: Tree = { ...tree, agents: { ...tree.agents, [agentID]: { ...agent, ...patch } } };
		this.forest = { ...this.forest, trees: { ...this.forest.trees, [treeID]: next } };
		await this.persist(next);
	}

	private async persist(tree: Tree): Promise<void> {
		const forest = this.forest;
		await this.deps.store.mutate(async ({ saveTree, saveForest }) => {
			await saveTree(tree);
			await saveForest(forest);
		});
	}

	// -- outcome handling -------------------------------------------------------

	/**
	 * F28: watch every records turn for worker-outage tool errors. Three
	 * consecutive turns carrying a dead-worker bash result announce a
	 * forest-wide infra outage (a direction into every live tree + a patrol
	 * line); the first clean turn after an outage announces recovery. While
	 * the outage is active, exhaustion reports blaming it cannot kill ideas
	 * (bounded by INFRA_OUTAGE_GUARD_MS so a never-recovering worker cannot
	 * keep the forest alive forever).
	 */
	private trackWorkerInfra(outcome: Extract<TurnOutcome, { type: "records" }>): void {
		if (!turnHasWorkerInfraError(outcome.toolEvidence)) {
			// Recovery is announced only on POSITIVE proof (a bash call actually
			// succeeded); a turn that never touched bash leaves the state alone.
			if (outcome.toolEvidence.some((event) => event.tool === "bash" && !event.isError)) {
				this.workerInfraStreak = 0;
				if (this.infraOutageSince !== undefined) {
					this.infraOutageSince = undefined;
					this.emit("patrol", INFRA_RECOVERY_LINE);
				}
			}
			return;
		}
		this.workerInfraStreak += 1;
		if (this.workerInfraStreak < 3 || this.infraOutageSince !== undefined) return;
		this.infraOutageSince = this.now();
		this.emit(
			"patrol",
			"INFRA OUTAGE suspected: bash tool-worker failing across agents — trees steered to retry with backoff, exhaustion-by-outage suspended",
		);
		for (const tree of Object.values(this.forest.trees)) {
			if (tree.dead) continue;
			const id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
			this.forest = {
				...this.forest,
				directions: [
					...(this.forest.directions ?? []),
					{ id, text: INFRA_OUTAGE_DIRECTION, tree: tree.root, at: this.now(), seededAt: this.now() },
				],
			};
		}
	}

	/** F28: an exhaustion report blaming an ACTIVE, recent infra outage must not kill its idea. */
	private exhaustionBlockedByOutage(exhaustion: BlackboardRecord): boolean {
		if (this.infraOutageSince === undefined) return false;
		if (this.now() - this.infraOutageSince > INFRA_OUTAGE_GUARD_MS) return false;
		return citesWorkerInfra(JSON.stringify(exhaustion.payload));
	}

	private async applyOutcome(
		turn: ScheduledTurn,
		agentID: string,
		outcome: TurnOutcome,
		respawns: number,
		plannedAttemptFingerprint?: string,
	): Promise<void> {
		const tree = this.forest.trees[turn.tree];
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return;
		const step = ideaOf(tree.records[agent.ideaRecord]);
		if (turn.kind !== "continue") this.autoContinuations.delete(agentID);

		if (outcome.type !== "records") {
			// §14.14 final state: the idea stays alive but blocked; the agent is
			// marked failed and surfaces in the patrol digest (F4). Failure is
			// not exhaustion (§5.5) — no status flip. F15: a turn landing after
			// an operator shutdown must not flip the dead agent back to failed.
			const consecutiveFailures = agent.consecutiveFailures + 1;
			this.forest = releaseAgentClaims(this.forest, agentID, this.now(), outcome.reason);
			await this.updateAgent(turn.tree, agentID, {
				state: ideaDead(tree, agent.ideaRecord) ? "dead" : "failed",
				respawns: agent.respawns + respawns,
				consecutiveFailures,
				lastTurnAt: this.now(),
			});
			if (consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
				this.emit("wake", `${agentID} circuit open after ${consecutiveFailures} consecutive failures`);
			}
			return;
		}
		for (const rejection of outcome.rejections) {
			this.emit("rejection", `${agentID}: ${rejection}`);
		}
		this.trackWorkerInfra(outcome);

		const normalized = normalizeTurnOutput(outcome.details, {
			tree,
			author: agentID,
			lineage: agent.lineage,
			now: this.now(),
		});
		const action = normalized.ok ? normalized.action : "executed";
		let nextRecordSeq = [...Object.keys(tree.records), ...normalized.records.map((record) => record.id)].reduce(
			(max, id) => Math.max(max, parseRecordId(id)?.recordSeq ?? 0),
			0,
		);
		const capturedToolRecords: BlackboardRecord[] = outcome.toolEvidence.map((evidence) => ({
			id: recordId(parseAgentId(tree.root)?.treeSeq ?? 0, ++nextRecordSeq),
			tree: tree.root,
			lineage: agent.lineage,
			author: agentID,
			kind: "tool-evidence",
			ts: this.now(),
			refs: [],
			payload: { ...evidence },
		}));
		let records = [...normalized.records, ...capturedToolRecords];
		if (!normalized.ok && normalized.records.length === 0) {
			const consecutiveFailures = agent.consecutiveFailures + 1;
			let evidenceTree = mergeRecords(tree, capturedToolRecords);
			evidenceTree = {
				...evidenceTree,
				agents: {
					...evidenceTree.agents,
					[agentID]: {
						...evidenceTree.agents[agentID],
						state: ideaDead(evidenceTree, agent.ideaRecord) ? "dead" : "failed",
						respawns: agent.respawns + respawns,
						consecutiveFailures,
						lastTurnAt: this.now(),
					},
				},
			};
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [evidenceTree.root]: evidenceTree } };
			this.completePlannedAttempt(
				plannedAttemptFingerprint,
				agentID,
				"executed",
				evidenceTree,
				capturedToolRecords,
				outcome.toolEvidence,
			);
			this.recordToolAttempts(step, agentID, outcome.toolEvidence, capturedToolRecords);
			this.forest = releaseAgentClaims(this.forest, agentID, this.now(), "turn produced no valid records");
			await this.persist(evidenceTree);
			this.emit(
				"turn",
				`${agentID} preserved ${capturedToolRecords.length} tool evidence record(s) before rejecting an invalid submission`,
			);
			if (consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
				this.emit("wake", `${agentID} circuit open after ${consecutiveFailures} consecutive failures`);
			}
			return;
		}
		if (turn.kind === "refill") {
			const allowedRefs = new Set(synthesisEvidence(tree, agentID).map((record) => record.id));
			let acceptedSynthesisIdea = false;
			records = records.filter((record) => {
				if (record.kind !== "idea") return true;
				if (acceptedSynthesisIdea || record.refs.length === 0 || record.refs.some((ref) => !allowedRefs.has(ref))) {
					return false;
				}
				acceptedSynthesisIdea = true;
				return true;
			});
		}

		let next = tree;
		if (action === "exhausted") {
			// §5.1: a valid exhaustion report doubles as a "no new idea" answer —
			// flip the reporter's idea FIRST (childrenDead is the guard), so the
			// upward report then merges legally (§5.3). The guard must also see
			// ideas proposed in the SAME payload: they extend this agent's own
			// step, so they are live children — a self-contradicting
			// "exhausted + new idea" turn must not flip (the tree would die with
			// the child spawned-but-never-scheduled). With no flip, the
			// exhaustion record is skipped at merge by the §5.3 upward rule and
			// the new child is spawned instead.
			const ownIdea = agent.ideaRecord;
			const exhaustion = records.find((record) => record.kind === "exhaustion");
			const proposesLiveChild = records.some(
				(record) => record.kind === "idea" && record.author === agentID && ideaOf(record)?.status === "alive",
			);
			// F28: exhaustion that blames an active worker outage is deferred —
			// the idea stays alive and the agent retries after the worker heals.
			if (
				!proposesLiveChild &&
				!ideaDead(next, ownIdea) &&
				childrenDead(next, ownIdea) &&
				exhaustion &&
				!this.exhaustionBlockedByOutage(exhaustion)
			) {
				const evidence = this.deathEvidence(next, ownIdea, exhaustion.id);
				next = killIdea(next, ownIdea, { reason: "agent exhausted: no new idea", evidence, at: this.now() });
			}
		}

		const before = next;
		next = mergeRecords(next, records);
		// F26: capture the fact registry before promotion so NEW foothold facts
		// (access/session/credential) published this turn can bounce the author
		// straight back to depth work — a milestone, not the end (same wake
		// pattern as the gate-passed flag continuation).
		const factKeysBefore = new Set((this.forest.sharedFacts ?? []).map((fact) => fact.key));
		this.forest = promoteSharedFacts(this.forest, next, records);
		const newFacts = (this.forest.sharedFacts ?? []).filter((fact) => !factKeysBefore.has(fact.key));
		this.advancePhases(newFacts);
		this.completePlannedAttempt(plannedAttemptFingerprint, agentID, action, next, records, outcome.toolEvidence);
		this.recordToolAttempts(step, agentID, outcome.toolEvidence, capturedToolRecords);
		const plannedAttempt = (this.forest.targetAttempts ?? []).find(
			(attempt) => attempt.fingerprint === plannedAttemptFingerprint,
		);
		if (
			action === "exhausted" &&
			ideaDead(next, agent.ideaRecord) &&
			step?.purpose === "reexplore" &&
			step.target !== undefined &&
			plannedAttempt?.outcome === "negative"
		) {
			this.forest = markTargetState(this.forest, step.target, step.port, "exhausted", this.now());
			this.emit(
				"patrol",
				`target ledger: ${step.target}${step.port !== undefined ? `:${step.port}` : ""} marked exhausted — re-exploration by ${agentID} produced bound negative tool evidence`,
			);
		}
		const newFootholds = newFacts.filter(
			(fact) =>
				fact.payload.factType === "access" ||
				fact.payload.factType === "session" ||
				fact.payload.factType === "credential",
		);

		// F27 attack graph: a NEW access fact registers a persisted-access entry
		// on the forest graph (cross-tree shared, like flags). A PROVEN entry
		// (reentryProven — the agent demonstrated re-entry) marks the host OWNED:
		// every ledger door on it flips to "covered", their live claimants get
		// steered to open ground, and one lateral tree is planted to enter via
		// the persisted access (planted after this apply critical section).
		const newAccessFacts = newFacts.filter((fact) => fact.payload.factType === "access");
		const accessSteers: { tree: string; agentID: string; note: string }[] = [];
		for (const fact of newAccessFacts) {
			const payload = fact.payload;
			const host = (payload.address ?? payload.asset ?? payload.subject ?? "").trim();
			if (host === "") continue;
			const entry: AccessEntry = {
				host,
				...(payload.port !== undefined ? { port: String(payload.port) } : {}),
				accessKind: payload.accessKind ?? "other",
				usage: payload.usage ?? "",
				...(payload.endpoint !== undefined ? { endpoint: payload.endpoint } : {}),
				...(payload.scriptPath !== undefined ? { scriptPath: payload.scriptPath } : {}),
				reentryProven: payload.reentryProven === true,
				recordId: `${fact.tree}/${fact.recordId}`,
				tree: fact.tree,
				agentID,
				at: this.now(),
			};
			if ((this.forest.access ?? []).some((existing) => existing.recordId === entry.recordId)) continue;
			this.forest = { ...this.forest, access: [...(this.forest.access ?? []), entry] };
			this.emit(
				"plant",
				`attack graph: ${host} access registered (${entry.accessKind}, ${entry.reentryProven ? "PROVEN" : "unverified"}, via ${entry.recordId})`,
			);
			if (!entry.reentryProven) continue; // unverified access informs but neither covers nor spawns
			const covered = coverHostDoors(this.forest, host, this.now(), entry.port);
			this.forest = covered.forest;
			for (const door of covered.covered) {
				const claimant = door.claimedBy;
				if (claimant === undefined || claimant === agentID) continue;
				// the claimant may live in ANOTHER tree — find it by agent id
				const doorTree = Object.values(this.forest.trees).find((candidate) => candidate.agents[claimant]);
				const doorAgent = doorTree?.agents[claimant];
				if (doorTree === undefined || doorTree.dead || doorAgent === undefined || doorAgent.state === "dead")
					continue;
				const where = `${door.target}${door.port !== undefined ? `:${door.port}` : ""}`;
				const text =
					`Host ${host} is OWNED — proven ${entry.accessKind} access persists via ${entry.recordId}: ${entry.usage}. ` +
					`Your door ${where} is now redundant: do NOT re-exploit ${host} from outside; the persisted access is the master key. ` +
					`Move to OPEN ground (the attack graph in your projection) or file exhaustion for your step listing what you tried.`;
				const id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
				this.forest = {
					...this.forest,
					directions: [
						...(this.forest.directions ?? []),
						{ id, text, tree: doorTree.root, at: this.now(), seededAt: this.now() },
					],
				};
				accessSteers.push({ tree: doorTree.root, agentID: claimant, note: text });
			}
			if (covered.covered.length > 0) {
				this.emit(
					"plant",
					`attack graph: ${host} OWNED — ${covered.covered.length} door(s) covered, claimants steered away`,
				);
			}
			if (
				this.lateralTreeFor(host) === undefined &&
				!this.pendingLateralSeeds.some((seed) => seed.target === host)
			) {
				const accessLines = accessForHost(this.forest.access ?? [], host, this.forest.targets ?? [])
					.map(
						(access) =>
							`- [${access.recordId}] ${access.accessKind}${access.reentryProven ? " (PROVEN)" : ""}: ${access.usage}`,
					)
					.join("\n");
				this.pendingLateralSeeds.push({
					title: `Post-exploitation of OWNED host ${host} (lateral base)`,
					prompt:
						`Host ${host} is OWNED — your forest holds persisted access. Do NOT re-exploit it from outside; enter through the persisted access:\n${accessLines}\n` +
						`Your job is post-exploitation end to end: enumerate the host from inside (flag files, configs, databases, other users, privilege escalation to root if not already), hunt EVERY remaining flag on this host (submit each with slot + soft context target ${host}), loot credentials, and map internal reachability. ` +
						`Reachability mapping is ACTIVE, not config-only: read ip route / arp / netstat / /etc/hosts / hostname -I, then lightly sweep every segment you discover (a /24 nc or ping sweep, or nmap -sn) and probe the services configs claim exist — never report an internal target as reachable from config evidence alone. ` +
						`For EVERY newly reachable internal host:port, decompose a child idea with target/port set and purpose "lateral" — one child per new target. ` +
						`If the persisted access proves dead (entry closed, key rotated), report it in an observation, re-establish access the same way if you can, and file exhaustion only when no path remains.`,
					target: host,
					purpose: "lateral",
				});
			}
		}

		// spawn children for accepted new ideas (§14.7 admission control).
		// F15: a turn landing after an operator shutdown must not spawn — the
		// reporter's idea is dead, so its proposals stay on the blackboard
		// untried instead of growing agents under a dead branch.
		const spawned: string[] = [];
		const acceptedIdeas = ideaDead(next, agent.ideaRecord)
			? []
			: Object.values(next.records).filter(
					(record) =>
						record.kind === "idea" &&
						record.author === agentID &&
						before.records[record.id] === undefined &&
						ideaOf(record)?.status === "alive",
				);
		for (const idea of acceptedIdeas.slice(0, this.budgets.maxIdeasPerTurn)) {
			const childID = this.admitChild(next, agent, idea);
			if (childID === undefined) continue; // refused: stays on the blackboard untried
			const ideaPayload = ideaOf(idea);
			let targetWasNew = false;
			if (ideaPayload?.target !== undefined) {
				const ref = {
					target: ideaPayload.target,
					...(ideaPayload.port !== undefined ? { port: ideaPayload.port } : {}),
				};
				targetWasNew = findTarget(this.forest.targets ?? [], ref.target, ref.port) === undefined;
				const claim = this.claimWorkTarget(
					this.forest,
					ref,
					childID,
					ideaPayload.purpose,
					ideaPayload.purpose === "lateral" ? idea.id : undefined,
					agentID,
				);
				if (!claim.acquired) {
					this.emit(
						"plant",
						`child ${idea.id} not spawned: ${ideaPayload.target}${ideaPayload.port !== undefined ? `:${ideaPayload.port}` : ""} unavailable (${claim.reason})`,
					);
					continue;
				}
				this.forest = claim.forest;
			}
			const child: TreeAgent = {
				id: childID,
				tree: next.root,
				lineage: [...agent.lineage, childID],
				parent: agentID,
				ideaRecord: idea.id,
				children: [],
				refills: 0,
				respawns: 0,
				consecutiveFailures: 0,
				state: "waiting",
				lastTurnAt: this.now(),
			};
			next = {
				...next,
				agents: {
					...next.agents,
					[childID]: child,
					[agentID]: { ...next.agents[agentID], children: [...next.agents[agentID].children, childID] },
				},
			};
			spawned.push(childID);
			if (targetWasNew && ideaPayload?.target !== undefined) {
				this.emit(
					"plant",
					`target ledger: ${ideaPayload.target}${ideaPayload.port !== undefined ? `:${ideaPayload.port}` : ""} claimed by ${childID}${ideaPayload.purpose === "lateral" ? ` (lateral, via ${idea.id})` : ""}`,
				);
			}
		}

		// §14.9/F12 two-stage flag gate, stage one: a candidate that passes the
		// deterministic gate joins the operator queue (pendingFlags) and the
		// forest KEEPS RUNNING — other agents may submit further candidates.
		// Only the operator's confirmFlag sets the flag and halts the run.
		// F13/F14 multi-slot mode: slots are a per-tree namespace; the gate
		// stays open until every tree is complete, and a declared slot must be
		// one of flag1..flagN. F16: a declaration landing on an already
		// confirmed slot no longer fails the gate — the candidate queues with
		// its declaration and the operator picks an open slot at confirm time;
		// and a candidate VALUE already confirmed (any tree/slot) or already
		// queued is auto-passed (no queue entry, no gate failure, no rejection,
		// no continuation wake).
		const multiSlot = this.multiSlotMode();
		if (multiSlot ? !this.allTreesSlotsComplete() : !this.forest.flag) {
			const expectedSource = categoryProtocol(this.deps.scope).proofSource;
			const flagTemplate = this.flagTemplate();

			// F20 flag sighting: scan the records merged THIS turn for
			// flag-shaped strings (competition formats vary — the scope template
			// wins when set, otherwise the generic WORD{...} shape). MARKED
			// sightings (template match or flag talk around the match) are
			// synthesized into §6 candidate records the gate below evaluates in
			// this same pass; BARE sightings (shape only) never enter the gate —
			// the tree is steered with a direction so the agent, who can judge
			// the challenge context, formally submits what it believes is the
			// flag. That split keeps shape-only false positives out of the
			// operator queue. Candidates already known (records/queue/rejected/
			// slots) or already named in a direction are never re-raised.
			const knownCandidates = knownFlagCandidates(this.forest);
			// a candidate formally filed in THIS batch (action=flag) is not a
			// sighting — the gate evaluates the agent's own record directly
			const batchCandidates = new Set(
				records.filter((record) => record.kind === "flag").map((record) => String(record.payload.candidateFlag)),
			);
			const sightings = findFlagSightings(records, next.records, {
				...(flagTemplate !== undefined ? { flagTemplate } : {}),
				...(this.deps.scope.target !== undefined ? { target: this.deps.scope.target } : {}),
			}).filter((sighting) => !knownCandidates.has(sighting.candidate) && !batchCandidates.has(sighting.candidate));
			const synthesized = new Map<string, string>(); // flag record ID -> candidate
			let synthesizedCount = 0;
			let nudgedCount = 0;
			for (const sighting of sightings) {
				if (!sighting.marked) {
					if (nudgedCount >= 2 || this.directionMentions(sighting.candidate)) continue;
					nudgedCount++;
					this.emit(
						"flag",
						`flag-shaped string "${sighting.candidate}" sighted in ${sighting.carrierId} (no flag context — steering ${sighting.tree} to judge it)`,
					);
					this.appendSightingDirection(
						next,
						`A flag-shaped string "${sighting.candidate}" was sighted in record ${sighting.carrierId}, but nothing around it marks it as the flag. Flag formats vary per competition; if YOU judge this is the flag, submit it now with action=flag and a solutionProof carrying the exact candidate string, the command that produced it, and the quoted output (expected proof source: ${expectedSource}). If it is not the flag, ignore this direction.`,
					);
					continue;
				}
				if (synthesizedCount >= 2) continue;
				synthesizedCount++;
				const pair = synthesizeSightingRecords(
					sighting,
					() => recordId(parseAgentId(next.root)?.treeSeq ?? 0, ++nextRecordSeq),
					this.now(),
				);
				next = mergeRecords(next, pair);
				const flagRecordId = pair[1]?.id;
				if (flagRecordId !== undefined && next.records[flagRecordId] !== undefined) {
					synthesized.set(flagRecordId, sighting.candidate);
					this.emit(
						"flag",
						`flag "${sighting.candidate}" sighted in ${sighting.carrierId} — auto-filed as candidate ${flagRecordId} for the deterministic gate`,
					);
				}
			}

			const followUps: { candidate: string; problem: string }[] = [];
			for (const record of Object.values(next.records)) {
				if (record.kind !== "flag" || before.records[record.id] !== undefined) continue;
				const observation = next.records[record.refs[0] ?? ""];
				const problem = flagProofProblem(record.payload, observation, expectedSource, flagTemplate);
				if (problem !== undefined) {
					this.recordFlagVerification(record.id, next.root, "failed", problem);
					// previously silent: a gate failure is operator-visible now (F12)
					this.emit("flag", `${record.id} failed the deterministic ${expectedSource} flag gate: ${problem}`);
					const candidate = synthesized.get(record.id);
					if (candidate !== undefined) followUps.push({ candidate, problem });
					continue;
				}
				const declaredSlot = typeof record.payload.slot === "string" ? record.payload.slot.trim() : "";
				if (multiSlot) {
					if (this.treeSlotsComplete(next.root)) {
						this.recordFlagVerification(
							record.id,
							next.root,
							"failed",
							`every slot of ${next.root} is already confirmed`,
						);
						this.emit(
							"flag",
							`${record.id} failed the deterministic flag gate: every slot of ${next.root} is already confirmed`,
						);
						continue;
					}
					// F16: only an ILLEGAL slot name fails the gate here — an
					// occupied declaration queues and the operator reassigns.
					// F25 auto: slot names are free-form, nothing is illegal.
					if (declaredSlot !== "" && !this.flagAuto() && !this.slotNames().includes(declaredSlot)) {
						this.recordFlagVerification(record.id, next.root, "failed", `illegal slot ${declaredSlot}`);
						this.emit(
							"flag",
							`${record.id} failed the deterministic flag gate: slot "${declaredSlot}" is not one of ${this.slotNames().join(", ")}`,
						);
						continue;
					}
				}
				const candidateFlag = String(record.payload.candidateFlag);
				this.recordFlagVerification(record.id, next.root, "passed");
				// F16 value dedup (both modes): the same string already
				// confirmed anywhere in the forest, or already waiting in the
				// operator queue, is auto-passed — never queued twice.
				const confirmedDup = (this.forest.flagSlots ?? []).find((entry) => entry.flag === candidateFlag);
				if (confirmedDup !== undefined) {
					this.emit(
						"flag",
						`${record.id} auto-passed: duplicate of confirmed slot ${confirmedDup.slot} in ${confirmedDup.tree}`,
					);
					this.steerDuplicateSubmitter(
						next,
						agentID,
						candidateFlag,
						`confirmed slot ${confirmedDup.slot} in ${confirmedDup.tree}`,
					);
					continue;
				}
				const pendingDup = (this.forest.pendingFlags ?? []).find((entry) => entry.candidateFlag === candidateFlag);
				if (pendingDup !== undefined) {
					this.emit("flag", `${record.id} auto-passed: duplicate of pending ${pendingDup.recordId}`);
					this.steerDuplicateSubmitter(next, agentID, candidateFlag, `pending candidate ${pendingDup.recordId}`);
					continue;
				}
				if ((this.forest.pendingFlags ?? []).some((entry) => entry.recordId === record.id)) continue;
				if ((this.forest.rejectedFlags ?? []).some((entry) => entry.candidateFlag === candidateFlag)) {
					this.emit("flag", `${record.id} skipped: "${candidateFlag}" was already rejected by the operator`);
					continue;
				}
				// F14 soft context (never gate-checked): carried from the record
				// into the operator queue and, on confirmation, the slot.
				const softContext = (key: "target" | "port" | "service" | "vuln") => {
					const value = record.payload[key];
					return typeof value === "string" && value.trim() !== "" ? { [key]: value.trim() } : {};
				};
				const pending: PendingFlag = {
					recordId: record.id,
					tree: next.root,
					candidateFlag,
					command: String(record.payload.command ?? ""),
					...(declaredSlot !== "" ? { slot: declaredSlot } : {}),
					...softContext("target"),
					...softContext("port"),
					...softContext("service"),
					...softContext("vuln"),
					at: this.now(),
				};
				this.forest = {
					...this.forest,
					pendingFlags: [...(this.forest.pendingFlags ?? []), pending],
					campaign: { phase: "awaiting-operator", changedAt: this.now(), reason: `flag candidate ${record.id}` },
				};
				this.emit(
					"flag",
					`${record.id} passed the deterministic ${expectedSource} flag gate — candidate "${candidateFlag}" pending operator confirmation`,
				);
				if (multiSlot) this.scheduleContinuation(next, record, pending);
			}

			// F20: an auto-filed candidate that failed the gate bounces back to
			// the tree as a steering direction naming the exact problem — the
			// agent formally submits with a solutionProof instead of leaving
			// the sighting stranded in a claim/observation.
			for (const followUp of followUps) {
				this.appendSightingDirection(
					next,
					`The engine auto-filed the flag "${followUp.candidate}" it sighted in your records, but the deterministic gate rejected it: ${followUp.problem}. If this IS the flag, submit it now with action=flag and a solutionProof that fixes exactly that — expected proof source "${expectedSource}", the exact candidate string, the command that produced it, and an observation quoting the output verbatim. A claim or fact mentioning the flag is NOT a submission.`,
				);
			}
		}

		next = {
			...next,
			agents: {
				...next.agents,
				[agentID]: {
					...next.agents[agentID],
					state: ideaDead(next, agent.ideaRecord) ? "dead" : "waiting",
					respawns: agent.respawns + respawns,
					consecutiveFailures: 0,
					lastTurnAt: this.now(),
				},
			},
		};
		if (ideaDead(next, agent.ideaRecord)) {
			this.forest = releaseAgentClaims(this.forest, agentID, this.now(), "agent idea ended");
		}
		this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
		await this.persist(next);
		this.emit(
			"turn",
			`${agentID} merged ${records.length} records (${normalized.ok ? action : `${action}, valid partial after submit cap`})`,
		);

		// schedule spawns only now: the child agents must be visible in
		// this.forest before their turns execute (schedule → pump runs eagerly)
		for (const childID of spawned) {
			this.schedule(next.root, childID, "task");
		}
		// F27: claimants of covered doors are woken so the steering direction is
		// read immediately instead of waiting on the patrol.
		for (const steer of accessSteers) {
			this.schedule(steer.tree, steer.agentID, "wake", steer.note);
		}

		// F26 milestone continuation: a turn that established a foothold (new
		// access/session/credential fact) bounces the author straight back to
		// depth work instead of parking until the patrol notices. Fact-key dedup
		// makes this fire once per distinct foothold; schedule() dedups against
		// a continuation wake already queued by the flag gate this same turn.
		if (newFootholds.length > 0 && !ideaDead(next, agent.ideaRecord) && !next.dead) {
			const kinds = [...new Set(newFootholds.map((fact) => fact.payload.factType))].join("/");
			this.schedule(
				next.root,
				agentID,
				"wake",
				`You just established a foothold (new ${kinds} fact). Milestone, not the end — push deeper NOW: ` +
					"check whoami and escalate privileges if not root, hunt further flags on this host, loot credentials, " +
					'and enumerate internal reachability (arp, routes, /etc/hosts). For EVERY newly reachable host:port decompose a child idea with target/port set and purpose "lateral" — one child per new target.',
			);
			this.emit("wake", `${agentID} queued to push deeper after new foothold fact(s): ${kinds}`);
		}

		// A productive execution without a child used to park until patrol. Give
		// it a small, deterministic number of immediate work slices instead. The
		// dual evidence gate prevents empty/model-only submissions from spinning:
		// a real successful tool call and a newly merged observation/claim/fact
		// are both required.
		const successfulToolWork = outcome.toolEvidence.some((entry) => !entry.isError);
		const mergedEvidence = normalized.records.some(
			(record) =>
				(record.kind === "observation" || record.kind === "claim" || record.kind === "fact") &&
				before.records[record.id] === undefined &&
				next.records[record.id] !== undefined,
		);
		if (
			action === "executed" &&
			spawned.length === 0 &&
			newFootholds.length === 0 &&
			successfulToolWork &&
			mergedEvidence &&
			!ideaDead(next, agent.ideaRecord) &&
			!next.dead
		) {
			const used = this.autoContinuations.get(agentID) ?? 0;
			if (used < this.budgets.maxAutoContinuations) {
				this.autoContinuations.set(agentID, used + 1);
				this.schedule(
					next.root,
					agentID,
					"continue",
					`Immediate continuation slice ${used + 1}/${this.budgets.maxAutoContinuations}: your last tool execution produced new evidence but no child task. Continue from that evidence now; either advance the same hypothesis, decompose concrete follow-ups, or file evidenced exhaustion.`,
				);
				this.emit(
					"wake",
					`${agentID} queued for immediate productive continuation ${used + 1}/${this.budgets.maxAutoContinuations}`,
				);
			} else {
				// The cap applies to one uninterrupted continuation chain. Once
				// consumed, forget it so a later patrol/manual/foothold wake can
				// start a fresh bounded chain rather than disabling this agent forever.
				this.autoContinuations.delete(agentID);
			}
		} else if (turn.kind === "continue") {
			this.autoContinuations.delete(agentID);
		}

		// percolation driver (§5)
		if (ideaDead(next, agent.ideaRecord)) {
			await this.driveDeath(next, this.parentIdeaOf(next, agent.ideaRecord));
		} else if (turn.kind === "refill") {
			// A synthesis turn that produced neither a cited new child nor valid
			// exhaustion consumed one attempt — re-evaluate the barrier (§5.2).
			await this.driveDeath(next, agent.ideaRecord);
		}
	}

	/**
	 * F14 P1 multi-slot continuation: a gate-passed candidate is a milestone,
	 * not the end — bounce the author straight back to depth work instead of
	 * leaving it waiting on the patrol's unreliable stall detection. The
	 * validation mirrors rejectFlag's wake chain (live tree, non-dead agent,
	 * circuit check). Unlike rejectFlag there is no running-agent skip: the
	 * author is always mid-turn at gate time by construction (records merge
	 * inside its own executeTurn), so the wake is QUEUED and the pump's
	 * per-agent mutex starts it as soon as the current turn settles — the
	 * same pattern as the refill re-evaluation below.
	 */
	private scheduleContinuation(tree: Tree, record: BlackboardRecord, pending: PendingFlag): void {
		const author = tree.records[pending.recordId]?.author;
		const agent = author !== undefined ? tree.agents[author] : undefined;
		if (author === undefined || agent === undefined) {
			this.emit("flag", `${record.id} recorded; the author is gone — no continuation wake`);
			return;
		}
		if (tree.dead || agent.state === "dead") {
			this.emit("flag", `${record.id} recorded; author ${author} is dead — no continuation wake`);
			return;
		}
		if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
			this.emit(
				"flag",
				`${record.id} recorded; author ${author} circuit open after ${agent.consecutiveFailures} failures — no continuation wake`,
			);
			return;
		}
		const where = [pending.target ?? "", pending.port !== undefined ? `:${pending.port}` : ""].join("");
		const context = [where !== "" ? where : undefined, pending.service, pending.vuln]
			.filter((part) => part !== undefined)
			.join(" ");
		const note =
			`Your flag candidate "${pending.candidateFlag}" was recorded for ` +
			`${pending.slot !== undefined ? `slot ${pending.slot}` : "a slot the operator assigns"}` +
			`${context !== "" ? ` (${context})` : ""}. Milestone, not the end — keep going deeper: ` +
			"check for root, escalate if not, hunt root flags, recon laterally (internal hosts / other services " +
			"on this machine), decompose children per new direction, until the attack surface is exhausted.";
		this.schedule(tree.root, author, "wake", note);
		this.emit("flag", `${author} queued to push deeper after the recorded candidate (F14 continuation)`);
	}

	/** §14.7 spawn-time admission: depth / per-tree / total budgets. */
	private admitChild(tree: Tree, parent: TreeAgent, _idea?: BlackboardRecord): string | undefined {
		const budgets = this.budgets;
		if (parent.lineage.length + 1 > budgets.maxDepth) return undefined;
		if (Object.keys(tree.agents).length >= budgets.maxNodesPerTree) return undefined;
		let total = 0;
		let maxSeq = 0;
		for (const t of Object.values(this.forest.trees)) {
			total += Object.keys(t.agents).length;
		}
		if (total >= budgets.maxTotalNodes) return undefined;
		for (const id of Object.keys(tree.agents)) {
			maxSeq = Math.max(maxSeq, parseAgentId(id)?.agentSeq ?? 0);
		}
		const treeSeq = parseAgentId(tree.root)?.treeSeq ?? 0;
		return agentId(treeSeq, maxSeq + 1);
	}

	private parentIdeaOf(tree: Tree, ideaID: string): string | undefined {
		const owner = ownerOfIdea(tree, ideaID);
		if (!owner?.parent) return undefined;
		return tree.agents[owner.parent]?.ideaRecord;
	}

	/** Death evidence: the dead child idea records + their exhaustion reports. */
	private deathEvidence(tree: Tree, ideaID: string, extra?: string): string[] {
		const owner = ownerOfIdea(tree, ideaID);
		const evidence: string[] = [];
		for (const childID of owner?.children ?? []) {
			const childIdea = tree.agents[childID]?.ideaRecord;
			if (childIdea) evidence.push(childIdea);
		}
		for (const record of Object.values(tree.records)) {
			if (record.kind === "exhaustion" && owner && owner.children.includes(record.author)) evidence.push(record.id);
		}
		if (extra) evidence.push(extra);
		return evidence;
	}

	/**
	 * The §5 death barrier for one idea, recursing upward: when every child
	 * idea is dead — ask the capped refill question (§5.2 step 1), or flip the
	 * idea (cap reached, §5.2 step 3 / §14.21) and drive the parent. A
	 * zero-evidence subtree skips the model turn and flips deterministically.
	 */
	private async driveDeath(tree: Tree, ideaID: string | undefined): Promise<void> {
		let current = ideaID;
		while (current !== undefined) {
			if (ideaDead(tree, current) || !childrenDead(tree, current)) return;
			const owner = ownerOfIdea(tree, current);
			if (!owner || owner.state === "failed") return; // blocked ideas wait for the main agent (§14.14)
			if (owner.refills < this.budgets.maxRefillsPerIdea && synthesisViable(tree, current)) {
				const refilled: TreeAgent = { ...owner, refills: owner.refills + 1 };
				tree = { ...tree, agents: { ...tree.agents, [owner.id]: refilled } };
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: tree } };
				this.schedule(tree.root, owner.id, "refill");
				this.emit(
					"refill",
					`${owner.id} requested synthesis ${refilled.refills}/${this.budgets.maxRefillsPerIdea} for ${current}`,
				);
				return;
			}
			const evidence = this.deathEvidence(tree, current);
			tree = killIdea(tree, current, {
				reason: synthesisViable(tree, current)
					? `no cited new idea after ${this.budgets.maxRefillsPerIdea} synthesis attempts (§14.21)`
					: "no descendant-chain evidence available for synthesis",
				evidence,
				at: this.now(),
			});
			this.forest = releaseAgentClaims(this.forest, owner.id, this.now(), "death percolation");
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: tree } };
			await this.persist(tree);
			current = this.parentIdeaOf(tree, current);
		}
	}
}

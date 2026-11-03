/**
 * main-agent.ts — the main agent (strategic layer, §3.1, §7, §13.2).
 *
 * One persistent AgentHarness per run with every tool installed once; the
 * §13.10.5 phase controller swaps the ACTIVE tool allowlist only while the
 * harness is idle (between turns). Main never runs exploits inside a tree
 * and never writes into a tree's blackboard (§3.1). Three phases:
 *
 * - Scout (seed generation, §3.1.1/§13.10.5): one bounded reconnaissance
 *   pass with bash/read/write/edit/save_artifact/load_skill/submit_seeds
 *   active, bounded by capability — tool executions (mainReconMaxToolCalls,
 *   enforced in the tool_result hook) and per-command time
 *   (mainReconCommandTimeoutSec, enforced by wrapping the bash tool) — never
 *   by a wall clock: the agent reports via submit_seeds when its recon is
 *   done. A valid submit_seeds ends seed generation directly.
 * - Router: when Scout ends without valid seeds, the same session continues
 *   with only submit_seeds active and must route the observed facts into
 *   independent, priority-ordered seeds. The §14.17 strict retry is another
 *   Router prompt — it never restores the reconnaissance tools. A user
 *   direction starts a fresh bounded Scout pass instead (budgets reset).
 * - Patrol (§7): every patrol tick exposes only patrol_decision.
 *
 * Proposals are captured via `submit_seeds`, validated field by field
 * (untrusted output, §17), deduplicated by fingerprint, and truncated to
 * the top `maxTrees` by priority (ties break by listed order); leftovers
 * are kept for later planting. The engine drives the §14.17 escalation
 * loop. Patrol answers via `patrol_decision`; an LLM failure is a no-op
 * tick.
 *
 * The pure helpers (normalizeSeeds, selectSeeds, parsePatrolDecision,
 * forestDigest, clampScoutBashTimeout) carry the truncation/dedup/digest/
 * clamp logic and are unit-tested without a harness.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	createLoadSkillTool,
	createPolicyHook,
	createSaveArtifactTool,
	type RunnerToolContext,
} from "./agent-runner.ts";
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
	Type,
} from "./pi.ts";
import { mainAgentSystemPrompt, renderPatrolTurn, renderSeedRouteTurn, renderSeedScoutTurn } from "./prompts.ts";
import { WorkerExecutionEnv } from "./tool-worker/env.ts";
import type { ToolWorkerManager } from "./tool-worker/manager.ts";
import { agentWorkspaceDir, sharedSourceDir } from "./tool-worker/workspace.ts";
import { normalizeIdeaKey } from "./tree/fingerprint.ts";
import { ideaPayloadOf } from "./tree/merge.ts";
import { stalledTrees, wakeTarget } from "./tree/projection.ts";
import type { Budgets, Forest, SeedProposal } from "./tree/types.ts";
import type { LiveAgentRef } from "./web/live.ts";
import { createWebSearchTools } from "./web-search.ts";

// ---------------------------------------------------------------------------
// The main-agent output contracts (submit_seeds / patrol_decision)
// ---------------------------------------------------------------------------

// The schemas document the contract for the model; every field is Optional
// so the schema never blocks a call — validation of the untrusted payload
// happens in normalizeSeeds/parsePatrolDecision (the same split as
// SubmitTurnResultSchema vs output.ts, §14.12/§17).
export const SeedProposalSchema = Type.Object({
	title: Type.Optional(Type.String()),
	prompt: Type.Optional(Type.String()),
	rationale: Type.Optional(Type.String()),
	expectedObservation: Type.Optional(Type.String()),
	priority: Type.Optional(Type.Number({ description: "Higher = more promising" })),
});

export const SubmitSeedsSchema = Type.Object({
	seeds: Type.Array(SeedProposalSchema),
});

export const PatrolPlantSchema = Type.Union([
	Type.Object({ leftover: Type.Number({ description: "Index into the digest's leftover-seed list" }) }),
	Type.Object({ seed: SeedProposalSchema }),
]);

export const PatrolDecisionSchema = Type.Object({
	wakes: Type.Optional(Type.Array(Type.String({ description: "Agent ID to wake" }))),
	plants: Type.Optional(Type.Array(PatrolPlantSchema)),
	finish: Type.Optional(Type.Boolean({ description: "End the run (only when every tree is dead)" })),
	note: Type.Optional(Type.String()),
});

function createSubmitSeedsTool(): AgentHarnessTool<RunnerToolContext, typeof SubmitSeedsSchema, unknown> {
	return {
		name: "submit_seeds",
		label: "Submit seeds",
		description:
			"End the seed-generation turn by submitting every seed proposal: " +
			"{ title, prompt, rationale, expectedObservation, priority }. Call exactly once.",
		parameters: SubmitSeedsSchema,
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text" as const, text: "seeds recorded" }],
			details: params,
		}),
	};
}

function createPatrolDecisionTool(): AgentHarnessTool<RunnerToolContext, typeof PatrolDecisionSchema, unknown> {
	return {
		name: "patrol_decision",
		label: "Submit patrol decision",
		description:
			"End the patrol turn with your scheduling decision: " +
			"{ wakes?: agentIDs, plants?: [{ leftover } | { seed }], finish?: boolean, note? }. " +
			"Call exactly once; an empty decision does nothing this tick.",
		parameters: PatrolDecisionSchema,
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text" as const, text: "patrol decision recorded" }],
			details: params,
		}),
	};
}

// ---------------------------------------------------------------------------
// §13.10.5 phases: Scout (bounded recon) → Router (submit-only) / patrol
// ---------------------------------------------------------------------------

/** The phase state the hooks read between/within turns. */
export type MainPhase =
	| { readonly kind: "scout"; toolCalls: number }
	| { readonly kind: "router" }
	| { readonly kind: "patrol" };

const SCOUT_TOOLS = [
	"bash",
	"read",
	"write",
	"edit",
	"save_artifact",
	"load_skill",
	"web_search",
	"web_fetch",
	"submit_seeds",
];
const ROUTER_TOOLS = ["web_search", "web_fetch", "submit_seeds"];
const PATROL_TOOLS = ["web_search", "web_fetch", "patrol_decision"];

/**
 * §13.10.5: one Scout bash command never outlives the per-command cap. An
 * absent or excessive requested timeout is clamped down to
 * mainReconCommandTimeoutSec; a reasonable request passes through untouched.
 * (Phases are capability-bounded, not time-bounded: there is no Scout wall
 * clock to clamp against anymore — the cap is per command only.)
 */
export function clampScoutBashTimeout(
	requestedSec: number | undefined,
	commandCapSec: number,
	scoutRemainingSec?: number,
): number {
	const cap = Math.max(1, Math.min(commandCapSec, scoutRemainingSec ?? commandCapSec));
	if (requestedSec === undefined || !Number.isFinite(requestedSec) || requestedSec <= 0) return cap;
	return Math.min(requestedSec, cap);
}

/**
 * The main-agent bash tool with the §13.10.5 Scout clamp: every execution
 * gets its timeout capped by the per-command budget.
 */
function createMainBashTool(
	commandCapSec: number,
	inner: AgentHarnessTool<any, any, any>,
): AgentHarnessTool<any, any, any> {
	return {
		...inner,
		execute: (toolCallId, params, signal, onUpdate, context) => {
			const input = params as { command: string; timeout?: number };
			return inner.execute(
				toolCallId,
				{ ...input, timeout: clampScoutBashTimeout(input.timeout, commandCapSec) },
				signal,
				onUpdate,
				context,
			);
		},
	};
}

// ---------------------------------------------------------------------------
// Seed validation, dedup and priority truncation (§3.1) — pure
// ---------------------------------------------------------------------------

export interface NormalizedSeeds {
	readonly seeds: readonly SeedProposal[];
	/** Human-readable rejection notes for the entries that were dropped. */
	readonly rejected: readonly string[];
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Validate one seed-shaped entry; returns the rejection reason or undefined. */
function seedProblem(entry: unknown, index: number): string | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		return `seeds[${index}] is not an object`;
	}
	const seed = entry as Record<string, unknown>;
	if (!nonEmpty(seed.title)) return `seeds[${index}] missing title`;
	if (!nonEmpty(seed.prompt)) return `seeds[${index}] missing prompt`;
	if (typeof seed.priority !== "number" || !Number.isFinite(seed.priority)) {
		return `seeds[${index}] missing a finite numeric priority`;
	}
	return undefined;
}

/**
 * Validate raw `submit_seeds` details field by field (untrusted, §17):
 * malformed entries are rejected without dropping valid ones. Never throws.
 */
export function normalizeSeeds(raw: unknown): NormalizedSeeds {
	if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { seeds?: unknown }).seeds)) {
		return { seeds: [], rejected: ["submit_seeds details missing the seeds array"] };
	}
	const rejected: string[] = [];
	const seeds: SeedProposal[] = [];
	(raw as { seeds: unknown[] }).seeds.forEach((entry, index) => {
		const problem = seedProblem(entry, index);
		if (problem !== undefined) {
			rejected.push(problem);
			return;
		}
		const seed = entry as Record<string, unknown>;
		seeds.push({
			title: (seed.title as string).trim(),
			prompt: (seed.prompt as string).trim(),
			rationale: nonEmpty(seed.rationale) ? seed.rationale.trim() : "",
			expectedObservation: nonEmpty(seed.expectedObservation) ? seed.expectedObservation.trim() : "",
			priority: seed.priority as number,
		});
	});
	return { seeds, rejected };
}

/**
 * The §3.1 selection: sort by priority descending (stable — ties break by
 * listed order), dedup by fingerprint keeping the highest-priority copy,
 * truncate the winners to `maxTrees`; the rest are leftovers, kept in
 * priority order for later planting.
 */
export function selectSeeds(
	seeds: readonly SeedProposal[],
	maxTrees: number,
): { winners: readonly SeedProposal[]; leftovers: readonly SeedProposal[] } {
	const sorted = [...seeds].sort((a, b) => b.priority - a.priority);
	const seen = new Set<string>();
	const unique: SeedProposal[] = [];
	for (const seed of sorted) {
		const fingerprint = normalizeIdeaKey(seed.title + seed.prompt);
		if (seen.has(fingerprint)) continue;
		seen.add(fingerprint);
		unique.push(seed);
	}
	return { winners: unique.slice(0, maxTrees), leftovers: unique.slice(maxTrees) };
}

// ---------------------------------------------------------------------------
// Patrol decision validation (untrusted, §17) — pure
// ---------------------------------------------------------------------------

export type PlantRequest =
	| { readonly kind: "leftover"; readonly index: number }
	| { readonly kind: "new"; readonly seed: SeedProposal };

export interface PatrolDecision {
	readonly wakes: readonly string[];
	readonly plants: readonly PlantRequest[];
	readonly finish: boolean;
	readonly note?: string;
}

export interface ParsedPatrolDecision {
	readonly decision: PatrolDecision;
	readonly rejected: readonly string[];
}

/**
 * Validate raw `patrol_decision` details; invalid entries are dropped without
 * dropping valid ones. Returns undefined only when the payload is not an
 * object at all (a parse failure — the engine treats it as a no-op tick).
 */
export function parsePatrolDecision(raw: unknown): ParsedPatrolDecision | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const input = raw as Record<string, unknown>;
	const rejected: string[] = [];

	const wakes: string[] = [];
	if (input.wakes !== undefined) {
		if (!Array.isArray(input.wakes)) {
			rejected.push("wakes is not an array");
		} else {
			input.wakes.forEach((entry, index) => {
				if (nonEmpty(entry)) wakes.push(entry.trim());
				else rejected.push(`wakes[${index}] is not a non-empty agent ID`);
			});
		}
	}

	const plants: PlantRequest[] = [];
	if (input.plants !== undefined) {
		if (!Array.isArray(input.plants)) {
			rejected.push("plants is not an array");
		} else {
			input.plants.forEach((entry, index) => {
				if (typeof entry !== "object" || entry === null) {
					rejected.push(`plants[${index}] is not an object`);
					return;
				}
				const plant = entry as Record<string, unknown>;
				if (plant.leftover !== undefined) {
					if (typeof plant.leftover === "number" && Number.isInteger(plant.leftover) && plant.leftover >= 0) {
						plants.push({ kind: "leftover", index: plant.leftover });
					} else {
						rejected.push(`plants[${index}].leftover is not a non-negative integer`);
					}
					return;
				}
				if (plant.seed !== undefined) {
					const problem = seedProblem(plant.seed, index);
					if (problem !== undefined) {
						rejected.push(`plants[${index}].seed: ${problem}`);
						return;
					}
					const seed = plant.seed as Record<string, unknown>;
					plants.push({
						kind: "new",
						seed: {
							title: (seed.title as string).trim(),
							prompt: (seed.prompt as string).trim(),
							rationale: nonEmpty(seed.rationale) ? seed.rationale.trim() : "",
							expectedObservation: nonEmpty(seed.expectedObservation) ? seed.expectedObservation.trim() : "",
							priority: seed.priority as number,
						},
					});
					return;
				}
				rejected.push(`plants[${index}] needs "leftover" or "seed"`);
			});
		}
	}

	const decision: PatrolDecision = {
		wakes,
		plants,
		finish: input.finish === true,
		...(nonEmpty(input.note) ? { note: input.note.trim() } : {}),
	};
	return { decision, rejected };
}

// ---------------------------------------------------------------------------
// The §7 patrol digest — the only cross-tree LLM context — pure
// ---------------------------------------------------------------------------

function ageSec(now: number, ts: number): string {
	return `${Math.max(0, Math.round((now - ts) / 1000))}s`;
}

/**
 * F14: one "claimed attack surface" line — `claimed: <host>:<port> <service>
 * <vuln> — <flag|pending> by <tree>`; missing context segments are omitted,
 * and with no context at all the line reduces to the state and the tree.
 */
function claimedLine(
	entry: {
		readonly tree: string;
		readonly target?: string;
		readonly port?: string;
		readonly service?: string;
		readonly vuln?: string;
	},
	flag: string,
	state: "flag" | "pending",
): string {
	const where = [entry.target ?? "", entry.port !== undefined ? `:${entry.port}` : ""].join("");
	const context = [where !== "" ? where : undefined, entry.service, entry.vuln]
		.filter((part) => part !== undefined)
		.join(" ");
	return `claimed: ${context !== "" ? `${context} ` : ""}— ${state} "${flag}" by ${entry.tree}`;
}

/**
 * F14: the forest's claimed attack surface — one line per confirmed slot and
 * per pending candidate, in the `claimed:` format. Shared by the patrol
 * digest, the tree-agent turn prompts, and the Scout turn so every role
 * steers away from ground that is already earned (or awaiting the operator).
 */
export function claimedSurfaceLines(forest: Forest): string[] {
	const lines: string[] = [];
	for (const entry of forest.flagSlots ?? []) lines.push(claimedLine(entry, entry.flag, "flag"));
	for (const entry of forest.pendingFlags ?? []) lines.push(claimedLine(entry, entry.candidateFlag, "pending"));
	return lines;
}

/**
 * Render the compact forest digest the main agent decides over (§7): counts,
 * newest activity, dead-idea digest, budget usage, stalled trees with their
 * suggested wake targets, blocked (failed) agents highlighted, untried ideas,
 * the leftover seeds with their planting indices, and the §14.9/F12 operator
 * flag queue (pending/rejected candidates, informational only). F13/F14: in
 * multi-slot mode (flagCount > 1) the PER-TREE flag1..flagN slot occupancy
 * leads (F25 auto, flagCount 0: open-ended per-tree slot list instead), followed by the claimed attack surface (confirmed + pending flags
 * with their soft context) so decisions steer away from earned ground.
 */
export function forestDigest(forest: Forest, now: number, windowSec: number, flagCount = 1): string {
	const lines: string[] = ["## Forest digest"];
	const trees = Object.values(forest.trees);
	const agentCount = trees.reduce((sum, tree) => sum + Object.keys(tree.agents).length, 0);
	lines.push(
		`budgets: trees ${trees.length}/${forest.budgets.maxTrees}, agents ${agentCount}/${forest.budgets.maxTotalNodes}` +
			(forest.flag !== undefined ? `, flag: ${forest.flag}` : ""),
	);
	if (forest.hero !== undefined) {
		lines.push(
			`HERO-GoT evidence revision ${forest.hero.revision}; replan when a prediction is refuted or new evidence changes the best next probe:`,
		);
		for (const hypothesis of forest.hero.hypotheses)
			lines.push(
				`  ${hypothesis.tree} ${hypothesis.title} [${hypothesis.status}] priority ${hypothesis.priority}; expected: ${hypothesis.expectedObservation || "unspecified"}; actual: ${hypothesis.actualObservation ?? "unobserved"}; evidence: ${(hypothesis.evidenceRefs ?? []).join(", ") || "none"}`,
			);
		const failures = trees
			.flatMap((tree) => Object.values(tree.records))
			.filter((record) => record.kind === "exhaustion")
			.sort((a, b) => b.ts - a.ts)
			.slice(0, 12);
		if (failures.length > 0) {
			lines.push("reported failed attempts (not independently verified; avoid repeat work and test alternatives):");
			for (const record of failures) lines.push(`  ${record.id} ${record.tree}: ${JSON.stringify(record.payload)}`);
		}
	}

	// F13/F14 multi-slot mode: per-tree slot occupancy — every tree fills its
	// own flag1..flagN; the run ends when every tree is complete. F25 auto
	// (flagCount 0): open-ended free-form slots; the run never self-terminates.
	if (flagCount === 0) {
		lines.push(
			"flag slots: AUTO — open-ended per-tree slots; confirmations never end the run (the operator ends it):",
		);
		for (const tree of trees) {
			const filled = (forest.flagSlots ?? []).filter((entry) => entry.tree === tree.root);
			lines.push(
				`  ${tree.root}: ${filled.length === 0 ? "(none confirmed yet)" : filled.map((entry) => `${entry.slot}: "${entry.flag}"`).join("; ")}`,
			);
		}
	} else if (flagCount > 1) {
		lines.push("flag slots (per-tree namespaces — the run ends when every tree's slots are operator-confirmed):");
		for (const tree of trees) {
			const filled = new Map(
				(forest.flagSlots ?? []).filter((entry) => entry.tree === tree.root).map((entry) => [entry.slot, entry]),
			);
			const parts: string[] = [];
			for (let index = 1; index <= flagCount; index++) {
				const slot = `flag${index}`;
				const entry = filled.get(slot);
				parts.push(entry === undefined ? `${slot}: open` : `${slot}: "${entry.flag}"`);
			}
			lines.push(`  ${tree.root}: ${parts.join("; ")}`);
		}
	}

	// F14: claimed attack surface — confirmed slots and pending candidates
	// with their soft context, so patrol decisions steer away from ground
	// that is already earned (or about to be judged).
	const claimed = claimedSurfaceLines(forest);
	if (claimed.length > 0) {
		lines.push("claimed attack surface (already earned or awaiting the operator — do not re-tread):");
		for (const line of claimed) lines.push(`  ${line}`);
	}

	if ((forest.sharedFacts ?? []).length > 0) {
		lines.push("global structured facts (evidence-backed cross-tree collaboration; do not duplicate this ground):");
		for (const fact of [...(forest.sharedFacts ?? [])].sort((a, b) => b.ts - a.ts).slice(0, 32)) {
			lines.push(`  ${fact.key} from ${fact.tree}/${fact.recordId}: ${JSON.stringify(fact.payload)}`);
		}
	}

	const mainDirections = (forest.directions ?? []).filter(
		(direction) => direction.tree === undefined && direction.agent === undefined,
	);
	if (mainDirections.length > 0) {
		lines.push("operator directions (explicit guidance; unseeded entries still require a reseeding pass):");
		for (const direction of [...mainDirections].sort((a, b) => b.at - a.at).slice(0, 8)) {
			lines.push(
				`  ${direction.id}${direction.mainOnly ? " for main" : " globally"}${direction.seededAt === undefined ? " [unseeded]" : " [seeded]"}: ${direction.text}`,
			);
		}
	}

	const leftovers = forest.leftoverSeeds ?? [];
	if (leftovers.length > 0) {
		lines.push("leftover seeds (plant by index):");
		for (let i = 0; i < leftovers.length; i++) {
			const seed = leftovers[i];
			lines.push(`  [${i}] (priority ${seed.priority}) "${seed.title}" — ${seed.rationale || seed.prompt}`);
		}
	} else {
		lines.push("leftover seeds: none");
	}

	// §14.9/F12: the operator flag queue, informational only — the decision is
	// the operator's; a non-empty queue also blocks every finish path.
	const pendingFlags = forest.pendingFlags ?? [];
	const rejectedFlags = forest.rejectedFlags ?? [];
	if (pendingFlags.length > 0 || rejectedFlags.length > 0) {
		lines.push(
			"flag candidates (operator queue — the human operator accepts or rejects; never finish while pending):",
		);
		for (const entry of pendingFlags) {
			lines.push(
				`  PENDING ${entry.recordId} [${entry.tree}]${entry.slot !== undefined ? ` (slot ${entry.slot})` : ""}: "${entry.candidateFlag}" — proof command: ${entry.command}`,
			);
		}
		for (const entry of rejectedFlags) {
			lines.push(
				`  REJECTED "${entry.candidateFlag}" (${entry.recordId}) — ${entry.reason}; the string stays rejected`,
			);
		}
	}

	const stalled = new Set(stalledTrees(forest, now, windowSec));
	for (const tree of trees) {
		const status = tree.archived === true ? "ARCHIVED" : tree.dead ? "DEAD (freshly, not yet archived)" : "ALIVE";
		lines.push(`### ${tree.root} — ${status}`);
		const agents = Object.values(tree.agents);
		const byState = new Map<string, number>();
		for (const agent of agents) byState.set(agent.state, (byState.get(agent.state) ?? 0) + 1);
		const stateList = [...byState.entries()].map(([state, count]) => `${state} ${count}`).join(", ");
		const newest = Object.values(tree.records).reduce((max, record) => Math.max(max, record.ts), 0);
		lines.push(
			`  agents: ${agents.length} (${stateList || "none"}); records: ${Object.keys(tree.records).length}; ` +
				`newest activity: ${ageSec(now, newest)} ago`,
		);
		if (stalled.has(tree.root)) {
			lines.push(
				`  STALLED — suggested wake target: ${wakeTarget(tree, forest.budgets.maxConsecutiveAgentFailures) ?? "none (all eligible agents circuit-open)"}`,
			);
		}
		for (const agent of agents) {
			if (agent.state === "failed") {
				const title = ideaPayloadOf(tree.records[agent.ideaRecord])?.title ?? agent.ideaRecord;
				const circuitOpen = agent.consecutiveFailures >= forest.budgets.maxConsecutiveAgentFailures;
				lines.push(
					circuitOpen
						? `  CIRCUIT OPEN agent ${agent.id} (${agent.consecutiveFailures} consecutive failures) — "${title}"; plant elsewhere instead of waking`
						: `  BLOCKED agent ${agent.id} (${agent.consecutiveFailures} consecutive failures) — "${title}"; may be woken (§14.14)`,
				);
			}
		}
		const deadIdeas = Object.values(tree.records)
			.filter((record) => ideaPayloadOf(record)?.status === "dead")
			.sort((a, b) => b.ts - a.ts)
			.slice(0, 8);
		if (deadIdeas.length > 0) {
			lines.push("  dead ideas:");
			for (const record of deadIdeas) {
				const idea = ideaPayloadOf(record)!;
				lines.push(`    - ${record.id} "${idea.title}" — ${idea.death?.reason ?? "no reason recorded"}`);
			}
		}
		const ownedIdeas = new Set(agents.map((agent) => agent.ideaRecord));
		const untried = Object.values(tree.records).filter(
			(record) =>
				ideaPayloadOf(record)?.status === "alive" && !ownedIdeas.has(record.id) && record.author !== "main",
		);
		if (untried.length > 0) {
			lines.push("  untried ideas (alive, never spawned — e.g. refused by budget admission):");
			for (const record of untried.slice(0, 8)) {
				lines.push(`    - ${record.id} "${ideaPayloadOf(record)?.title ?? "?"}"`);
			}
		}
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// MainAgent — the harness wrapper
// ---------------------------------------------------------------------------

export interface MainAgentDeps {
	readonly worktree: string;
	readonly runDir: string;
	readonly execWorktree?: string;
	readonly scope: ConfirmedScope;
	readonly skills: readonly Skill[];
	readonly preloadedSkills?: readonly Skill[];
	readonly models: Models;
	readonly model: Model<any>;
	readonly budgets: Budgets;
	readonly webSearch?: WebSearchSettings;
	readonly heroMode?: boolean;
	/** Tool-worker layer; docker workers replace the per-command container boundary. */
	readonly workers?: ToolWorkerManager;
	/** Live stream tap (web 实况 view): fired when the main harness is created/discarded. */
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

interface MainHandle {
	readonly harness: AgentHarness<any>;
	captured?: { toolName: string; details: unknown };
	/** Current §13.10.5 phase; read by the tool_result hook and the bash clamp. */
	phase?: MainPhase;
}

export class MainAgent {
	private handle?: MainHandle;
	private readonly deps: MainAgentDeps;

	constructor(deps: MainAgentDeps) {
		this.deps = deps;
	}

	private async harness(): Promise<MainHandle> {
		if (this.handle) return this.handle;
		const { deps } = this;
		const workspaceDir = deps.execWorktree ?? deps.worktree;
		const workDir = agentWorkspaceDir(workspaceDir, deps.runDir, "scout");
		await mkdir(workDir, { recursive: true });
		const host = new NodeExecutionEnv({ cwd: workDir });
		const sourceDir = deps.workers === undefined ? undefined : await sharedSourceDir(deps.runDir, workspaceDir);
		const worker = await deps.workers?.forWorkdir(workDir, deps.runDir, sourceDir);
		const viaWorker = worker?.kind === "docker" ? worker : undefined;
		const env: ExecutionEnv = viaWorker === undefined ? host : new WorkerExecutionEnv(host, viaWorker);
		const sessionsRoot = join(deps.runDir, "main", "sessions");
		const store = createJsonlSessionStore({ fs: host, sessionsRoot });
		const session = await createSessionRepository({ store }).create({
			id: "main",
			cwd: workDir,
			metadata: { agentID: "main" },
		});
		const toolContext: RunnerToolContext = {
			env,
			agentID: "main",
			lineage: ["main"],
			runDir: deps.runDir,
			scope: deps.scope,
			skills: deps.skills,
		};
		// Mixed context types across built-in and engine tools: the harness
		// binds `toolContext` per turn; the union collapses to any here.
		// All tools are installed once; the phase controller only changes the
		// active allowlist (§13.10.5). The bash tool carries the Scout clamp.
		const tools: AgentHarnessTool<any, any, any>[] = [
			createMainBashTool(
				deps.budgets.mainReconCommandTimeoutSec,
				viaWorker === undefined ? createIsolatedBashTool(deps.scope, workspaceDir, workDir) : createBashTool(),
			),
			createReadTool(),
			createWriteTool(),
			createEditTool(),
			createSaveArtifactTool(),
			createSubmitSeedsTool(),
			createPatrolDecisionTool(),
			createLoadSkillTool(),
			...createWebSearchTools<RunnerToolContext>(deps.webSearch),
		];
		const streamOptions: AgentHarnessStreamOptions = {
			timeoutMs: deps.budgets.agentTurnTimeoutSec * 1000,
			maxRetries: 0,
		};
		const handle: MainHandle = {
			harness: new AgentHarness({
				session,
				models: deps.models,
				model: deps.model,
				tools,
				toolContext,
				systemPrompt: mainAgentSystemPrompt(
					deps.scope,
					deps.skills.map((skill) => ({ name: skill.name, description: skill.description })),
					viaWorker === undefined ? executionWorkDir(deps.scope, workDir) : workDir,
					deps.heroMode === true,
					viaWorker !== undefined,
					deps.preloadedSkills,
				),
				streamOptions,
				activeToolNames: [
					"bash",
					"read",
					"write",
					"edit",
					"save_artifact",
					"submit_seeds",
					"patrol_decision",
					"load_skill",
					...(deps.webSearch?.enabled ? ["web_search", "web_fetch"] : []),
				],
			}),
		};
		const policy = createPolicyHook(deps.scope, () => [], { workspaceDir, ownDir: workDir });
		handle.harness.on("tool_call", (event) => policy(event));
		handle.harness.on("tool_result", (event) => {
			if (event.toolName === "submit_seeds" || event.toolName === "patrol_decision") {
				handle.captured = { toolName: event.toolName, details: event.details };
				return { terminate: true };
			}
			// §13.10.5: the Scout tool-call budget is enforced here, not in
			// prompt text. The last allowed nonterminal result is persisted
			// normally, then the turn terminates and the controller advances
			// to Router.
			const phase = handle.phase;
			if (phase?.kind === "scout") {
				phase.toolCalls += 1;
				if (phase.toolCalls >= deps.budgets.mainReconMaxToolCalls) return { terminate: true };
			}
			return undefined;
		});
		deps.onAgentHarness?.({ id: "main", role: "main" }, handle.harness);
		this.handle = handle;
		return handle;
	}

	/**
	 * §13.10.5 phase transition: swap the active tool allowlist and reset the
	 * phase-local counters/deadline. Only ever called between turns, when the
	 * harness is idle (turn() awaited the previous prompt to its end), so it
	 * can never race a running prompt.
	 */
	private async enterPhase(handle: MainHandle, phase: MainPhase, tools: readonly string[]): Promise<void> {
		handle.phase = phase;
		await handle.harness.setActiveTools(
			this.deps.webSearch?.enabled
				? [...tools]
				: tools.filter((name) => name !== "web_search" && name !== "web_fetch"),
		);
	}

	/**
	 * One main-agent turn: resolves with the captured tool details, or
	 * undefined on provider error, abort, or a turn that ended without the
	 * expected tool call (the engine treats it as a failed turn, never as
	 * evidence — §5.5). Phases are capability-bounded, not time-bounded: the
	 * phase contract is enforced by the tool allowlist (and the Scout tool-call
	 * counter), never by a wall clock — the agent is expected to report the
	 * moment its phase task is done. The harness streamOptions timeout remains
	 * as the provider-level backstop.
	 */
	private async turn(handle: MainHandle, promptText: string, expectedTool: string): Promise<unknown | undefined> {
		handle.captured = undefined;
		for (let retry = 0; ; retry++) {
			let idleTimedOut = false;
			let reason: string | undefined;
			try {
				const message = await promptWithModelWatchdog(
					handle.harness,
					retry === 0
						? promptText
						: "Continue from the previous model interruption. Preserve completed work and submit the requested result.",
					() => {
						idleTimedOut = true;
					},
					Math.min(MODEL_IDLE_TIMEOUT_MS, this.deps.budgets.agentTurnTimeoutSec * 1000),
				);
				const captured = handle.captured as MainHandle["captured"];
				if (captured?.toolName === expectedTool) return captured.details;
				reason = idleTimedOut
					? "model stream idle"
					: message.stopReason === "error"
						? message.errorMessage
						: undefined;
			} catch (error) {
				reason = idleTimedOut ? "model stream idle" : error instanceof Error ? error.message : String(error);
			}
			if (reason === undefined) return undefined;
			if (!retryableModelError(reason) || retry >= TRANSIENT_MODEL_RETRIES || this.deps.signal?.aborted) {
				this.deps.onAgentFailure?.({ id: "main", role: "main" }, reason);
				return undefined;
			}
			const attempt = retry + 1;
			const delayMs = modelRetryDelayMs(attempt);
			this.deps.onAgentRetry?.({ id: "main", role: "main" }, attempt, TRANSIENT_MODEL_RETRIES, delayMs, reason);
			if (!(await waitForModelRetry(delayMs, this.deps.signal))) return undefined;
		}
	}

	/**
	 * One bounded Scout pass (§13.10.5): the reconnaissance tools are active,
	 * bounded by capability — the hook-side tool counter
	 * (mainReconMaxToolCalls) and the per-command bash clamp
	 * (mainReconCommandTimeoutSec) — not by a wall clock. Resolves with the
	 * submit_seeds details, or undefined when the pass ended without a
	 * submission.
	 */
	private async runScout(
		handle: MainHandle,
		options: { direction?: string; claimed?: readonly string[] },
	): Promise<unknown | undefined> {
		await this.enterPhase(handle, { kind: "scout", toolCalls: 0 }, SCOUT_TOOLS);
		return this.turn(
			handle,
			renderSeedScoutTurn(this.deps.scope, this.deps.budgets, { ...options, heroMode: this.deps.heroMode }),
			"submit_seeds",
		);
	}

	/**
	 * The Router pass (§13.10.5): same session as the Scout, with submit_seeds
	 * and optional web references. Local reconnaissance tools stay disabled.
	 * `strict` is the §14.17 re-ask after an empty answer.
	 */
	private async runRouter(
		handle: MainHandle,
		options: { strict?: boolean; direction?: string },
	): Promise<unknown | undefined> {
		await this.enterPhase(handle, { kind: "router" }, ROUTER_TOOLS);
		return this.turn(
			handle,
			renderSeedRouteTurn(this.deps.scope, this.deps.budgets, { ...options, heroMode: this.deps.heroMode }),
			"submit_seeds",
		);
	}

	/**
	 * The §3.1 seed-generation flow as the §13.10.5 Scout → Router
	 * controller. The first attempt (`strict: false`) runs a bounded Scout
	 * pass; a valid Scout submission ends seed generation, otherwise the
	 * Router must route the facts already in the session into seeds. The one
	 * strict retry (§14.17) skips Scout — it never restores the
	 * reconnaissance tools. A user direction (the engine's third attempt)
	 * starts a fresh bounded Scout pass with reset budgets in the same
	 * persistent session, with Router as the fallback. Returns the validated
	 * proposals, or undefined when the attempt itself failed.
	 */
	async generateSeeds(
		options: { strict?: boolean; direction?: string; claimed?: readonly string[] } = {},
	): Promise<NormalizedSeeds | undefined> {
		const handle = await this.harness();
		if (options.direction !== undefined || options.strict !== true) {
			const scouted = await this.runScout(handle, options);
			if (scouted !== undefined) return normalizeSeeds(scouted);
		}
		const routed = await this.runRouter(handle, options);
		if (routed === undefined) return undefined;
		return normalizeSeeds(routed);
	}

	/**
	 * The §7 patrol turn: the digest is the only global-visibility LLM
	 * context, and patrol_decision is the only active tool (§13.10.5).
	 * Returns the validated decision, or undefined on turn failure (the
	 * engine treats it as a no-op tick).
	 */
	async patrolDecision(digest: string): Promise<ParsedPatrolDecision | undefined> {
		const handle = await this.harness();
		await this.enterPhase(handle, { kind: "patrol" }, PATROL_TOOLS);
		const details = await this.turn(handle, renderPatrolTurn(digest, this.deps.heroMode), "patrol_decision");
		if (details === undefined) return undefined;
		return parsePatrolDecision(details);
	}

	/** §7/§14.16: abort the main agent's harness; its session stays on disk. */
	async shutdown(): Promise<void> {
		if (this.handle !== undefined) this.deps.onAgentHarnessClosed?.("main");
		this.handle?.harness.requestShutdown();
		this.handle = undefined;
		await Promise.resolve();
	}
}

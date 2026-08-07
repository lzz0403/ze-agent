/**
 * main-agent.ts — the main agent (strategic layer, §3.1, §7, §13.2).
 *
 * One persistent AgentHarness per run, gated to three tools — `submit_seeds`,
 * `patrol_decision`, `load_skill` (§3.1: the main agent never runs exploits
 * and never writes into a tree's blackboard). Two turn kinds:
 *
 * - Seed generation (§3.1.1): proposals are captured via `submit_seeds`,
 *   validated field by field (untrusted output, §17), deduplicated by
 *   fingerprint, and truncated to the top `maxTrees` by priority (ties break
 *   by listed order); leftovers are kept for later planting. §14.17: an
 *   empty answer is re-asked once with a stricter prompt, then the user is
 *   asked for direction (the engine drives that loop).
 * - Patrol decision (§7): every patrol tick the main agent receives the
 *   forest digest — the only place global visibility enters an LLM context —
 *   and answers via `patrol_decision` (wakes / plants / finish). The engine
 *   validates and applies the decision; an LLM failure is a no-op tick.
 *
 * The pure helpers (normalizeSeeds, selectSeeds, parsePatrolDecision,
 * forestDigest) carry the truncation/dedup/digest logic and are unit-tested
 * without a harness.
 */

import { join } from "node:path";
import {
	createLoadSkillTool,
	createPolicyHook,
	createSaveArtifactTool,
	type RunnerToolContext,
} from "./agent-runner.ts";
import type { ConfirmedScope } from "./intake.ts";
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
	type Model,
	type Models,
	NodeExecutionEnv,
	type Skill,
	Type,
} from "./pi.ts";
import { mainAgentSystemPrompt, renderPatrolTurn, renderSeedGenerationTurn } from "./prompts.ts";
import { normalizeIdeaKey } from "./tree/fingerprint.ts";
import { ideaPayloadOf } from "./tree/merge.ts";
import { stalledTrees, wakeTarget } from "./tree/projection.ts";
import type { Budgets, Forest, SeedProposal } from "./tree/types.ts";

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
 * Render the compact forest digest the main agent decides over (§7): counts,
 * newest activity, dead-idea digest, budget usage, stalled trees with their
 * suggested wake targets, blocked (failed) agents highlighted, untried ideas,
 * and the leftover seeds with their planting indices.
 */
export function forestDigest(forest: Forest, now: number, windowSec: number): string {
	const lines: string[] = ["## Forest digest"];
	const trees = Object.values(forest.trees);
	const agentCount = trees.reduce((sum, tree) => sum + Object.keys(tree.agents).length, 0);
	lines.push(
		`budgets: trees ${trees.length}/${forest.budgets.maxTrees}, agents ${agentCount}/${forest.budgets.maxTotalNodes}` +
			(forest.flag !== undefined ? `, flag: ${forest.flag}` : ""),
	);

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
	readonly scope: ConfirmedScope;
	readonly skills: readonly Skill[];
	readonly models: Models;
	readonly model: Model<any>;
	readonly budgets: Budgets;
}

interface MainHandle {
	readonly harness: AgentHarness<any>;
	captured?: { toolName: string; details: unknown };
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
		const env = new NodeExecutionEnv({ cwd: deps.worktree });
		const sessionsRoot = join(deps.runDir, "main", "sessions");
		const store = createJsonlSessionStore({ fs: env, sessionsRoot });
		const session = await createSessionRepository({ store }).create({
			id: "main",
			cwd: deps.worktree,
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
		const tools: AgentHarnessTool<any, any, any>[] = [
			createBashTool(),
			createReadTool(),
			createWriteTool(),
			createEditTool(),
			createSaveArtifactTool(),
			createSubmitSeedsTool(),
			createPatrolDecisionTool(),
			createLoadSkillTool(),
		];
		const streamOptions: AgentHarnessStreamOptions = {
			timeoutMs: deps.budgets.agentTurnTimeoutSec * 1000,
			maxRetries: 1,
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
				],
			}),
		};
		const policy = createPolicyHook(deps.scope);
		handle.harness.on("tool_call", (event) => policy(event));
		handle.harness.on("tool_result", (event) => {
			if (event.toolName !== "submit_seeds" && event.toolName !== "patrol_decision") return undefined;
			handle.captured = { toolName: event.toolName, details: event.details };
			return { terminate: true };
		});
		this.handle = handle;
		return handle;
	}

	/**
	 * One main-agent turn: resolves with the captured tool details, or
	 * undefined on provider error, timeout, abort, or a turn that ended
	 * without the expected tool call (the engine treats it as a failed turn,
	 * never as evidence — §5.5).
	 */
	private async turn(promptText: string, expectedTool: string): Promise<unknown | undefined> {
		const handle = await this.harness();
		const timeoutMs = this.deps.budgets.agentTurnTimeoutSec * 1000;
		handle.captured = undefined;
		const timer = setTimeout(() => {
			void handle.harness.abort();
		}, timeoutMs);
		try {
			await handle.harness.prompt(promptText);
			// The hook mutates `captured` out of band; TS narrowed it to undefined
			// at the reset above, so re-read it through the declared field type.
			const captured = handle.captured as MainHandle["captured"];
			if (captured?.toolName === expectedTool) return captured.details;
			return undefined;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * The §3.1 seed-generation turn. `strict` re-asks after an empty answer
	 * (§14.17); `direction` carries the user's steering text. Returns the
	 * validated proposals, or undefined when the turn itself failed.
	 */
	async generateSeeds(options: { strict?: boolean; direction?: string } = {}): Promise<NormalizedSeeds | undefined> {
		const details = await this.turn(
			renderSeedGenerationTurn(this.deps.scope, { maxTrees: this.deps.budgets.maxTrees }, options),
			"submit_seeds",
		);
		if (details === undefined) return undefined;
		return normalizeSeeds(details);
	}

	/**
	 * The §7 patrol turn: the digest is the only global-visibility LLM
	 * context. Returns the validated decision, or undefined on turn failure
	 * (the engine treats it as a no-op tick).
	 */
	async patrolDecision(digest: string): Promise<ParsedPatrolDecision | undefined> {
		const details = await this.turn(renderPatrolTurn(digest), "patrol_decision");
		if (details === undefined) return undefined;
		return parsePatrolDecision(details);
	}

	/** §7/§14.16: abort the main agent's harness; its session stays on disk. */
	async shutdown(): Promise<void> {
		this.handle?.harness.requestShutdown();
		this.handle = undefined;
		await Promise.resolve();
	}
}

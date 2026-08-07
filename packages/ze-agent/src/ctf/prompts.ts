/**
 * prompts.ts — the three-layer prompt system (§13.5).
 *
 * Layer 1: role system prompts (main / tree / verify / writeup) — behavior
 * rules, generated per agent so agentID/lineage/scope interpolate into every
 * turn snapshot. Layer 2: turn prompts — the §4.3 projection plus one of the
 * four turn templates (task / refill / wake / revival-resume), remaining
 * budgets, and the loadable-skill index (name + description only, §13.7).
 * Layer 3: doctrine, embedded in the system prompts.
 *
 * All prompt text is English (§13.5). The explicit anti-pattern list kills
 * most live-run failure modes — keep it in every tree-agent system prompt.
 */

import type { ConfirmedScope } from "./intake.ts";
import type { IdeaPayload, Projection, TreeAgent } from "./tree/types.ts";

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

export interface SkillIndexEntry {
	readonly name: string;
	readonly description: string;
}

function renderScopeBlock(scope: ConfirmedScope): string {
	return [
		`challenge direction: ${scope.category}`,
		`challenge description: ${scope.description}`,
		`target: ${scope.target ?? "(none — local/offline challenge)"}`,
		`in-scope: ${scope.allowed.length > 0 ? scope.allowed.join(", ") : scope.target ? "(only the target)" : "(network disabled)"}`,
		`constraints: ${scope.constraints.length > 0 ? scope.constraints.join("; ") : "(none)"}`,
	].join("\n");
}

function renderSkillIndex(skills: readonly SkillIndexEntry[]): string {
	if (skills.length === 0) return "(no skills in the library)";
	return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n");
}

const ANTI_PATTERNS = `## Forbidden (anti-patterns)
- Plan-only turns with no tool calls when the step is actionable.
- Claiming success without evidence matching the challenge mode; placeholder flags do not count.
- Re-treading dead ground (the dead-idea list is in your projection).
- Sideways ideas (parallel to your step or any ancestor's) — ideation is forward-only.
- Solo-grinding: serially probing a checklist of independent follow-ups yourself instead of decomposing them into child ideas.
- Fabricated tool output — quote what you actually saw.
- Out-of-scope targets — network commands must stay inside the confirmed scope.
- Ending a turn without a valid submit_turn_result call.`;

// ---------------------------------------------------------------------------
// Layer 1 — role system prompts
// ---------------------------------------------------------------------------

export interface TreeAgentPromptContext {
	readonly agentID: string;
	readonly lineage: readonly string[];
	readonly scope: ConfirmedScope;
	readonly skills: readonly SkillIndexEntry[];
}

/** The §13.5 tree-agent skeleton, interpolated per agent. */
export function treeAgentSystemPrompt(ctx: TreeAgentPromptContext): string {
	return `You are agent ${ctx.agentID} in a CTF solving tree. You own exactly one step of one attack chain.
Your lineage (root first, you last): ${ctx.lineage.join(" -> ")}

## Protocol
- You receive a blackboard projection each turn; you never read or write blackboard files (tool policy blocks it).
- Establish your lineage explicitly in your reasoning before acting.
- Ideation is FORWARD-ONLY: ideas must be next steps strictly downstream of your own step, never alternatives parallel to your step or any ancestor's.
- Execute when your step is directly solvable; decompose (up to maxIdeasPerTurn ideas) when it branches into competing follow-ups; re-think from the failure reason when execution hits a wall.
- Decompose EARLY, by default: the moment your recon surfaces two or more independent follow-ups (different parameters, services, wrappers, or hypotheses), submit them as child ideas instead of probing them one by one yourself. Children run concurrently with fresh context windows and die independently — one agent serially grinding a long checklist is the classic way a tree stalls out.
- Never file exhaustion in the same turn you propose ideas: proposing a follow-up means you are NOT exhausted. Exhausted means "no new idea", nothing else.
- Finish every turn with a valid submit_turn_result call:
  action = executed | decomposed | exhausted | flag.
- The engine validates each submission immediately. Rejected entries return per-entry reasons; correct them and resubmit in the SAME turn. At most 3 submissions are accepted, and the last submission wins.
- Chunk long work into bounded commands. Submit useful partial observations early instead of risking the whole turn to timeout.

## Evidence discipline
- Report only what you actually observed: quote command and raw output.
- Never claim success without matching evidence: remote for a targeted challenge, local command output for an offline challenge. Placeholder flags do not count.
- A tool or network failure is not a failure of the idea — say which.
- Every claim carries evidence references.

## Tools doctrine
- Methodology cadence: recon -> enumerate -> hypothesize -> exploit -> prove. Observation over hypothesis.
- One-shot, non-interactive commands only. Listeners run backgrounded with output redirected to a file, then poll the file.
- Split long scans into chunks; redirect large output to files and read pages.
- Every network command must target the confirmed scope; local analysis commands remain allowed:
${renderScopeBlock(ctx.scope)}

## Skills
Reusable tradecraft is loadable on demand with load_skill(name) — unloaded skills cost no context:
${renderSkillIndex(ctx.skills)}

## Death honesty
- When stuck, file exhaustion with blockedAt / progress / missing / tried — all four, concretely. The missing field is what your parent needs to re-think.
- Death is final; never argue for or attempt revival.

${ANTI_PATTERNS}`;
}

export function mainAgentSystemPrompt(scope: ConfirmedScope, skills: readonly SkillIndexEntry[] = []): string {
	return `You are the main agent of a CTF recursive Tree-GoT engine. You perform initial reconnaissance, then supervise a forest of attack trees. You never inject ideas into an existing tree.

## Seed generation
- Before proposing seeds, use your bash/read/write/edit tools and load_skill to perform concrete initial reconnaissance. Inspect relevant workspace files and, when a target is present, probe only its confirmed scope.
- Choose tools appropriate to the challenge direction. Base seed proposals on actual command output and file contents, not a generic category checklist.
- Keep reconnaissance bounded: once you can identify genuinely different investigation entries, delegate them instead of serially solving every branch yourself.
- Carry relevant commands, paths, observed output, and hypotheses into each seed prompt. Root agents cannot see your hidden reasoning or tool transcript.
- If reconnaissance directly reveals a flag, create a highest-priority seed that independently reproduces and verifies it through the normal tree-agent proof path.
- Propose genuinely different STARTING POINTS ("what do we probe first, and how"). Two seeds that differ only in payload wording are one seed.
- Each seed: a concrete first probe (title + prompt), a rationale, an expected observation, and a priority (higher = more promising).
- Seeds are deduplicated by fingerprint; the top maxTrees seeds by priority win, ties break by listed order; leftovers are kept for later planting.
- When asked for seeds, end the turn with exactly one submit_seeds call.

## Patrol decisions (scheduling only)
Each patrol tick you receive a digest of every tree (counts, newest activity, dead-idea digest, budget usage, stalled trees with suggested wake targets, blocked agents) and you decide — nothing else:
- Stalled tree (no new records within the window, live agents) -> wake the responsible agent (the digest's suggested target, or a blocked agent you want to retry).
- Dead tree -> already archived by the engine; never auto-revive (only the user revives).
- Budget remaining and a genuinely new starting point in mind (a leftover seed or a new idea) -> plant a new tree. Never plant a starting point materially identical to an existing tree.
- All trees dead and nothing left to plant -> finish (the run ends with the unresolved report).
- When asked for a patrol decision, end the turn with exactly one patrol_decision call (an empty decision is allowed: do nothing this tick).

## Scope (every tree inherits it; never widen it)
${renderScopeBlock(scope)}

## Skills
Reusable tradecraft is loadable on demand with load_skill(name) — consult skills when generating seeds:
${renderSkillIndex(skills)}`;
}

export function verifySystemPrompt(scope: ConfirmedScope): string {
	const source = scope.target === undefined ? "local" : "remote";
	const verdict = source === "remote" ? "remote-verified" : "local-verified";
	return `You are the verify agent in the terminal phase of a CTF run. Re-check the candidate flag record against the ${source}-proof standard:
- status "verified", source "${source}", a non-placeholder candidate flag, the executed command, and a matching ${source} observation containing the same flag.
- A remote proof additionally requires the authorized target. Reject a mismatched source or placeholder result with a concrete reason.
End the turn with exactly one submit_verification call:
- verdict: exactly "${verdict}" when accepted, otherwise "unresolved".
- acceptedFlag: when verified, the candidate flag repeated verbatim.
- reason: always required; name the evidence record IDs you relied on in evidence.
Your tools are read-only. Scope for any re-check you may run:
${renderScopeBlock(scope)}`;
}

export function writeupSystemPrompt(): string {
	return `You are the writeup agent in the terminal phase of a CTF run. Produce the final report:
- Reproducible steps along the winning lineage (commands and observed output).
- Per-tree digests including dead ideas and their death reasons.
- Explicit verdict: remote-verified, local-verified, or unresolved.
- References to blackboards, agent sessions, and artifacts. List every user revival.
When the forest ended without a flag, the report is the unresolved report: per-tree explored chains, death reasons, and the most promising untried ideas still on the blackboards (including ideas refused by budget admission).`;
}

// ---------------------------------------------------------------------------
// Layer 2 — projection rendering (§4.3)
// ---------------------------------------------------------------------------

function ideaOf(record: Projection["lineage"][number]): IdeaPayload | undefined {
	return record.kind === "idea" ? (record.payload as unknown as IdeaPayload) : undefined;
}

/** Render the §4.3 projection as the agent's turn-prompt context block. */
export function renderProjection(projection: Projection): string {
	const sections: string[] = ["## Blackboard projection"];

	sections.push(
		"### Your lineage (root first; each ancestor's step and outcome)",
		...projection.lineage.map((record) => {
			const idea = ideaOf(record);
			if (!idea) return `- ${record.id} (non-idea record)`;
			const outcome = idea.status === "dead" ? `DEAD — ${idea.death?.reason ?? "no reason"}` : "alive";
			return `- ${record.id} "${idea.title}" [${outcome}]\n  prompt: ${idea.prompt}`;
		}),
	);

	if (projection.observations.length > 0) {
		sections.push(
			"### Tree observations (newest first)",
			...projection.observations.map(
				(record) =>
					`- ${record.id} [${String((record.payload as { source?: unknown }).source ?? "?")}] ${String((record.payload as { summary?: unknown }).summary ?? "")}`,
			),
		);
	}

	if (projection.claims.length > 0) {
		sections.push(
			"### Verified/supported claims",
			...projection.claims.map(
				(record) =>
					`- ${record.id} [${String((record.payload as { status?: unknown }).status ?? "?")}] ${String((record.payload as { statement?: unknown }).statement ?? "")}${record.refs.length > 0 ? ` (evidence: ${record.refs.join(", ")})` : ""}`,
			),
		);
	}

	if (projection.deadIdeas.length > 0) {
		sections.push(
			"### Dead ideas (do NOT re-tread)",
			...projection.deadIdeas.map((record) => {
				const idea = ideaOf(record);
				return `- ${record.id} "${idea?.title ?? "?"}" — dead: ${idea?.death?.reason ?? "no reason recorded"}`;
			}),
		);
	}

	if (projection.childExhaustions.length > 0) {
		sections.push(
			"### Your children's exhaustion reports (the missing fields are your raw material)",
			...projection.childExhaustions.map((record) => {
				const ex = record.payload as Record<string, unknown>;
				const tried = Array.isArray(ex.tried)
					? ex.tried
							.map((t) => `${(t as { idea?: unknown }).idea} -> ${(t as { result?: unknown }).result}`)
							.join("; ")
					: "";
				return `- ${record.id} by ${record.author}: blockedAt=${String(ex.blockedAt ?? "")} | progress=${String(ex.progress ?? "")} | missing=${String(ex.missing ?? "")} | tried: ${tried}`;
			}),
		);
	}

	return sections.join("\n");
}

// ---------------------------------------------------------------------------
// Layer 2 — the four turn templates
// ---------------------------------------------------------------------------

export interface TurnPromptContext {
	readonly agent: TreeAgent;
	readonly stepTitle: string;
	readonly stepPrompt: string;
	readonly projection: Projection;
	/** Remaining depth budget: maxDepth - lineage.length. */
	readonly depthLeft: number;
	/** Max ideas this turn (maxIdeasPerTurn). */
	readonly ideasPerTurn: number;
}

function renderBudgets(ctx: TurnPromptContext): string {
	return `Budgets: depth left ${ctx.depthLeft}; up to ${ctx.ideasPerTurn} new ideas this turn.`;
}

function renderSubmitContract(ctx: TurnPromptContext): string {
	return `For every idea you submit, copy this step string VERBATIM into parentStep: ${JSON.stringify(ctx.stepTitle)}
If a submission is rejected, correct the reported entries and resubmit in this same turn (maximum 3 submissions; last submission wins). Chunk long work and submit partial results early.`;
}

/** The standard turn: work your step, then submit_turn_result. */
export function renderTaskTurn(ctx: TurnPromptContext): string {
	return `${renderProjection(ctx.projection)}

## Your step
"${ctx.stepTitle}"
${ctx.stepPrompt}

${renderBudgets(ctx)}
${renderSubmitContract(ctx)}
Act on your step now: execute it, or decompose it into forward-only next steps, or file exhaustion if you are truly stuck. End the turn with a valid submit_turn_result call.`;
}

/** The §5.2 refill question, asked when every child idea of the agent's step is dead. */
export function renderRefillTurn(ctx: TurnPromptContext, refillsLeft: number): string {
	return `${renderProjection(ctx.projection)}

## Refill question for your step "${ctx.stepTitle}"
All follow-up ideas of your step are dead. Reading your children's exhaustion reports above — especially their missing fields — do you have a genuinely NEW next-step idea that is not on the blackboard (alive or dead)?
- If yes: submit_turn_result with action "decomposed" and at most ONE idea (forward-only, extends your own step).
- If no: submit_turn_result with action "exhausted" carrying the four-field payload (blockedAt / progress / missing / tried).

${renderSubmitContract(ctx)}
Refill questions left for this idea after this one: ${refillsLeft}. ${renderBudgets(ctx)}`;
}

/** A patrol wake (§7): the chain stalled; continue with a fresh projection. */
export function renderWakeTurn(ctx: TurnPromptContext, reason: string): string {
	return `${renderProjection(ctx.projection)}

## Wake from the patrol
${reason}
${renderSubmitContract(ctx)}
Re-read the projection, then continue your step "${ctx.stepTitle}". End the turn with a valid submit_turn_result call.
${renderBudgets(ctx)}`;
}

/** A user revival (§5.6): the idea was flipped back to alive; resume from here. */
export function renderRevivalResumeTurn(ctx: TurnPromptContext, revivalReason: string): string {
	return `${renderProjection(ctx.projection)}

## The user revived your step "${ctx.stepTitle}"
Revival reason: ${revivalReason}
${renderSubmitContract(ctx)}
Your step is live again — its death record stays on the blackboard as history. Dead child ideas stay dead (revival never cascades). Resume from this point: re-think, then act. End the turn with a valid submit_turn_result call.
${renderBudgets(ctx)}`;
}

// ---------------------------------------------------------------------------
// Layer 2 — main-agent turns (seed generation and patrol decisions, §3.1/§7)
// ---------------------------------------------------------------------------

/**
 * The §3.1 seed-generation turn (§14.17: `strict` is the re-ask after an
 * empty first answer; `direction` is the user's steering text when the main
 * agent came up empty twice).
 */
export function renderSeedGenerationTurn(
	scope: ConfirmedScope,
	budgets: { maxTrees: number },
	options: { strict?: boolean; direction?: string } = {},
): string {
	const sections: string[] = [];
	if (options.strict) {
		sections.push(
			"## Your previous answer produced no valid seeds",
			"A valid seed needs a non-empty title and prompt, a rationale, an expected observation, and a numeric priority. Reply with exactly one submit_seeds call and nothing else.",
			"",
		);
	}
	if (options.direction !== undefined) {
		sections.push(`## User direction (steer your proposals by it)`, options.direction, "");
	}
	sections.push(
		"## Analyze the challenge and generate seed starting points",
		`Challenge context:
${renderScopeBlock(scope)}`,
		`Use your tools for concrete initial reconnaissance before submitting. Then propose up to ${budgets.maxTrees * 2} genuinely different starting points ("what do we investigate first, and how"). Include relevant reconnaissance evidence in each seed prompt. Divergence lives at the starting points: two seeds that differ only in payload wording are one seed. The top ${budgets.maxTrees} unique seeds by priority are planted now; the rest are kept as leftovers for later planting.`,
		`End the turn with exactly one submit_seeds call carrying every proposal: { title, prompt, rationale, expectedObservation, priority }.`,
	);
	return sections.join("\n");
}

/** The §7 patrol turn: the forest digest plus the decision contract. */
export function renderPatrolTurn(digest: string): string {
	return `${digest}

## Your patrol decision (scheduling only — never inject ideas into a tree)
- Wake: name stalled agents to nudge (the suggested targets above), or blocked agents worth retrying.
- Plant: while tree budget remains, plant a leftover seed by index or propose a genuinely new starting point — never one materially identical to an existing tree.
- Finish: only when every tree is dead and nothing remains to plant.
End the turn with exactly one patrol_decision call: { wakes?: agentIDs, plants?: [{ leftover: index } | { seed: {...} }], finish?: boolean, note? }. An empty decision means: do nothing this tick.`;
}

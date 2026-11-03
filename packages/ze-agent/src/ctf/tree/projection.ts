/**
 * projection.ts — the §4.3 read model and §7 stall detection.
 *
 * An agent's prompt context contains exactly: its full lineage chain
 * (uncapped), capped tree-wide observations and verified/supported claims,
 * the tree's dead idea records with death reasons, and — for refill turns —
 * the children's exhaustion reports. Lineage and refill ownership stay
 * tree-local. Evidence from other trees is projected through
 * `globalRecords`, making the run one logical blackboard without allowing
 * agents to mutate another tree's immutable records.
 */

import { ideaPayloadOf } from "./merge.ts";
import { synthesisEvidence } from "./synthesis.ts";
import {
	type BlackboardRecord,
	DEFAULT_PROJECTION_CAPS,
	type Forest,
	type Projection,
	type ProjectionCaps,
	type Tree,
} from "./types.ts";

const byNewestFirst = (a: BlackboardRecord, b: BlackboardRecord): number => b.ts - a.ts;

/** §4.3 projection for one agent. Throws when the agent is not in the tree. */
export function projectionFor(
	tree: Tree,
	agentID: string,
	caps: ProjectionCaps = DEFAULT_PROJECTION_CAPS,
	forest?: Forest,
): Projection {
	const agent = tree.agents[agentID];
	if (!agent) throw new Error(`projectionFor: agent "${agentID}" is not in tree "${tree.root}"`);

	// (1) full lineage chain with each ancestor's step and outcome — uncapped.
	const lineage: BlackboardRecord[] = [];
	for (const ancestorID of agent.lineage) {
		const ideaRecordID = tree.agents[ancestorID]?.ideaRecord;
		const record = ideaRecordID ? tree.records[ideaRecordID] : undefined;
		if (record?.kind === "idea") lineage.push(record);
	}

	// (2) tree-wide observations and verified/supported claims, capped.
	const observations: BlackboardRecord[] = [];
	const claims: BlackboardRecord[] = [];
	// (3) dead idea records with their death reasons, capped.
	const deadIdeas: BlackboardRecord[] = [];
	// (4) refill turns: the exhaustion reports of the agent's children.
	const childExhaustions: BlackboardRecord[] = [];
	const toolEvidence: BlackboardRecord[] = [];
	const childSet = new Set(agent.children);

	for (const record of Object.values(tree.records)) {
		switch (record.kind) {
			case "observation":
				observations.push(record);
				break;
			case "claim": {
				const status = (record.payload as { status?: unknown }).status;
				if (status === "verified" || status === "supported") claims.push(record);
				break;
			}
			case "idea":
				if (ideaPayloadOf(record)?.status === "dead") deadIdeas.push(record);
				break;
			case "exhaustion":
				if (childSet.has(record.author)) childExhaustions.push(record);
				break;
			case "tool-evidence":
				toolEvidence.push(record);
				break;
			default:
				break;
		}
	}

	observations.sort(byNewestFirst);
	claims.sort(byNewestFirst);
	deadIdeas.sort(byNewestFirst);
	childExhaustions.sort((a, b) => a.ts - b.ts);
	toolEvidence.sort(byNewestFirst);
	const globalRecords = Object.values(forest?.trees ?? {})
		.filter((candidate) => candidate.root !== tree.root)
		.flatMap((candidate) => Object.values(candidate.records))
		.filter((record) => {
			if (record.kind === "observation" || record.kind === "flag" || record.kind === "note") return true;
			if (record.kind !== "claim") return false;
			const status = (record.payload as { status?: unknown }).status;
			return status === "verified" || status === "supported";
		})
		.sort(byNewestFirst)
		.slice(0, caps.globalRecords);
	const globalFailures =
		forest?.hero === undefined
			? []
			: Object.values(forest.trees)
					.filter((candidate) => candidate.root !== tree.root)
					.flatMap((candidate) => Object.values(candidate.records))
					.filter((record) => record.kind === "exhaustion")
					.sort(byNewestFirst)
					.slice(0, 12);

	return {
		lineage,
		observations: observations.slice(0, caps.observations),
		claims: claims.slice(0, caps.claims),
		deadIdeas: deadIdeas.slice(0, caps.deadIdeas),
		childExhaustions,
		sharedFacts: [...(forest?.sharedFacts ?? [])].sort((a, b) => b.ts - a.ts).slice(0, caps.sharedFacts),
		synthesisEvidence: synthesisEvidence(tree, agentID).slice(-caps.synthesisEvidence),
		directions: [...(forest?.directions ?? [])]
			.filter(
				(direction) =>
					direction.mainOnly !== true &&
					(direction.tree === undefined || direction.tree === tree.root) &&
					(direction.agent === undefined || direction.agent === agentID),
			)
			.sort((a, b) => b.at - a.at)
			.slice(0, caps.directions),
		toolEvidence: toolEvidence.slice(0, caps.toolEvidence),
		globalRecords,
		...(forest?.hero !== undefined ? { heroHypotheses: forest.hero.hypotheses, globalFailures } : {}),
	};
}

/**
 * §7 stall detection: a tree is stalled when it is not dead, has no running
 * agent, and its newest blackboard record is older than the window. Returns
 * the stalled trees' root agent IDs.
 */
export function stalledTrees(forest: Forest, now: number, windowSec: number): string[] {
	const cutoff = now - windowSec * 1000;
	const stalled: string[] = [];
	for (const tree of Object.values(forest.trees)) {
		if (tree.dead) continue; // archived / dead trees are never stalled
		if (Object.values(tree.agents).some((agent) => agent.state === "active")) continue;
		const newest = Object.values(tree.records).reduce((max, record) => Math.max(max, record.ts), 0);
		if (newest < cutoff) stalled.push(tree.root);
	}
	return stalled;
}

/**
 * §7 wake target (confirmed rule): the deepest agent on the stalled chain
 * that still has untried ideas — an agent still `waiting` whose own idea
 * record is alive — with the root agent as fallback. "Deepest" is the
 * longest lineage; ties break toward the higher agent sequence (newest
 * branch first), keeping the choice deterministic. Failed agents are not
 * suggested here: they are highlighted in the patrol digest as blocked and
 * the main agent may name them explicitly (§14.14).
 */
export function wakeTarget(tree: Tree, maxConsecutiveAgentFailures = Number.POSITIVE_INFINITY): string | undefined {
	let best: { id: string; depth: number; seq: number } | undefined;
	for (const agent of Object.values(tree.agents)) {
		if (agent.consecutiveFailures >= maxConsecutiveAgentFailures) continue;
		if (agent.state !== "waiting") continue;
		if (ideaPayloadOf(tree.records[agent.ideaRecord])?.status !== "alive") continue;
		const seq = Number(agent.id.split("/a")[1] ?? 0);
		if (!best || agent.lineage.length > best.depth || (agent.lineage.length === best.depth && seq > best.seq)) {
			best = { id: agent.id, depth: agent.lineage.length, seq };
		}
	}
	if (best) return best.id;
	const root = tree.agents[tree.root];
	return root && (root.consecutiveFailures ?? 0) < maxConsecutiveAgentFailures ? tree.root : undefined;
}

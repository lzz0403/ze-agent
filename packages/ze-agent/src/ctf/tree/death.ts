/**
 * death.ts — death percolation primitives (§5, §10).
 *
 * Death is an AND over the subtree, recorded as a status flip on the idea
 * record — never a new record, never a deletion (§2.5, §2.6). The only two
 * mutators anywhere in the engine live here: `killIdea` (orchestrator-only,
 * §5.2) and `reviveIdea` (user-action-only, §5.6). Both return new Tree
 * objects; inputs are never mutated.
 */

import { ideaPayloadOf } from "./merge.ts";
import type { BlackboardRecord, Budgets, IdeaDeath, Tree } from "./types.ts";

/** Status of an idea record; undefined when the record is missing or not an idea. */
export function ideaStatus(tree: Tree, ideaID: string): "alive" | "dead" | undefined {
	return ideaPayloadOf(tree.records[ideaID])?.status;
}

export function ideaDead(tree: Tree, ideaID: string): boolean {
	return ideaStatus(tree, ideaID) === "dead";
}

/** The agent spawned for an idea record (every agent corresponds to exactly one idea, §5). */
export function ownerOfIdea(tree: Tree, ideaID: string) {
	return Object.values(tree.agents).find((agent) => agent.ideaRecord === ideaID);
}

/**
 * Child ideas of an idea: the idea records the owner's children were spawned
 * for (the owner's decomposition fan-out attached under its own step, §2.3).
 */
export function childIdeaRecords(tree: Tree, ideaID: string): readonly BlackboardRecord[] {
	const owner = ownerOfIdea(tree, ideaID);
	if (!owner) return [];
	const children: BlackboardRecord[] = [];
	for (const childID of owner.children) {
		const record = tree.records[tree.agents[childID]?.ideaRecord ?? ""];
		if (record?.kind === "idea") children.push(record);
	}
	return children;
}

/**
 * Every child idea of the idea has status `dead`. Vacuously true with zero
 * children — the zero-children case of §5.1.
 */
export function childrenDead(tree: Tree, ideaID: string): boolean {
	return childIdeaRecords(tree, ideaID).every((record) => ideaPayloadOf(record)?.status === "dead");
}

/** The tree is dead when its root's seed idea record is dead (§5.4). */
export function treeDead(tree: Tree): boolean {
	return ideaDead(tree, tree.seedIdea);
}

/**
 * Whether the orchestrator may ask the owner another refill question
 * (§5.2 step 1, §14.21). When this returns false and all child ideas are
 * dead, the idea flips without another question.
 */
export function refillAllowed(tree: Tree, agentID: string, budgets: Budgets): boolean {
	const agent = tree.agents[agentID];
	return agent !== undefined && agent.refills < budgets.maxRefillsPerIdea;
}

function withAgentState(tree: Tree, agentID: string, state: Tree["agents"][string]["state"]): Tree {
	const agent = tree.agents[agentID];
	if (!agent || agent.state === state) return tree;
	return { ...tree, agents: { ...tree.agents, [agentID]: { ...agent, state } } };
}

/**
 * Orchestrator-only status mutator (§5.2 step 3): flips the idea record's
 * status to `dead` and fills `death` (reason + evidence references).
 * Guards: the record must be a live idea and every child idea must be dead
 * (§2.5). Throws on protocol violations — misuse is an orchestrator bug.
 */
export function killIdea(tree: Tree, ideaID: string, death: IdeaDeath): Tree {
	const record = tree.records[ideaID];
	if (!record || record.kind !== "idea") throw new Error(`killIdea: "${ideaID}" is not an idea record`);
	const idea = ideaPayloadOf(record)!;
	if (idea.status !== "alive") throw new Error(`killIdea: "${ideaID}" is already dead — death is final (§2.5)`);
	if (!childrenDead(tree, ideaID)) {
		throw new Error(`killIdea: "${ideaID}" still has live child ideas — death is an AND over the subtree (§2.5)`);
	}
	let next: Tree = {
		...tree,
		records: { ...tree.records, [ideaID]: { ...record, payload: { ...idea, status: "dead", death } } },
	};
	const owner = ownerOfIdea(next, ideaID);
	if (owner) next = withAgentState(next, owner.id, "dead");
	if (ideaID === next.seedIdea) next = { ...next, dead: true };
	return next;
}

/**
 * User-action-only reversal (§5.6): sets status back to `alive`, keeps the
 * `death` attribute for history, adds `revival`. Never cascades — dead
 * children stay dead. Applied to the seed idea of an archived tree, the tree
 * is un-archived. Throws when the record is not a dead idea (unknown or alive
 * records are rejected, §14.19).
 */
export function reviveIdea(tree: Tree, ideaID: string, reason: string, at: number): Tree {
	const record = tree.records[ideaID];
	if (!record || record.kind !== "idea") throw new Error(`reviveIdea: "${ideaID}" is not an idea record`);
	const idea = ideaPayloadOf(record)!;
	if (idea.status !== "dead") {
		throw new Error(`reviveIdea: "${ideaID}" is alive — revival is only for dead records (§5.6)`);
	}
	let next: Tree = {
		...tree,
		records: {
			...tree.records,
			[ideaID]: { ...record, payload: { ...idea, status: "alive", revival: { reason, by: "user", at } } },
		},
	};
	const owner = ownerOfIdea(next, ideaID);
	if (owner) next = withAgentState(next, owner.id, "active");
	// §5.6: reviving the seed idea un-archives the tree; patrol coverage resumes.
	if (ideaID === next.seedIdea) next = { ...next, dead: false, archived: false };
	return next;
}

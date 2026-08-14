import type { BlackboardRecord, Tree } from "./types.ts";

export function agentSubtreeIDs(tree: Tree, agentID: string): Set<string> {
	return new Set(
		Object.values(tree.agents)
			.filter((agent) => agent.lineage.includes(agentID))
			.map((agent) => agent.id),
	);
}

export function synthesisEvidence(tree: Tree, agentID: string): BlackboardRecord[] {
	const subtree = agentSubtreeIDs(tree, agentID);
	subtree.delete(agentID);
	return Object.values(tree.records)
		.filter(
			(record) =>
				subtree.has(record.author) &&
				(record.kind === "observation" ||
					record.kind === "tool-evidence" ||
					record.kind === "exhaustion" ||
					(record.kind === "claim" &&
						["supported", "verified", "refuted"].includes(String(record.payload.status)))),
		)
		.sort((a, b) => a.ts - b.ts);
}

export function synthesisViable(tree: Tree, ideaID: string): boolean {
	const owner = Object.values(tree.agents).find((agent) => agent.ideaRecord === ideaID);
	return owner !== undefined && synthesisEvidence(tree, owner.id).length > 0;
}

export function refInsideAgentSubtree(tree: Tree, author: string, record: BlackboardRecord): boolean {
	if (record.author === author) return true;
	return tree.agents[record.author]?.lineage.includes(author) === true;
}

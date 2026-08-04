/**
 * Shared fixtures for tree-module tests: builds small plain-data trees.
 *
 * Layout of the default fixture tree t1:
 *   t1/a0 (root, seed idea t1/r1 "Probe the login parameter surface")
 *   ├── t1/a1 (idea t1/r2 "error-based injection")
 *   └── t1/a2 (idea t1/r3 "time-based blind injection")
 */

import { normalizeIdeaKey } from "../../../src/ctf/tree/fingerprint.ts";
import type { BlackboardRecord, Tree, TreeAgent } from "../../../src/ctf/tree/types.ts";

export function makeIdeaRecord(
	id: string,
	author: string,
	lineage: readonly string[],
	parentStep: string,
	title: string,
	overrides: { status?: "alive" | "dead"; prompt?: string; fingerprint?: string; ts?: number } = {},
): BlackboardRecord {
	const prompt = overrides.prompt ?? `Execute: ${title}`;
	return {
		id,
		tree: lineage[0],
		lineage,
		author,
		kind: "idea",
		ts: overrides.ts ?? 1000,
		refs: [],
		payload: {
			title,
			prompt,
			fingerprint: overrides.fingerprint ?? normalizeIdeaKey(title + prompt),
			parentStep,
			status: overrides.status ?? "alive",
		},
	};
}

export function makeAgent(
	id: string,
	ideaRecord: string,
	options: {
		parent?: string;
		lineage?: readonly string[];
		children?: readonly string[];
		state?: TreeAgent["state"];
		refills?: number;
		lastTurnAt?: number;
	} = {},
): TreeAgent {
	return {
		id,
		tree: `${id.split("/")[0]}/a0`,
		lineage: options.lineage ?? (options.parent ? [`${id.split("/")[0]}/a0`, id] : [id]),
		parent: options.parent,
		ideaRecord,
		children: options.children ?? [],
		refills: options.refills ?? 0,
		respawns: 0,
		consecutiveFailures: 0,
		state: options.state ?? "waiting",
		lastTurnAt: options.lastTurnAt ?? 1000,
	};
}

export const SEED_TITLE = "Probe the login parameter surface";
export const CHILD_TITLE_1 = "error-based injection";
export const CHILD_TITLE_2 = "time-based blind injection";

/** Tree with root + seed idea + two child agents with their idea records. */
export function makeTree(): Tree {
	const seed = makeIdeaRecord("t1/r1", "main", ["t1/a0"], "", SEED_TITLE);
	const child1 = makeIdeaRecord("t1/r2", "t1/a0", ["t1/a0"], SEED_TITLE, CHILD_TITLE_1);
	const child2 = makeIdeaRecord("t1/r3", "t1/a0", ["t1/a0"], SEED_TITLE, CHILD_TITLE_2);
	return {
		root: "t1/a0",
		seedIdea: "t1/r1",
		agents: {
			"t1/a0": makeAgent("t1/a0", "t1/r1", { children: ["t1/a1", "t1/a2"] }),
			"t1/a1": makeAgent("t1/a1", "t1/r2", { parent: "t1/a0" }),
			"t1/a2": makeAgent("t1/a2", "t1/r3", { parent: "t1/a0" }),
		},
		records: { "t1/r1": seed, "t1/r2": child1, "t1/r3": child2 },
		dead: false,
	};
}

/** A second tree (t2) with the same shape, for isolation/dedup-scope tests. */
export function makeSecondTree(): Tree {
	const base = makeTree();
	return {
		...base,
		root: "t2/a0",
		agents: Object.fromEntries(
			Object.entries(base.agents).map(([id, agent]) => [
				id.replace("t1/", "t2/"),
				{
					...agent,
					id: id.replace("t1/", "t2/"),
					tree: "t2/a0",
					lineage: agent.lineage.map((entry) => entry.replace("t1/", "t2/")),
					parent: agent.parent?.replace("t1/", "t2/"),
					children: agent.children.map((child) => child.replace("t1/", "t2/")),
					ideaRecord: agent.ideaRecord.replace("t1/", "t2/"),
				},
			]),
		),
		records: Object.fromEntries(
			Object.entries(base.records).map(([id, record]) => [
				id.replace("t1/", "t2/"),
				{
					...record,
					id: id.replace("t1/", "t2/"),
					tree: "t2/a0",
					lineage: record.lineage.map((entry) => entry.replace("t1/", "t2/")),
				},
			]),
		),
	};
}

export function makeObservation(
	id: string,
	author: string,
	lineage: readonly string[],
	summary: string,
	overrides: { ts?: number; source?: string } = {},
): BlackboardRecord {
	return {
		id,
		tree: lineage[0],
		lineage,
		author,
		kind: "observation",
		ts: overrides.ts ?? 1000,
		refs: [],
		payload: { summary, source: overrides.source ?? "remote" },
	};
}

export function makeExhaustion(
	id: string,
	author: string,
	lineage: readonly string[],
	overrides: { ts?: number; missing?: unknown; tried?: unknown } = {},
): BlackboardRecord {
	return {
		id,
		tree: lineage[0],
		lineage,
		author,
		kind: "exhaustion",
		ts: overrides.ts ?? 1000,
		refs: [],
		payload: {
			blockedAt: "WAF blocks encoded payloads",
			progress: "bypass confirmed reachable",
			missing: overrides.missing ?? "a transport-level evasion",
			tried: overrides.tried ?? [{ idea: "encoding bypass", result: "blocked by WAF" }],
		},
	};
}

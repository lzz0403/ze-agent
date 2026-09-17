import { describe, expect, it } from "vitest";
import { killIdea } from "../../../src/ctf/tree/death.ts";
import { mergeRecords } from "../../../src/ctf/tree/merge.ts";
import { projectionFor, stalledTrees, wakeTarget } from "../../../src/ctf/tree/projection.ts";
import {
	type BlackboardRecord,
	DEFAULT_BUDGETS,
	DEFAULT_PROJECTION_CAPS,
	type Forest,
} from "../../../src/ctf/tree/types.ts";
import { makeExhaustion, makeObservation, makeSecondTree, makeTree } from "./helpers.ts";

function claimRecord(id: string, ts: number, status: string): BlackboardRecord {
	return {
		id,
		tree: "t1/a0",
		lineage: ["t1/a0", "t1/a1"],
		author: "t1/a1",
		kind: "claim",
		ts,
		refs: [],
		payload: { statement: `claim ${id}`, status },
	};
}

describe("projectionFor (§4.3)", () => {
	it("contains the full lineage chain, root first, self last, uncapped", () => {
		const tree = makeTree();
		const projection = projectionFor(tree, "t1/a1");
		expect(projection.lineage.map((record) => record.id)).toEqual(["t1/r1", "t1/r2"]);
		// lineage carries each ancestor's step and outcome
		expect(projection.lineage[0].payload.title).toContain("login parameter surface");
		expect(projection.lineage[1].payload.status).toBe("alive");
	});

	it("caps tree-wide observations at 16, newest first", () => {
		let tree = makeTree();
		const observations = Array.from({ length: 20 }, (_, i) =>
			makeObservation(`t1/r${100 + i}`, "t1/a1", ["t1/a0", "t1/a1"], `obs ${i}`, { ts: 2000 + i }),
		);
		tree = mergeRecords(tree, observations);
		const projection = projectionFor(tree, "t1/a1");
		expect(projection.observations).toHaveLength(DEFAULT_PROJECTION_CAPS.observations);
		expect(projection.observations[0].payload.summary).toBe("obs 19");
	});

	it("keeps only verified/supported claims, capped at 12", () => {
		let tree = makeTree();
		const claims = [
			claimRecord("t1/r50", 1, "proposed"),
			claimRecord("t1/r51", 2, "verified"),
			claimRecord("t1/r52", 3, "refuted"),
			claimRecord("t1/r53", 4, "supported"),
			...Array.from({ length: 12 }, (_, i) => claimRecord(`t1/r${60 + i}`, 10 + i, "verified")),
		];
		tree = mergeRecords(tree, claims);
		const projection = projectionFor(tree, "t1/a1");
		expect(projection.claims).toHaveLength(DEFAULT_PROJECTION_CAPS.claims);
		expect(
			projection.claims.every((record) => ["verified", "supported"].includes(record.payload.status as string)),
		).toBe(true);
	});

	it("lists dead ideas with their death reasons, capped at 12", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "WAF on every encoding", evidence: ["t1/r90"], at: 5000 });
		const projection = projectionFor(tree, "t1/a2");
		expect(projection.deadIdeas.map((record) => record.id)).toEqual(["t1/r2"]);
		const death = (projection.deadIdeas[0].payload as { death?: { reason: string } }).death;
		expect(death?.reason).toBe("WAF on every encoding");
	});

	it("includes children's exhaustion reports for refill turns (§4.3.4)", () => {
		let tree = makeTree();
		// kill t1/a1's idea, then its exhaustion report lands on the blackboard
		tree = killIdea(tree, "t1/r2", { reason: "done", evidence: ["t1/r90"], at: 1 });
		tree = mergeRecords(tree, [makeExhaustion("t1/r90", "t1/a1", ["t1/a0", "t1/a1"])]);
		const parentProjection = projectionFor(tree, "t1/a0");
		expect(parentProjection.childExhaustions.map((record) => record.id)).toEqual(["t1/r90"]);
		// a sibling does not see it as ITS child's report
		const siblingProjection = projectionFor(tree, "t1/a2");
		expect(siblingProjection.childExhaustions).toHaveLength(0);
	});

	it("keeps tree-local sections isolated while exposing evidence through the unified blackboard", () => {
		const tree1 = mergeRecords(makeTree(), [
			makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "tree one evidence"),
		]);
		const tree2 = mergeRecords(makeSecondTree(), [
			makeObservation("t2/r10", "t2/a1", ["t2/a0", "t2/a1"], "tree two shared evidence"),
		]);
		const forest: Forest = {
			runID: "run",
			trees: { "t1/a0": tree1, "t2/a0": tree2 },
			budgets: DEFAULT_BUDGETS,
		};
		const projection = projectionFor(forest.trees["t1/a0"], "t1/a1", DEFAULT_PROJECTION_CAPS, forest);
		const all = [
			...projection.lineage,
			...projection.observations,
			...projection.claims,
			...projection.deadIdeas,
			...projection.childExhaustions,
		];
		expect(all.length).toBeGreaterThan(0);
		expect(all.every((record) => record.tree === "t1/a0")).toBe(true);
		expect(projection.globalRecords?.every((record) => record.tree === "t2/a0")).toBe(true);
		expect(JSON.stringify(projection.globalRecords)).toContain("t2/");
	});

	it("includes global and matching tree operator directions only", () => {
		const tree = makeTree();
		const forest: Forest = {
			runID: "run",
			trees: { [tree.root]: tree },
			budgets: DEFAULT_BUDGETS,
			directions: [
				{ id: "direction-1", text: "global pivot", at: 1 },
				{ id: "direction-2", text: "focus this tree", tree: "t1/a0", at: 2 },
				{ id: "direction-3", text: "other tree", tree: "t2/a0", at: 3 },
			],
		};
		expect(
			projectionFor(tree, "t1/a1", DEFAULT_PROJECTION_CAPS, forest).directions?.map((entry) => entry.id),
		).toEqual(["direction-2", "direction-1"]);
	});

	it("throws for an agent outside the tree", () => {
		expect(() => projectionFor(makeTree(), "t1/a99")).toThrow(/not in tree/);
	});
});

describe("stalledTrees (§7)", () => {
	function makeForest(tree: ReturnType<typeof makeTree>): Forest {
		return { runID: "run", trees: { [tree.root]: tree }, budgets: DEFAULT_BUDGETS };
	}

	it("flags a quiet tree with no running agent", () => {
		const forest = makeForest(makeTree()); // all agents "waiting", newest record ts=1000
		expect(stalledTrees(forest, 1000 + 121 * 1000, 120)).toEqual(["t1/a0"]);
	});

	it("does not flag a tree inside the activity window", () => {
		const forest = makeForest(makeTree());
		expect(stalledTrees(forest, 1000 + 60 * 1000, 120)).toEqual([]);
	});

	it("does not flag a tree with a running agent", () => {
		let tree = makeTree();
		tree = {
			...tree,
			agents: { ...tree.agents, "t1/a1": { ...tree.agents["t1/a1"], state: "active" } },
		};
		expect(stalledTrees(makeForest(tree), 1000 + 9999 * 1000, 120)).toEqual([]);
	});

	it("does not flag a dead/archived tree", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "x", evidence: [], at: 1 });
		tree = killIdea(tree, "t1/r3", { reason: "x", evidence: [], at: 2 });
		tree = killIdea(tree, "t1/r1", { reason: "x", evidence: [], at: 3 });
		expect(stalledTrees(makeForest(tree), 1000 + 9999 * 1000, 120)).toEqual([]);
	});
});

describe("wakeTarget (§7 confirmed rule)", () => {
	it("picks the deepest waiting agent whose idea is alive; ties break to the newer branch", () => {
		// makeTree: root (depth 1) plus t1/a1 and t1/a2 (depth 2), all waiting
		expect(wakeTarget(makeTree())).toBe("t1/a2");
	});

	it("skips failed agents and agents whose idea is dead", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "x", evidence: [], at: 1 }); // t1/a1's idea dead
		tree = {
			...tree,
			agents: { ...tree.agents, "t1/a2": { ...tree.agents["t1/a2"], state: "failed" } },
		};
		expect(wakeTarget(tree)).toBe("t1/a0"); // root is the only wakeable agent
	});

	it("falls back to the root agent when nobody is waiting", () => {
		let tree = makeTree();
		tree = {
			...tree,
			agents: Object.fromEntries(
				Object.entries(tree.agents).map(([id, agent]) => [id, { ...agent, state: "failed" as const }]),
			),
		};
		expect(wakeTarget(tree)).toBe("t1/a0");
	});

	it("excludes circuit-open agents and returns no target when all are open (F10)", () => {
		const base = makeTree();
		const tree = {
			...base,
			agents: Object.fromEntries(
				Object.entries(base.agents).map(([id, agent]) => [
					id,
					{ ...agent, state: "failed" as const, consecutiveFailures: 3 },
				]),
			),
		};
		expect(wakeTarget(tree, 3)).toBeUndefined();
	});
});

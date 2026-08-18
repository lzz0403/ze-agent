import { describe, expect, it } from "vitest";
import { detectHardWall } from "../../src/ctf/hard-wall.ts";
import { promoteSharedFacts } from "../../src/ctf/tree/shared-facts.ts";
import type { BlackboardRecord, Forest, SharedFact, Tree } from "../../src/ctf/tree/types.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import { makeSecondTree, makeTree } from "./tree/helpers.ts";

function wallFact(tree: string, recordId: string, category: string, asset = "target.htb"): SharedFact {
	return {
		key: `${category}:${tree}`,
		tree,
		recordId,
		lineage: [tree],
		ts: 1,
		refs: [`${tree.split("/")[0]}/r90`],
		payload: { factType: "finding", subject: "environmental blocker", category, asset, status: "confirmed" },
	};
}

function mergedWallTree(tree: Tree, recordId: string): { tree: Tree; record: BlackboardRecord } {
	const prefix = tree.root.split("/")[0];
	const record: BlackboardRecord = {
		id: recordId,
		tree: tree.root,
		lineage: [tree.root],
		author: tree.root,
		kind: "fact",
		ts: 1,
		refs: [`${prefix}/r1`, `${prefix}/r2`, `${prefix}/r3`],
		payload: {
			factType: "finding",
			subject: "environmental blocker",
			category: "uniform-error",
			asset: "target.htb",
			status: "confirmed",
			title: "all routes return 500",
		},
	};
	return { tree: { ...tree, records: { ...tree.records, [record.id]: record } }, record };
}

describe("deterministic hard-wall detection", () => {
	it("detects convergence only when every live tree confirms the same structured wall", () => {
		const first = makeTree();
		const second = makeSecondTree();
		const forest: Forest = {
			runID: "run",
			trees: { [first.root]: first, [second.root]: second },
			budgets: DEFAULT_BUDGETS,
			sharedFacts: [wallFact(first.root, "t1/r90", "global-waf"), wallFact(second.root, "t2/r90", "global-waf")],
		};
		expect(detectHardWall(forest, 5000)).toEqual({
			signature: "global-waf:target.htb",
			kind: "global-waf",
			asset: "target.htb",
			trees: ["t1/a0", "t2/a0"],
			detectedAt: 5000,
			status: "active",
		});
	});

	it("ignores partial convergence and unstructured categories", () => {
		const first = makeTree();
		const second = makeSecondTree();
		const base: Forest = {
			runID: "run",
			trees: { [first.root]: first, [second.root]: second },
			budgets: DEFAULT_BUDGETS,
		};
		expect(
			detectHardWall({ ...base, sharedFacts: [wallFact(first.root, "t1/r90", "global-waf")] }, 1),
		).toBeUndefined();
		expect(
			detectHardWall(
				{
					...base,
					sharedFacts: [
						wallFact(first.root, "t1/r90", "generic-error"),
						wallFact(second.root, "t2/r90", "generic-error"),
					],
				},
				1,
			),
		).toBeUndefined();
	});

	it("preserves independent tree attestations after content deduplication", () => {
		const first = mergedWallTree(makeTree(), "t1/r90");
		const second = mergedWallTree(makeSecondTree(), "t2/r90");
		let forest: Forest = {
			runID: "run",
			trees: { [first.tree.root]: first.tree, [second.tree.root]: second.tree },
			budgets: DEFAULT_BUDGETS,
		};
		forest = promoteSharedFacts(forest, first.tree, [first.record]);
		forest = promoteSharedFacts(forest, second.tree, [second.record]);
		expect(forest.sharedFacts).toHaveLength(1);
		expect(forest.sharedFacts?.[0].sources?.map((source) => source.tree)).toEqual(["t1/a0", "t2/a0"]);
		expect(detectHardWall(forest, 5000)?.signature).toBe("uniform-error:target.htb");
	});

	it("requires six distinct evidence probes before escalating a uniform error", () => {
		const first = makeTree();
		const second = makeSecondTree();
		const forest: Forest = {
			runID: "run",
			trees: { [first.root]: first, [second.root]: second },
			budgets: DEFAULT_BUDGETS,
			sharedFacts: [
				wallFact(first.root, "t1/r90", "uniform-error"),
				wallFact(second.root, "t2/r90", "uniform-error"),
			],
		};
		expect(detectHardWall(forest, 5000)).toBeUndefined();
	});

	it("skips handled signatures so later walls are not starved", () => {
		const first = makeTree();
		const second = makeSecondTree();
		const forest: Forest = {
			runID: "run",
			trees: { [first.root]: first, [second.root]: second },
			budgets: DEFAULT_BUDGETS,
			sharedFacts: [
				wallFact(first.root, "t1/r90", "global-waf", "a.target"),
				wallFact(second.root, "t2/r90", "global-waf", "a.target"),
				wallFact(first.root, "t1/r91", "target-unreachable", "b.target"),
				wallFact(second.root, "t2/r91", "target-unreachable", "b.target"),
			],
		};
		expect(detectHardWall(forest, 1)?.signature).toBe("global-waf:a.target");
		expect(detectHardWall(forest, 2, new Set(["global-waf:a.target"]))?.signature).toBe(
			"target-unreachable:b.target",
		);
	});
});

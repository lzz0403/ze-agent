import { describe, expect, it } from "vitest";
import { detectHardWall } from "../../src/ctf/hard-wall.ts";
import type { Forest, SharedFact } from "../../src/ctf/tree/types.ts";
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
});

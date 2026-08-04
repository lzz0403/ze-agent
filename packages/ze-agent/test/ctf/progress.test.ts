import { describe, expect, it } from "vitest";
import { progressSnapshot, renderProgress } from "../../src/ctf/progress.ts";
import { DEFAULT_BUDGETS, type Forest } from "../../src/ctf/tree/types.ts";

const forest: Forest = {
	runID: "run-test",
	budgets: DEFAULT_BUDGETS,
	trees: {
		"t1/a0": {
			root: "t1/a0",
			seedIdea: "t1/r1",
			dead: false,
			agents: {
				"t1/a0": {
					id: "t1/a0",
					tree: "t1/a0",
					lineage: ["t1/a0"],
					ideaRecord: "t1/r1",
					children: [],
					refills: 1,
					respawns: 0,
					consecutiveFailures: 1,
					state: "failed",
					lastTurnAt: 1,
				},
			},
			records: {
				"t1/r1": {
					id: "t1/r1",
					tree: "t1/a0",
					lineage: ["t1/a0"],
					author: "main",
					kind: "idea",
					ts: 1,
					refs: [],
					payload: { title: "probe", prompt: "probe", fingerprint: "probe", parentStep: "", status: "alive" },
				},
			},
		},
	},
};

describe("progress renderer (§14.22)", () => {
	it("summarizes tree, agent, record, refill, and budget usage", () => {
		expect(progressSnapshot(forest)).toMatchObject({
			liveTrees: 1,
			deadTrees: 0,
			totalAgents: 1,
			totalRecords: 1,
			usedRefills: 1,
			blockedAgents: 1,
		});
		const rendered = renderProgress({ type: "turn", message: "merged 1 record" }, forest, DEFAULT_BUDGETS);
		expect(rendered).toContain("1 live/0 dead");
		expect(rendered).toContain("1 refills");
		expect(rendered).toContain(`1/${DEFAULT_BUDGETS.maxTotalNodes} nodes`);
	});
});

import { describe, expect, it } from "vitest";
import { controlCampaign } from "../../src/ctf/campaign-control.ts";
import { killIdea } from "../../src/ctf/tree/death.ts";
import { DEFAULT_BUDGETS, type Forest } from "../../src/ctf/tree/types.ts";
import { makeTree } from "./tree/helpers.ts";

const runtime = (queued: readonly string[] = [], running: readonly string[] = []) => ({
	queuedAgentIDs: new Set(queued),
	runningAgentIDs: new Set(running),
});

function forest(): Forest {
	const tree = makeTree();
	return { runID: "run", trees: { [tree.root]: tree }, budgets: DEFAULT_BUDGETS };
}

describe("deterministic campaign control", () => {
	it("adds a deterministic wake when the model patrol fails", () => {
		const state = forest();
		const result = controlCampaign(state, undefined, DEFAULT_BUDGETS, 200_000, runtime());
		expect(result.decision.wakes).toEqual(["t1/a2"]);
		expect(result.notes).toContain("deterministic controller added stalled-chain wakes");
	});

	it("does not duplicate a queued or model-suggested wake", () => {
		const state = forest();
		const proposed = { wakes: ["t1/a2"], plants: [], finish: false };
		expect(controlCampaign(state, proposed, DEFAULT_BUDGETS, 200_000, runtime(["t1/a2"])).decision.wakes).toEqual([]);
	});

	it("plants the next leftover before allowing exhaustion", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "dead", evidence: [], at: 1 });
		tree = killIdea(tree, "t1/r3", { reason: "dead", evidence: [], at: 2 });
		tree = killIdea(tree, "t1/r1", { reason: "dead", evidence: [], at: 3 });
		const state: Forest = {
			runID: "run",
			trees: { [tree.root]: tree },
			budgets: DEFAULT_BUDGETS,
			leftoverSeeds: [
				{ title: "next", prompt: "probe next", rationale: "distinct", expectedObservation: "signal", priority: 1 },
			],
		};
		const result = controlCampaign(state, { wakes: [], plants: [], finish: true }, DEFAULT_BUDGETS, 10, runtime());
		expect(result.decision.plants).toEqual([{ kind: "leftover", index: 0 }]);
		expect(result.decision.finish).toBe(false);
	});

	it("finishes only at the deterministic exhausted barrier", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "dead", evidence: [], at: 1 });
		tree = killIdea(tree, "t1/r3", { reason: "dead", evidence: [], at: 2 });
		tree = killIdea(tree, "t1/r1", { reason: "dead", evidence: [], at: 3 });
		const state: Forest = { runID: "run", trees: { [tree.root]: tree }, budgets: DEFAULT_BUDGETS };
		expect(controlCampaign(state, undefined, DEFAULT_BUDGETS, 10, runtime()).decision.finish).toBe(true);
		expect(controlCampaign(state, undefined, DEFAULT_BUDGETS, 10, runtime([], ["t1/a0"])).decision.finish).toBe(
			false,
		);
	});
});

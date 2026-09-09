import { describe, expect, it } from "vitest";
import { normalizeIdeaKey } from "../../../src/ctf/tree/fingerprint.ts";
import { validateRecord } from "../../../src/ctf/tree/merge.ts";
import { projectionFor } from "../../../src/ctf/tree/projection.ts";
import {
	agentSubtreeIDs,
	refInsideAgentSubtree,
	synthesisEvidence,
	synthesisViable,
} from "../../../src/ctf/tree/synthesis.ts";
import type { BlackboardRecord, Tree } from "../../../src/ctf/tree/types.ts";
import { makeAgent, makeIdeaRecord, makeObservation, makeTree } from "./helpers.ts";

function treeWithGrandchild(): Tree {
	const base = makeTree();
	const idea = makeIdeaRecord("t1/r4", "t1/a1", ["t1/a0", "t1/a1"], "error-based injection", "header pivot");
	return {
		...base,
		agents: {
			...base.agents,
			"t1/a1": { ...base.agents["t1/a1"], children: ["t1/a3"] },
			"t1/a3": makeAgent("t1/a3", "t1/r4", {
				parent: "t1/a1",
				lineage: ["t1/a0", "t1/a1", "t1/a3"],
			}),
		},
		records: { ...base.records, "t1/r4": idea },
	};
}

describe("cross-chain synthesis evidence", () => {
	it("collects only usable descendant evidence", () => {
		const base = treeWithGrandchild();
		const descendant = makeObservation("t1/r5", "t1/a3", ["t1/a0", "t1/a1", "t1/a3"], "admin port open");
		const sibling = makeObservation("t1/r6", "t1/a2", ["t1/a0", "t1/a2"], "sibling evidence");
		const own = makeObservation("t1/r7", "t1/a1", ["t1/a0", "t1/a1"], "own evidence");
		const proposed: BlackboardRecord = {
			id: "t1/r8",
			tree: "t1/a0",
			lineage: ["t1/a0", "t1/a1", "t1/a3"],
			author: "t1/a3",
			kind: "claim",
			ts: 1003,
			refs: [],
			payload: { statement: "guess", status: "proposed" },
		};
		const toolEvidence: BlackboardRecord = {
			id: "t1/r9",
			tree: "t1/a0",
			lineage: ["t1/a0", "t1/a1", "t1/a3"],
			author: "t1/a3",
			kind: "tool-evidence",
			ts: 1004,
			refs: [],
			payload: { tool: "bash", outputPreview: "500", outputSha256: "abc", isError: false },
		};
		const tree = {
			...base,
			records: {
				...base.records,
				"t1/r5": descendant,
				"t1/r6": sibling,
				"t1/r7": own,
				"t1/r8": proposed,
				"t1/r9": toolEvidence,
			},
		};

		expect(agentSubtreeIDs(tree, "t1/a1")).toEqual(new Set(["t1/a1", "t1/a3"]));
		expect(synthesisEvidence(tree, "t1/a1").map((record) => record.id)).toEqual(["t1/r5"]);
		expect(synthesisViable(tree, "t1/r2")).toBe(true);
		expect(synthesisViable(makeTree(), "t1/r2")).toBe(false);
	});

	it("does not treat automatically captured tool output as a viable synthesis barrier", () => {
		const base = treeWithGrandchild();
		const toolEvidence: BlackboardRecord = {
			id: "t1/r5",
			tree: "t1/a0",
			lineage: ["t1/a0", "t1/a1", "t1/a3"],
			author: "t1/a3",
			kind: "tool-evidence",
			ts: 1000,
			refs: [],
			payload: { tool: "bash", outputPreview: "failed", outputSha256: "abc", isError: true },
		};
		const tree = { ...base, records: { ...base.records, [toolEvidence.id]: toolEvidence } };
		expect(synthesisEvidence(tree, "t1/a1")).toEqual([]);
		expect(synthesisViable(tree, "t1/r2")).toBe(false);
	});

	it("accepts cited descendant evidence and rejects sibling evidence", () => {
		const base = treeWithGrandchild();
		const descendant = makeObservation("t1/r5", "t1/a3", ["t1/a0", "t1/a1", "t1/a3"], "admin port open");
		const sibling = makeObservation("t1/r6", "t1/a2", ["t1/a0", "t1/a2"], "sibling evidence");
		const tree = { ...base, records: { ...base.records, "t1/r5": descendant, "t1/r6": sibling } };
		const record = (ref: string): BlackboardRecord => ({
			id: "t1/r9",
			tree: tree.root,
			lineage: ["t1/a0", "t1/a1"],
			author: "t1/a1",
			kind: "idea",
			ts: 2000,
			refs: [ref],
			payload: {
				title: "pivot through admin port",
				prompt: "test the discovered admin listener",
				fingerprint: normalizeIdeaKey("pivot through admin porttest the discovered admin listener"),
				parentStep: "error-based injection",
				status: "alive",
			},
		});

		expect(refInsideAgentSubtree(tree, "t1/a1", descendant)).toBe(true);
		expect(refInsideAgentSubtree(tree, "t1/a1", sibling)).toBe(false);
		expect(validateRecord(tree, record("t1/r5"))).toBeUndefined();
		expect(validateRecord(tree, record("t1/r6"))).toContain("outside the author's subtree");
	});

	it("does not expose sibling evidence in a branch projection", () => {
		const base = treeWithGrandchild();
		const descendant = makeObservation("t1/r5", "t1/a3", ["t1/a0", "t1/a1", "t1/a3"], "admin port open");
		const sibling = makeObservation("t1/r6", "t1/a2", ["t1/a0", "t1/a2"], "sibling evidence");
		const tree = { ...base, records: { ...base.records, "t1/r5": descendant, "t1/r6": sibling } };

		expect(projectionFor(tree, "t1/a1").synthesisEvidence?.map((record) => record.id)).toEqual(["t1/r5"]);
	});
});

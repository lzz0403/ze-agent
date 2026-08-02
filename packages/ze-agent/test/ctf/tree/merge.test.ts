import { describe, expect, it } from "vitest";
import { childrenDead, ideaDead, killIdea } from "../../../src/ctf/tree/death.ts";
import { normalizeIdeaKey } from "../../../src/ctf/tree/fingerprint.ts";
import { mergeRecords, validateRecord } from "../../../src/ctf/tree/merge.ts";
import type { BlackboardRecord } from "../../../src/ctf/tree/types.ts";
import {
	CHILD_TITLE_1,
	CHILD_TITLE_2,
	makeAgent,
	makeExhaustion,
	makeIdeaRecord,
	makeObservation,
	makeSecondTree,
	makeTree,
	SEED_TITLE,
} from "./helpers.ts";

describe("mergeRecords — lineage validation", () => {
	it("merges valid records", () => {
		const tree = makeTree();
		const observation = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "404 on admin.php");
		const merged = mergeRecords(tree, [observation]);
		expect(merged.records["t1/r10"]).toBe(observation);
		expect(Object.keys(merged.records)).toHaveLength(4);
	});

	it("rejects a lineage not rooted at the tree root", () => {
		const tree = makeTree();
		const record = { ...makeObservation("t1/r10", "t1/a1", ["t2/a0", "t1/a1"], "x"), tree: "t1/a0" };
		expect(validateRecord(tree, record)).toMatch(/not the tree root/);
		expect(mergeRecords(tree, [record]).records["t1/r10"]).toBeUndefined();
	});

	it("rejects a lineage referencing an unknown agent", () => {
		const tree = makeTree();
		const record = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a9", "t1/a1"], "x");
		expect(validateRecord(tree, record)).toMatch(/does not exist/);
	});

	it("rejects a broken parent chain", () => {
		const tree = makeTree();
		// t1/a1's parent is t1/a0, not t1/a2
		const record = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a2", "t1/a1"], "x");
		expect(validateRecord(tree, record)).toMatch(/lineage broken/);
	});

	it("rejects a lineage that does not end at the author", () => {
		const tree = makeTree();
		const record = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a2"], "x");
		expect(validateRecord(tree, record)).toMatch(/author/);
	});

	it("rejects records of another tree root", () => {
		const tree = makeTree();
		const record = { ...makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "x"), tree: "t2/a0" };
		expect(validateRecord(tree, record)).toMatch(/does not match tree root/);
	});
});

describe("mergeRecords — forward-only ideation (§2.3)", () => {
	it("accepts an idea whose parentStep is the author's own step", () => {
		const tree = makeTree();
		const idea = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "encoding bypass");
		expect(validateRecord(tree, idea)).toBeUndefined();
		expect(mergeRecords(tree, [idea]).records["t1/r10"]).toBe(idea);
	});

	it("rejects an idea whose parentStep is an ancestor's step (sideways proposal)", () => {
		const tree = makeTree();
		// t1/a1 tries to propose a next step of the SEED step — parallel to its parent
		const idea = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], SEED_TITLE, "LDAP injection");
		expect(validateRecord(tree, idea)).toMatch(/forward-only/);
		expect(mergeRecords(tree, [idea]).records["t1/r10"]).toBeUndefined();
	});

	it("rejects an idea whose parentStep is a sibling's step", () => {
		const tree = makeTree();
		const idea = makeIdeaRecord(
			"t1/r10",
			"t1/a1",
			["t1/a0", "t1/a1"],
			CHILD_TITLE_2,
			"retry blind with fewer delays",
		);
		expect(validateRecord(tree, idea)).toMatch(/forward-only/);
	});
});

describe("mergeRecords — idea fingerprint dedup (§14.20)", () => {
	it("rejects a fingerprint that already exists alive", () => {
		const tree = makeTree();
		// case-only variant of the existing child idea → identical fingerprint
		const duplicate = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "Error-Based Injection");
		expect(validateRecord(tree, duplicate)).toMatch(/duplicate idea fingerprint/);
	});

	it("rejects a fingerprint that exists dead (dead ground is not re-tread)", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "exhausted", evidence: ["t1/r20"], at: 2000 });
		expect(ideaDead(tree, "t1/r2")).toBe(true);
		const duplicate = makeIdeaRecord("t1/r21", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "error based injection");
		expect(validateRecord(tree, duplicate)).toMatch(/duplicate idea fingerprint/);
	});

	it("allows the same fingerprint on a different tree", () => {
		const tree1 = makeTree();
		const tree2 = makeSecondTree();
		const idea1 = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "ldap injection");
		const idea2 = makeIdeaRecord("t2/r10", "t2/a1", ["t2/a0", "t2/a1"], CHILD_TITLE_1, "LDAP Injection");
		expect(mergeRecords(tree1, [idea1]).records["t1/r10"]).toBe(idea1);
		// identical fingerprint, different tree — dedup scope is per tree (§14.20)
		expect(validateRecord(tree2, idea2)).toBeUndefined();
		expect(mergeRecords(tree2, [idea2]).records["t2/r10"]).toBe(idea2);
	});

	it("rejects duplicates within the same batch but keeps the first", () => {
		const tree = makeTree();
		const first = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "encoding bypass");
		// case-only variant → identical fingerprint, second is dropped
		const second = makeIdeaRecord("t1/r11", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "Encoding Bypass");
		const merged = mergeRecords(tree, [first, second]);
		expect(merged.records["t1/r10"]).toBe(first);
		expect(merged.records["t1/r11"]).toBeUndefined();
	});
});

describe("mergeRecords — exhaustion reports (§5.1, §5.3)", () => {
	it.each(["blockedAt", "progress", "missing", "tried"] as const)(
		"rejects a report missing mandatory field %s",
		(field) => {
			let tree = makeTree();
			tree = killIdea(tree, "t1/r2", { reason: "done", evidence: [], at: 1 });
			const report = makeExhaustion("t1/r20", "t1/a1", ["t1/a0", "t1/a1"]);
			const broken = {
				...report,
				payload: { ...report.payload, [field]: field === "tried" ? undefined : "" },
			} as BlackboardRecord;
			expect(validateRecord(tree, broken)).toMatch(new RegExp(`mandatory field "${field}"`));
		},
	);

	it("rejects an upward exhaustion report while the author's idea is alive (§5.3)", () => {
		const tree = makeTree();
		const report = makeExhaustion("t1/r20", "t1/a1", ["t1/a0", "t1/a1"]);
		expect(validateRecord(tree, report)).toMatch(/while the author's idea record .* is alive/);
		expect(mergeRecords(tree, [report]).records["t1/r20"]).toBeUndefined();
	});

	it("accepts the report once the author's idea is dead — a valid report doubles as a 'no new idea' answer (§5.1)", () => {
		let tree = makeTree();
		// t1/a1 has no children (zero-children case): childrenDead is vacuously true
		expect(childrenDead(tree, "t1/r2")).toBe(true);
		tree = killIdea(tree, "t1/r2", {
			reason: "no untried idea",
			evidence: ["t1/r20"],
			at: 2000,
		});
		const report = makeExhaustion("t1/r20", "t1/a1", ["t1/a0", "t1/a1"]);
		expect(validateRecord(tree, report)).toBeUndefined();
		const merged = mergeRecords(tree, [report]);
		expect(merged.records["t1/r20"]).toBe(report);
	});
});

describe("mergeRecords — content immutability (§2.6)", () => {
	it("rejects re-merging an existing record id (no content edits)", () => {
		const tree = makeTree();
		const edit = makeObservation("t1/r1", "t1/a1", ["t1/a0", "t1/a1"], "tampered");
		expect(validateRecord(tree, edit)).toMatch(/already exists/);
	});

	it("never mutates the input tree and returns the same reference for a no-op merge", () => {
		const tree = makeTree();
		const snapshot = JSON.stringify(tree);
		const invalid = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], SEED_TITLE, "sideways");
		const same = mergeRecords(tree, [invalid]);
		expect(same).toBe(tree);
		expect(JSON.stringify(tree)).toBe(snapshot);
	});

	it("returns a new tree object for a real merge without touching the input", () => {
		const tree = makeTree();
		const snapshot = JSON.stringify(tree);
		const observation = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "note");
		const merged = mergeRecords(tree, [observation]);
		expect(merged).not.toBe(tree);
		expect(merged.records).not.toBe(tree.records);
		expect(JSON.stringify(tree)).toBe(snapshot);
	});
});

describe("mergeRecords — misc", () => {
	it("rejects a duplicate id within the same batch", () => {
		const tree = makeTree();
		const one = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "one");
		const two = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "two");
		const merged = mergeRecords(tree, [one, two]);
		expect(merged.records["t1/r10"]).toBe(one);
		expect((merged.records["t1/r10"].payload as { summary: string }).summary).toBe("one");
	});

	it("rejects new idea records that are not alive (status flips go through killIdea)", () => {
		const tree = makeTree();
		const idea = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "pre-dead", {
			status: "dead",
		});
		expect(validateRecord(tree, idea)).toMatch(/must be alive/);
	});

	it("rejects a forged fingerprint that does not match title+prompt (§4.1 untrusted pipeline)", () => {
		const tree = makeTree();
		// a buggy/adversarial agent supplying its own fingerprint could otherwise
		// bypass dedup and re-propose dead ground under a random key
		const forged = makeIdeaRecord("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "encoding bypass", {
			fingerprint: "caller-supplied-random",
		});
		expect(validateRecord(tree, forged)).toMatch(/does not match normalizeIdeaKey/);
		expect(mergeRecords(tree, [forged]).records["t1/r10"]).toBeUndefined();
		// a forged fingerprint duplicating an existing one is caught either way
		const forgedDupe = makeIdeaRecord("t1/r11", "t1/a1", ["t1/a0", "t1/a1"], CHILD_TITLE_1, "encoding bypass", {
			fingerprint: normalizeIdeaKey(CHILD_TITLE_1 + "Execute: " + CHILD_TITLE_1),
		});
		expect(validateRecord(tree, forgedDupe)).toMatch(/(does not match normalizeIdeaKey|duplicate idea fingerprint)/);
	});

	it("validates the fingerprint against title+prompt, not title alone", () => {
		const tree = makeTree();
		const sameTitleDifferentPrompt = makeIdeaRecord(
			"t1/r10",
			"t1/a1",
			["t1/a0", "t1/a1"],
			CHILD_TITLE_1,
			CHILD_TITLE_1,
			{
				prompt: "a completely different execution plan",
			},
		);
		// same title as the existing child idea but a different prompt → different fingerprint → allowed
		expect(validateRecord(tree, sameTitleDifferentPrompt)).toBeUndefined();
	});

	it("seed-idea-shaped main-authored records skip the parentStep check", () => {
		const tree = makeTree();
		const orphan = makeAgent("t1/a9", "t1/r1", { state: "waiting" });
		void orphan;
		const record = makeObservation("t1/r10", "main", ["t1/a0"], "main note");
		expect(validateRecord(tree, record)).toMatch(/main-authored records must be ideas/);
	});
});

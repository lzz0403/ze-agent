import { describe, expect, it } from "vitest";
import {
	childrenDead,
	ideaDead,
	killIdea,
	ownerOfIdea,
	refillAllowed,
	reviveIdea,
	treeDead,
} from "../../../src/ctf/tree/death.ts";
import { DEFAULT_BUDGETS } from "../../../src/ctf/tree/types.ts";
import { makeTree } from "./helpers.ts";

describe("childrenDead / ideaDead / treeDead", () => {
	it("is vacuously true with zero children (§5.1 zero-children case)", () => {
		const tree = makeTree();
		expect(childrenDead(tree, "t1/r2")).toBe(true); // t1/a1 has no children
	});

	it("is false while any child idea is alive", () => {
		const tree = makeTree();
		expect(childrenDead(tree, "t1/r1")).toBe(false); // both seed children alive
	});

	it("treeDead only when the seed idea is dead", () => {
		let tree = makeTree();
		expect(treeDead(tree)).toBe(false);
		tree = killIdea(tree, "t1/r2", { reason: "x", evidence: [], at: 1 });
		tree = killIdea(tree, "t1/r3", { reason: "x", evidence: [], at: 2 });
		expect(treeDead(tree)).toBe(false); // children dead, seed still alive
		tree = killIdea(tree, "t1/r1", { reason: "all children dead", evidence: ["t1/r2", "t1/r3"], at: 3 });
		expect(treeDead(tree)).toBe(true);
		expect(tree.dead).toBe(true);
	});
});

describe("killIdea — the AND over the subtree (§2.5)", () => {
	it("refuses to kill an idea while any child idea is alive", () => {
		const tree = makeTree();
		expect(() => killIdea(tree, "t1/r1", { reason: "x", evidence: [], at: 1 })).toThrow(/AND over the subtree/);
		expect(ideaDead(tree, "t1/r1")).toBe(false);
	});

	it("flips status, fills death with references, and marks the owner dead", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "exhausted", evidence: ["t1/r20", "t1/r21"], at: 1234 });
		const record = tree.records["t1/r2"];
		expect(record.payload.status).toBe("dead");
		expect(record.payload.death).toEqual({ reason: "exhausted", evidence: ["t1/r20", "t1/r21"], at: 1234 });
		expect(tree.agents["t1/a1"].state).toBe("dead");
	});

	it("is final: re-killing a dead idea throws (§2.5)", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "x", evidence: [], at: 1 });
		expect(() => killIdea(tree, "t1/r2", { reason: "again", evidence: [], at: 2 })).toThrow(/already dead/);
	});

	it("throws for non-idea records", () => {
		const tree = makeTree();
		expect(() => killIdea(tree, "t1/r404", { reason: "x", evidence: [], at: 1 })).toThrow(/not an idea record/);
	});

	it("never mutates the input tree", () => {
		const tree = makeTree();
		const snapshot = JSON.stringify(tree);
		killIdea(tree, "t1/r2", { reason: "x", evidence: [], at: 1 });
		expect(JSON.stringify(tree)).toBe(snapshot);
	});
});

describe("reviveIdea — user-action-only reversal (§5.6)", () => {
	function deadTree() {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "child deaths + no refill", evidence: ["t1/r20"], at: 100 });
		tree = killIdea(tree, "t1/r3", { reason: "same", evidence: ["t1/r30"], at: 101 });
		tree = killIdea(tree, "t1/r1", { reason: "tree dead", evidence: ["t1/r2", "t1/r3"], at: 102 });
		return tree;
	}

	it("restores alive, keeps death history, adds revival", () => {
		const tree = reviveIdea(deadTree(), "t1/r2", "user knows a bypass", 2000);
		const payload = tree.records["t1/r2"].payload;
		expect(payload.status).toBe("alive");
		expect(payload.death).toEqual({ reason: "child deaths + no refill", evidence: ["t1/r20"], at: 100 });
		expect(payload.revival).toEqual({ reason: "user knows a bypass", by: "user", at: 2000 });
		expect(tree.agents["t1/a1"].state).toBe("active");
	});

	it("never cascades: dead children stay dead", () => {
		const tree = reviveIdea(deadTree(), "t1/r1", "revive the whole tree", 2000);
		expect(tree.records["t1/r1"].payload.status).toBe("alive");
		expect(tree.records["t1/r2"].payload.status).toBe("dead");
		expect(tree.records["t1/r3"].payload.status).toBe("dead");
	});

	it("un-archives the tree when applied to the seed idea", () => {
		const tree = reviveIdea(deadTree(), "t1/r1", "try a new first probe", 2000);
		expect(tree.dead).toBe(false);
		expect(treeDead(tree)).toBe(false);
	});

	it("rejects alive and unknown records (§14.19)", () => {
		const tree = makeTree();
		expect(() => reviveIdea(tree, "t1/r2", "not dead", 1)).toThrow(/is alive/);
		expect(() => reviveIdea(tree, "t1/r404", "unknown", 1)).toThrow(/not an idea record/);
	});

	it("never mutates the input tree", () => {
		const tree = deadTree();
		const snapshot = JSON.stringify(tree);
		reviveIdea(tree, "t1/r2", "reason", 2000);
		expect(JSON.stringify(tree)).toBe(snapshot);
	});
});

describe("refillAllowed — the refill cap (§5.2, §14.21)", () => {
	it("allows questions below the cap and suppresses them at the cap, forcing the flip", () => {
		let tree = makeTree();
		const owner = ownerOfIdea(tree, "t1/r2")!;
		expect(owner.refills).toBe(0);
		expect(refillAllowed(tree, owner.id, DEFAULT_BUDGETS)).toBe(true);

		// simulate two asked refill questions
		tree = {
			...tree,
			agents: { ...tree.agents, [owner.id]: { ...owner, refills: DEFAULT_BUDGETS.maxRefillsPerIdea } },
		};
		expect(refillAllowed(tree, owner.id, DEFAULT_BUDGETS)).toBe(false);

		// cap reached + all children dead (vacuous) → the idea flips without another question
		expect(childrenDead(tree, "t1/r2")).toBe(true);
		const killed = killIdea(tree, "t1/r2", { reason: "refill cap reached", evidence: [], at: 1 });
		expect(ideaDead(killed, "t1/r2")).toBe(true);
	});
});

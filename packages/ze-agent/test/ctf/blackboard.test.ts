/**
 * blackboard.test.ts — store round-trip, confinement, merge-queue tests (§16/F2).
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import type { Tree } from "../../src/ctf/tree/types.ts";
import { makeTree } from "./tree/helpers.ts";

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f2-store-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("BlackboardStore.createRun (§13.4)", () => {
	it("creates <worktree>/.ctf/<runID>/ with a zero-tree forest.json", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		expect(store.run.runDir).toBe(join(worktree, ".ctf", "run-1"));

		const forest = JSON.parse(await readFile(join(worktree, ".ctf", "run-1", "forest.json"), "utf8"));
		expect(forest.runID).toBe("run-1");
		expect(forest.trees).toEqual([]);
		expect(forest.budgets.maxTrees).toBe(4);
		expect(forest.budgets.patrolIntervalSec).toBe(120);

		const loaded = await store.loadForest();
		expect(loaded.trees).toEqual({});
		expect(loaded.runID).toBe("run-1");
	});

	it("refuses to clobber an existing run directory", async () => {
		await BlackboardStore.createRun(worktree, "run-1");
		await expect(BlackboardStore.createRun(worktree, "run-1")).rejects.toThrow("already exists");
	});

	it("rejects runIDs that would escape or nest (§17)", async () => {
		for (const bad of ["../escape", "a/b", "..", ".", "has space", ""]) {
			await expect(BlackboardStore.createRun(worktree, bad)).rejects.toThrow();
		}
	});
});

describe("tree blackboard round-trip (§4.1)", () => {
	it("saves and loads one JSON document per tree under trees/<root>/", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		const tree = makeTree();
		await store.saveTree(tree);

		// human-inspectable location per §13.4 (root "t1/a0" nests per §10 IDs)
		const onDisk = JSON.parse(
			await readFile(join(worktree, ".ctf", "run-1", "trees", "t1", "a0", "blackboard.json"), "utf8"),
		);
		expect(onDisk.root).toBe("t1/a0");
		expect(Object.keys(onDisk.records)).toHaveLength(3);

		expect(await store.loadTree("t1/a0")).toEqual(tree);
		expect(await store.loadTree("t9/a0")).toBeUndefined();
	});

	it("loadForest stitches manifest + blackboards into the §10 Forest", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		const tree = makeTree();
		await store.mutate(async ({ loadForest, saveForest, saveTree }) => {
			const forest = await loadForest();
			await saveTree(tree);
			await saveForest({ ...forest, trees: { [tree.root]: tree }, flag: "flag{round-trip}" });
		});

		const forest = await store.loadForest();
		expect(forest.trees["t1/a0"]).toEqual(tree);
		expect(forest.flag).toBe("flag{round-trip}");

		// the manifest stays small: tree state lives in the blackboard document
		const manifest = JSON.parse(await readFile(join(worktree, ".ctf", "run-1", "forest.json"), "utf8"));
		expect(manifest.trees).toEqual(["t1/a0"]);
		expect(manifest.flag).toBe("flag{round-trip}");
		expect(manifest.records).toBeUndefined();
	});
});

describe("confinement (§14.24, §17)", () => {
	it("rejects tree roots that escape the run directory", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		expect(() => store.treeBlackboardPath("../../evil")).toThrow("escapes");
		await expect(store.loadTree("../../evil")).rejects.toThrow("escapes");
		await expect(store.saveTree({ ...makeTree(), root: "../../../evil" })).rejects.toThrow("escapes");
	});

	it("forest.json stays inside the run directory", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		expect(store.forestPath).toBe(join(worktree, ".ctf", "run-1", "forest.json"));
	});
});

describe("merge queue (§14.13)", () => {
	it("serializes concurrent mutations: no lost updates, one drain at a time", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		let active = 0;
		const N = 20;

		await Promise.all(
			Array.from({ length: N }, (_, i) =>
				store.mutate(async ({ loadForest, saveForest, saveTree }) => {
					active++;
					expect(active).toBe(1); // one drain at a time
					const forest = await loadForest();
					// force an interleaving window — a racing writer would clobber here
					await sleep((i % 3) + 1);
					const root = `t${i + 1}/a0`;
					const marker: Tree = { root, seedIdea: `t${i + 1}/r1`, agents: {}, records: {}, dead: false };
					await saveTree(marker);
					await saveForest({ ...forest, trees: { ...forest.trees, [root]: marker } });
					active--;
				}),
			),
		);

		const forest = await store.loadForest();
		expect(Object.keys(forest.trees)).toHaveLength(N);
	});

	it("a throwing mutation does not poison the queue", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		await expect(
			store.mutate(() => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		// the queue still drains afterwards
		const tree = makeTree();
		await store.saveTree(tree);
		expect(await store.loadTree("t1/a0")).toEqual(tree);
	});

	it("queued reads observe prior queued writes (read-your-writes)", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		const tree = makeTree();
		const [loaded] = await Promise.all([store.loadTree("t1/a0"), store.saveTree(tree)]);
		// the read enqueued first, so it saw the pre-write state
		expect(loaded).toBeUndefined();
		expect(await store.loadTree("t1/a0")).toEqual(tree);
	});

	it("corrupt JSON surfaces as an error, not silent state loss", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		await writeFile(join(worktree, ".ctf", "run-1", "forest.json"), "{ not json", "utf8");
		await expect(store.loadForest()).rejects.toThrow();
	});
});

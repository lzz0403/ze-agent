/**
 * blackboard.test.ts — store round-trip, confinement, merge-queue tests (§16/F2).
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { DEFAULT_BUDGETS, type Tree } from "../../src/ctf/tree/types.ts";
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
		expect(forest.budgets.maxTrees).toBe(DEFAULT_BUDGETS.maxTrees);
		expect(forest.budgets.patrolIntervalSec).toBe(DEFAULT_BUDGETS.patrolIntervalSec);

		const loaded = await store.loadForest();
		expect(loaded.trees).toEqual({});
		expect(loaded.runID).toBe("run-1");
	});

	it("refuses to clobber an existing run directory", async () => {
		await BlackboardStore.createRun(worktree, "run-1");
		await expect(BlackboardStore.createRun(worktree, "run-1")).rejects.toThrow("already exists");
	});

	it("persists run timing: startedAt at creation, finishedAt through saveForest (F12)", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1", undefined, 1_700_000_000_000);
		let forest = await store.loadForest();
		expect(forest.startedAt).toBe(1_700_000_000_000);
		expect(forest.finishedAt).toBeUndefined();

		await store.saveForest({ ...forest, finishedAt: 1_700_000_600_000 });
		forest = await store.loadForest();
		expect(forest.startedAt).toBe(1_700_000_000_000);
		expect(forest.finishedAt).toBe(1_700_000_600_000);

		// the injected timestamp is optional — the default is the wall clock
		const store2 = await BlackboardStore.createRun(worktree, "run-2");
		expect(typeof (await store2.loadForest()).startedAt).toBe("number");
	});

	it("persists campaign, steering, wall, verification, credential, and session state", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-domain", undefined, 1000);
		const forest = await store.loadForest();
		await store.saveForest({
			...forest,
			campaign: { phase: "paused-hard-wall", changedAt: 2000, reason: "global-waf:target" },
			directions: [{ id: "direction-1", text: "switch vhost", at: 2001 }],
			hardWalls: [
				{
					signature: "global-waf:target",
					kind: "global-waf",
					asset: "target",
					trees: [],
					detectedAt: 2000,
					status: "active",
				},
			],
			flagVerifications: [{ recordId: "t1/r3", tree: "t1/a0", status: "passed", at: 2002 }],
			credentials: [
				{
					id: "credential:a",
					tree: "t1/a0",
					recordId: "t1/r4",
					principal: "alice",
					secretType: "key",
					secretRef: "artifact/key",
					status: "valid",
					refs: ["t1/r3"],
					ts: 2003,
				},
			],
			sessions: [
				{
					id: "session:a",
					tree: "t1/a0",
					recordId: "t1/r5",
					asset: "asset:a",
					sessionType: "ssh",
					status: "active",
					refs: ["t1/r3"],
					ts: 2004,
				},
			],
			targetAttempts: [
				{
					fingerprint: "target|80|http|http-probe||",
					target: "target.htb",
					port: "80",
					service: "http",
					technique: "http-probe",
					claimedBy: "t1/a0",
					outcome: "negative",
					summary: "admin endpoint absent",
					evidence: ["t1/r6"],
					negative: { conclusion: "HTTP 404", evidence: ["t1/r6"] },
					startedAt: 2005,
					updatedAt: 2006,
				},
			],
		});
		const loaded = await store.loadForest();
		expect(loaded.campaign?.phase).toBe("paused-hard-wall");
		expect(loaded.directions?.[0].id).toBe("direction-1");
		expect(loaded.hardWalls?.[0].status).toBe("active");
		expect(loaded.flagVerifications?.[0].status).toBe("passed");
		expect(loaded.credentials?.[0].secretRef).toBe("artifact/key");
		expect(loaded.sessions?.[0].sessionType).toBe("ssh");
		expect(loaded.targetAttempts?.[0]).toMatchObject({
			technique: "http-probe",
			outcome: "negative",
			negative: { conclusion: "HTTP 404" },
		});
	});

	it("migrates legacy verified flag records to candidate on load", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-legacy-flag");
		const tree = makeTree();
		const legacy: Tree = {
			...tree,
			records: {
				...tree.records,
				"t1/r4": {
					id: "t1/r4",
					tree: tree.root,
					lineage: [tree.root],
					author: tree.root,
					kind: "flag",
					ts: 1,
					refs: ["t1/r2"],
					payload: { status: "verified", source: "remote", candidateFlag: "flag{legacy}" },
				},
			},
		};
		await store.saveTree(legacy);
		expect((await store.loadTree(tree.root))?.records["t1/r4"].payload.status).toBe("candidate");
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

	it("confirmed flag slots round-trip through the manifest (F13)", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		const flagSlots = [
			{ slot: "flag1", flag: "flag{one}", tree: "t1/a0", recordId: "t1/r3", at: 1 },
			{ slot: "flag2", flag: "flag{two}", tree: "t2/a0", recordId: "t2/r7", at: 2 },
		];
		const forest = await store.loadForest();
		await store.saveForest({ ...forest, flagSlots });

		expect((await store.loadForest()).flagSlots).toEqual(flagSlots);
		const manifest = JSON.parse(await readFile(join(worktree, ".ctf", "run-1", "forest.json"), "utf8"));
		expect(manifest.flagSlots).toEqual(flagSlots);

		// a forest without slots stays slot-less on disk — no phantom field
		await store.saveForest({ ...(await store.loadForest()), flagSlots: undefined });
		const bare = JSON.parse(await readFile(join(worktree, ".ctf", "run-1", "forest.json"), "utf8"));
		expect(bare.flagSlots).toBeUndefined();
		expect((await store.loadForest()).flagSlots).toBeUndefined();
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

describe("addTree — atomic blackboard + manifest (§14.10)", () => {
	it("a tree added via addTree is visible to loadForest immediately", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		const tree = makeTree();
		await store.addTree(tree);

		// manifest and blackboard landed together — no stale-manifest window
		const manifest = JSON.parse(await readFile(join(worktree, ".ctf", "run-1", "forest.json"), "utf8"));
		expect(manifest.trees).toEqual(["t1/a0"]);
		const forest = await store.loadForest();
		expect(forest.trees["t1/a0"]).toEqual(tree);
	});

	it("addTree of an already-listed tree does not duplicate the manifest", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		await store.addTree(makeTree());
		await store.addTree(makeTree());
		const manifest = JSON.parse(await readFile(join(worktree, ".ctf", "run-1", "forest.json"), "utf8"));
		expect(manifest.trees).toEqual(["t1/a0"]);
	});
});

describe("torn-write recovery (§14.2, win32 direct-write)", () => {
	it.skipIf(process.platform !== "win32")(
		"a torn main document falls back to <path>.bak on parse failure",
		async () => {
			const store = await BlackboardStore.createRun(worktree, "run-1");
			const tree = makeTree();
			// two generations: the second write backs the first (identical) one up
			await store.saveTree(tree);
			await store.saveTree(tree);
			// …and a second manifest write so forest.json has a .bak too
			await store.mutate(async ({ loadForest, saveForest }) => saveForest(await loadForest()));

			// simulate a mid-write kill: half a JSON document in the main file
			const path = store.treeBlackboardPath("t1/a0");
			const good = await readFile(path, "utf8");
			await writeFile(path, good.slice(0, Math.floor(good.length / 2)), "utf8");

			// load falls back to the previous good generation
			expect(await store.loadTree("t1/a0")).toEqual(tree);

			// the same holds for the forest manifest
			await writeFile(store.forestPath, "{ torn", "utf8");
			const forest = await store.loadForest();
			expect(forest.runID).toBe("run-1");
		},
	);

	it.skipIf(process.platform !== "win32")("a corrupt main AND missing .bak still surfaces an error", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-1");
		// createRun wrote forest.json once (no prior generation → no .bak)
		const { rm: rmFile } = await import("node:fs/promises");
		await rmFile(`${store.forestPath}.bak`, { force: true });
		await writeFile(store.forestPath, "{ not json", "utf8");
		await expect(store.loadForest()).rejects.toThrow();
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

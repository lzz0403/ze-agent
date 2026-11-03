/**
 * blackboard.ts — the workspace store (§13.2, §14.2, §14.13).
 *
 * The orchestrator is the ONLY reader/writer of run files; agents never touch
 * them (§4.1). Everything lives under `<worktree>/.ctf/<runID>/` (§13.4):
 *
 *   forest.json                          run manifest (see ForestManifest)
 *   trees/<rootAgentID>/blackboard.json  one full Tree document per tree (§4.1)
 *
 * `forest.json` is kept small on purpose: the per-tree `blackboard.json` holds
 * the complete Tree (agents + records), so the forest file only needs the
 * manifest fields. `loadForest()` stitches manifest + blackboards back into
 * the §10 `Forest`. Together with the per-agent JSONL sessions (F3) this is
 * sufficient to rebuild run state after a crash (§14.10).
 *
 * Save strategy per the P0.2 spike outcome (scripts/spike-fs.ts header):
 * write-temp + rename everywhere EXCEPT Windows, where rename-over-target is
 * unreliable under any out-of-process handle — there we direct-write with
 * flush (§14.2 fallback), keeping the previous good generation as
 * `<path>.bak` and falling back to it on a parse failure (a mid-write kill
 * is recoverable; §14.2). Torn READS are a non-issue because every mutation
 * is serialized through the in-process merge queue (§14.13): `mutate()`,
 * `saveTree()`/`addTree()` and `saveForest()` all enqueue onto one promise
 * chain and drain one at a time, and reads queue behind pending writes.
 * Trees enter the run ONLY via `addTree()` (blackboard + manifest in one
 * queue slot — see its doc).
 */

import { access, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { safeArtifactPath } from "./tree/paths.ts";
import {
	type Budgets,
	type CampaignState,
	type CredentialEntity,
	DEFAULT_BUDGETS,
	type FlagSlot,
	type FlagVerification,
	type FootholdEntity,
	type Forest,
	type HardWallState,
	type HeroState,
	type OperatorDirection,
	type PendingFlag,
	type PlatformCompletion,
	type RejectedFlag,
	type SeedProposal,
	type SessionEntity,
	type SharedFact,
	type Tree,
} from "./tree/types.ts";

// ---------------------------------------------------------------------------
// On-disk shapes
// ---------------------------------------------------------------------------

/** forest.json — run manifest; tree state lives in per-tree blackboards. */
export interface ForestManifest {
	readonly runID: string;
	readonly budgets: Budgets;
	readonly flag?: string;
	/** roots of all trees in the run (each has trees/<root>/blackboard.json) */
	readonly trees: readonly string[];
	/** F12 run timing (epoch ms); absent on runs created before F12. */
	readonly startedAt?: number;
	readonly finishedAt?: number;
	/** §3.1: seeds that lost the priority truncation, kept for later planting. */
	readonly leftoverSeeds?: readonly SeedProposal[];
	readonly solverStage?: "solo" | "hero";
	readonly primarySolverRoot?: string;
	readonly hero?: HeroState;
	/** §14.9/F12: the operator flag queue survives restarts with the manifest. */
	readonly pendingFlags?: readonly PendingFlag[];
	readonly rejectedFlags?: readonly RejectedFlag[];
	/** F13 multi-slot mode: operator-confirmed flag slots (flag1..flagN). */
	readonly flagSlots?: readonly FlagSlot[];
	readonly sharedFacts?: readonly SharedFact[];
	readonly directions?: readonly OperatorDirection[];
	readonly hardWalls?: readonly HardWallState[];
	readonly flagVerifications?: readonly FlagVerification[];
	readonly credentials?: readonly CredentialEntity[];
	readonly sessions?: readonly SessionEntity[];
	readonly footholds?: readonly FootholdEntity[];
	readonly platformCompletion?: PlatformCompletion;
	readonly campaign?: CampaignState;
}

/** A handle on `<worktree>/.ctf/<runID>/`. */
export interface RunInfo {
	readonly worktree: string;
	readonly runID: string;
	readonly runDir: string;
}

/**
 * Unqueued store primitives handed to `mutate` callbacks — the serialized
 * view of the store inside one queue slot (§14.13).
 */
export interface StoreSession {
	loadForest(): Promise<Forest>;
	saveForest(forest: Forest): Promise<void>;
	loadTree(root: string): Promise<Tree | undefined>;
	saveTree(tree: Tree): Promise<void>;
}

const RUN_DIR_NAME = ".ctf";
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function withLoadDefaults(tree: Tree): Tree {
	return {
		...tree,
		agents: Object.fromEntries(
			Object.entries(tree.agents).map(([agentID, agent]) => [
				agentID,
				{ ...agent, consecutiveFailures: agent.consecutiveFailures ?? 0 },
			]),
		),
		records: Object.fromEntries(
			Object.entries(tree.records).map(([recordID, record]) => [
				recordID,
				record.kind === "flag" && record.payload.status === "verified"
					? { ...record, payload: { ...record.payload, status: "candidate" } }
					: record,
			]),
		),
	};
}

/** runIDs become directory names — reject separators, dots-only, escapes. */
export function assertValidRunID(runID: string): void {
	if (!RUN_ID_PATTERN.test(runID) || runID.includes("..")) {
		throw new Error(
			`invalid runID "${runID}" — expected ${RUN_ID_PATTERN} with no ".." (it becomes <worktree>/.ctf/<runID>/)`,
		);
	}
}

let tmpCounter = 0;

/**
 * F17: one scratch directory per agent/role under the run directory —
 * `<runDir>/work/<id>` with the agent hierarchy separator flattened
 * (`t1/a0` → `t1-a0`). Created (mkdir -p, idempotent) by the harness
 * creation points and re-ensured by the engine every turn.
 */
export function agentWorkDir(runDir: string, id: string): string {
	return join(runDir, "work", id.replaceAll("/", "-"));
}

/** Atomic JSON save per the P0.2 decision (see header). */
async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const text = `${JSON.stringify(value, null, 2)}\n`;
	if (process.platform === "win32") {
		// P0.2: rename-over-target fails with EPERM under open reader handles on
		// Windows; direct-write-with-flush is the adopted fallback (§14.2).
		// The fallback is NOT atomic against a mid-write kill, so keep the
		// previous good generation as <path>.bak before overwriting —
		// readJson falls back to it on a parse failure (§14.2 recovery).
		try {
			await copyFile(path, `${path}.bak`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // first write: nothing to back up
		}
		await writeFile(path, text, { flush: true });
		return;
	}
	const tmp = `${path}.tmp-${process.pid}-${tmpCounter++}`;
	await writeFile(tmp, text, { flush: true });
	await rename(tmp, path);
}

async function readJson<T>(path: string): Promise<T | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		return JSON.parse(text) as T;
	} catch (parseError) {
		// §14.2 recovery: a torn direct write (Windows mid-write kill) falls
		// back to the previous good generation kept at <path>.bak.
		if (process.platform === "win32") {
			let bak: string;
			try {
				bak = await readFile(`${path}.bak`, "utf8");
			} catch {
				throw parseError;
			}
			return JSON.parse(bak) as T;
		}
		throw parseError;
	}
}

// ---------------------------------------------------------------------------
// BlackboardStore
// ---------------------------------------------------------------------------

export class BlackboardStore {
	readonly run: RunInfo;
	/** The §14.13 merge queue: every operation enqueues, one drain at a time. */
	private tail: Promise<unknown> = Promise.resolve();

	private constructor(run: RunInfo) {
		this.run = run;
	}

	/** Open the store for an existing run directory (no existence check). */
	static open(runDir: string): BlackboardStore {
		const resolved = resolve(runDir);
		return new BlackboardStore({
			worktree: dirname(dirname(resolved)),
			runID: resolved.split(/[\\/]/).pop() ?? resolved,
			runDir: resolved,
		});
	}

	/**
	 * Create `<worktree>/.ctf/<runID>/` and write a zero-tree `forest.json`.
	 * Refuses to clobber an existing run directory (§17: orchestrator writes
	 * are confined to the run directory; an existing one is someone else's run).
	 */
	static async createRun(
		worktree: string,
		runID: string,
		budgets: Budgets = DEFAULT_BUDGETS,
		startedAt: number = Date.now(),
		flagCount?: number,
	): Promise<BlackboardStore> {
		assertValidRunID(runID);
		const ctfRoot = resolve(worktree, RUN_DIR_NAME);
		// Confinement check happens against the .ctf root (§14.24): the runID
		// must resolve INSIDE it.
		const runDir = safeArtifactPath(ctfRoot, runID);
		if (await pathExists(runDir)) {
			throw new Error(`run directory already exists: ${runDir}`);
		}
		const store = new BlackboardStore({ worktree: resolve(worktree), runID, runDir });
		await mkdir(join(runDir, "trees"), { recursive: true });
		const forest: Forest = {
			runID,
			trees: {},
			budgets,
			startedAt,
			...(flagCount !== undefined ? { flagCount } : {}),
			campaign: { phase: "seeding", changedAt: startedAt },
		};
		await store.saveForest(forest);
		return store;
	}

	get forestPath(): string {
		return safeArtifactPath(this.run.runDir, "forest.json");
	}

	/** Path of a tree's blackboard document, confinement-checked (§14.24). */
	treeBlackboardPath(root: string): string {
		return safeArtifactPath(this.run.runDir, join("trees", root, "blackboard.json"));
	}

	/** Load the full §10 Forest: manifest + every tree blackboard. */
	loadForest(): Promise<Forest> {
		return this.enqueue(() => this.session.loadForest());
	}

	/** Persist the forest manifest (tree documents are saved via saveTree). */
	saveForest(forest: Forest): Promise<void> {
		return this.enqueue(() => this.session.saveForest(forest));
	}

	/** Load one tree's blackboard; undefined when the tree does not exist. */
	loadTree(root: string): Promise<Tree | undefined> {
		return this.enqueue(() => this.session.loadTree(root));
	}

	/** Persist one tree's blackboard document (§4.1: one JSON doc per tree). */
	saveTree(tree: Tree): Promise<void> {
		return this.enqueue(() => this.session.saveTree(tree));
	}

	/**
	 * Add a NEW tree to the run atomically: its blackboard document and the
	 * forest manifest entry land in one queue slot (§14.13). This is the ONLY
	 * way trees should enter a run — a bare `saveTree` of a new tree leaves
	 * the manifest stale, and `loadForest` would silently drop the tree on
	 * crash recovery (§14.10).
	 */
	addTree(tree: Tree, hero?: HeroState): Promise<void> {
		return this.mutate(async ({ saveTree, loadForest, saveForest }) => {
			await saveTree(tree);
			const forest = await loadForest();
			if (forest.trees[tree.root] === undefined) {
				await saveForest({
					...forest,
					trees: { ...forest.trees, [tree.root]: tree },
					...(hero !== undefined ? { hero } : {}),
				});
			}
		});
	}

	/**
	 * Serialized mutation section (§14.13). The callback runs alone on the
	 * merge queue and receives unqueued primitives, so load/modify/save cycles
	 * compose without deadlocking the queue — concurrent agent completions
	 * never race a tree document.
	 *
	 *   await store.mutate(async ({ loadTree, saveTree }) => {
	 *     const tree = await loadTree(root);
	 *     await saveTree(mergeRecords(tree, records));
	 *   });
	 */
	mutate<T>(fn: (session: StoreSession) => T | Promise<T>): Promise<T> {
		return this.enqueue(() => fn(this.session));
	}

	// -- internals ------------------------------------------------------------

	/**
	 * Unqueued primitives. Safe to use only from inside a queued slot (the
	 * public methods and `mutate` callbacks), where serialization is already
	 * guaranteed by the queue.
	 */
	private readonly session: StoreSession = {
		loadForest: async (): Promise<Forest> => {
			const manifest = await this.readManifest();
			const trees: Record<string, Tree> = {};
			for (const root of manifest.trees) {
				const tree = await this.session.loadTree(root);
				if (tree) trees[root] = tree;
			}
			const forest: Forest = {
				runID: manifest.runID,
				trees,
				budgets: { ...DEFAULT_BUDGETS, ...manifest.budgets },
				...(manifest.startedAt !== undefined ? { startedAt: manifest.startedAt } : {}),
				...(manifest.finishedAt !== undefined ? { finishedAt: manifest.finishedAt } : {}),
				...(manifest.leftoverSeeds !== undefined ? { leftoverSeeds: manifest.leftoverSeeds } : {}),
				...(manifest.solverStage !== undefined ? { solverStage: manifest.solverStage } : {}),
				...(manifest.primarySolverRoot !== undefined ? { primarySolverRoot: manifest.primarySolverRoot } : {}),
				...(manifest.hero !== undefined ? { hero: manifest.hero } : {}),
				...(manifest.pendingFlags !== undefined ? { pendingFlags: manifest.pendingFlags } : {}),
				...(manifest.rejectedFlags !== undefined ? { rejectedFlags: manifest.rejectedFlags } : {}),
				...(manifest.flagSlots !== undefined ? { flagSlots: manifest.flagSlots } : {}),
				...(manifest.sharedFacts !== undefined ? { sharedFacts: manifest.sharedFacts } : {}),
				...(manifest.directions !== undefined ? { directions: manifest.directions } : {}),
				...(manifest.hardWalls !== undefined ? { hardWalls: manifest.hardWalls } : {}),
				...(manifest.flagVerifications !== undefined ? { flagVerifications: manifest.flagVerifications } : {}),
				...(manifest.credentials !== undefined ? { credentials: manifest.credentials } : {}),
				...(manifest.sessions !== undefined ? { sessions: manifest.sessions } : {}),
				...(manifest.footholds !== undefined ? { footholds: manifest.footholds } : {}),
				...(manifest.platformCompletion !== undefined ? { platformCompletion: manifest.platformCompletion } : {}),
				...(manifest.campaign !== undefined ? { campaign: manifest.campaign } : {}),
			};
			if (manifest.flag !== undefined) return { ...forest, flag: manifest.flag };
			return forest;
		},
		saveForest: async (forest: Forest): Promise<void> => {
			const manifest: ForestManifest = {
				runID: forest.runID,
				budgets: forest.budgets,
				...(forest.flag !== undefined ? { flag: forest.flag } : {}),
				...(forest.startedAt !== undefined ? { startedAt: forest.startedAt } : {}),
				...(forest.finishedAt !== undefined ? { finishedAt: forest.finishedAt } : {}),
				...(forest.leftoverSeeds !== undefined ? { leftoverSeeds: forest.leftoverSeeds } : {}),
				...(forest.solverStage !== undefined ? { solverStage: forest.solverStage } : {}),
				...(forest.primarySolverRoot !== undefined ? { primarySolverRoot: forest.primarySolverRoot } : {}),
				...(forest.hero !== undefined ? { hero: forest.hero } : {}),
				...(forest.pendingFlags !== undefined ? { pendingFlags: forest.pendingFlags } : {}),
				...(forest.rejectedFlags !== undefined ? { rejectedFlags: forest.rejectedFlags } : {}),
				...(forest.flagSlots !== undefined ? { flagSlots: forest.flagSlots } : {}),
				...(forest.sharedFacts !== undefined ? { sharedFacts: forest.sharedFacts } : {}),
				...(forest.directions !== undefined ? { directions: forest.directions } : {}),
				...(forest.hardWalls !== undefined ? { hardWalls: forest.hardWalls } : {}),
				...(forest.flagVerifications !== undefined ? { flagVerifications: forest.flagVerifications } : {}),
				...(forest.credentials !== undefined ? { credentials: forest.credentials } : {}),
				...(forest.sessions !== undefined ? { sessions: forest.sessions } : {}),
				...(forest.footholds !== undefined ? { footholds: forest.footholds } : {}),
				...(forest.platformCompletion !== undefined ? { platformCompletion: forest.platformCompletion } : {}),
				...(forest.campaign !== undefined ? { campaign: forest.campaign } : {}),
				trees: Object.keys(forest.trees).sort(),
			};
			await writeJsonAtomic(this.forestPath, manifest);
		},
		loadTree: async (root: string): Promise<Tree | undefined> => {
			const tree = await readJson<Tree>(this.treeBlackboardPath(root));
			return tree === undefined ? undefined : withLoadDefaults(tree);
		},
		saveTree: async (tree: Tree): Promise<void> => {
			await writeJsonAtomic(this.treeBlackboardPath(tree.root), tree);
		},
	};

	private enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
		const result = this.tail.then(fn);
		// A failed operation must not poison the queue for later operations.
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async readManifest(): Promise<ForestManifest> {
		const manifest = await readJson<ForestManifest>(this.forestPath);
		if (!manifest) throw new Error(`no forest.json found in run directory ${this.run.runDir}`);
		return manifest;
	}
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

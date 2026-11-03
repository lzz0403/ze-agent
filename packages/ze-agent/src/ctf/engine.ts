/**
 * engine.ts — the F3/F4 orchestrator: scheduler, percolation driver, seed
 * flow, patrol loop (§3.1, §5, §7, §9, §13.2, §14.7, §14.13, §14.14).
 *
 * The engine holds the in-memory Forest (authoritative) and mirrors every
 * mutation to disk through the store's merge queue (§14.13). All in-memory
 * mutations are serialized through an internal apply chain so concurrent
 * turn completions never race each other.
 *
 * Scheduler (§7): a priority queue — refill turns first (they are on the
 * death path), then newly spawned agents in FIFO spawn order, then wake
 * turns (revival resumes ride the wake tier) — drained by a worker pool of
 * `maxConcurrentAgents`, with a per-agent mutex (one turn in flight per
 * agent; the harness `busy` semantics are the backstop, §14.1).
 *
 * Percolation driver (§5): death is an AND over the subtree, evaluated with
 * the tree module's pure functions. `driveDeath` runs when an idea's child
 * set may have become all-dead: ask the capped refill question, or flip the
 * idea and recurse upward. A valid exhaustion report doubles as a "no new
 * idea" answer and flips the reporter's idea immediately (§5.1).
 *
 * Main-agent loop (F4, §3.1/§7): `runForest` runs the seed phase (proposals
 * → §3.1 priority truncation → plant winners, keep leftovers) and then the
 * patrol loop — archive dead trees, build the digest, ask the main agent
 * for a patrol decision (wakes / leftover planting / finish), sleep an
 * abort-aware interval. The §14.17 empty-seed path re-asks once, then asks
 * the user. `revive` is the §5.6 user-revival entry.
 */

import type { AgentRunner, TurnOutcome, ValidateSubmission } from "./agent-runner.ts";
import type { BlackboardStore } from "./blackboard.ts";
import { controlCampaign } from "./campaign-control.ts";
import { categoryProtocol } from "./category-protocol.ts";
import { detectHardWall } from "./hard-wall.ts";
import type { ConfirmedScope } from "./intake.ts";
import { claimedSurfaceLines, forestDigest, type MainAgent, type PatrolDecision, selectSeeds } from "./main-agent.ts";
import { normalizeTurnOutput } from "./output.ts";
import {
	renderPrimarySolverTurn,
	renderRefillTurn,
	renderRevivalResumeTurn,
	renderTaskTurn,
	renderWakeTurn,
} from "./prompts.ts";
import { childrenDead, ideaDead, killIdea, ownerOfIdea, reviveIdea } from "./tree/death.ts";
import { normalizeIdeaKey } from "./tree/fingerprint.ts";
import { flagProofProblem } from "./tree/flag.ts";
import { findFlagSightings, knownFlagCandidates, synthesizeSightingRecords } from "./tree/flag-sighting.ts";
import { addHeroHypothesis, assessHeroHypothesis } from "./tree/hero.ts";
import { agentId, parseAgentId, parseRecordId, recordId } from "./tree/ids.ts";
import { mergeRecords, validateRecord } from "./tree/merge.ts";
import { projectionFor, wakeTarget } from "./tree/projection.ts";
import { promoteSharedFacts } from "./tree/shared-facts.ts";
import { synthesisEvidence, synthesisViable } from "./tree/synthesis.ts";
import type {
	BlackboardRecord,
	Budgets,
	FlagSlot,
	Forest,
	IdeaPayload,
	PendingFlag,
	RejectedFlag,
	SeedProposal,
	Tree,
	TreeAgent,
} from "./tree/types.ts";
import { DEFAULT_PROJECTION_CAPS } from "./tree/types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Seed {
	readonly title: string;
	readonly prompt: string;
	readonly rationale?: string;
	readonly expectedObservation?: string;
	readonly priority?: number;
}

export type OrchestrationMode = "forest" | "focused" | "hero" | "solo-hero";

/** Fold ranked scout proposals into one primary GoT solver step. */
export function focusedSeedFromProposals(seeds: readonly SeedProposal[]): Seed | undefined {
	const ranked = selectSeeds(seeds, seeds.length).winners;
	const first = ranked[0];
	if (first === undefined) return undefined;
	const directions = ranked
		.map(
			(seed, index) =>
				`${index + 1}. ${seed.title} (priority ${seed.priority})\n` +
				`   Why: ${seed.rationale || "no rationale supplied"}\n` +
				`   Expected: ${seed.expectedObservation || "no expected observation supplied"}\n` +
				`   Start: ${seed.prompt}`,
		)
		.join("\n");
	return {
		title: `Focused GoT solver: ${first.title}`,
		prompt:
			"You are the primary solver for this challenge. The scout ranked the plausible directions below. " +
			"Start with the highest-ranked direction, record evidence on the unified blackboard, and reassess the ranking after every decisive observation. " +
			"Move to the next direction when evidence refutes or exhausts the current one. Delegate only bounded downstream tasks to child agents; each child must have one concrete deliverable and must report it through the same blackboard.\n\n" +
			`Ranked directions:\n${directions}`,
	};
}

export type TurnKind = "task" | "refill" | "wake" | "revive";

interface ScheduledTurn {
	readonly agentID: string;
	readonly tree: string;
	readonly kind: TurnKind;
	readonly priority: number; // 0 refill (death path) > 1 spawn FIFO > 2 wake/revive (§7)
	readonly seq: number;
	readonly note?: string; // wake reason / revival reason rendered into the turn prompt
}

export interface EngineDeps {
	readonly store: BlackboardStore;
	readonly runner: AgentRunner;
	readonly budgets: Budgets;
	readonly scope: ConfirmedScope;
	readonly orchestrationMode?: OrchestrationMode;
	readonly now?: () => number;
	/** Progress/events (§14.22 minimal form; the F5 renderer consumes the same feed). */
	readonly onEvent?: (event: EngineEvent) => void;
}

export interface EngineEvent {
	readonly type:
		| "seeds"
		| "plant"
		| "archive"
		| "wake"
		| "steer"
		| "kill"
		| "patrol"
		| "revive"
		| "turn"
		| "rejection"
		| "refill"
		| "flag"
		| "finish"
		| "error";
	readonly message: string;
}

export type RunEnd = "flag" | "finished" | "aborted" | "no-seeds" | "error";

export interface EngineResult {
	readonly flag?: string;
	readonly trees: Record<string, { dead: boolean; agents: number; records: number }>;
	/** Why `runForest` returned (absent for `runUntilQuiescent`). */
	readonly end?: RunEnd;
}

type SeedAdmission =
	| { readonly ok: true; readonly root: string }
	| { readonly ok: false; readonly reason: "live-tree-capacity" | "node-budget" | "duplicate" };

const PRIORITY: Record<TurnKind, number> = { refill: 0, task: 1, wake: 2, revive: 2 };

function ideaOf(record: BlackboardRecord | undefined): IdeaPayload | undefined {
	return record?.kind === "idea" ? (record.payload as unknown as IdeaPayload) : undefined;
}

export class Engine {
	private forest: Forest;
	private readonly queue: ScheduledTurn[] = [];
	private readonly running = new Set<string>();
	private readonly queuedAgents = new Set<string>();
	private seq = 0;
	private halted = false;
	private paused = false;
	private operatorPaused = false;
	private finished = false;
	private endReason?: RunEnd;
	private applyChain: Promise<unknown> = Promise.resolve();
	private quiescenceWaiters: (() => void)[] = [];
	private pokeWaiter: (() => void) | undefined;
	private pauseWaiters: (() => void)[] = [];
	private flagTemplateWarned = false;
	private readonly now: () => number;
	private readonly deps: EngineDeps;
	private budgets: Budgets;
	private orchestrationMode: OrchestrationMode;

	private constructor(forest: Forest, deps: EngineDeps) {
		this.forest = forest;
		this.deps = deps;
		this.budgets = deps.budgets;
		this.orchestrationMode =
			deps.orchestrationMode === "solo-hero" && forest.solverStage === "hero"
				? "hero"
				: (deps.orchestrationMode ?? "forest");
		this.now = deps.now ?? (() => Date.now());
	}

	/** Open the engine over an existing run's store. */
	static async open(deps: EngineDeps): Promise<Engine> {
		return new Engine(await deps.store.loadForest(), deps);
	}

	get state(): Forest {
		return this.forest;
	}

	async enterTerminalPhase(reason = "forest execution ended"): Promise<void> {
		if (this.forest.campaign?.phase === "aborted") return;
		await this.setCampaignPhase("terminal", reason);
	}

	async completeCampaign(aborted = false): Promise<void> {
		await this.setCampaignPhase(
			aborted ? "aborted" : "finished",
			aborted ? "operator aborted" : "terminal phase complete",
		);
	}

	private emit(type: EngineEvent["type"], message: string): void {
		this.deps.onEvent?.({ type, message });
	}

	private async setCampaignPhase(phase: NonNullable<Forest["campaign"]>["phase"], reason?: string): Promise<void> {
		await this.apply(async () => {
			this.forest = {
				...this.forest,
				campaign: { phase, changedAt: this.now(), ...(reason !== undefined ? { reason } : {}) },
			};
			await this.deps.store.saveForest(this.forest);
		});
	}

	// -- seeds ------------------------------------------------------------------

	/**
	 * Plant one seed as a new tree: root agent + seed idea record + blackboard,
	 * then schedule the root's first turn. Returns the root agent ID, or
	 * undefined when the planting is refused — the live-tree budget
	 * (`maxTrees` counts live trees; a dead tree frees its slot so leftovers
	 * can replace it, §3.1/§11) or `maxTotalNodes` is reached, or a starting
	 * point materially identical to an existing tree (§2.1 fingerprint dedup
	 * across trees).
	 */
	private async admitSeed(seed: Seed): Promise<SeedAdmission> {
		return this.apply(async () => {
			const budgets = this.budgets;
			const liveTrees = Object.values(this.forest.trees).filter((tree) => !tree.dead).length;
			if (liveTrees >= budgets.maxTrees) return { ok: false, reason: "live-tree-capacity" };
			let total = 0;
			for (const tree of Object.values(this.forest.trees)) {
				total += Object.keys(tree.agents).length;
			}
			if (total >= budgets.maxTotalNodes) return { ok: false, reason: "node-budget" };
			const fingerprint = normalizeIdeaKey(seed.title + seed.prompt);
			for (const tree of Object.values(this.forest.trees)) {
				const seedIdea = tree.records[tree.seedIdea];
				if (seedIdea && (seedIdea.payload as unknown as IdeaPayload).fingerprint === fingerprint) {
					return { ok: false, reason: "duplicate" }; // §2.1: never two trees with the same starting point
				}
			}
			let treeSeq = 0;
			for (const root of Object.keys(this.forest.trees)) {
				treeSeq = Math.max(treeSeq, parseAgentId(root)?.treeSeq ?? 0);
			}
			treeSeq += 1;

			const root = agentId(treeSeq, 0);
			const seedIdeaID = recordId(treeSeq, 1);
			const seedIdea: BlackboardRecord = {
				id: seedIdeaID,
				tree: root,
				lineage: [root],
				author: "main",
				kind: "idea",
				ts: this.now(),
				refs: [],
				payload: {
					title: seed.title,
					prompt: seed.prompt,
					...(seed.expectedObservation !== undefined ? { expectedObservation: seed.expectedObservation } : {}),
					fingerprint: normalizeIdeaKey(seed.title + seed.prompt),
					parentStep: "",
					status: "alive",
				} satisfies IdeaPayload as unknown as Record<string, unknown>,
			};
			const rootAgent: TreeAgent = {
				id: root,
				tree: root,
				lineage: [root],
				ideaRecord: seedIdeaID,
				children: [],
				refills: 0,
				respawns: 0,
				consecutiveFailures: 0,
				state: "waiting",
				lastTurnAt: this.now(),
			};
			const tree: Tree = {
				root,
				seedIdea: seedIdeaID,
				agents: { [root]: rootAgent },
				records: { [seedIdeaID]: seedIdea },
				dead: false,
			};
			this.forest = {
				...this.forest,
				trees: { ...this.forest.trees, [root]: tree },
				...(this.orchestrationMode === "solo-hero" && Object.keys(this.forest.trees).length === 0
					? { solverStage: "solo" as const, primarySolverRoot: root }
					: {}),
				...(this.orchestrationMode === "hero"
					? {
							hero: addHeroHypothesis(
								this.forest.hero,
								{
									title: seed.title,
									prompt: seed.prompt,
									rationale: seed.rationale ?? "",
									expectedObservation: seed.expectedObservation ?? "",
									priority: seed.priority ?? 0,
								},
								root,
								this.now(),
							),
						}
					: {}),
			};
			// blackboard + manifest entry in one queue slot (crash recovery can
			// never see a tree on disk that the manifest does not list, §14.10)
			await this.deps.store.addTree(tree, this.orchestrationMode === "hero" ? this.forest.hero : undefined);
			this.schedule(root, root, "task");
			return { ok: true, root };
		});
	}

	async plantSeed(seed: Seed): Promise<string | undefined> {
		const result = await this.admitSeed(seed);
		return result.ok ? result.root : undefined;
	}

	// -- scheduling (§7) --------------------------------------------------------

	private schedule(tree: string, agentID: string, kind: TurnKind, note?: string): void {
		if (this.halted) return;
		if (this.queuedAgents.has(agentID)) return; // one queued turn per agent
		// A turn for a RUNNING agent may still be queued (e.g. the refill
		// re-evaluation in applyOutcome): pump holds it until the agent's
		// in-flight turn settles (per-agent mutex, §14.1).
		this.queuedAgents.add(agentID);
		this.queue.push({ agentID, tree, kind, priority: PRIORITY[kind], seq: this.seq++, ...(note ? { note } : {}) });
		this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
		this.pump();
	}

	private pump(): void {
		while (
			!this.halted &&
			!this.paused &&
			!this.operatorPaused &&
			this.running.size < this.budgets.maxConcurrentAgents
		) {
			// First queued turn whose agent is free. A turn waiting on a running
			// agent (e.g. a §7 wake queued mid-turn) must not block other agents'
			// turns — the per-agent mutex still holds because each agent queues at
			// most one turn, and every completion re-pumps.
			const index = this.queue.findIndex((turn) => !this.running.has(turn.agentID));
			if (index === -1) return;
			const [turn] = this.queue.splice(index, 1);
			if (turn === undefined) return; // unreachable: index came from findIndex
			this.queuedAgents.delete(turn.agentID);
			this.running.add(turn.agentID);
			void this.executeTurn(turn)
				.catch(() => undefined) // outcome handling encodes failures; never crash the pump
				.finally(() => {
					this.running.delete(turn.agentID);
					this.pump();
					this.checkQuiescence();
				});
		}
	}

	private checkQuiescence(): void {
		if (this.queue.length > 0 || this.running.size > 0) return;
		for (const waiter of this.quiescenceWaiters.splice(0)) waiter();
	}

	/** Resolves when the queue is drained and no turn is running (§19.7). */
	runUntilQuiescent(): Promise<EngineResult> {
		this.pump();
		if (this.queue.length === 0 && this.running.size === 0) return Promise.resolve(this.result());
		return new Promise((resolve) => {
			this.quiescenceWaiters.push(() => resolve(this.result()));
		});
	}

	private result(): EngineResult {
		const trees: EngineResult["trees"] = {};
		for (const [root, tree] of Object.entries(this.forest.trees)) {
			trees[root] = {
				dead: tree.dead,
				agents: Object.keys(tree.agents).length,
				records: Object.keys(tree.records).length,
			};
		}
		const result: EngineResult = { trees };
		if (this.forest.flag !== undefined) return { ...result, flag: this.forest.flag };
		return result;
	}

	/** §14.16: halt scheduling and abort in-flight turns; sessions stay on disk. */
	async shutdown(): Promise<void> {
		this.halted = true;
		this.queue.length = 0;
		for (const waiter of this.pauseWaiters.splice(0)) waiter();
		this.poke();
		await this.deps.runner.shutdownAll();
		this.checkQuiescence();
	}

	/** F12 run timing: stamp the run's end once — an existing value is kept. */
	private async markFinished(): Promise<void> {
		if (this.forest.finishedAt !== undefined) return;
		await this.apply(async () => {
			if (this.forest.finishedAt !== undefined) return;
			this.forest = { ...this.forest, finishedAt: this.now() };
			await this.deps.store.saveForest(this.forest);
		});
	}

	// -- the main-agent loop (§3.1, §7) ------------------------------------------

	/** Wake the patrol sleeper early (revival, shutdown, external events). */
	private poke(): void {
		const waiter = this.pokeWaiter;
		this.pokeWaiter = undefined;
		waiter?.();
	}

	/** Abort-aware, poke-able patrol sleep (§14.5); timers are always cleaned up. */
	private patrolSleep(ms: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				if (this.pokeWaiter === done) this.pokeWaiter = undefined;
				resolve();
			};
			const timer = setTimeout(done, ms);
			this.pokeWaiter = done;
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	private waitWhileOperatorPaused(signal?: AbortSignal): Promise<void> {
		if (!this.operatorPaused || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				signal?.removeEventListener("abort", done);
				resolve();
			};
			this.pauseWaiters.push(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	async pause(): Promise<{ ok: boolean; error?: string }> {
		if (this.halted || this.finished) return { ok: false, error: "the run has ended" };
		if (this.operatorPaused) return { ok: true };
		this.operatorPaused = true;
		await this.setCampaignPhase("paused-operator", "operator paused scheduling");
		this.emit("patrol", "operator paused scheduling; in-flight turns may finish but no new turns will start");
		this.poke();
		return { ok: true };
	}

	async resume(): Promise<{ ok: boolean; error?: string }> {
		if (this.halted || this.finished) return { ok: false, error: "the run has ended" };
		if (!this.operatorPaused) return { ok: true };
		this.operatorPaused = false;
		const hardWallActive = (this.forest.hardWalls ?? []).some((entry) => entry.status === "active");
		await this.setCampaignPhase(
			hardWallActive ? "paused-hard-wall" : "running",
			hardWallActive ? "operator resumed; hard wall still active" : "operator resumed scheduling",
		);
		for (const waiter of this.pauseWaiters.splice(0)) waiter();
		this.emit("patrol", "operator resumed scheduling");
		this.pump();
		this.poke();
		return { ok: true };
	}

	/**
	 * The F4 run: seed phase (§3.1.1) then the patrol loop (§7) until a
	 * verified flag, the main agent's finish decision (§14.11), or abort.
	 * Ends with `shutdown()` either way — every harness is aborted and every
	 * session stays on disk (§14.16).
	 */
	async runForest(options: {
		readonly mainAgent: MainAgent;
		readonly signal?: AbortSignal;
		/** §14.17: ask the user for direction when the main agent comes up empty. */
		readonly askUser?: (question: string) => Promise<string>;
		/** Patrol cadence override (tests); defaults to budgets.patrolIntervalSec. */
		readonly tickDelayMs?: number;
	}): Promise<EngineResult> {
		const { mainAgent, signal, askUser } = options;
		const tickDelayMs = options.tickDelayMs ?? this.budgets.patrolIntervalSec * 1000;
		let end: RunEnd = "finished";
		try {
			if (!this.forest.flag && Object.keys(this.forest.trees).length === 0) {
				if (this.orchestrationMode === "solo-hero") {
					const root = await this.plantSeed({
						title: "Primary solver",
						prompt:
							"Investigate the challenge directly, test the most promising path, and obtain a proven flag. Continue solo while useful tests remain; explicitly file exhaustion only when HERO-GoT is needed.",
					});
					if (root === undefined) return { ...this.result(), end: "no-seeds" };
					this.emit(
						"seeds",
						`main solver ${root} started directly; HERO-GoT waits for its explicit exhaustion decision`,
					);
				} else if (!(await this.seedPhase(mainAgent, askUser, signal))) {
					return { ...this.result(), end: "no-seeds" };
				}
			}
			await this.setCampaignPhase("running", "forest scheduler active");
			while (!this.halted && !this.finished && !signal?.aborted) {
				await this.waitWhileOperatorPaused(signal);
				if (this.halted || this.finished || signal?.aborted) break;
				if (this.orchestrationMode === "solo-hero") {
					const root = this.forest.primarySolverRoot;
					const solo = root === undefined ? undefined : this.forest.trees[root];
					if (solo?.agents[root ?? ""]?.state === "failed" && this.queue.length === 0 && this.running.size === 0) {
						this.endReason = "error";
						this.finished = true;
						this.emit(
							"error",
							`main solver ${root} failed after provider/parse retries; HERO-GoT was not requested`,
						);
						continue;
					}
					if (
						solo?.dead &&
						this.queue.length === 0 &&
						this.running.size === 0 &&
						(this.forest.pendingFlags ?? []).length === 0
					) {
						if (
							!Object.values(solo.records).some(
								(record) => record.kind === "exhaustion" && record.author === root,
							)
						) {
							this.finished = true;
							this.emit("finish", `main solver ${root} stopped without requesting HERO-GoT`);
							continue;
						}
						const handoff = this.primarySolverHandoff(solo);
						await this.apply(async () => {
							this.forest = { ...this.forest, solverStage: "hero" };
							await this.deps.store.saveForest(this.forest);
						});
						this.orchestrationMode = "hero";
						this.emit(
							"seeds",
							`main solver ${root} requested HERO-GoT; passing its evidence to hypothesis generation`,
						);
						if (!(await this.seedPhase(mainAgent, askUser, signal, handoff)))
							return { ...this.result(), end: "no-seeds" };
						continue;
					}
					await this.patrolSleep(Math.min(1000, tickDelayMs), signal);
					continue;
				}
				const heroRevision = this.forest.hero?.revision;
				await this.patrolTick(mainAgent, askUser);
				if (this.halted || this.finished || signal?.aborted) break;
				if (heroRevision !== undefined && this.forest.hero?.revision !== heroRevision) continue;
				await this.patrolSleep(tickDelayMs, signal);
			}
			end =
				this.endReason ??
				(this.forest.flag !== undefined || this.allTreesSlotsComplete()
					? "flag"
					: signal?.aborted
						? "aborted"
						: "finished");
			return { ...this.result(), end };
		} finally {
			await this.markFinished(); // every end — flag, finished, aborted, no-seeds
			await this.shutdown();
			await mainAgent.shutdown();
		}
	}

	private primarySolverHandoff(tree: Tree): string {
		const records = Object.values(tree.records)
			.filter((record) => record.kind !== "idea")
			.sort((left, right) => left.ts - right.ts)
			.slice(-48)
			.map((record) => `${record.id} ${record.kind}: ${JSON.stringify(record.payload).slice(0, 900)}`);
		return [
			"Primary solver handoff. The solo agent explicitly reported exhaustion. Treat its failed hypotheses as leads, not proofs of impossibility. Reuse its observations and pursue independent falsifiable routes without repeating the same probes.",
			...records,
		]
			.join("\n")
			.slice(0, 24000);
	}

	/**
	 * The §3.1.1 seed phase with the §14.17 failure path: an empty answer is
	 * re-asked once with a stricter prompt; still empty → the user is asked
	 * for direction; still empty → the run does not start.
	 */
	private async seedPhase(
		mainAgent: MainAgent,
		askUser: ((question: string) => Promise<string>) | undefined,
		signal?: AbortSignal,
		initialDirection?: string,
	): Promise<boolean> {
		let direction: string | undefined = initialDirection;
		for (let attempt = 0; attempt < 3; attempt++) {
			await this.waitWhileOperatorPaused(signal);
			if (signal?.aborted) return false;
			const generated = await mainAgent.generateSeeds({
				strict: attempt > 0,
				...(direction !== undefined ? { direction } : {}),
				// F14: never seed ground the forest has already claimed (usually
				// empty this early — the Scout prompt drops the section then).
				claimed: claimedSurfaceLines(this.forest),
			});
			const seeds = generated?.seeds ?? [];
			for (const note of generated?.rejected ?? []) this.emit("seeds", `seed rejected: ${note}`);
			if (seeds.length > 0) {
				if (this.orchestrationMode === "focused") {
					const focused = focusedSeedFromProposals(seeds);
					const root = focused === undefined ? undefined : await this.plantSeed(focused);
					await this.setLeftoverSeeds([]);
					if (root !== undefined) {
						this.emit(
							"seeds",
							`focused GoT planted one primary solver ${root} from ${seeds.length} ranked directions`,
						);
						return true;
					}
					continue;
				}
				const { winners, leftovers } = selectSeeds(
					seeds,
					this.orchestrationMode === "hero" ? Math.min(2, this.budgets.maxTrees) : this.budgets.maxTrees,
				);
				let planted = 0;
				for (const seed of winners) {
					const root = await this.plantSeed(seed);
					if (root !== undefined) planted++;
					else this.emit("seeds", `seed refused at planting (budget or duplicate): "${seed.title}"`);
				}
				await this.setLeftoverSeeds(leftovers);
				this.emit(
					"seeds",
					`planted ${planted}/${winners.length} winning seeds; ${leftovers.length} leftovers kept for later planting`,
				);
				if (planted > 0) return true;
				// every winner was refused — fall through as a failed attempt
			}
			if (attempt === 1) {
				if (askUser === undefined) return false;
				const answer = await askUser(
					"The main agent produced no valid seeds twice. Describe a starting point to steer it (empty aborts the run):",
				);
				if (answer.trim() === "") return false;
				direction = answer.trim();
			}
		}
		return false;
	}

	/**
	 * One §7 patrol tick: archive dead trees (read-only flip), then hand the
	 * digest to the main agent and apply its decision (wakes / plants /
	 * finish). A failed main-agent turn is a no-op tick, never evidence.
	 */
	private async patrolTick(mainAgent: MainAgent, askUser?: (question: string) => Promise<string>): Promise<void> {
		await this.apply(async () => {
			for (const tree of Object.values(this.forest.trees)) {
				if (!tree.dead || tree.archived === true) continue;
				const archived: Tree = { ...tree, archived: true };
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: archived } };
				await this.persist(archived);
				this.emit("archive", `tree ${tree.root} archived (seed idea dead; blackboard read-only, §5.4)`);
			}
		});
		if (this.halted || this.forest.flag !== undefined) return;
		if (Object.keys(this.forest.trees).length === 0) return;
		if ((this.forest.hardWalls ?? []).some((entry) => entry.status === "active")) return;
		const pendingDirection = (this.forest.directions ?? []).find((entry) => entry.seededAt === undefined);
		if (pendingDirection !== undefined && this.orchestrationMode === "focused") {
			await this.apply(async () => {
				this.forest = {
					...this.forest,
					directions: (this.forest.directions ?? []).map((entry) =>
						entry.id === pendingDirection.id ? { ...entry, seededAt: this.now() } : entry,
					),
				};
				await this.deps.store.saveForest(this.forest);
			});
			this.emit("seeds", `direction ${pendingDirection.id} delivered to the focused solver blackboard`);
		} else if (pendingDirection !== undefined) {
			const generated = await mainAgent.generateSeeds({
				direction: pendingDirection.text,
				claimed: claimedSurfaceLines(this.forest),
			});
			if (generated !== undefined) {
				for (const note of generated.rejected)
					this.emit("seeds", `direction ${pendingDirection.id} seed rejected: ${note}`);
				const liveTrees = Object.values(this.forest.trees).filter((tree) => !tree.dead).length;
				const available = Math.max(0, this.budgets.maxTrees - liveTrees);
				const { winners, leftovers } = selectSeeds(generated.seeds, available);
				const deferred = [...(this.forest.leftoverSeeds ?? []), ...leftovers];
				for (const seed of winners) {
					const result = await this.admitSeed(seed);
					if (result.ok)
						this.emit("plant", `direction ${pendingDirection.id} planted tree ${result.root}: "${seed.title}"`);
					else if (result.reason === "live-tree-capacity") deferred.push(seed);
					else
						this.emit("plant", `direction ${pendingDirection.id} seed "${seed.title}" refused: ${result.reason}`);
				}
				await this.apply(async () => {
					this.forest = {
						...this.forest,
						leftoverSeeds: selectSeeds(deferred, 0).leftovers,
						directions: (this.forest.directions ?? []).map((entry) =>
							entry.id === pendingDirection.id ? { ...entry, seededAt: this.now() } : entry,
						),
					};
					await this.deps.store.saveForest(this.forest);
				});
				this.emit("seeds", `direction ${pendingDirection.id} reseeding pass completed`);
			}
		}
		const knownWallSignatures = new Set((this.forest.hardWalls ?? []).map((entry) => entry.signature));
		const wall = detectHardWall(this.forest, this.now(), knownWallSignatures);
		if (wall !== undefined) {
			await this.apply(async () => {
				this.paused = true;
				this.forest = {
					...this.forest,
					hardWalls: [...(this.forest.hardWalls ?? []), wall],
					campaign: { phase: "paused-hard-wall", changedAt: this.now(), reason: wall.signature },
				};
				await this.deps.store.saveForest(this.forest);
			});
			this.emit(
				"patrol",
				`hard wall ${wall.signature} detected across ${wall.trees.join(", ")} — scheduling paused`,
			);
			if (askUser !== undefined) {
				const answer = await askUser(
					`Hard wall detected (${wall.kind} on ${wall.asset}). Reply continue, abort, or provide a steering direction:`,
				);
				const normalized = answer.trim();
				if (/^abort$/i.test(normalized)) await this.resolveHardWall("abort");
				else if (/^continue$/i.test(normalized) || normalized === "") await this.resolveHardWall("continue");
				else await this.resolveHardWall("steer", normalized.replace(/^steer\s+/i, ""));
			}
			return;
		}

		const digest = forestDigest(this.forest, this.now(), this.budgets.patrolIntervalSec, this.flagCount());
		const parsed = await mainAgent.patrolDecision(digest);
		if (parsed === undefined) this.emit("patrol", "main-agent patrol turn failed — deterministic control continues");
		for (const note of parsed?.rejected ?? []) this.emit("patrol", `patrol decision entry rejected: ${note}`);
		const controlled = controlCampaign(this.forest, parsed?.decision, this.budgets, this.now(), {
			queuedAgentIDs: new Set(this.queue.map((turn) => turn.agentID)),
			runningAgentIDs: this.running,
		});
		for (const note of controlled.notes) this.emit("patrol", note);
		await this.applyDecision(controlled.decision);
	}

	/** Every tree dead and no turn queued or running — the §14.11 end barrier. */
	private allTreesDeadAndQuiet(): boolean {
		return (
			Object.values(this.forest.trees).every((tree) => tree.dead) &&
			this.queue.length === 0 &&
			this.running.size === 0
		);
	}

	/**
	 * Apply the main agent's patrol decision. Wakes are validated (live tree,
	 * non-dead agent, never a running agent — §7); plants go through
	 * `plantSeed` admission; finish is honored only at the §14.11 barrier.
	 * An all-dead-and-quiet forest with nothing planted is the main agent
	 * declining to plant — the forest ends (§14.11).
	 */
	private async applyDecision(decision: PatrolDecision): Promise<void> {
		for (const agentID of decision.wakes) {
			const treeSeq = parseAgentId(agentID)?.treeSeq;
			const tree = Object.values(this.forest.trees).find(
				(candidate) => parseAgentId(candidate.root)?.treeSeq === treeSeq,
			);
			const agent = tree?.agents[agentID];
			if (!tree || !agent) {
				this.emit("wake", `wake skipped: unknown agent ${agentID}`);
				continue;
			}
			if (tree.dead || agent.state === "dead") {
				this.emit("wake", `wake skipped: ${agentID} is dead`);
				continue;
			}
			if (this.running.has(agentID)) {
				this.emit("wake", `wake skipped: ${agentID} is currently running (§7)`);
				continue;
			}
			if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
				this.emit("wake", `wake skipped: ${agentID} circuit open after ${agent.consecutiveFailures} failures`);
				continue;
			}
			this.emit("wake", `waking ${agentID}`);
			this.schedule(tree.root, agentID, "wake");
		}

		let planted = 0;
		if (this.orchestrationMode === "focused" && decision.plants.length > 0)
			this.emit("plant", "focused GoT ignored patrol planting; the primary solver owns all ranked directions");
		for (const plant of this.orchestrationMode === "focused" ? [] : decision.plants) {
			if (plant.kind === "leftover") {
				const seed = this.forest.leftoverSeeds?.[plant.index];
				if (seed === undefined) {
					this.emit("plant", `plant skipped: no leftover seed at index ${plant.index}`);
					continue;
				}
				const result = await this.admitSeed(seed);
				if (!result.ok) {
					if (result.reason !== "live-tree-capacity") await this.removeLeftoverSeed(plant.index);
					this.emit(
						"plant",
						result.reason === "live-tree-capacity"
							? `leftover [${plant.index}] "${seed.title}" retained after transient live-tree capacity refusal`
							: `leftover [${plant.index}] "${seed.title}" discarded after permanent ${result.reason} refusal`,
					);
					continue;
				}
				await this.removeLeftoverSeed(plant.index);
				planted++;
				this.emit("plant", `planted leftover [${plant.index}] as tree ${result.root}: "${seed.title}"`);
			} else {
				const root = await this.plantSeed(plant.seed);
				if (root === undefined) {
					this.emit("plant", `new seed "${plant.seed.title}" refused (live-tree budget or duplicate)`);
					continue;
				}
				planted++;
				this.emit("plant", `planted new seed as tree ${root}: "${plant.seed.title}"`);
			}
		}

		// §14.9/F12: an unanswered operator queue blocks every finish path —
		// the run owes the operator a decision and must not end. F13/F14
		// multi-slot: an exhausted finish is still allowed with open slots; the
		// emit notes the per-tree confirmation progress.
		const operatorPending = (this.forest.pendingFlags ?? []).length > 0;
		const slotNote = this.multiSlotMode()
			? ` — flag slots by tree: ${Object.keys(this.forest.trees)
					.map(
						(root) =>
							`${root} ${this.filledSlotNames(root).length}/${this.flagAuto() ? "auto" : this.flagCount()}`,
					)
					.join(", ")}`
			: "";
		if (decision.finish) {
			if (operatorPending) {
				this.emit("finish", "finish refused: a flag candidate awaits operator confirmation (§14.9/F12)");
			} else if (this.allTreesDeadAndQuiet()) {
				this.finished = true;
				this.emit("finish", `main agent declines to plant more — the forest is exhausted (§14.11)${slotNote}`);
			} else {
				this.emit("finish", "finish ignored: trees are still alive (§14.11)");
			}
		} else if (!operatorPending && planted === 0 && this.allTreesDeadAndQuiet()) {
			this.finished = true;
			this.emit("finish", `all trees dead and nothing planted — the forest is exhausted (§14.11)${slotNote}`);
		}
		if (decision.note) this.emit("patrol", `main-agent note: ${decision.note}`);
	}

	/** Persist the leftover-seed list (the run record's planting backlog, §3.1). */
	private async setLeftoverSeeds(leftovers: readonly SeedProposal[]): Promise<void> {
		await this.apply(async () => {
			this.forest = { ...this.forest, leftoverSeeds: leftovers };
			await this.deps.store.saveForest(this.forest);
		});
	}

	private async removeLeftoverSeed(index: number): Promise<void> {
		await this.apply(async () => {
			const leftovers = this.forest.leftoverSeeds ?? [];
			this.forest = { ...this.forest, leftoverSeeds: leftovers.filter((_, i) => i !== index) };
			await this.deps.store.saveForest(this.forest);
		});
	}

	// -- user-initiated revival (§5.6, §14.19) -------------------------------------

	/**
	 * The §5.6 user revival entry (the input layer's `revive <recordID>
	 * <reason>` lands here, §14.19): validate against the record, flip it back
	 * to alive through `reviveIdea`, and wake the owner with a revival-resume
	 * turn. Seed-idea revival un-archives the tree and resumes patrol
	 * coverage. Unknown or alive records are rejected with an explanation.
	 */
	async revive(recordID: string, reason: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — revival is no longer possible" };
		const treeSeq = parseRecordId(recordID)?.treeSeq;
		const tree = Object.values(this.forest.trees).find(
			(candidate) => parseAgentId(candidate.root)?.treeSeq === treeSeq,
		);
		if (!tree || treeSeq === undefined) {
			return { ok: false, error: `unknown record "${recordID}" — no tree carries it` };
		}
		const owner = ownerOfIdea(tree, recordID);
		let revivedTree: Tree | undefined;
		try {
			await this.apply(async () => {
				// revive the CURRENT tree state, not the pre-apply snapshot
				const current = this.forest.trees[tree.root] ?? tree;
				const next = reviveIdea(current, recordID, reason, this.now());
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
				await this.persist(next);
				revivedTree = next;
			});
		} catch (error) {
			return { ok: false, error: (error as Error).message };
		}
		if (owner) {
			if ((revivedTree ?? tree).dead) {
				this.emit(
					"revive",
					`${recordID} revived; tree ${tree.root} stays archived — revive its seed idea ${tree.seedIdea} to resume the tree (§5.6)`,
				);
			} else {
				this.schedule(tree.root, owner.id, "revive", reason);
				this.emit("revive", `${recordID} revived (reason: ${reason}); ${owner.id} woken to resume the chain`);
			}
		} else {
			this.emit("revive", `${recordID} revived (reason: ${reason}); no live agent owns it — nothing to wake`);
		}
		this.poke();
		return { ok: true };
	}

	/** Queue the same wake turn used by patrol, attributed to a manual action. */
	async wake(agentID: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — wake is no longer possible" };
		const tree = Object.values(this.forest.trees).find((candidate) => candidate.agents[agentID] !== undefined);
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return { ok: false, error: `unknown agent "${agentID}"` };
		if (tree.dead || agent.state === "dead") return { ok: false, error: `${agentID} is dead` };
		if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
			const error = `${agentID} circuit open after ${agent.consecutiveFailures} consecutive failures`;
			this.emit("wake", `manual wake refused: ${error}`);
			return { ok: false, error };
		}
		if (this.running.has(agentID)) return { ok: false, error: `${agentID} is currently running` };
		this.schedule(tree.root, agentID, "wake", "Manual wake requested from the web control plane.");
		this.emit("wake", `manually waking ${agentID}`);
		this.poke();
		return { ok: true };
	}

	async steer(
		text: string,
		tree?: string,
		agentID?: string,
		mainOnly = false,
	): Promise<{ ok: boolean; error?: string; directionId?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — steering is no longer possible" };
		const direction = text.trim();
		if (direction === "") return { ok: false, error: "direction must be non-empty" };
		if (mainOnly && (tree !== undefined || agentID !== undefined))
			return { ok: false, error: "main target cannot also name a tree or agent" };
		const owner =
			agentID === undefined
				? undefined
				: Object.values(this.forest.trees).find((candidate) => candidate.agents[agentID] !== undefined);
		if (agentID !== undefined && owner === undefined) return { ok: false, error: `unknown agent "${agentID}"` };
		if (owner !== undefined && tree !== undefined && owner.root !== tree)
			return { ok: false, error: `${agentID} does not belong to ${tree}` };
		const targetTree = tree ?? owner?.root;
		if (targetTree !== undefined && this.forest.trees[targetTree] === undefined)
			return { ok: false, error: `unknown tree "${tree}"` };
		if (owner?.dead || (agentID !== undefined && owner?.agents[agentID]?.state === "dead"))
			return { ok: false, error: `${agentID} is dead` };
		let id = "";
		await this.apply(async () => {
			id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
			this.forest = {
				...this.forest,
				directions: [
					...(this.forest.directions ?? []),
					{
						id,
						text: direction,
						...(targetTree ? { tree: targetTree } : {}),
						...(agentID ? { agent: agentID } : {}),
						...(mainOnly ? { mainOnly: true } : {}),
						...(!mainOnly ? { seededAt: this.now() } : {}),
						at: this.now(),
					},
				],
			};
			await this.deps.store.saveForest(this.forest);
		});
		for (const candidate of Object.values(this.forest.trees)) {
			if (mainOnly || candidate.dead || (targetTree !== undefined && candidate.root !== targetTree)) continue;
			const targets = agentID === undefined ? Object.keys(candidate.agents) : [agentID];
			for (const target of targets) {
				const agent = candidate.agents[target];
				if (
					agent?.state === "dead" ||
					agent === undefined ||
					agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures
				)
					continue;
				this.schedule(candidate.root, target, "wake", `Operator direction ${id}: ${direction}`);
			}
		}
		this.emit(
			"steer",
			`${id} applied${agentID ? ` to ${agentID}` : targetTree ? ` to ${targetTree}` : mainOnly ? " to main" : " globally"}: ${direction}`,
		);
		this.poke();
		return { ok: true, directionId: id };
	}

	async resolveHardWall(
		action: "continue" | "steer" | "abort",
		direction?: string,
	): Promise<{ ok: boolean; error?: string }> {
		const active = [...(this.forest.hardWalls ?? [])].reverse().find((entry) => entry.status === "active");
		if (active === undefined) return { ok: false, error: "no active hard wall" };
		if (action === "steer" && (direction === undefined || direction.trim() === "")) {
			return { ok: false, error: "steer requires a non-empty direction" };
		}
		await this.apply(async () => {
			this.forest = {
				...this.forest,
				hardWalls: (this.forest.hardWalls ?? []).map((entry) =>
					entry.signature === active.signature
						? {
								...entry,
								status: action === "continue" ? "continued" : action === "steer" ? "steered" : "aborted",
								...(direction ? { direction: direction.trim() } : {}),
							}
						: entry,
				),
				campaign: {
					phase: action === "abort" ? "aborted" : "running",
					changedAt: this.now(),
					reason: `hard wall ${active.signature}: ${action}`,
				},
			};
			await this.deps.store.saveForest(this.forest);
		});
		if (action === "abort") {
			this.endReason = "aborted";
			this.finished = true;
			this.emit("finish", `operator aborted at hard wall ${active.signature}`);
		} else {
			this.paused = false;
			if (action === "steer") await this.steer(direction ?? "");
			this.emit("patrol", `hard wall ${active.signature} resolved: ${action}`);
			this.pump();
		}
		this.poke();
		return { ok: true };
	}

	/**
	 * F15: operator shutdown — kill one agent and its whole descendant
	 * subtree. In-flight turns are aborted and queued turns dropped first,
	 * then the ideas flip leaf-first (killIdea's childrenDead guard demands
	 * post-order), which flips every subtree agent's state to dead. Killing
	 * the root kills the seed idea and with it the tree (§5.4). A turn
	 * landing after the shutdown can neither resurrect the agent (the
	 * failure/waiting landing paths respect the dead idea) nor spawn children
	 * from it. Every killed record can be brought back individually with
	 * revive (§5.6) — the cascade never deletes anything.
	 */
	async killAgent(agentID: string): Promise<{ ok: boolean; killed?: string[]; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — shutdown is no longer possible" };
		const tree = Object.values(this.forest.trees).find((candidate) => candidate.agents[agentID] !== undefined);
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return { ok: false, error: `unknown agent "${agentID}"` };
		if (tree.dead || agent.state === "dead") return { ok: false, error: `${agentID} is already dead` };
		const subtree: string[] = [];
		const collect = (id: string): void => {
			subtree.push(id);
			for (const child of tree.agents[id]?.children ?? []) collect(child);
		};
		collect(agentID);
		const doomed = new Set(subtree);
		for (const id of subtree) this.deps.runner.shutdown(id);
		for (let i = this.queue.length - 1; i >= 0; i--) {
			const turn = this.queue[i];
			if (doomed.has(turn.agentID)) {
				this.queuedAgents.delete(turn.agentID);
				this.queue.splice(i, 1);
			}
		}
		this.checkQuiescence(); // the dropped turns may have been the last ones
		await this.apply(async () => {
			let current = this.forest.trees[tree.root] ?? tree;
			for (const id of [...subtree].reverse()) {
				const ideaID = current.agents[id]?.ideaRecord;
				if (ideaID === undefined || ideaDead(current, ideaID)) continue;
				current = killIdea(current, ideaID, { reason: "operator shutdown", evidence: [], at: this.now() });
			}
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [current.root]: current } };
			await this.persist(current);
		});
		const descendants = subtree.length - 1;
		this.emit(
			"kill",
			`operator shut down ${agentID}${descendants > 0 ? ` (+${descendants} descendants)` : ""}: ${subtree.join(", ")}`,
		);
		this.poke();
		return { ok: true, killed: subtree };
	}

	// -- the operator flag queue (§14.9/F12) --------------------------------------

	/**
	 * The scope flag template, checked once: a template that does not compile
	 * warns ONCE (not per record) and then fails every candidate at the gate.
	 */
	private flagTemplate(): string | undefined {
		const template = this.deps.scope.flagTemplate;
		if (template === undefined) return undefined;
		if (!this.flagTemplateWarned) {
			try {
				new RegExp(`^(?:${template})$`);
			} catch {
				this.flagTemplateWarned = true;
				this.emit(
					"flag",
					`warning: the scope flag template /${template}/ does not compile — every candidate fails the gate`,
				);
			}
		}
		return template;
	}

	// -- F13 multi-slot flag helpers -------------------------------------------

	/** F13: the number of operator-confirmed flag slots this run collects. */
	private flagCount(): number {
		return this.deps.scope.flagCount ?? 1;
	}

	/**
	 * F25: flagCount 0 = auto — open-ended per-tree slots (free-form names,
	 * engine-assigned flagN when undeclared); a confirmation never halts the
	 * run, the operator ends it (abort) when enough flags are collected.
	 */
	private flagAuto(): boolean {
		return this.flagCount() === 0;
	}

	/** F13/F14/F25: multi-slot behavior — fixed flag1..flagN per tree, or auto open-ended. */
	private multiSlotMode(): boolean {
		return this.flagAuto() || this.flagCount() > 1;
	}

	/** The slot names for this run: ["flag1", …, "flagN"] (same namespace per tree). */
	private slotNames(): string[] {
		return Array.from({ length: this.flagCount() }, (_, index) => `flag${index + 1}`);
	}

	/** F14: slots live in a PER-TREE namespace — uniqueness is (tree, slot). */
	private filledSlotNames(tree: string): string[] {
		return (this.forest.flagSlots ?? []).filter((entry) => entry.tree === tree).map((entry) => entry.slot);
	}

	/** Slots of one tree still awaiting an operator confirmation. */
	private openSlots(tree: string): string[] {
		const filled = new Set(this.filledSlotNames(tree));
		return this.slotNames().filter((slot) => !filled.has(slot));
	}

	/** F14 multi-slot mode only: every slot of one tree is operator-confirmed. F25 auto: never complete. */
	private treeSlotsComplete(tree: string): boolean {
		if (this.flagAuto()) return false;
		return this.flagCount() > 1 && this.openSlots(tree).length === 0;
	}

	/** F14: every tree in the forest has all of its slots operator-confirmed. F25 auto: never complete. */
	private allTreesSlotsComplete(): boolean {
		if (this.flagAuto() || this.flagCount() <= 1) return false;
		const roots = Object.keys(this.forest.trees);
		return roots.length > 0 && roots.every((root) => this.treeSlotsComplete(root));
	}

	private recordFlagVerification(recordId: string, tree: string, status: "passed" | "failed", reason?: string): void {
		if ((this.forest.flagVerifications ?? []).some((entry) => entry.recordId === recordId)) return;
		this.forest = {
			...this.forest,
			flagVerifications: [
				...(this.forest.flagVerifications ?? []),
				{ recordId, tree, status, ...(reason !== undefined ? { reason } : {}), at: this.now() },
			],
		};
	}

	/** F20: true when some direction already names this candidate (anti-spam). */
	private directionMentions(candidate: string): boolean {
		return (this.forest.directions ?? []).some((entry) => entry.text.includes(candidate));
	}

	/**
	 * F20: append an engine-authored steering direction to one tree and wake
	 * it. Runs INSIDE applyOutcome's apply() critical section, so this never
	 * goes through steer() (which would re-enter apply and deadlock); the
	 * direction carries seededAt so the main agent's reseeding pass (which
	 * only picks up directions with seededAt undefined) leaves it alone. The
	 * forest is persisted by applyOutcome's persist call right after.
	 */
	private appendSightingDirection(tree: Tree, text: string): void {
		const id = `direction-${(this.forest.directions?.length ?? 0) + 1}`;
		this.forest = {
			...this.forest,
			directions: [
				...(this.forest.directions ?? []),
				{ id, text, tree: tree.root, at: this.now(), seededAt: this.now() },
			],
		};
		if (tree.dead) return;
		const target = wakeTarget(tree, this.budgets.maxConsecutiveAgentFailures);
		if (target !== undefined) this.schedule(tree.root, target, "wake", `flag sighting ${id}`);
	}

	/** Read-only view of the §14.9/F12 operator queue for the input layer/API. */
	flagQueue(): {
		flag?: string;
		pending: readonly PendingFlag[];
		rejected: readonly RejectedFlag[];
		flagCount: number;
		slots: readonly FlagSlot[];
		trees: readonly string[];
	} {
		return {
			...(this.forest.flag !== undefined ? { flag: this.forest.flag } : {}),
			pending: this.forest.pendingFlags ?? [],
			rejected: this.forest.rejectedFlags ?? [],
			flagCount: this.flagCount(),
			slots: this.forest.flagSlots ?? [],
			trees: Object.keys(this.forest.trees),
		};
	}

	/**
	 * §14.9/F12 stage two — the operator confirms a pending candidate. Single
	 * slot (flagCount 1): the flag is set, the queue drains, scheduling halts,
	 * and the run proceeds to the terminal phase. F13/F14 multi-slot: slots
	 * live in the candidate's TREE namespace — the target slot (argument, else
	 * the candidate's declared slot) is filled for that tree and the run KEEPS
	 * GOING; rival pendings for the same (tree, slot) are superseded (dequeued,
	 * not rejected). Only when every tree's slots are complete AND the operator
	 * queue is empty does the confirmation halt the run. F25 auto (flagCount 0):
	 * slots are open-ended, the halt block below is unreachable — the operator
	 * ends the run. Unknown records and an ended run are refused.
	 */
	async confirmFlag(recordId: string, slot?: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — confirmation is no longer possible" };
		const pending = (this.forest.pendingFlags ?? []).find((entry) => entry.recordId === recordId);
		if (pending === undefined) {
			return { ok: false, error: `no pending flag candidate for record "${recordId}"` };
		}
		if (!this.multiSlotMode()) {
			// single-slot mode: unchanged — a declared slot on the candidate is ignored
			await this.apply(async () => {
				this.forest = {
					...this.forest,
					flag: pending.candidateFlag,
					pendingFlags: (this.forest.pendingFlags ?? []).filter((entry) => entry.recordId !== recordId),
					campaign: { phase: "awaiting-operator", changedAt: this.now(), reason: `flag ${recordId} confirmed` },
				};
				await this.deps.store.saveForest(this.forest);
			});
			this.emit("flag", `operator confirmed ${recordId} — flag: ${pending.candidateFlag}`);
			this.halted = true;
			this.queue.length = 0;
			for (const waiter of this.pauseWaiters.splice(0)) waiter();
			void this.deps.runner.shutdownAll();
			this.poke(); // the patrol sleeper must not doze past the operator's decision
			return { ok: true };
		}

		// F14 multi-slot mode: fill exactly one slot in the candidate's tree
		// namespace, keep the run alive. F25 auto: slot names are free-form; an
		// undeclared candidate lands on the next free flagN of its tree.
		let target = (slot !== undefined && slot.trim() !== "" ? slot.trim() : pending.slot) ?? "";
		const treeOpen = this.openSlots(pending.tree);
		if (this.flagAuto() && target === "") {
			const taken = new Set(this.filledSlotNames(pending.tree));
			let next = 1;
			while (taken.has(`flag${next}`)) next++;
			target = `flag${next}`;
		}
		if (target === "") {
			return {
				ok: false,
				error: `no flag slot given and the candidate declares none — open slots for ${pending.tree}: ${treeOpen.join(", ")}`,
			};
		}
		if (!this.flagAuto() && !this.slotNames().includes(target)) {
			return {
				ok: false,
				error: `unknown flag slot "${target}" — open slots for ${pending.tree}: ${treeOpen.join(", ")}`,
			};
		}
		if (this.filledSlotNames(pending.tree).includes(target)) {
			return {
				ok: false,
				error: `flag slot "${target}" is already filled in ${pending.tree} — open slots: ${treeOpen.join(", ")}`,
			};
		}
		// Rivals for the same (tree, slot) are superseded: dequeued WITHOUT a
		// rejection — the string stays submittable for another slot, the author
		// is not woken.
		const superseded = (this.forest.pendingFlags ?? []).filter(
			(entry) => entry.recordId !== recordId && entry.tree === pending.tree && entry.slot === target,
		);
		await this.apply(async () => {
			const pendingFlags = (this.forest.pendingFlags ?? []).filter(
				(entry) => entry.recordId !== recordId && !(entry.tree === pending.tree && entry.slot === target),
			);
			this.forest = {
				...this.forest,
				flagSlots: [
					...(this.forest.flagSlots ?? []),
					{
						slot: target,
						flag: pending.candidateFlag,
						tree: pending.tree,
						recordId,
						...(pending.runID !== undefined ? { runID: pending.runID } : {}),
						...(pending.exerciseId !== undefined ? { exerciseId: pending.exerciseId } : {}),
						...(pending.target !== undefined ? { target: pending.target } : {}),
						...(pending.port !== undefined ? { port: pending.port } : {}),
						...(pending.service !== undefined ? { service: pending.service } : {}),
						...(pending.vuln !== undefined ? { vuln: pending.vuln } : {}),
						at: this.now(),
					},
				],
				pendingFlags,
				campaign: {
					phase: pendingFlags.length > 0 ? "awaiting-operator" : "running",
					changedAt: this.now(),
					reason: `${pending.tree} ${target} confirmed`,
				},
			};
			await this.deps.store.saveForest(this.forest);
		});
		for (const entry of superseded) {
			this.emit(
				"flag",
				`${entry.recordId} ("${entry.candidateFlag}") superseded by ${recordId} for ${pending.tree} slot ${target} — not a rejection; the string may still earn another slot`,
			);
		}
		const trees = Object.keys(this.forest.trees);
		const completeTrees = trees.filter((root) => this.treeSlotsComplete(root)).length;
		this.emit(
			"flag",
			this.flagAuto()
				? `${pending.tree} slot ${target} confirmed (${this.filledSlotNames(pending.tree).length} filled in this tree) — auto mode: the run keeps going until you end it`
				: `${pending.tree} slot ${target} confirmed — tree ${this.filledSlotNames(pending.tree).length}/${this.flagCount()} slots filled; forest ${completeTrees}/${trees.length} trees complete`,
		);
		const queueLeft = (this.forest.pendingFlags ?? []).length;
		if (!this.allTreesSlotsComplete() || queueLeft > 0) {
			if (this.allTreesSlotsComplete() && queueLeft > 0) {
				this.emit("flag", `every tree's slots are confirmed — ${queueLeft} candidate(s) still await your decision`);
			}
			return { ok: true };
		}
		this.emit("flag", `every tree's ${this.flagCount()} flag slots confirmed — the run ends`);
		this.halted = true;
		this.queue.length = 0;
		for (const waiter of this.pauseWaiters.splice(0)) waiter();
		void this.deps.runner.shutdownAll();
		this.poke(); // the patrol sleeper must not doze past the operator's decision
		return { ok: true };
	}

	/**
	 * Platform-authoritative completion. The coordinator calls this only after
	 * the platform accepted every flag and confirmed that the target container
	 * is stopped, so the terminal phase is strictly offline.
	 */
	async completePlatformSolved(details: {
		exerciseId: string;
		recordId?: string;
		matchedFlagIndex?: number;
		correctFlagCount: number;
		totalFlagCount: number;
	}): Promise<{ ok: boolean; error?: string }> {
		if (this.forest.platformCompletion !== undefined) return { ok: true };
		const pending =
			details.recordId === undefined
				? undefined
				: (this.forest.pendingFlags ?? []).find((entry) => entry.recordId === details.recordId);
		await this.apply(async () => {
			const pendingFlags =
				pending === undefined
					? (this.forest.pendingFlags ?? [])
					: (this.forest.pendingFlags ?? []).filter((entry) => entry.recordId !== pending.recordId);
			const matchedSlot =
				pending !== undefined && details.matchedFlagIndex !== undefined
					? `flag${details.matchedFlagIndex}`
					: pending?.slot;
			const alreadySlotted =
				pending === undefined ||
				(this.forest.flagSlots ?? []).some(
					(entry) =>
						entry.recordId === pending.recordId || (entry.tree === pending.tree && entry.slot === matchedSlot),
				);
			this.forest = {
				...this.forest,
				...(pending !== undefined && !this.multiSlotMode() ? { flag: pending.candidateFlag } : {}),
				pendingFlags,
				...(pending !== undefined && this.multiSlotMode() && matchedSlot !== undefined && !alreadySlotted
					? {
							flagSlots: [
								...(this.forest.flagSlots ?? []),
								{
									slot: matchedSlot,
									flag: pending.candidateFlag,
									tree: pending.tree,
									recordId: pending.recordId,
									runID: pending.runID ?? this.deps.store.run.runID,
									exerciseId: details.exerciseId,
									...(pending.target !== undefined ? { target: pending.target } : {}),
									...(pending.port !== undefined ? { port: pending.port } : {}),
									...(pending.service !== undefined ? { service: pending.service } : {}),
									...(pending.vuln !== undefined ? { vuln: pending.vuln } : {}),
									at: this.now(),
								},
							],
						}
					: {}),
				platformCompletion: {
					exerciseId: details.exerciseId,
					acceptedAt: this.now(),
					correctFlagCount: details.correctFlagCount,
					totalFlagCount: details.totalFlagCount,
					...(details.recordId !== undefined ? { recordId: details.recordId } : {}),
					...(details.matchedFlagIndex !== undefined ? { matchedFlagIndex: details.matchedFlagIndex } : {}),
				},
				campaign: {
					phase: "terminal",
					changedAt: this.now(),
					reason: `platform ${details.exerciseId} accepted ${details.correctFlagCount}/${details.totalFlagCount} flags after container stop`,
				},
			};
			await this.deps.store.saveForest(this.forest);
		});
		this.endReason = "flag";
		this.halted = true;
		this.queue.length = 0;
		for (const waiter of this.pauseWaiters.splice(0)) waiter();
		await this.deps.runner.shutdownAll();
		this.emit(
			"flag",
			`platform confirmed ${details.correctFlagCount}/${details.totalFlagCount}; target is stopped and offline terminal reporting may begin`,
		);
		this.poke();
		this.checkQuiescence();
		return { ok: true };
	}

	/**
	 * §14.9/F12 stage two — the operator rejects a pending candidate: it moves
	 * to rejectedFlags (the same string never pends again) and the author is
	 * bounced back to work with the reason (the patrol wake validation rules:
	 * live tree, non-dead agent, never a running agent, circuit check, §7).
	 */
	async rejectFlag(recordId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — rejection is no longer possible" };
		const pending = (this.forest.pendingFlags ?? []).find((entry) => entry.recordId === recordId);
		if (pending === undefined) {
			return { ok: false, error: `no pending flag candidate for record "${recordId}"` };
		}
		const text = reason.trim() === "" ? "no reason given" : reason.trim();
		await this.apply(async () => {
			const pendingFlags = (this.forest.pendingFlags ?? []).filter((entry) => entry.recordId !== recordId);
			this.forest = {
				...this.forest,
				pendingFlags,
				rejectedFlags: [
					...(this.forest.rejectedFlags ?? []),
					{ recordId, candidateFlag: pending.candidateFlag, reason: text, at: this.now() },
				],
				campaign: {
					phase: pendingFlags.length > 0 ? "awaiting-operator" : "running",
					changedAt: this.now(),
					reason: `flag ${recordId} rejected`,
				},
			};
			await this.deps.store.saveForest(this.forest);
		});
		this.emit("flag", `operator rejected ${recordId} ("${pending.candidateFlag}"): ${text}`);
		const tree = this.forest.trees[pending.tree];
		const author = tree?.records[pending.recordId]?.author;
		const agent = author !== undefined ? tree?.agents[author] : undefined;
		if (tree === undefined || author === undefined || agent === undefined) {
			this.emit("flag", `${recordId} rejection recorded; the author is gone — nothing to wake`);
		} else if (tree.dead || agent.state === "dead") {
			this.emit("flag", `${recordId} rejection recorded; author ${author} is dead — nothing to wake`);
		} else if (this.running.has(author)) {
			this.emit("flag", `${recordId} rejection recorded; author ${author} is currently running (§7) — wake skipped`);
		} else if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
			this.emit(
				"flag",
				`${recordId} rejection recorded; author ${author} circuit open after ${agent.consecutiveFailures} failures — nothing to wake`,
			);
		} else {
			this.schedule(
				tree.root,
				author,
				"wake",
				`The operator REJECTED your flag candidate "${pending.candidateFlag}" — reason: ${text}. ` +
					"It does not count as verified. Keep working: re-examine your evidence or try a different approach.",
			);
			this.emit("flag", `${author} woken to keep working after the rejection`);
		}
		this.poke();
		return { ok: true };
	}

	/** Apply runtime budget overrides to subsequent admission and scheduling decisions. */
	async updateBudgets(overrides: Partial<Budgets>): Promise<{ ok: boolean; error?: string }> {
		if (this.halted) return { ok: false, error: "the run has ended — budgets are read-only" };
		const budgets = { ...this.budgets, ...overrides };
		if (budgets.maxNodesPerTree > budgets.maxTotalNodes) {
			return { ok: false, error: "maxNodesPerTree cannot exceed maxTotalNodes" };
		}
		this.budgets = budgets;
		await this.apply(async () => {
			this.forest = { ...this.forest, budgets };
			await this.deps.store.saveForest(this.forest);
		});
		this.emit("patrol", "runtime budgets updated from the web control plane");
		this.pump();
		this.poke();
		return { ok: true };
	}

	// -- turn execution ---------------------------------------------------------

	private async executeTurn(turn: ScheduledTurn): Promise<void> {
		const tree = this.forest.trees[turn.tree];
		const agent = tree?.agents[turn.agentID];
		if (!tree || !agent || tree.dead || agent.state === "dead") return;
		// Failed agents are only eligible for wake/revive turns (§14.14: the
		// main agent may wake a blocked agent; the wake resets it to active).
		if (agent.state === "failed" && turn.kind !== "wake" && turn.kind !== "revive") return;

		const step = ideaOf(tree.records[agent.ideaRecord]);
		const projection = projectionFor(tree, agent.id, DEFAULT_PROJECTION_CAPS, this.forest);
		// F14: multi-slot turns carry the forest's claimed attack surface so
		// agents steer away from earned ground; single-slot prompts stay
		// byte-identical to the pre-F14 shape.
		const claimed = this.multiSlotMode() ? claimedSurfaceLines(this.forest) : [];
		const ctx = {
			agent,
			stepTitle: step?.title ?? agent.ideaRecord,
			stepPrompt: step?.prompt ?? "",
			projection,
			depthLeft: this.budgets.maxDepth - agent.lineage.length,
			ideasPerTurn: this.budgets.maxIdeasPerTurn,
			claimed,
		};
		const soloTurn = this.orchestrationMode === "solo-hero" && turn.agentID === this.forest.primarySolverRoot;
		const promptText = soloTurn
			? renderPrimarySolverTurn(ctx, turn.note)
			: turn.kind === "refill"
				? renderRefillTurn(ctx, this.budgets.maxRefillsPerIdea - agent.refills)
				: turn.kind === "wake"
					? renderWakeTurn(ctx, turn.note ?? "Your chain stalled — no new records within the patrol window.")
					: turn.kind === "revive"
						? renderRevivalResumeTurn(ctx, turn.note ?? "the user revived your step")
						: renderTaskTurn(ctx);

		await this.apply(async () => {
			await this.updateAgent(turn.tree, turn.agentID, { state: "active", lastTurnAt: this.now() });
		});
		const validateSubmission: ValidateSubmission = (details) => {
			const currentTree = this.forest.trees[turn.tree] ?? tree;
			const expectedProofSource = categoryProtocol(this.deps.scope).proofSource;
			const normalized = normalizeTurnOutput(details, {
				tree: currentTree,
				author: agent.id,
				lineage: agent.lineage,
				now: this.now(),
			});
			const rejections = normalized.rejected.map((entry) => `${entry.collection}[${entry.index}]: ${entry.reason}`);
			if (!normalized.ok) rejections.unshift(normalized.reason);
			const synthesisRefs = new Set(
				turn.kind === "refill" ? synthesisEvidence(currentTree, agent.id).map((record) => record.id) : [],
			);
			const submittedIdeas = normalized.records.filter((record) => record.kind === "idea");
			if (soloTurn && submittedIdeas.length > 0)
				rejections.push(
					"the main solver cannot delegate before HERO-GoT; continue solving or explicitly file exhaustion",
				);
			if (turn.kind === "refill" && submittedIdeas.length > 1) {
				rejections.push("synthesis turn may submit at most one idea");
			}
			const batchFingerprints = new Set<string>();
			let validFlagSubmitted = false;
			// Records accepted earlier in this submission resolve as evidence for
			// later ones — output.ts files {quote} evidence as fresh observation
			// records positioned just before the fact that cites them.
			const batchRecords = new Map<string, BlackboardRecord>();
			for (const record of normalized.records) {
				if (record.kind === "exhaustion") continue;
				if (record.kind === "flag" && record.payload.source !== expectedProofSource) {
					rejections.push(`flag ${record.id}: proof source must be "${expectedProofSource}" for this challenge`);
					continue;
				}
				const problem = validateRecord(currentTree, record, batchFingerprints, batchRecords);
				if (problem) {
					rejections.push(`${record.kind} ${record.id}: ${problem}`);
					continue;
				}
				batchRecords.set(record.id, record);
				if (record.kind === "flag") {
					const observation = batchRecords.get(record.refs[0] ?? "");
					const proofProblem = flagProofProblem(
						record.payload,
						observation,
						expectedProofSource,
						this.flagTemplate(),
					);
					if (proofProblem === undefined) validFlagSubmitted = true;
					else rejections.push(`flag ${record.id}: ${proofProblem}`);
				}
				if (record.kind === "idea") {
					if (turn.kind === "refill" && record.refs.length === 0) {
						rejections.push(`idea ${record.id}: synthesis idea must cite descendant-chain evidence`);
						continue;
					}
					if (turn.kind === "refill" && record.refs.some((ref) => !synthesisRefs.has(ref))) {
						rejections.push(`idea ${record.id}: synthesis evidence must come from the author's descendant chain`);
						continue;
					}
					const fingerprint = String(record.payload.fingerprint ?? "");
					if (fingerprint) batchFingerprints.add(fingerprint);
				}
			}
			if (
				this.orchestrationMode === "hero" &&
				this.forest.hero !== undefined &&
				typeof details === "object" &&
				details !== null &&
				"hypothesisCheck" in details
			) {
				const candidateTree: Tree = {
					...currentTree,
					records: { ...currentTree.records, ...Object.fromEntries(batchRecords) },
				};
				const checked = assessHeroHypothesis(
					this.forest.hero,
					candidateTree,
					agent.id,
					(details as { hypothesisCheck: unknown }).hypothesisCheck,
					this.now(),
				);
				if (checked.problem !== undefined) rejections.push(checked.problem);
			}
			return { rejections, accept: validFlagSubmitted };
		};
		const { outcome, respawns } = await this.deps.runner.runAgentTurn(
			agent,
			promptText,
			undefined,
			validateSubmission,
		);
		await this.apply(() => this.applyOutcome(turn, agent.id, outcome, respawns));
	}

	/** Serialized in-memory mutation (mirrors the store's merge queue, §14.13). */
	private apply<T>(fn: () => T | Promise<T>): Promise<T> {
		const result = this.applyChain.then(fn);
		this.applyChain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async updateAgent(treeID: string, agentID: string, patch: Partial<TreeAgent>): Promise<void> {
		const tree = this.forest.trees[treeID];
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return;
		const next: Tree = { ...tree, agents: { ...tree.agents, [agentID]: { ...agent, ...patch } } };
		this.forest = { ...this.forest, trees: { ...this.forest.trees, [treeID]: next } };
		await this.persist(next);
	}

	private async persist(tree: Tree): Promise<void> {
		const forest = this.forest;
		await this.deps.store.mutate(async ({ saveTree, saveForest }) => {
			await saveTree(tree);
			await saveForest(forest);
		});
	}

	// -- outcome handling -------------------------------------------------------

	private async applyOutcome(
		turn: ScheduledTurn,
		agentID: string,
		outcome: TurnOutcome,
		respawns: number,
	): Promise<void> {
		const tree = this.forest.trees[turn.tree];
		const agent = tree?.agents[agentID];
		if (!tree || !agent) return;

		if (outcome.type === "records") {
			for (const rejection of outcome.rejections) {
				this.emit("rejection", `${agentID}: ${rejection}`);
			}
		} else {
			this.emit("error", `${agentID} ${outcome.type}: ${outcome.reason.slice(0, 1_000)}`);
		}

		const normalized =
			outcome.type === "records"
				? normalizeTurnOutput(outcome.details, {
						tree,
						author: agentID,
						lineage: agent.lineage,
						now: this.now(),
					})
				: undefined;
		const failedTurn =
			outcome.type !== "records" || (normalized !== undefined && !normalized.ok && normalized.records.length === 0);
		if (failedTurn && outcome.toolEvidence.length === 0) {
			const consecutiveFailures = agent.consecutiveFailures + 1;
			const failedTree: Tree = {
				...tree,
				agents: {
					...tree.agents,
					[agentID]: {
						...agent,
						state: ideaDead(tree, agent.ideaRecord) ? "dead" : "failed",
						respawns: agent.respawns + respawns,
						consecutiveFailures,
						lastTurnAt: this.now(),
					},
				},
			};
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: failedTree } };
			await this.persist(failedTree);
			if (consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
				this.emit("wake", `${agentID} circuit open after ${consecutiveFailures} consecutive failures`);
			}
			return;
		}
		const action = normalized?.ok ? normalized.action : "executed";
		const normalizedRecords = normalized?.records ?? [];
		let nextRecordSeq = [...Object.keys(tree.records), ...normalizedRecords.map((record) => record.id)].reduce(
			(max, id) => Math.max(max, parseRecordId(id)?.recordSeq ?? 0),
			0,
		);
		const capturedToolRecords: BlackboardRecord[] = outcome.toolEvidence.map((evidence) => ({
			id: recordId(parseAgentId(tree.root)?.treeSeq ?? 0, ++nextRecordSeq),
			tree: tree.root,
			lineage: agent.lineage,
			author: agentID,
			kind: "tool-evidence",
			ts: this.now(),
			refs: [],
			payload: { ...evidence },
		}));
		let records = [
			...(this.orchestrationMode === "solo-hero" && agentID === this.forest.primarySolverRoot
				? normalizedRecords.filter((record) => record.kind !== "idea")
				: normalizedRecords),
			...capturedToolRecords,
		];
		if (turn.kind === "refill") {
			const allowedRefs = new Set(synthesisEvidence(tree, agentID).map((record) => record.id));
			let acceptedSynthesisIdea = false;
			records = records.filter((record) => {
				if (record.kind !== "idea") return true;
				if (acceptedSynthesisIdea || record.refs.length === 0 || record.refs.some((ref) => !allowedRefs.has(ref))) {
					return false;
				}
				acceptedSynthesisIdea = true;
				return true;
			});
		}

		let next = tree;
		if (action === "exhausted") {
			// §5.1: a valid exhaustion report doubles as a "no new idea" answer —
			// flip the reporter's idea FIRST (childrenDead is the guard), so the
			// upward report then merges legally (§5.3). The guard must also see
			// ideas proposed in the SAME payload: they extend this agent's own
			// step, so they are live children — a self-contradicting
			// "exhausted + new idea" turn must not flip (the tree would die with
			// the child spawned-but-never-scheduled). With no flip, the
			// exhaustion record is skipped at merge by the §5.3 upward rule and
			// the new child is spawned instead.
			const ownIdea = agent.ideaRecord;
			const exhaustion = records.find((record) => record.kind === "exhaustion");
			const proposesLiveChild = records.some(
				(record) => record.kind === "idea" && record.author === agentID && ideaOf(record)?.status === "alive",
			);
			if (!proposesLiveChild && !ideaDead(next, ownIdea) && childrenDead(next, ownIdea) && exhaustion) {
				const evidence = this.deathEvidence(next, ownIdea, exhaustion.id);
				next = killIdea(next, ownIdea, { reason: "agent exhausted: no new idea", evidence, at: this.now() });
			}
		}

		const before = next;
		next = mergeRecords(next, records);
		this.forest = promoteSharedFacts(this.forest, next, records);
		if (this.orchestrationMode === "hero" && this.forest.hero !== undefined) {
			const rawCheck =
				outcome.type === "records" && normalized?.ok
					? (outcome.details as { hypothesisCheck?: unknown }).hypothesisCheck
					: undefined;
			if (rawCheck !== undefined) {
				const checked = assessHeroHypothesis(this.forest.hero, next, agentID, rawCheck, this.now());
				if (checked.problem !== undefined) this.emit("rejection", `${agentID}: ${checked.problem}`);
				else {
					this.forest = { ...this.forest, hero: checked.state };
					if (checked.changed)
						this.emit(
							"patrol",
							`HERO hypothesis ${next.root} ${checked.state.hypotheses.find((item) => item.tree === next.root)?.status}; replanning requested`,
						);
				}
			}
			const freshEvidence = records.filter(
				(record) =>
					next.records[record.id] !== undefined &&
					["observation", "fact", "exhaustion", "flag"].includes(record.kind),
			);
			const currentHero = this.forest.hero;
			if (freshEvidence.length > 0 && currentHero !== undefined) {
				this.forest = {
					...this.forest,
					hero: { ...currentHero, revision: currentHero.revision + 1 },
				};
			}
		}
		const newlyAuthorized = this.deps.runner.authorizeDiscoveredScope(
			records.filter((record) => next.records[record.id] !== undefined),
		);
		if (newlyAuthorized.length > 0)
			this.emit("patrol", `evidence-backed pentest scope added: ${newlyAuthorized.join(", ")}`);

		// spawn children for accepted new ideas (§14.7 admission control).
		// F15: a turn landing after an operator shutdown must not spawn — the
		// reporter's idea is dead, so its proposals stay on the blackboard
		// untried instead of growing agents under a dead branch.
		const spawned: string[] = [];
		const acceptedIdeas = ideaDead(next, agent.ideaRecord)
			? []
			: Object.values(next.records).filter(
					(record) =>
						record.kind === "idea" &&
						record.author === agentID &&
						before.records[record.id] === undefined &&
						ideaOf(record)?.status === "alive",
				);
		for (const idea of acceptedIdeas.slice(0, this.budgets.maxIdeasPerTurn)) {
			const childID = this.admitChild(next, agent, idea);
			if (childID === undefined) continue; // refused: stays on the blackboard untried
			const child: TreeAgent = {
				id: childID,
				tree: next.root,
				lineage: [...agent.lineage, childID],
				parent: agentID,
				ideaRecord: idea.id,
				children: [],
				refills: 0,
				respawns: 0,
				consecutiveFailures: 0,
				state: "waiting",
				lastTurnAt: this.now(),
			};
			next = {
				...next,
				agents: {
					...next.agents,
					[childID]: child,
					[agentID]: { ...next.agents[agentID], children: [...next.agents[agentID].children, childID] },
				},
			};
			spawned.push(childID);
		}

		// §14.9/F12 two-stage flag gate, stage one: a candidate that passes the
		// deterministic gate joins the operator queue (pendingFlags) and the
		// forest KEEPS RUNNING — other agents may submit further candidates.
		// Only the operator's confirmFlag sets the flag and halts the run.
		// F13/F14 multi-slot mode: slots are a per-tree namespace; the gate
		// stays open until every tree is complete, and a declared slot must be
		// one of flag1..flagN. F16: a declaration landing on an already
		// confirmed slot no longer fails the gate — the candidate queues with
		// its declaration and the operator picks an open slot at confirm time;
		// and a candidate VALUE already confirmed (any tree/slot) or already
		// queued is auto-passed (no queue entry, no gate failure, no rejection,
		// no continuation wake).
		const multiSlot = this.multiSlotMode();
		if (multiSlot ? !this.allTreesSlotsComplete() : !this.forest.flag) {
			const expectedSource = categoryProtocol(this.deps.scope).proofSource;
			const flagTemplate = this.flagTemplate();
			const flagDetectionPattern = this.deps.scope.flagDetectionPattern ?? flagTemplate;

			// F20 flag sighting: scan the records merged THIS turn for
			// flag-shaped strings (competition formats vary — the scope template
			// wins when set, otherwise the generic WORD{...} shape). MARKED
			// sightings (template match or flag talk around the match) are
			// synthesized into §6 candidate records the gate below evaluates in
			// this same pass; BARE sightings (shape only) never enter the gate —
			// the tree is steered with a direction so the agent, who can judge
			// the challenge context, formally submits what it believes is the
			// flag. That split keeps shape-only false positives out of the
			// operator queue. Candidates already known (records/queue/rejected/
			// slots) or already named in a direction are never re-raised.
			const knownCandidates = knownFlagCandidates(this.forest);
			// a candidate formally filed in THIS batch (action=flag) is not a
			// sighting — the gate evaluates the agent's own record directly
			const batchCandidates = new Set(
				records.filter((record) => record.kind === "flag").map((record) => String(record.payload.candidateFlag)),
			);
			const sightings = findFlagSightings(records, next.records, {
				...(flagDetectionPattern !== undefined ? { flagDetectionPattern } : {}),
				...(this.deps.scope.target !== undefined ? { target: this.deps.scope.target } : {}),
				targets: [
					...(this.deps.scope.target !== undefined ? [this.deps.scope.target] : []),
					...this.deps.scope.allowed,
				],
			}).filter((sighting) => !knownCandidates.has(sighting.candidate) && !batchCandidates.has(sighting.candidate));
			const synthesized = new Map<string, string>(); // flag record ID -> candidate
			let synthesizedCount = 0;
			let nudgedCount = 0;
			for (const sighting of sightings) {
				if (!sighting.marked) {
					if (nudgedCount >= 2 || this.directionMentions(sighting.candidate)) continue;
					nudgedCount++;
					this.emit(
						"flag",
						`flag-shaped string "${sighting.candidate}" sighted in ${sighting.carrierId} (no flag context — steering ${sighting.tree} to judge it)`,
					);
					this.appendSightingDirection(
						next,
						`A flag-shaped string "${sighting.candidate}" was sighted in record ${sighting.carrierId}, but nothing around it marks it as the flag. Flag formats vary per competition; if YOU judge this is the flag, submit it now with action=flag and a solutionProof carrying the exact candidate string, the command that produced it, and the quoted output (expected proof source: ${expectedSource}). If it is not the flag, ignore this direction.`,
					);
					continue;
				}
				if (synthesizedCount >= 2) continue;
				synthesizedCount++;
				const pair = synthesizeSightingRecords(
					sighting,
					() => recordId(parseAgentId(next.root)?.treeSeq ?? 0, ++nextRecordSeq),
					this.now(),
				);
				next = mergeRecords(next, pair);
				const flagRecordId = pair[1]?.id;
				if (flagRecordId !== undefined && next.records[flagRecordId] !== undefined) {
					synthesized.set(flagRecordId, sighting.candidate);
					this.emit(
						"flag",
						`flag "${sighting.candidate}" sighted in ${sighting.carrierId} — auto-filed as candidate ${flagRecordId} for the deterministic gate`,
					);
				}
			}

			const followUps: { candidate: string; problem: string }[] = [];
			for (const record of Object.values(next.records)) {
				if (record.kind !== "flag" || before.records[record.id] !== undefined) continue;
				const observation = next.records[record.refs[0] ?? ""];
				const problem = flagProofProblem(record.payload, observation, expectedSource, flagTemplate);
				if (problem !== undefined) {
					this.recordFlagVerification(record.id, next.root, "failed", problem);
					// previously silent: a gate failure is operator-visible now (F12)
					this.emit("flag", `${record.id} failed the deterministic ${expectedSource} flag gate: ${problem}`);
					const candidate = synthesized.get(record.id);
					if (candidate !== undefined) followUps.push({ candidate, problem });
					continue;
				}
				const declaredSlot = typeof record.payload.slot === "string" ? record.payload.slot.trim() : "";
				if (multiSlot) {
					if (this.treeSlotsComplete(next.root)) {
						this.recordFlagVerification(
							record.id,
							next.root,
							"failed",
							`every slot of ${next.root} is already confirmed`,
						);
						this.emit(
							"flag",
							`${record.id} failed the deterministic flag gate: every slot of ${next.root} is already confirmed`,
						);
						continue;
					}
					// F16: only an ILLEGAL slot name fails the gate here — an
					// occupied declaration queues and the operator reassigns.
					// F25 auto: slot names are free-form, nothing is illegal.
					if (declaredSlot !== "" && !this.flagAuto() && !this.slotNames().includes(declaredSlot)) {
						this.recordFlagVerification(record.id, next.root, "failed", `illegal slot ${declaredSlot}`);
						this.emit(
							"flag",
							`${record.id} failed the deterministic flag gate: slot "${declaredSlot}" is not one of ${this.slotNames().join(", ")}`,
						);
						continue;
					}
				}
				const candidateFlag = String(record.payload.candidateFlag);
				this.recordFlagVerification(record.id, next.root, "passed");
				// F16 value dedup (both modes): the same string already
				// confirmed anywhere in the forest, or already waiting in the
				// operator queue, is auto-passed — never queued twice.
				const confirmedDup = (this.forest.flagSlots ?? []).find((entry) => entry.flag === candidateFlag);
				if (confirmedDup !== undefined) {
					this.emit(
						"flag",
						`${record.id} auto-passed: duplicate of confirmed slot ${confirmedDup.slot} in ${confirmedDup.tree}`,
					);
					continue;
				}
				const pendingDup = (this.forest.pendingFlags ?? []).find((entry) => entry.candidateFlag === candidateFlag);
				if (pendingDup !== undefined) {
					this.emit("flag", `${record.id} auto-passed: duplicate of pending ${pendingDup.recordId}`);
					continue;
				}
				if ((this.forest.pendingFlags ?? []).some((entry) => entry.recordId === record.id)) continue;
				if ((this.forest.rejectedFlags ?? []).some((entry) => entry.candidateFlag === candidateFlag)) {
					this.emit("flag", `${record.id} skipped: "${candidateFlag}" was already rejected by the operator`);
					continue;
				}
				// F14 soft context (never gate-checked): carried from the record
				// into the operator queue and, on confirmation, the slot.
				const softContext = (key: "target" | "port" | "service" | "vuln") => {
					const value = record.payload[key];
					return typeof value === "string" && value.trim() !== "" ? { [key]: value.trim() } : {};
				};
				const pending: PendingFlag = {
					recordId: record.id,
					tree: next.root,
					candidateFlag,
					command: String(record.payload.command ?? ""),
					runID: this.deps.store.run.runID,
					...(this.deps.scope.platformExerciseId !== undefined
						? { exerciseId: this.deps.scope.platformExerciseId }
						: {}),
					...(declaredSlot !== "" ? { slot: declaredSlot } : {}),
					...softContext("target"),
					...softContext("port"),
					...softContext("service"),
					...softContext("vuln"),
					at: this.now(),
				};
				this.forest = {
					...this.forest,
					pendingFlags: [...(this.forest.pendingFlags ?? []), pending],
					campaign: { phase: "awaiting-operator", changedAt: this.now(), reason: `flag candidate ${record.id}` },
				};
				this.emit(
					"flag",
					`${record.id} passed the deterministic ${expectedSource} flag gate — candidate "${candidateFlag}" pending operator confirmation`,
				);
				if (multiSlot) this.scheduleContinuation(next, record, pending);
			}

			// F20: an auto-filed candidate that failed the gate bounces back to
			// the tree as a steering direction naming the exact problem — the
			// agent formally submits with a solutionProof instead of leaving
			// the sighting stranded in a claim/observation.
			for (const followUp of followUps) {
				this.appendSightingDirection(
					next,
					`The engine auto-filed the flag "${followUp.candidate}" it sighted in your records, but the deterministic gate rejected it: ${followUp.problem}. If this IS the flag, submit it now with action=flag and a solutionProof that fixes exactly that — expected proof source "${expectedSource}", the exact candidate string, the command that produced it, and an observation quoting the output verbatim. A claim or fact mentioning the flag is NOT a submission.`,
				);
			}
		}

		next = {
			...next,
			agents: {
				...next.agents,
				[agentID]: {
					...next.agents[agentID],
					state: ideaDead(next, agent.ideaRecord) ? "dead" : failedTurn ? "failed" : "waiting",
					respawns: agent.respawns + respawns,
					consecutiveFailures: failedTurn ? agent.consecutiveFailures + 1 : 0,
					lastTurnAt: this.now(),
				},
			},
		};
		this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
		await this.persist(next);
		if (
			this.orchestrationMode === "hero" &&
			records.some(
				(record) =>
					next.records[record.id] !== undefined &&
					["observation", "fact", "exhaustion", "flag"].includes(record.kind),
			)
		)
			this.poke();
		this.emit(
			"turn",
			`${agentID} merged ${records.length} records (${failedTurn ? "tool evidence recovered from failed turn" : normalized?.ok ? action : `${action}, valid partial after submit cap`})`,
		);
		if (failedTurn) {
			const failures = agent.consecutiveFailures + 1;
			if (failures >= this.budgets.maxConsecutiveAgentFailures)
				this.emit("wake", `${agentID} circuit open after ${failures} consecutive failures`);
			return;
		}
		if (
			this.orchestrationMode === "solo-hero" &&
			agentID === this.forest.primarySolverRoot &&
			!next.dead &&
			!this.halted &&
			(this.forest.pendingFlags ?? []).length === 0
		) {
			this.schedule(
				next.root,
				agentID,
				"wake",
				"Continue the most promising untested route, or explicitly hand off to HERO-GoT with a concrete exhaustion report.",
			);
			this.poke();
		}

		// schedule spawns only now: the child agents must be visible in
		// this.forest before their turns execute (schedule → pump runs eagerly)
		for (const childID of spawned) {
			this.schedule(next.root, childID, "task");
		}

		// percolation driver (§5)
		if (ideaDead(next, agent.ideaRecord)) {
			await this.driveDeath(next, this.parentIdeaOf(next, agent.ideaRecord));
		} else if (turn.kind === "refill") {
			// A synthesis turn that produced neither a cited new child nor valid
			// exhaustion consumed one attempt — re-evaluate the barrier (§5.2).
			await this.driveDeath(next, agent.ideaRecord);
		}
	}

	/**
	 * F14 P1 multi-slot continuation: a gate-passed candidate is a milestone,
	 * not the end — bounce the author straight back to depth work instead of
	 * leaving it waiting on the patrol's unreliable stall detection. The
	 * validation mirrors rejectFlag's wake chain (live tree, non-dead agent,
	 * circuit check). Unlike rejectFlag there is no running-agent skip: the
	 * author is always mid-turn at gate time by construction (records merge
	 * inside its own executeTurn), so the wake is QUEUED and the pump's
	 * per-agent mutex starts it as soon as the current turn settles — the
	 * same pattern as the refill re-evaluation below.
	 */
	private scheduleContinuation(tree: Tree, record: BlackboardRecord, pending: PendingFlag): void {
		const author = tree.records[pending.recordId]?.author;
		const agent = author !== undefined ? tree.agents[author] : undefined;
		if (author === undefined || agent === undefined) {
			this.emit("flag", `${record.id} recorded; the author is gone — no continuation wake`);
			return;
		}
		if (tree.dead || agent.state === "dead") {
			this.emit("flag", `${record.id} recorded; author ${author} is dead — no continuation wake`);
			return;
		}
		if (agent.consecutiveFailures >= this.budgets.maxConsecutiveAgentFailures) {
			this.emit(
				"flag",
				`${record.id} recorded; author ${author} circuit open after ${agent.consecutiveFailures} failures — no continuation wake`,
			);
			return;
		}
		const where = [pending.target ?? "", pending.port !== undefined ? `:${pending.port}` : ""].join("");
		const context = [where !== "" ? where : undefined, pending.service, pending.vuln]
			.filter((part) => part !== undefined)
			.join(" ");
		const note =
			this.orchestrationMode === "solo-hero"
				? `Your flag candidate "${pending.candidateFlag}" was recorded. Continue solving directly for the remaining flags; do not delegate before the HERO handoff.`
				: `Your flag candidate "${pending.candidateFlag}" was recorded for ` +
					`${pending.slot !== undefined ? `slot ${pending.slot}` : "a slot the operator assigns"}` +
					`${context !== "" ? ` (${context})` : ""}. Milestone, not the end — keep going deeper: ` +
					"check for root, escalate if not, hunt root flags, recon laterally (internal hosts / other services " +
					"on this machine), decompose children per new direction, until the attack surface is exhausted.";
		this.schedule(tree.root, author, "wake", note);
		this.emit("flag", `${author} queued to push deeper after the recorded candidate (F14 continuation)`);
	}

	/** §14.7 spawn-time admission: depth / per-tree / total budgets. */
	private admitChild(tree: Tree, parent: TreeAgent, _idea: BlackboardRecord): string | undefined {
		const budgets = this.budgets;
		if (parent.lineage.length + 1 > budgets.maxDepth) return undefined;
		if (Object.keys(tree.agents).length >= budgets.maxNodesPerTree) return undefined;
		let total = 0;
		let maxSeq = 0;
		for (const t of Object.values(this.forest.trees)) {
			total += Object.keys(t.agents).length;
		}
		if (total >= budgets.maxTotalNodes) return undefined;
		for (const id of Object.keys(tree.agents)) {
			maxSeq = Math.max(maxSeq, parseAgentId(id)?.agentSeq ?? 0);
		}
		const treeSeq = parseAgentId(tree.root)?.treeSeq ?? 0;
		return agentId(treeSeq, maxSeq + 1);
	}

	private parentIdeaOf(tree: Tree, ideaID: string): string | undefined {
		const owner = ownerOfIdea(tree, ideaID);
		if (!owner?.parent) return undefined;
		return tree.agents[owner.parent]?.ideaRecord;
	}

	/** Death evidence: the dead child idea records + their exhaustion reports. */
	private deathEvidence(tree: Tree, ideaID: string, extra?: string): string[] {
		const owner = ownerOfIdea(tree, ideaID);
		const evidence: string[] = [];
		for (const childID of owner?.children ?? []) {
			const childIdea = tree.agents[childID]?.ideaRecord;
			if (childIdea) evidence.push(childIdea);
		}
		for (const record of Object.values(tree.records)) {
			if (record.kind === "exhaustion" && owner && owner.children.includes(record.author)) evidence.push(record.id);
		}
		if (extra) evidence.push(extra);
		return evidence;
	}

	/**
	 * The §5 death barrier for one idea, recursing upward: when every child
	 * idea is dead — ask the capped refill question (§5.2 step 1), or flip the
	 * idea (cap reached, §5.2 step 3 / §14.21) and drive the parent. A
	 * zero-evidence subtree skips the model turn and flips deterministically.
	 */
	private async driveDeath(tree: Tree, ideaID: string | undefined): Promise<void> {
		let current = ideaID;
		while (current !== undefined) {
			if (ideaDead(tree, current) || !childrenDead(tree, current)) return;
			const owner = ownerOfIdea(tree, current);
			if (!owner || owner.state === "failed") return; // blocked ideas wait for the main agent (§14.14)
			if (owner.refills < this.budgets.maxRefillsPerIdea && synthesisViable(tree, current)) {
				const refilled: TreeAgent = { ...owner, refills: owner.refills + 1 };
				tree = { ...tree, agents: { ...tree.agents, [owner.id]: refilled } };
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: tree } };
				this.schedule(tree.root, owner.id, "refill");
				this.emit(
					"refill",
					`${owner.id} requested synthesis ${refilled.refills}/${this.budgets.maxRefillsPerIdea} for ${current}`,
				);
				return;
			}
			const evidence = this.deathEvidence(tree, current);
			tree = killIdea(tree, current, {
				reason: synthesisViable(tree, current)
					? `no cited new idea after ${this.budgets.maxRefillsPerIdea} synthesis attempts (§14.21)`
					: "no descendant-chain evidence available for synthesis",
				evidence,
				at: this.now(),
			});
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: tree } };
			await this.persist(tree);
			current = this.parentIdeaOf(tree, current);
		}
	}
}

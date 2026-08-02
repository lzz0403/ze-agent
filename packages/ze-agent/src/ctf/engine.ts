/**
 * engine.ts — the F3 orchestrator: scheduler, percolation driver, seed flow
 * (§5, §7, §9, §13.2, §14.7, §14.13, §14.14).
 *
 * The engine holds the in-memory Forest (authoritative) and mirrors every
 * mutation to disk through the store's merge queue (§14.13). All in-memory
 * mutations are serialized through an internal apply chain so concurrent
 * turn completions never race each other.
 *
 * Scheduler (§7): a priority queue — refill turns first (they are on the
 * death path), then newly spawned agents in FIFO spawn order, then wake
 * turns — drained by a worker pool of `maxConcurrentAgents`, with a
 * per-agent mutex (one turn in flight per agent; the harness `busy`
 * semantics are the backstop, §14.1).
 *
 * Percolation driver (§5): death is an AND over the subtree, evaluated with
 * the tree module's pure functions. `driveDeath` runs when an idea's child
 * set may have become all-dead: ask the capped refill question, or flip the
 * idea and recurse upward. A valid exhaustion report doubles as a "no new
 * idea" answer and flips the reporter's idea immediately (§5.1).
 *
 * The main agent does not exist yet (F4): seeds are hand-written via
 * `plantSeed`, and `runUntilQuiescent` drains the queue — the minimal seed
 * flow of §19.7.
 */

import type { AgentRunner, TurnOutcome } from "./agent-runner.ts";
import type { BlackboardStore } from "./blackboard.ts";
import type { ConfirmedScope } from "./intake.ts";
import { normalizeTurnOutput } from "./output.ts";
import { renderRefillTurn, renderTaskTurn, renderWakeTurn } from "./prompts.ts";
import { childrenDead, ideaDead, killIdea, ownerOfIdea } from "./tree/death.ts";
import { normalizeIdeaKey } from "./tree/fingerprint.ts";
import { verifiedRemoteFlag } from "./tree/flag.ts";
import { agentId, parseAgentId, recordId } from "./tree/ids.ts";
import { mergeRecords } from "./tree/merge.ts";
import { projectionFor } from "./tree/projection.ts";
import type { BlackboardRecord, Budgets, Forest, IdeaPayload, Tree, TreeAgent } from "./tree/types.ts";
import { DEFAULT_PROJECTION_CAPS } from "./tree/types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Seed {
	readonly title: string;
	readonly prompt: string;
}

export type TurnKind = "task" | "refill" | "wake";

interface ScheduledTurn {
	readonly agentID: string;
	readonly tree: string;
	readonly kind: TurnKind;
	readonly priority: number; // 0 refill (death path) > 1 spawn FIFO > 2 wake (§7)
	readonly seq: number;
}

export interface EngineDeps {
	readonly store: BlackboardStore;
	readonly runner: AgentRunner;
	readonly budgets: Budgets;
	readonly scope: ConfirmedScope;
	readonly now?: () => number;
}

export interface EngineResult {
	readonly flag?: string;
	readonly trees: Record<string, { dead: boolean; agents: number; records: number }>;
}

const PRIORITY: Record<TurnKind, number> = { refill: 0, task: 1, wake: 2 };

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
	private applyChain: Promise<unknown> = Promise.resolve();
	private quiescenceWaiters: (() => void)[] = [];
	private readonly now: () => number;
	private readonly deps: EngineDeps;

	private constructor(forest: Forest, deps: EngineDeps) {
		this.forest = forest;
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
	}

	/** Open the engine over an existing run's store. */
	static async open(deps: EngineDeps): Promise<Engine> {
		return new Engine(await deps.store.loadForest(), deps);
	}

	get state(): Forest {
		return this.forest;
	}

	// -- seeds (hand-written until the main agent lands in F4) -----------------

	/**
	 * Plant one seed as a new tree: root agent + seed idea record + blackboard,
	 * then schedule the root's first turn. Returns the root agent ID, or
	 * undefined when maxTrees is already reached (§9: plantings count too).
	 */
	async plantSeed(seed: Seed): Promise<string | undefined> {
		return this.apply(async () => {
			const budgets = this.deps.budgets;
			if (Object.keys(this.forest.trees).length >= budgets.maxTrees) return undefined;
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
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [root]: tree } };
			// blackboard + manifest entry in one queue slot (crash recovery can
			// never see a tree on disk that the manifest does not list, §14.10)
			await this.deps.store.addTree(tree);
			this.schedule(root, root, "task");
			return root;
		});
	}

	// -- scheduling (§7) --------------------------------------------------------

	private schedule(tree: string, agentID: string, kind: TurnKind): void {
		if (this.halted) return;
		if (this.queuedAgents.has(agentID)) return; // one queued turn per agent
		// A turn for a RUNNING agent may still be queued (e.g. the refill
		// re-evaluation in applyOutcome): pump holds it until the agent's
		// in-flight turn settles (per-agent mutex, §14.1).
		this.queuedAgents.add(agentID);
		this.queue.push({ agentID, tree, kind, priority: PRIORITY[kind], seq: this.seq++ });
		this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
		this.pump();
	}

	private pump(): void {
		while (!this.halted && this.running.size < this.deps.budgets.maxConcurrentAgents) {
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
		await this.deps.runner.shutdownAll();
		this.checkQuiescence();
	}

	// -- turn execution ---------------------------------------------------------

	private async executeTurn(turn: ScheduledTurn): Promise<void> {
		const tree = this.forest.trees[turn.tree];
		const agent = tree?.agents[turn.agentID];
		if (!tree || !agent || tree.dead || agent.state === "dead" || agent.state === "failed") return;

		const step = ideaOf(tree.records[agent.ideaRecord]);
		const projection = projectionFor(tree, agent.id, DEFAULT_PROJECTION_CAPS);
		const ctx = {
			agent,
			stepTitle: step?.title ?? agent.ideaRecord,
			stepPrompt: step?.prompt ?? "",
			projection,
			depthLeft: this.deps.budgets.maxDepth - agent.lineage.length,
			ideasPerTurn: this.deps.budgets.maxIdeasPerTurn,
		};
		const promptText =
			turn.kind === "refill"
				? renderRefillTurn(ctx, this.deps.budgets.maxRefillsPerIdea - agent.refills)
				: turn.kind === "wake"
					? renderWakeTurn(ctx, "Your chain stalled — no new records within the patrol window.")
					: renderTaskTurn(ctx);

		await this.apply(async () => {
			await this.updateAgent(turn.tree, turn.agentID, { state: "active", lastTurnAt: this.now() });
		});
		const { outcome, respawns } = await this.deps.runner.runAgentTurn(agent, promptText);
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

		if (outcome.type !== "records") {
			// §14.14 final state: the idea stays alive but blocked; the agent is
			// marked failed and surfaces in the patrol digest (F4). Failure is
			// not exhaustion (§5.5) — no status flip.
			await this.updateAgent(turn.tree, agentID, {
				state: "failed",
				respawns: agent.respawns + respawns,
				lastTurnAt: this.now(),
			});
			return;
		}

		const normalized = normalizeTurnOutput(outcome.details, {
			tree,
			author: agentID,
			lineage: agent.lineage,
			now: this.now(),
		});
		if (!normalized.ok) {
			await this.updateAgent(turn.tree, agentID, {
				state: "failed",
				respawns: agent.respawns + respawns,
				lastTurnAt: this.now(),
			});
			return;
		}

		let next = tree;
		if (normalized.action === "exhausted") {
			// §5.1: a valid exhaustion report doubles as a "no new idea" answer —
			// flip the reporter's idea FIRST (childrenDead is the guard), so the
			// upward report then merges legally (§5.3).
			const ownIdea = agent.ideaRecord;
			const exhaustion = normalized.records.find((record) => record.kind === "exhaustion");
			if (!ideaDead(next, ownIdea) && childrenDead(next, ownIdea) && exhaustion) {
				const evidence = this.deathEvidence(next, ownIdea, exhaustion.id);
				next = killIdea(next, ownIdea, { reason: "agent exhausted: no new idea", evidence, at: this.now() });
			}
		}

		const before = next;
		next = mergeRecords(next, normalized.records);

		// spawn children for accepted new ideas (§14.7 admission control)
		const spawned: string[] = [];
		const acceptedIdeas = Object.values(next.records).filter(
			(record) =>
				record.kind === "idea" &&
				record.author === agentID &&
				before.records[record.id] === undefined &&
				ideaOf(record)?.status === "alive",
		);
		for (const idea of acceptedIdeas.slice(0, this.deps.budgets.maxIdeasPerTurn)) {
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

		// §6: first verified flag wins; the forest halts (§14.9).
		if (!this.forest.flag) {
			for (const record of Object.values(next.records)) {
				if (record.kind !== "flag" || before.records[record.id] !== undefined) continue;
				const observation = next.records[record.refs[0] ?? ""];
				if (verifiedRemoteFlag(record.payload, observation)) {
					const flag = String((record.payload as { candidateFlag?: unknown }).candidateFlag);
					this.forest = { ...this.forest, flag };
					this.halted = true;
					this.queue.length = 0;
					void this.deps.runner.shutdownAll();
					break;
				}
			}
		}

		next = {
			...next,
			agents: {
				...next.agents,
				[agentID]: {
					...next.agents[agentID],
					state: ideaDead(next, agent.ideaRecord) ? "dead" : "waiting",
					respawns: agent.respawns + respawns,
					lastTurnAt: this.now(),
				},
			},
		};
		this.forest = { ...this.forest, trees: { ...this.forest.trees, [next.root]: next } };
		await this.persist(next);

		// schedule spawns only now: the child agents must be visible in
		// this.forest before their turns execute (schedule → pump runs eagerly)
		for (const childID of spawned) {
			this.schedule(next.root, childID, "task");
		}

		// percolation driver (§5)
		if (ideaDead(next, agent.ideaRecord)) {
			await this.driveDeath(next, this.parentIdeaOf(next, agent.ideaRecord));
		} else if (turn.kind === "refill") {
			// a refill turn that produced neither a new child nor a valid
			// exhaustion consumed one refill — re-evaluate the barrier (§5.2)
			await this.driveDeath(next, agent.ideaRecord);
		}
	}

	/** §14.7 spawn-time admission: depth / per-tree / total budgets. */
	private admitChild(tree: Tree, parent: TreeAgent, _idea: BlackboardRecord): string | undefined {
		const budgets = this.deps.budgets;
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
	 * idea (cap reached, §5.2 step 3 / §14.21) and drive the parent.
	 */
	private async driveDeath(tree: Tree, ideaID: string | undefined): Promise<void> {
		let current = ideaID;
		while (current !== undefined) {
			if (ideaDead(tree, current) || !childrenDead(tree, current)) return;
			const owner = ownerOfIdea(tree, current);
			if (!owner || owner.state === "failed") return; // blocked ideas wait for the main agent (§14.14)
			if (owner.refills < this.deps.budgets.maxRefillsPerIdea) {
				const refilled: TreeAgent = { ...owner, refills: owner.refills + 1 };
				tree = { ...tree, agents: { ...tree.agents, [owner.id]: refilled } };
				this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: tree } };
				this.schedule(tree.root, owner.id, "refill");
				return;
			}
			const evidence = this.deathEvidence(tree, current);
			tree = killIdea(tree, current, {
				reason: `no new idea after ${this.deps.budgets.maxRefillsPerIdea} refill questions (§14.21)`,
				evidence,
				at: this.now(),
			});
			this.forest = { ...this.forest, trees: { ...this.forest.trees, [tree.root]: tree } };
			await this.persist(tree);
			current = this.parentIdeaOf(tree, current);
		}
	}
}

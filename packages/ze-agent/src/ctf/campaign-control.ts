import type { PatrolDecision, PlantRequest } from "./main-agent.ts";
import { ideaPayloadOf } from "./tree/merge.ts";
import { stalledTrees, wakeTarget } from "./tree/projection.ts";
import type { Budgets, Forest, Tree, TreeAgent } from "./tree/types.ts";

export interface CampaignRuntime {
	readonly queuedAgentIDs: ReadonlySet<string>;
	readonly runningAgentIDs: ReadonlySet<string>;
}

export interface CampaignControlResult {
	readonly decision: PatrolDecision;
	readonly notes: readonly string[];
}

const EMPTY_DECISION: PatrolDecision = { wakes: [], plants: [], finish: false };

/** F26: agent-level stall wake cap per tree per patrol tick. */
const AGENT_STALL_WAKE_CAP = 2;

/**
 * F26: an agent is stall-wakeable when it waits on nothing — idea alive, no
 * live descendants (those drive the §5 death barrier upward themselves), idle
 * longer than the patrol window, AND its tree holds records NEWER than its
 * last turn. The last condition is the anti-churn gate: with nothing new to
 * read, a wake would re-feed an unchanged projection forever (the tree-level
 * stalled-chain detector still covers fully quiet trees).
 */
function stallWakeable(
	tree: Tree,
	agent: TreeAgent,
	cutoff: number,
	maxFailures: number,
	newestRecordTs: number,
): boolean {
	if (agent.state !== "waiting") return false;
	if (agent.lastTurnAt >= cutoff) return false;
	if (agent.lastTurnAt >= newestRecordTs) return false; // nothing new to read
	if (agent.consecutiveFailures >= maxFailures) return false;
	if (ideaPayloadOf(tree.records[agent.ideaRecord])?.status !== "alive") return false;
	return !agent.children.some((childID) => {
		const child = tree.agents[childID];
		if (child === undefined || child.state === "dead") return false;
		return ideaPayloadOf(tree.records[child.ideaRecord])?.status === "alive";
	});
}

export function controlCampaign(
	forest: Forest,
	proposed: PatrolDecision | undefined,
	budgets: Budgets,
	now: number,
	runtime: CampaignRuntime,
): CampaignControlResult {
	const advisory = proposed ?? EMPTY_DECISION;
	const notes: string[] = [];
	const wakes: string[] = [];
	const seenWakes = new Set<string>();
	const addWake = (agentID: string) => {
		if (seenWakes.has(agentID) || runtime.queuedAgentIDs.has(agentID) || runtime.runningAgentIDs.has(agentID)) return;
		seenWakes.add(agentID);
		wakes.push(agentID);
	};

	for (const root of stalledTrees(forest, now, budgets.patrolIntervalSec)) {
		const target = wakeTarget(forest.trees[root], budgets.maxConsecutiveAgentFailures);
		if (target !== undefined) addWake(target);
	}
	// F26 agent-level stall detection: wake idle waiting agents even while
	// their tree looks busy — "finished one turn then parked" agents otherwise
	// only ever move when the whole tree stalls (any active sibling hides them).
	const cutoff = now - budgets.patrolIntervalSec * 1000;
	let agentStallWakes = 0;
	for (const tree of Object.values(forest.trees)) {
		if (tree.dead) continue;
		const newestRecordTs = Object.values(tree.records).reduce((max, record) => Math.max(max, record.ts), 0);
		let perTree = 0;
		const candidates = Object.values(tree.agents)
			.filter((agent) => stallWakeable(tree, agent, cutoff, budgets.maxConsecutiveAgentFailures, newestRecordTs))
			.sort((a, b) => a.lastTurnAt - b.lastTurnAt); // longest-idle first, deterministic
		for (const agent of candidates) {
			if (perTree >= AGENT_STALL_WAKE_CAP) break;
			const before = wakes.length;
			addWake(agent.id);
			if (wakes.length > before) perTree++;
		}
		agentStallWakes += perTree;
	}
	if (agentStallWakes > 0) notes.push(`deterministic controller woke ${agentStallWakes} idle waiting agent(s)`);
	for (const agentID of advisory.wakes) addWake(agentID);
	if (wakes.length > advisory.wakes.length) notes.push("deterministic controller added stalled-chain wakes");

	const liveTrees = Object.values(forest.trees).filter((tree) => !tree.dead).length;
	const quiet = runtime.queuedAgentIDs.size === 0 && runtime.runningAgentIDs.size === 0;
	const pendingOperatorDecision = (forest.pendingFlags ?? []).length > 0;
	const plants: PlantRequest[] = [];
	let remainingSlots = Math.max(0, budgets.maxTrees - liveTrees);
	const allTreesDead =
		Object.values(forest.trees).length > 0 && Object.values(forest.trees).every((tree) => tree.dead);
	if (
		allTreesDead &&
		quiet &&
		!pendingOperatorDecision &&
		remainingSlots > 0 &&
		(forest.leftoverSeeds?.length ?? 0) > 0
	) {
		plants.push({ kind: "leftover", index: 0 });
		remainingSlots--;
		notes.push("deterministic controller selected the next leftover seed");
	}
	for (const plant of advisory.plants) {
		if (remainingSlots <= 0) break;
		if (
			plant.kind === "leftover" &&
			plants.some((entry) => entry.kind === "leftover" && entry.index === plant.index)
		) {
			continue;
		}
		plants.push(plant);
		remainingSlots--;
	}

	const backlogEmpty = (forest.leftoverSeeds?.length ?? 0) === 0;
	const deterministicFinish = allTreesDead && quiet && !pendingOperatorDecision && plants.length === 0 && backlogEmpty;
	const finish = deterministicFinish || (advisory.finish && plants.length === 0);
	if (advisory.finish && !deterministicFinish)
		notes.push("model finish request forwarded to the deterministic end barrier");
	if (!advisory.finish && deterministicFinish) notes.push("deterministic controller closed the exhausted campaign");

	return {
		decision: {
			wakes,
			plants,
			finish,
			...(advisory.note !== undefined ? { note: advisory.note } : {}),
		},
		notes,
	};
}

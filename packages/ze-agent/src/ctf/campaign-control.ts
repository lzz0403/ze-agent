import type { PatrolDecision, PlantRequest } from "./main-agent.ts";
import { stalledTrees, wakeTarget } from "./tree/projection.ts";
import type { Budgets, Forest } from "./tree/types.ts";

export interface CampaignRuntime {
	readonly queuedAgentIDs: ReadonlySet<string>;
	readonly runningAgentIDs: ReadonlySet<string>;
}

export interface CampaignControlResult {
	readonly decision: PatrolDecision;
	readonly notes: readonly string[];
}

const EMPTY_DECISION: PatrolDecision = { wakes: [], plants: [], finish: false };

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

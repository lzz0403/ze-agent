import type { EngineEvent } from "./engine.ts";
import type { Budgets, Forest, IdeaPayload } from "./tree/types.ts";

export interface ProgressSnapshot {
	readonly liveTrees: number;
	readonly deadTrees: number;
	readonly runningAgents: number;
	readonly totalAgents: number;
	readonly totalRecords: number;
	readonly usedRefills: number;
	readonly blockedAgents: number;
	readonly latestHighlight?: string;
}

export function progressSnapshot(forest: Forest): ProgressSnapshot {
	let liveTrees = 0;
	let deadTrees = 0;
	let runningAgents = 0;
	let totalAgents = 0;
	let totalRecords = 0;
	let usedRefills = 0;
	let blockedAgents = 0;
	let latest: { ts: number; text: string } | undefined;

	for (const tree of Object.values(forest.trees)) {
		if (tree.dead) deadTrees++;
		else liveTrees++;
		const agents = Object.values(tree.agents);
		totalAgents += agents.length;
		runningAgents += agents.filter((agent) => agent.state === "active").length;
		blockedAgents += agents.filter((agent) => agent.state === "failed").length;
		for (const agent of agents) {
			if (agent.state !== "failed") continue;
			const text = `blocked ${agent.id} on ${agent.ideaRecord}`;
			if (latest === undefined || agent.lastTurnAt > latest.ts) latest = { ts: agent.lastTurnAt, text };
		}
		usedRefills += agents.reduce((sum, agent) => sum + agent.refills, 0);
		totalRecords += Object.keys(tree.records).length;
		for (const record of Object.values(tree.records)) {
			let text: string | undefined;
			if (record.kind === "flag") {
				text = `flag candidate ${String(record.payload.candidateFlag ?? record.id)}`;
			} else if (record.kind === "claim" && record.payload.status === "verified") {
				text = `verified claim ${record.id}: ${String(record.payload.statement ?? "")}`;
			} else if (record.kind === "idea") {
				const idea = record.payload as unknown as IdeaPayload;
				if (idea.status === "dead") text = `dead ${record.id}: ${idea.death?.reason ?? "no reason recorded"}`;
			}
			if (text !== undefined && (latest === undefined || record.ts > latest.ts)) latest = { ts: record.ts, text };
		}
	}

	return {
		liveTrees,
		deadTrees,
		runningAgents,
		totalAgents,
		totalRecords,
		usedRefills,
		blockedAgents,
		...(latest !== undefined ? { latestHighlight: latest.text } : {}),
	};
}

export function renderProgress(event: EngineEvent, forest: Forest, budgets: Budgets): string {
	const snapshot = progressSnapshot(forest);
	const trees = `${snapshot.liveTrees} live/${snapshot.deadTrees} dead`;
	const agents = `${snapshot.runningAgents} running/${snapshot.totalAgents} total`;
	const budget = `${snapshot.totalAgents}/${budgets.maxTotalNodes} nodes`;
	const details = [
		`${snapshot.totalRecords} records`,
		`${snapshot.usedRefills} refills`,
		`${snapshot.blockedAgents} blocked`,
		budget,
	].join(" · ");
	const highlight = snapshot.latestHighlight === undefined ? "" : ` · latest: ${snapshot.latestHighlight}`;
	return `[${event.type}] ${event.message}\n  trees ${trees} · agents ${agents} · ${details}${highlight}`;
}

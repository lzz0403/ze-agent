import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AgentRunner } from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { forestDigest, type MainAgent } from "../../src/ctf/main-agent.ts";
import { renderProjection, renderSeedScoutTurn } from "../../src/ctf/prompts.ts";
import { assessHeroHypothesis } from "../../src/ctf/tree/hero.ts";
import { projectionFor } from "../../src/ctf/tree/projection.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import { createScriptedModels, submit } from "./fakes.ts";

const scope: ConfirmedScope = {
	category: "web",
	description: "Investigate one login service",
	target: "https://target.htb",
	allowed: [],
	constraints: [],
};
const budgets = { ...DEFAULT_BUDGETS, maxConcurrentAgents: 1 };
let worktree: string | undefined;

afterEach(async () => {
	if (worktree !== undefined) await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	worktree = undefined;
});

it("tracks competing predictions, evidence-linked refutation, and cross-tree failed attempts", async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-hero-"));
	const store = await BlackboardStore.createRun(worktree, "run-hero-test", budgets);
	const { models, model } = createScriptedModels({
		"t1/a0": [
			submit({
				action: "exhausted",
				observations: [{ summary: "HTTP 401 after auth bypass probe", source: "remote" }],
				hypothesisCheck: { status: "refuted", actualObservation: "HTTP 401", evidenceRefs: ["t1/r2"] },
				exhaustion: {
					blockedAt: "login bypass",
					progress: "sent the candidate request",
					missing: "a different route",
					tried: [{ idea: "auth bypass", result: "HTTP 401" }],
				},
			}),
		],
		"t2/a0": [submit({ action: "executed" })],
	});
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope,
		skills: [],
		models,
		model,
		budgets,
		systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
	});
	const engine = await Engine.open({ store, runner, budgets, scope, orchestrationMode: "hero", now: () => 5000 });
	await engine.plantSeed({
		title: "Auth bypass",
		prompt: "probe login bypass",
		rationale: "odd redirect",
		expectedObservation: "HTTP 200",
		priority: 9,
	});
	await engine.plantSeed({
		title: "Template injection",
		prompt: "probe template handling",
		rationale: "reflected field",
		expectedObservation: "expression output",
		priority: 7,
	});
	await engine.runUntilQuiescent();

	const hero = engine.state.hero;
	expect(hero?.hypotheses).toHaveLength(2);
	expect(hero?.hypotheses[0]).toMatchObject({
		tree: "t1/a0",
		status: "refuted",
		actualObservation: "HTTP 401",
		evidenceRefs: ["t1/r2"],
	});
	expect(hero?.hypotheses[1]).toMatchObject({ tree: "t2/a0", status: "untested" });
	expect(hero?.revision).toBeGreaterThanOrEqual(2);
	expect((await store.loadForest()).hero).toEqual(hero);
	const projection = projectionFor(engine.state.trees["t2/a0"], "t2/a0", undefined, engine.state);
	expect(projection.globalFailures?.map((record) => record.id)).toContain("t1/r3");
	expect(renderProjection(projection)).toContain("auth bypass");
	expect(forestDigest(engine.state, 5000, 120)).toContain("HERO-GoT evidence revision");
	await runner.shutdownAll();
});

it("rejects invented citations without changing the hypothesis state", () => {
	const tree = {
		root: "t1/a0",
		seedIdea: "t1/r1",
		agents: {},
		records: {},
		dead: false,
	};
	const state = {
		hypotheses: [
			{
				id: "t1/a0",
				title: "probe",
				rationale: "",
				expectedObservation: "200",
				priority: 1,
				tree: "t1/a0",
				status: "untested" as const,
				updatedAt: 1,
			},
		],
		revision: 0,
	};
	const result = assessHeroHypothesis(
		state,
		tree,
		"t1/a0",
		{ status: "supported", actualObservation: "200", evidenceRefs: ["t1/r999"] },
		2,
	);
	expect(result.changed).toBe(false);
	expect(result.problem).toContain("missing or ineligible evidence");
	expect(result.state).toBe(state);
});

it("starts with two competing roots and keeps later hypotheses in the backlog", async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-hero-seeds-"));
	const localBudgets = { ...budgets, maxTrees: 4 };
	const store = await BlackboardStore.createRun(worktree, "run-hero-seeds", localBudgets);
	const { models, model } = createScriptedModels({});
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope,
		skills: [],
		models,
		model,
		budgets: localBudgets,
		systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
	});
	const engine = await Engine.open({ store, runner, budgets: localBudgets, scope, orchestrationMode: "hero" });
	const controller = new AbortController();
	const seeds = ["A", "B", "C"].map((title, index) => ({
		title,
		prompt: `probe ${title}`,
		rationale: `signal ${title}`,
		expectedObservation: `result ${title}`,
		priority: 3 - index,
	}));
	const mainAgent = {
		generateSeeds: async () => ({ seeds, rejected: [] }),
		patrolDecision: async () => {
			controller.abort();
			return { decision: { wakes: [], plants: [], finish: false }, rejected: [] };
		},
		shutdown: async () => {},
	} as unknown as MainAgent;
	await engine.runForest({ mainAgent, signal: controller.signal, tickDelayMs: 1 });
	expect(Object.keys(engine.state.trees)).toEqual(["t1/a0", "t2/a0"]);
	expect(engine.state.hero?.hypotheses.map((item) => item.title)).toEqual(["A", "B"]);
	expect(engine.state.leftoverSeeds?.map((item) => item.title)).toEqual(["C"]);
});

it("asks for distinct falsifiable single-service hypotheses in HERO mode", () => {
	const text = renderSeedScoutTurn(scope, budgets, { heroMode: true });
	expect(text).toContain("separate falsifiable hypotheses");
	expect(text).not.toContain("propose ONE seed");
});

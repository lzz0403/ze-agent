/**
 * engine.test.ts — the §18 engine matrix: decomposition, death percolation,
 * refill caps, forward-only, budget admission, respawn, flag race, quiescence.
 */

import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner } from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine, type EngineEvent } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { ExecutionError } from "../../src/ctf/pi.ts";
import { ideaPayloadOf } from "../../src/ctf/tree/merge.ts";
import { findTarget } from "../../src/ctf/tree/targets.ts";
import { type Budgets, DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import {
	createScriptedModels,
	fauxAssistantMessage,
	fauxToolCall,
	lastPromptText,
	prose,
	providerError,
	type ScriptStep,
	submit,
} from "./fakes.ts";

const SCOPE: ConfirmedScope = {
	category: "web",
	description: "Probe the login parameter surface",
	target: "https://target.htb",
	allowed: [],
	constraints: [],
};
const SEED = { title: "Probe the login parameter surface", prompt: "enumerate the login endpoint" };

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f3-engine-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function makeEngine(
	scripts: Record<string, ScriptStep[]>,
	budgetOverrides: Partial<Budgets> = {},
	scopeOverrides: Partial<ConfirmedScope> = {},
	workers?: import("../../src/ctf/tool-worker/manager.ts").ToolWorkerManager,
) {
	const scope: ConfirmedScope = { ...SCOPE, ...scopeOverrides };
	const budgets: Budgets = { ...DEFAULT_BUDGETS, ...budgetOverrides };
	const store = await BlackboardStore.createRun(worktree, `run-${Math.random().toString(36).slice(2, 8)}`, budgets);
	const { models, model, calls, leftovers } = createScriptedModels(scripts);
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope,
		skills: [],
		models,
		model,
		budgets,
		...(workers !== undefined ? { workers } : {}),
		systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
	});
	const events: EngineEvent[] = [];
	const engine = await Engine.open({ store, runner, budgets, scope, now: () => 5000, onEvent: (e) => events.push(e) });
	return { engine, store, runner, calls, leftovers, events };
}

const decompose = (...titles: string[]): ScriptStep =>
	submit({
		action: "decomposed",
		ideas: titles.map((title) => ({ title, prompt: `execute: ${title}`, parentStep: SEED.title })),
	});

const exhausted = (missing = "nothing left to try"): ScriptStep =>
	submit({
		action: "exhausted",
		exhaustion: {
			blockedAt: "dead end",
			progress: "mapped the surface",
			missing,
			tried: [{ idea: "x", result: "no" }],
		},
	});

describe("decomposition (§2.4, §18)", () => {
	it("pauses scheduling and resumes the same queued run", async () => {
		const { engine, calls } = await makeEngine({
			"t1/a0": [submit({ action: "executed", observations: [{ summary: "resumed", source: "remote" }] })],
		});
		await expect(engine.pause()).resolves.toEqual({ ok: true });
		await engine.plantSeed(SEED);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls).toHaveLength(0);
		expect(engine.state.campaign?.phase).toBe("paused-operator");
		await expect(engine.resume()).resolves.toEqual({ ok: true });
		await engine.runUntilQuiescent();
		expect(calls).toHaveLength(1);
		expect(engine.state.campaign?.phase).toBe("running");
	});

	it("decomposition spawns child agents and merges their ideas", async () => {
		const { engine } = await makeEngine({
			"t1/a0": [decompose("error-based injection", "time-based blind injection")],
			"t1/a1": [submit({ action: "executed", observations: [{ summary: "500 on quote", source: "remote" }] })],
			"t1/a2": [submit({ action: "executed", observations: [{ summary: "timing delta", source: "remote" }] })],
		});
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		expect(Object.keys(tree.agents).sort()).toEqual(["t1/a0", "t1/a1", "t1/a2"]);
		expect(tree.agents["t1/a0"].children).toEqual(["t1/a1", "t1/a2"]);
		expect(tree.agents["t1/a1"].lineage).toEqual(["t1/a0", "t1/a1"]);
		expect(Object.keys(tree.records)).toHaveLength(5); // seed + 2 ideas + 2 observations
		expect(result.trees["t1/a0"].dead).toBe(false);
		// children executed with zero children: alive, waiting — no death (§5.1)
		expect(tree.agents["t1/a1"].state).toBe("waiting");
	});

	it("rejects forward-only violations: sideways ideas never spawn (§2.3)", async () => {
		const { engine } = await makeEngine({
			"t1/a0": [
				submit({ action: "decomposed", ideas: [{ title: "sideways", prompt: "p", parentStep: "not my step" }] }),
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(Object.keys(tree.agents)).toEqual(["t1/a0"]);
		expect(Object.keys(tree.records)).toEqual(["t1/r1"]); // the idea was rejected at the gate
	});

	it("merges valid partial records from the third rejected submit (F10)", async () => {
		const invalidDecomposition = submit({
			action: "decomposed",
			observations: [{ summary: "useful partial evidence", source: "tool" }],
		});
		const { engine } = await makeEngine({
			"t1/a0": [invalidDecomposition, invalidDecomposition, invalidDecomposition],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(Object.values(tree.records).some((record) => record.payload.summary === "useful partial evidence")).toBe(
			true,
		);
		expect(tree.agents["t1/a0"].state).toBe("waiting");
		expect(tree.agents["t1/a0"].consecutiveFailures).toBe(0);
	});
});

describe("death percolation (§5, §18)", () => {
	it("exhaustion flips after a 'none' refill answer; the seed's death kills the tree", async () => {
		const { engine } = await makeEngine({
			"t1/a0": [decompose("error-based injection"), exhausted("no transport evasion exists")],
			"t1/a1": [exhausted()],
		});
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		expect(result.trees["t1/a0"].dead).toBe(true);
		expect(tree.dead).toBe(true);
		expect(ideaPayloadOf(tree.records["t1/r1"])?.status).toBe("dead");
		expect(ideaPayloadOf(tree.records["t1/r2"])?.status).toBe("dead");
		// one refill question was asked (the child's death), answered with "none"
		expect(tree.agents["t1/a0"].refills).toBe(1);
		// the death record carries evidence (§2.5)
		expect(ideaPayloadOf(tree.records["t1/r1"])?.death?.evidence.length).toBeGreaterThan(0);
	});

	it("a same-turn 'exhausted + new idea' payload does not flip the parent (§5.1 regression)", async () => {
		// Live-run t7 autopsy: the agent proposed a child idea AND filed
		// exhaustion in one payload; the flip ran against the pre-merge tree,
		// killed the seed, and stranded the spawned child forever.
		const { engine } = await makeEngine({
			"t1/a0": [
				submit({
					action: "exhausted",
					ideas: [{ title: "Find the flag file location", prompt: "probe /flag aliases", parentStep: SEED.title }],
					exhaustion: {
						blockedAt: "regex filter",
						progress: "mapped methods",
						missing: "a filter bypass",
						tried: [{ idea: "x", result: "no" }],
					},
				}),
			],
			"t1/a1": [submit({ action: "executed", observations: [{ summary: "found an alias", source: "remote" }] })],
		});
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		// the parent stays alive — the new idea is a live child (§5.1)
		expect(result.trees["t1/a0"].dead).toBe(false);
		expect(ideaPayloadOf(tree.records["t1/r1"])?.status).toBe("alive");
		// the child idea merged, its agent spawned and ran its turn
		expect(Object.keys(tree.agents).sort()).toEqual(["t1/a0", "t1/a1"]);
		expect(tree.agents["t1/a0"].children).toEqual(["t1/a1"]);
		// the exhaustion report is skipped by the §5.3 upward rule
		expect(Object.values(tree.records).some((record) => record.kind === "exhaustion")).toBe(false);
	});

	it("the refill cap forces the flip without another question (§14.21)", async () => {
		const { engine } = await makeEngine(
			{
				// synthesis 1 and 2 each cite dead-child evidence and produce one child
				"t1/a0": [
					decompose("idea one"),
					submit({
						action: "decomposed",
						ideas: [
							{
								title: "idea two",
								prompt: "execute: idea two",
								parentStep: SEED.title,
								evidence: ["t1/r3"],
							},
						],
					}),
					submit({
						action: "decomposed",
						ideas: [
							{
								title: "idea three",
								prompt: "execute: idea three",
								parentStep: SEED.title,
								evidence: ["t1/r3", "t1/r5"],
							},
						],
					}),
				],
				"t1/a1": [exhausted()],
				"t1/a2": [exhausted()],
				"t1/a3": [exhausted()],
			},
			{ maxRefillsPerIdea: 2 },
		);
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		expect(tree.agents["t1/a0"].refills).toBe(2); // capped — no third question
		expect(tree.dead).toBe(true);
		expect(result.trees["t1/a0"].dead).toBe(true);
		expect(ideaPayloadOf(tree.records["t1/r1"])?.death?.reason).toContain("synthesis");
	});

	it("rejects synthesis ideas without descendant evidence", async () => {
		const uncited = submit({
			action: "decomposed",
			ideas: [{ title: "uncited pivot", prompt: "execute: uncited pivot", parentStep: SEED.title }],
		});
		const { engine, events } = await makeEngine({
			"t1/a0": [decompose("child"), uncited, uncited, uncited],
			"t1/a1": [exhausted()],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		expect(Object.values(tree.records).some((record) => record.payload.title === "uncited pivot")).toBe(false);
		expect(events.some((event) => event.type === "rejection" && event.message.includes("must cite"))).toBe(true);
	});
});

describe("live operator steering", () => {
	it("persists a direction and immediately wakes the selected tree", async () => {
		const { engine, calls } = await makeEngine({
			"t1/a0": [
				submit({ action: "executed", observations: [{ summary: "initial probe", source: "remote" }] }),
				submit({ action: "executed", observations: [{ summary: "steered probe", source: "remote" }] }),
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const result = await engine.steer("focus on the alternate virtual host", "t1/a0");
		expect(result).toMatchObject({ ok: true, directionId: "direction-1" });
		await engine.runUntilQuiescent();

		expect(engine.state.directions).toEqual([
			{ id: "direction-1", text: "focus on the alternate virtual host", tree: "t1/a0", at: 5000 },
		]);
		expect(calls.get("t1/a0")).toHaveLength(2);
		expect(lastPromptText(calls.get("t1/a0")![1])).toContain("focus on the alternate virtual host");
	});

	it("rejects empty directions and unknown trees", async () => {
		const { engine } = await makeEngine({});
		await engine.plantSeed(SEED);
		expect(await engine.steer("   ")).toMatchObject({ ok: false });
		expect(await engine.steer("pivot", "t9/a0")).toMatchObject({ ok: false });
	});

	it("allocates unique direction IDs under concurrent steering", async () => {
		const { engine } = await makeEngine({
			"t1/a0": [
				submit({ action: "executed", observations: [{ summary: "initial", source: "remote" }] }),
				submit({ action: "executed", observations: [{ summary: "first steer", source: "remote" }] }),
				submit({ action: "executed", observations: [{ summary: "second steer", source: "remote" }] }),
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const results = await Promise.all([engine.steer("first direction"), engine.steer("second direction")]);
		expect(results.map((result) => result.directionId).sort()).toEqual(["direction-1", "direction-2"]);
		expect(engine.state.directions?.map((direction) => direction.id)).toEqual(["direction-1", "direction-2"]);
		await engine.runUntilQuiescent();
	});
});

describe("operator shutdown (F15)", () => {
	const threeGenerationScripts = (): Record<string, ScriptStep[]> => ({
		"t1/a0": [decompose("branch A", "branch B")],
		"t1/a1": [
			submit({
				action: "decomposed",
				ideas: [{ title: "grandchild", prompt: "execute: grandchild", parentStep: "branch A" }],
			}),
		],
		"t1/a2": [submit({ action: "executed", observations: [{ summary: "ok", source: "remote" }] })],
		"t1/a3": [submit({ action: "executed", observations: [{ summary: "ok", source: "remote" }] })],
	});

	it("killing an agent cascades leaf-first through its whole subtree", async () => {
		const { engine, events } = await makeEngine(threeGenerationScripts());
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect(Object.keys(engine.state.trees["t1/a0"].agents).sort()).toEqual(["t1/a0", "t1/a1", "t1/a2", "t1/a3"]);

		const result = await engine.killAgent("t1/a1");
		expect(result).toMatchObject({ ok: true, killed: ["t1/a1", "t1/a3"] });

		const tree = engine.state.trees["t1/a0"];
		expect(tree.dead).toBe(false);
		for (const id of ["t1/a1", "t1/a3"]) {
			expect(tree.agents[id].state).toBe("dead");
			const idea = ideaPayloadOf(tree.records[tree.agents[id].ideaRecord]);
			expect(idea?.status).toBe("dead");
			expect(idea?.death?.reason).toBe("operator shutdown");
		}
		// the sibling branch and the root are untouched
		expect(tree.agents["t1/a0"].state).toBe("waiting");
		expect(tree.agents["t1/a2"].state).toBe("waiting");
		expect(ideaPayloadOf(tree.records["t1/r1"])?.status).toBe("alive");
		expect(events.some((e) => e.type === "kill" && e.message.includes("t1/a1") && e.message.includes("(+1"))).toBe(
			true,
		);
	});

	it("killing the root kills the seed idea and the tree with it (§5.4)", async () => {
		const { engine } = await makeEngine(threeGenerationScripts());
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		const result = await engine.killAgent("t1/a0");
		expect(result).toMatchObject({ ok: true, killed: ["t1/a0", "t1/a1", "t1/a3", "t1/a2"] });
		const tree = engine.state.trees["t1/a0"];
		expect(tree.dead).toBe(true);
		expect(ideaPayloadOf(tree.records["t1/r1"])?.status).toBe("dead");
		expect(Object.values(tree.agents).every((agent) => agent.state === "dead")).toBe(true);
	});

	it("a queued turn of a killed agent is dropped and never executes", async () => {
		const { engine, calls } = await makeEngine(
			{
				// t1 holds the single concurrency slot through its long respawn
				// loop (§14.14), so t2/a0's first turn is still queued at kill time.
				"t1/a0": Array.from({ length: 25 }, () => prose()),
				"t2/a0": [submit({ action: "executed" })],
			},
			{ maxConcurrentAgents: 1, maxAgentRespawns: 10 },
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "Probe the API surface", prompt: "enumerate the api" });

		const result = await engine.killAgent("t2/a0");
		expect(result).toMatchObject({ ok: true, killed: ["t2/a0"] });
		// killing it again is an explicit error, not a silent no-op
		expect(await engine.killAgent("t2/a0")).toMatchObject({ ok: false, error: "t2/a0 is already dead" });

		await engine.runUntilQuiescent();
		expect(calls.has("t2/a0")).toBe(false);
		expect(engine.state.trees["t2/a0"].dead).toBe(true);
		expect(engine.state.trees["t2/a0"].agents["t2/a0"].state).toBe("dead");
	});

	it("killing a running agent aborts its turn; the failure landing never flips it back to failed", async () => {
		const { engine } = await makeEngine(
			{ "t1/a0": Array.from({ length: 25 }, () => prose()) },
			{ maxAgentRespawns: 10 },
		);
		await engine.plantSeed(SEED);
		// the first turn is in flight (respawn loop); kill mid-turn
		const result = await engine.killAgent("t1/a0");
		expect(result).toMatchObject({ ok: true, killed: ["t1/a0"] });
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(tree.agents["t1/a0"].state).toBe("dead");
		expect(tree.dead).toBe(true);
	});

	it("a decompose landing after the kill spawns nothing (F15 spawn guard)", async () => {
		const { engine } = await makeEngine({ "t1/a0": [decompose("branch A", "branch B")] });
		await engine.plantSeed(SEED);
		// the decompose turn is in flight — kill before it lands
		const result = await engine.killAgent("t1/a0");
		expect(result.ok).toBe(true);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(Object.keys(tree.agents)).toEqual(["t1/a0"]); // no children grew under the dead branch
		expect(tree.agents["t1/a0"].state).toBe("dead");
		expect(tree.dead).toBe(true);
	});

	it("rejects unknown agents, and shutdown is closed after the run halts", async () => {
		const { engine } = await makeEngine({ "t1/a0": [submit({ action: "executed" })] });
		expect(await engine.killAgent("t9/a9")).toEqual({ ok: false, error: 'unknown agent "t9/a9"' });
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		await engine.shutdown();
		expect(await engine.killAgent("t1/a0")).toEqual({
			ok: false,
			error: "the run has ended — shutdown is no longer possible",
		});
	});

	it("revive brings a killed agent back; its killed descendants stay dead (§5.6)", async () => {
		const { engine } = await makeEngine({
			...threeGenerationScripts(),
			// post-revival wake turn for t1/a1 (step 2)
			"t1/a1": [
				submit({
					action: "decomposed",
					ideas: [{ title: "grandchild", prompt: "execute: grandchild", parentStep: "branch A" }],
				}),
				submit({ action: "executed", observations: [{ summary: "back alive", source: "remote" }] }),
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		await engine.killAgent("t1/a1");

		const ideaID = engine.state.trees["t1/a0"].agents["t1/a1"].ideaRecord;
		const revived = await engine.revive(ideaID, "fresh intel: re-probe branch A");
		expect(revived.ok).toBe(true);
		await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		expect(tree.agents["t1/a1"].state).toBe("waiting");
		const idea = ideaPayloadOf(tree.records[ideaID]);
		expect(idea?.status).toBe("alive");
		expect(idea?.revival?.reason).toBe("fresh intel: re-probe branch A");
		// the cascade never resurrects: the grandchild stays dead (§5.6)
		expect(tree.agents["t1/a3"].state).toBe("dead");
		expect(ideaPayloadOf(tree.records[tree.agents["t1/a3"].ideaRecord])?.status).toBe("dead");
	});
});

describe("budget admission (§9, §14.7)", () => {
	it("refuses spawns beyond maxDepth; refused ideas stay on the blackboard untried", async () => {
		const { engine } = await makeEngine({ "t1/a0": [decompose("too deep")] }, { maxDepth: 1 });
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(Object.keys(tree.agents)).toEqual(["t1/a0"]);
		const refused = tree.records["t1/r2"];
		expect(refused?.kind).toBe("idea");
		expect(ideaPayloadOf(refused)?.status).toBe("alive"); // untried, surfacing in the writeup
	});

	it("refuses spawns beyond maxNodesPerTree", async () => {
		const { engine } = await makeEngine(
			{ "t1/a0": [decompose("one", "two", "three")], "t1/a1": [submit({ action: "executed" })] },
			{ maxNodesPerTree: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(Object.keys(tree.agents).sort()).toEqual(["t1/a0", "t1/a1"]);
		expect(Object.values(tree.records).filter((r) => r.kind === "idea")).toHaveLength(4); // seed + 3 refused
	});

	it("caps the decomposition fan-out at maxIdeasPerTurn", async () => {
		const { engine } = await makeEngine(
			{
				"t1/a0": [decompose("one", "two", "three")],
				"t1/a1": [submit({ action: "executed" })],
				"t1/a2": [submit({ action: "executed" })],
			},
			{ maxIdeasPerTurn: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(Object.keys(tree.agents).sort()).toEqual(["t1/a0", "t1/a1", "t1/a2"]);
	});
});

describe("infrastructure failure (§5.5, §14.14)", () => {
	it("missing submit_turn_result walks the respawn path; the idea stays alive (never flipped)", async () => {
		const { engine } = await makeEngine({ "t1/a0": [prose(), prose(), prose()] }, { maxAgentRespawns: 2 });
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(tree.agents["t1/a0"].state).toBe("failed");
		expect(tree.agents["t1/a0"].respawns).toBe(2);
		expect(ideaPayloadOf(tree.records["t1/r1"])?.status).toBe("alive"); // alive but blocked (§14.14)
		expect(tree.dead).toBe(false);
	});

	it("a provider error retries in a fresh harness and recovers without touching status", async () => {
		const { engine } = await makeEngine({
			"t1/a0": [
				providerError("upstream 500"),
				submit({ action: "executed", observations: [{ summary: "ok", source: "tool" }] }),
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const tree = engine.state.trees["t1/a0"];
		expect(tree.agents["t1/a0"].state).toBe("waiting");
		expect(tree.agents["t1/a0"].respawns).toBe(1);
		expect(Object.values(tree.records).some((r) => r.kind === "observation")).toBe(true);
	});
});

describe("flag race (§6, §14.9/F12)", () => {
	const realProof = {
		source: "remote",
		target: "https://target.htb",
		command: "curl https://target.htb/admin",
		candidateFlag: "flag{real-flag-123}",
		observation: "server answered flag{real-flag-123}",
	};

	it("a gate-passed flag pends; the run continues until the operator confirms", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [submit({ action: "flag", solutionProof: realProof })],
				"t2/a0": [submit({ action: "executed" })],
			},
			{ maxConcurrentAgents: 1 }, // deterministic: t1 runs and pends its flag before t2
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		const result = await engine.runUntilQuiescent();

		// no halt, no flag: the candidate waits on the operator and the forest kept running
		expect(result.flag).toBeUndefined();
		expect(engine.state.flag).toBeUndefined();
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect(engine.state.flagVerifications).toEqual([expect.objectContaining({ tree: "t1/a0", status: "passed" })]);
		expect(engine.state.pendingFlags?.[0]).toMatchObject({
			candidateFlag: "flag{real-flag-123}",
			tree: "t1/a0",
			command: "curl https://target.htb/admin",
		});
		expect(events.some((e) => e.type === "flag" && e.message.includes("pending operator confirmation"))).toBe(true);
		// t2 ran to completion — the pending candidate never halted the forest
		expect(engine.state.trees["t2/a0"].agents["t2/a0"].state).toBe("waiting");

		// an unknown record refuses; confirming the pending one sets flag + halts
		expect((await engine.confirmFlag("t1/r99")).ok).toBe(false);
		const recordId = engine.state.pendingFlags![0].recordId;
		expect((await engine.confirmFlag(recordId)).ok).toBe(true);
		expect(engine.state.flag).toBe("flag{real-flag-123}");
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		// halting is sticky — the queue is closed
		expect((await engine.confirmFlag(recordId)).ok).toBe(false);
	});

	it("rejecting a candidate bounces the author back to work with the reason", async () => {
		const { engine, calls, store } = await makeEngine({
			"t1/a0": [
				submit({ action: "flag", solutionProof: realProof }),
				submit({ action: "executed" }), // the rejection wake turn
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const recordId = engine.state.pendingFlags![0].recordId;

		const rejected = await engine.rejectFlag(recordId, "looks fabricated");
		expect(rejected.ok).toBe(true);
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		expect(engine.state.rejectedFlags).toHaveLength(1);
		expect(engine.state.rejectedFlags![0]).toMatchObject({
			recordId,
			candidateFlag: "flag{real-flag-123}",
			reason: "looks fabricated",
		});
		expect(engine.state.flag).toBeUndefined();

		// the author was woken with the operator's reason spelled out
		await engine.runUntilQuiescent();
		const wakePrompt = lastPromptText(calls.get("t1/a0")![1]);
		expect(wakePrompt).toContain("REJECTED");
		expect(wakePrompt).toContain("looks fabricated");
		// the rejection persists to forest.json
		expect((await store.loadForest()).rejectedFlags).toHaveLength(1);
	});

	it("a once-rejected candidate string never pends again", async () => {
		const { engine, events } = await makeEngine({
			"t1/a0": [
				submit({ action: "flag", solutionProof: realProof }),
				submit({ action: "executed" }), // the rejection wake turn
				submit({ action: "flag", solutionProof: realProof }), // same string re-submitted
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		await engine.rejectFlag(engine.state.pendingFlags![0].recordId, "fabricated");
		await engine.runUntilQuiescent(); // the wake turn drains

		expect((await engine.wake("t1/a0")).ok).toBe(true);
		await engine.runUntilQuiescent(); // the re-submission turn drains

		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		expect(engine.state.rejectedFlags).toHaveLength(1);
		expect(events.some((e) => e.type === "flag" && e.message.includes("already rejected by the operator"))).toBe(
			true,
		);
	});

	it("a placeholder flag fails the gate with a visible event and never pends (§17)", async () => {
		const { engine, events } = await makeEngine({
			"t1/a0": [
				submit({
					action: "flag",
					solutionProof: {
						source: "remote",
						target: "https://target.htb",
						command: "cat flag.txt",
						candidateFlag: "flag{test}",
						observation: "local file says flag{test}",
					},
				}),
			],
		});
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();
		expect(result.flag).toBeUndefined();
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		expect(engine.state.flagVerifications).toEqual([expect.objectContaining({ tree: "t1/a0", status: "failed" })]);
		expect(
			events.some((e) => e.type === "flag" && e.message.includes("failed the deterministic remote flag gate")),
		).toBe(true);
	});
});

describe("multi-slot flags (F13/F14: per-tree slot namespaces)", () => {
	const slotProof = (slot: string | undefined, flag: string, context: Record<string, string> = {}) => ({
		source: "remote",
		target: "https://target.htb",
		command: `curl https://target.htb/proof-${flag}`,
		candidateFlag: flag,
		observation: `server answered ${flag}`,
		...(slot !== undefined ? { slot } : {}),
		...context,
	});
	// F14: every flag turn queues a continuation wake for the author; scripts
	// pad one plain step per expected wake so no turn runs out of script.
	const executedStep: ScriptStep = submit({ action: "executed" });

	it("flagCount=2, two trees: a tree fills its own slots; the run ends only when every tree is complete and the queue drains", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{two}") }), // the continuation wake turn
					executedStep, // the trailing continuation wake turn
				],
				"t2/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{three}") }),
					executedStep, // the continuation wake turn
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{four}") }), // the manual wake turn
					executedStep, // the trailing continuation wake turn
				],
			},
			{ maxConcurrentAgents: 1 }, // deterministic: t1's task turn pends first
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		await engine.runUntilQuiescent();

		expect(engine.state.flag).toBeUndefined();
		expect(engine.state.pendingFlags).toHaveLength(3); // t1: flag1+flag2; t2: flag1
		const byRecord = (tree: string, slot: string) =>
			engine.state.pendingFlags!.find((entry) => entry.tree === tree && entry.slot === slot)!.recordId;

		// tree t1 completes — the run keeps going (t2 is incomplete)
		expect((await engine.confirmFlag(byRecord("t1/a0", "flag1"))).ok).toBe(true);
		expect(
			events.some(
				(e) => e.type === "flag" && e.message.includes("tree 1/2 slots filled; forest 0/2 trees complete"),
			),
		).toBe(true);
		expect((await engine.confirmFlag(byRecord("t1/a0", "flag2"))).ok).toBe(true);
		expect(
			events.some(
				(e) => e.type === "flag" && e.message.includes("tree 2/2 slots filled; forest 1/2 trees complete"),
			),
		).toBe(true);
		expect(events.some((e) => e.type === "flag" && e.message.includes("the run ends"))).toBe(false);
		expect(engine.state.flag).toBeUndefined();

		// t2's first slot drains the queue but t2 stays incomplete — still no halt
		expect((await engine.confirmFlag(byRecord("t2/a0", "flag1"))).ok).toBe(true);
		expect(events.some((e) => e.type === "flag" && e.message.includes("the run ends"))).toBe(false);

		// t2's second slot (via a manual wake) completes every tree with an empty queue → halt
		expect((await engine.wake("t2/a0")).ok).toBe(true);
		await engine.runUntilQuiescent();
		const last = byRecord("t2/a0", "flag2");
		expect((await engine.confirmFlag(last)).ok).toBe(true);
		expect(engine.state.flagSlots ?? []).toHaveLength(4);
		expect(
			events.some(
				(e) => e.type === "flag" && e.message.includes("every tree's 2 flag slots confirmed — the run ends"),
			),
		).toBe(true);
		// halting is sticky — the queue is closed
		expect((await engine.confirmFlag(last)).ok).toBe(false);
	});

	it("the gate refuses a declared slot outside flag1..flagN", async () => {
		const { engine, events } = await makeEngine(
			{ "t1/a0": [submit({ action: "flag", solutionProof: slotProof("flag9", "flag{nope}") })] },
			{},
			{ flagCount: 3 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		expect(
			events.some((e) => e.type === "flag" && e.message.includes('slot "flag9" is not one of flag1, flag2, flag3')),
		).toBe(true);
	});

	it("per-tree isolation: both trees may declare flag1; confirming tree A's slot leaves tree B's confirmable", async () => {
		const { engine } = await makeEngine(
			{
				"t1/a0": [submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }), executedStep],
				"t2/a0": [submit({ action: "flag", solutionProof: slotProof("flag1", "flag{two}") }), executedStep],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(2);
		expect(engine.state.pendingFlags!.every((entry) => entry.slot === "flag1")).toBe(true);

		const t1 = engine.state.pendingFlags!.find((entry) => entry.tree === "t1/a0")!.recordId;
		expect((await engine.confirmFlag(t1)).ok).toBe(true);
		const t2 = engine.state.pendingFlags!.find((entry) => entry.tree === "t2/a0")!.recordId;
		expect((await engine.confirmFlag(t2)).ok).toBe(true);
		expect(engine.state.flagSlots).toEqual([
			expect.objectContaining({ slot: "flag1", tree: "t1/a0", flag: "flag{one}" }),
			expect.objectContaining({ slot: "flag1", tree: "t2/a0", flag: "flag{two}" }),
		]);
	});

	it("F16: a candidate declaring an already-confirmed slot still queues — the operator picks an open slot", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					executedStep, // the continuation wake turn
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{two}") }), // the manual wake turn
					executedStep, // the second continuation wake turn (the candidate queues now)
				],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true); // flag1 filled in t1

		expect((await engine.wake("t1/a0")).ok).toBe(true);
		await engine.runUntilQuiescent();
		// F16: an occupied declaration no longer fails the gate — the candidate
		// queues with its declaration, and no gate-failure event is emitted.
		expect(engine.state.pendingFlags ?? []).toHaveLength(1);
		expect(engine.state.pendingFlags![0]).toEqual(
			expect.objectContaining({ slot: "flag1", candidateFlag: "flag{two}" }),
		);
		expect(events.some((e) => e.type === "flag" && e.message.includes("already confirmed in"))).toBe(false);

		const recordId = engine.state.pendingFlags![0].recordId;
		// no slot argument → the declared slot is taken; the error lists open slots
		const refused = await engine.confirmFlag(recordId);
		expect(refused.ok).toBe(false);
		expect(refused.error).toContain('flag slot "flag1" is already filled in t1/a0');
		expect(refused.error).toContain("flag2");
		// an explicit open slot fills it
		expect((await engine.confirmFlag(recordId, "flag2")).ok).toBe(true);
		expect(engine.state.flagSlots).toEqual([
			expect.objectContaining({ slot: "flag1", flag: "flag{one}" }),
			expect.objectContaining({ slot: "flag2", flag: "flag{two}" }),
		]);
	});

	it("confirming without a slot argument and without a declaration errors and lists the open slots", async () => {
		const { engine } = await makeEngine(
			{ "t1/a0": [submit({ action: "flag", solutionProof: slotProof(undefined, "flag{one}") }), executedStep] },
			{},
			{ flagCount: 3 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		const recordId = engine.state.pendingFlags![0].recordId;

		const refused = await engine.confirmFlag(recordId);
		expect(refused.ok).toBe(false);
		expect(refused.error).toContain("no flag slot given");
		expect(refused.error).toContain("flag1, flag2, flag3");
		// the operator can still assign the slot explicitly
		expect((await engine.confirmFlag(recordId, "flag2")).ok).toBe(true);
		expect(engine.state.flagSlots).toEqual([expect.objectContaining({ slot: "flag2", flag: "flag{one}" })]);
	});

	it("confirming an already-filled slot errors and lists the tree's open slots", async () => {
		const { engine } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{two}") }), // the continuation wake turn
					executedStep, // the trailing continuation wake turn
				],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 3 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(2);

		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true); // flag1 via declaration
		const second = engine.state.pendingFlags![0].recordId;
		const refused = await engine.confirmFlag(second, "flag1");
		expect(refused.ok).toBe(false);
		expect(refused.error).toContain('flag slot "flag1" is already filled in t1/a0');
		expect(refused.error).toContain("flag2, flag3");
		// the candidate's own declared slot still works
		expect((await engine.confirmFlag(second)).ok).toBe(true);
	});

	it("same (tree, slot) rivals: confirming one supersedes the other — dequeued, never rejected, the string may re-pend", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{two}") }), // continuation wake: same tree, same slot
					executedStep, // the trailing continuation wake turn
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{two}") }), // manual wake: the string earns another slot
					executedStep, // the trailing continuation wake turn
				],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(2);
		expect(engine.state.pendingFlags!.every((entry) => entry.slot === "flag1" && entry.tree === "t1/a0")).toBe(true);

		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true);
		expect(engine.state.pendingFlags ?? []).toHaveLength(0); // the rival is dequeued…
		expect(engine.state.rejectedFlags ?? []).toHaveLength(0); // …but never rejected
		expect(
			events.some(
				(e) => e.type === "flag" && e.message.includes("superseded by") && e.message.includes("flag{two}"),
			),
		).toBe(true);

		// the superseded string pends again for another slot
		expect((await engine.wake("t1/a0")).ok).toBe(true);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect(engine.state.pendingFlags![0]).toEqual(
			expect.objectContaining({ slot: "flag2", candidateFlag: "flag{two}" }),
		);
	});

	it("cross-tree rivals keep their own namespaces: confirming one tree's flag1 leaves the other tree's candidate queued", async () => {
		const { engine } = await makeEngine(
			{
				"t1/a0": [submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }), executedStep],
				"t2/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{two}") }),
					executedStep, // the continuation wake turn
					executedStep, // the rejection wake turn
				],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(2);
		expect(engine.state.pendingFlags!.every((entry) => entry.slot === "flag1")).toBe(true);

		const t1 = engine.state.pendingFlags!.find((entry) => entry.tree === "t1/a0")!.recordId;
		expect((await engine.confirmFlag(t1)).ok).toBe(true);
		// the cross-tree rival is still queued — the operator may reject it
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect((await engine.rejectFlag(engine.state.pendingFlags![0].recordId, "weaker proof")).ok).toBe(true);
		expect(engine.state.rejectedFlags).toHaveLength(1);
		expect(engine.state.flagSlots ?? []).toHaveLength(1);
	});

	it("F16: a value already queued elsewhere in the forest is auto-passed (no queue, no continuation)", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [submit({ action: "flag", solutionProof: slotProof("flag1", "flag{same}") }), executedStep],
				"t2/a0": [submit({ action: "flag", solutionProof: slotProof("flag1", "flag{same}") })],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		await engine.runUntilQuiescent();
		// only the first submission queues; the duplicate VALUE is auto-passed
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect(engine.state.pendingFlags![0].tree).toBe("t1/a0");
		expect(events.some((e) => e.type === "flag" && e.message.includes("auto-passed: duplicate of pending"))).toBe(
			true,
		);
		// an auto-pass is not a gate pass: no CONTINUATION wake for t2 — but F26
		// steers the duplicate submitter exactly once (one direction + one wake;
		// call counts are unreliable here — the steering wake turn hits the
		// script exhaustion error and burns the respawn budget).
		expect(events.some((e) => e.type === "flag" && e.message.includes("t2/a0 queued to push deeper"))).toBe(false);
		expect(
			events.filter((e) => e.type === "flag" && e.message.includes("steered away from the already-claimed")),
		).toHaveLength(1);
		expect(
			(engine.state.directions ?? []).some(
				(direction) => direction.tree === "t2/a0" && direction.text.includes("flag{same}"),
			),
		).toBe(true);
	});

	it("F16: a value already confirmed (any tree, any slot) is auto-passed — never a rejection", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{same}") }),
					executedStep, // the continuation wake turn
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{same}") }), // manual wake: same value, other slot
				],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true); // flag1 = flag{same}

		expect((await engine.wake("t1/a0")).ok).toBe(true);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		expect(
			events.some(
				(e) => e.type === "flag" && e.message.includes("auto-passed: duplicate of confirmed slot flag1 in t1/a0"),
			),
		).toBe(true);
		// an auto-pass leaves no trace in the rejection list
		expect(engine.state.rejectedFlags ?? []).toHaveLength(0);
	});

	it("F26: confirming a candidate with a target derives a re-exploration agent and counts the ledger flag", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					executedStep, // the continuation wake turn
					executedStep, // the confirm-time pivot wake turn
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{two}") }), // manual wake
					executedStep, // the second continuation wake turn
					executedStep, // the second pivot wake turn
				],
				"t1/a1": [executedStep], // the derived re-exploration agent's first turn
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(1);

		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true);
		await engine.runUntilQuiescent();

		// the ledger entry: claimed by the derived re-exploration agent, one confirmed flag counted
		const entry = (engine.state.targets ?? []).find((candidate) => candidate.target === "https://target.htb");
		expect(entry).toMatchObject({ flagsConfirmed: 1, state: "claimed", claimedBy: "t1/a1" });
		// the derived agent owns a purpose-reexplore idea under the flag author
		const child = engine.state.trees["t1/a0"].agents["t1/a1"];
		expect(child?.parent).toBe("t1/a0");
		expect(engine.state.trees["t1/a0"].records[child!.ideaRecord]?.payload).toMatchObject({
			purpose: "reexplore",
			target: "https://target.htb",
		});
		expect(events.some((e) => e.type === "flag" && e.message.includes("derived re-exploration agent t1/a1"))).toBe(
			true,
		);

		// a second confirmation on the same target counts the ledger but does NOT
		// derive again — the live re-exploration agent already holds that ground.
		expect((await engine.wake("t1/a0")).ok).toBe(true);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true);
		await engine.runUntilQuiescent();
		expect(
			(engine.state.targets ?? []).find((candidate) => candidate.target === "https://target.htb")?.flagsConfirmed,
		).toBe(2);
		expect(Object.keys(engine.state.trees["t1/a0"].agents).sort()).toEqual(["t1/a0", "t1/a1"]);
	});

	it("F27: proven access covers its ingress while the author and lateral tree continue deeper", async () => {
		const accessFact = {
			factType: "access",
			subject: "10.0.0.5",
			asset: "10.0.0.5",
			port: 8080,
			level: "root",
			method: "ROP shell via exrop",
			accessKind: "ssh-key",
			usage: "ssh -i /workspace/id_root root@10.0.0.5",
			reentryProven: true,
			evidence: [{ quote: "uid=0(root) gid=0(root)" }],
		};
		const { engine, calls, events } = await makeEngine(
			{
				"t1/a0": [submit({ action: "executed", facts: [accessFact] }), executedStep], // +foothold milestone wake
				"t2/a0": [executedStep], // a distinct SSH hypothesis stays runnable
				"t3/a0": [executedStep], // the planted lateral tree's root turn
			},
			{ maxConcurrentAgents: 1 },
		);
		await engine.plantSeed({ title: "10.0.0.5:8080 web service", prompt: "probe the web door" });
		await engine.plantSeed({ title: "10.0.0.5:22 ssh service", prompt: "probe the ssh door" });
		await engine.runUntilQuiescent();

		// the attack graph carries the persisted access with its re-entry usage
		expect(engine.state.access).toHaveLength(1);
		expect(engine.state.access?.[0]).toMatchObject({
			host: "10.0.0.5",
			accessKind: "ssh-key",
			usage: "ssh -i /workspace/id_root root@10.0.0.5",
			reentryProven: true,
			tree: "t1/a0",
		});
		// Only the evidenced ingress is covered. A different service remains an
		// open hypothesis rather than being erased by host-level access.
		expect(findTarget(engine.state.targets ?? [], "10.0.0.5", "8080")?.state).toBe("covered");
		expect(findTarget(engine.state.targets ?? [], "10.0.0.5", "22")?.state).toBe("claimed");
		expect((engine.state.directions ?? []).some((direction) => direction.tree === "t2/a0")).toBe(false);
		// The foothold wake is not merely queued: the original author executes a
		// second turn and receives a chance to enumerate/privesc from inside.
		expect(calls.get("t1/a0")).toHaveLength(2);
		// a lateral tree was planted, seeded with the access usage
		const lateralRoot = Object.keys(engine.state.trees).find((root) => root !== "t1/a0" && root !== "t2/a0");
		expect(lateralRoot).toBe("t3/a0");
		const seedIdea = engine.state.trees["t3/a0"].records[engine.state.trees["t3/a0"].seedIdea];
		expect(seedIdea?.payload).toMatchObject({ purpose: "lateral", target: "10.0.0.5" });
		expect(String(seedIdea?.payload.prompt)).toContain("ssh -i /workspace/id_root root@10.0.0.5");
		expect(events.some((e) => e.type === "plant" && e.message.includes("attack graph: 10.0.0.5 OWNED"))).toBe(true);
		expect(events.some((e) => e.type === "plant" && e.message.includes("lateral tree t3/a0 planted"))).toBe(true);
	});

	it("F27: an unproven access fact registers as UNVERIFIED — no cover, no lateral tree", async () => {
		const accessFact = {
			factType: "access",
			subject: "10.0.0.5",
			asset: "10.0.0.5",
			level: "user",
			method: "ROP shell (dies on disconnect)",
			accessKind: "exploit-rerun",
			usage: "python3 /workspace/exrop_pwn.py",
			evidence: [{ quote: "got a shell as www-data" }],
		};
		const { engine, events } = await makeEngine(
			{ "t1/a0": [submit({ action: "executed", facts: [accessFact] }), executedStep] },
			{ maxConcurrentAgents: 1 },
		);
		await engine.plantSeed({ title: "10.0.0.5:8080 web service", prompt: "probe the web door" });
		await engine.runUntilQuiescent();

		expect(engine.state.access).toHaveLength(1);
		expect(engine.state.access?.[0]).toMatchObject({ host: "10.0.0.5", reentryProven: false });
		expect(findTarget(engine.state.targets ?? [], "10.0.0.5", "8080")?.state).toBe("claimed"); // untouched
		expect(Object.keys(engine.state.trees)).toHaveLength(1); // no lateral tree
		expect(events.some((e) => e.message.includes("OWNED"))).toBe(false);
	});

	it("F16: single-slot mode dedups by value across the queue too", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [submit({ action: "flag", solutionProof: slotProof(undefined, "flag{same}") })],
				"t2/a0": [submit({ action: "flag", solutionProof: slotProof(undefined, "flag{same}") })],
			},
			{ maxConcurrentAgents: 1 },
			{ flagCount: 1 },
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect(events.some((e) => e.type === "flag" && e.message.includes("auto-passed: duplicate of pending"))).toBe(
			true,
		);
	});

	it("F17: every agent gets a scratch directory under the run directory", async () => {
		const { engine, store } = await makeEngine({ "t1/a0": [executedStep] });
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		// <runDir>/work/<agentID with "/" flattened to "-">, created at harness
		// creation and re-ensured every turn.
		await access(join(store.run.runDir, "work", "t1-a0"));
	});

	it("a gate-passed candidate bounces the author straight back to depth work (F14 continuation)", async () => {
		const { engine, calls, events } = await makeEngine(
			{
				"t1/a0": [
					submit({
						action: "flag",
						solutionProof: slotProof("flag1", "flag{one}", { port: "8080", service: "http", vuln: "sqli" }),
					}),
					executedStep, // the continuation wake turn
				],
			},
			{},
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		expect(calls.get("t1/a0")).toHaveLength(2);
		const note = lastPromptText(calls.get("t1/a0")![1]);
		expect(note).toContain('Your flag candidate "flag{one}" was recorded for slot flag1');
		expect(note).toContain("(https://target.htb:8080 http sqli)");
		expect(note).toContain("Milestone, not the end — keep going deeper");
		expect(note).toContain("hunt root flags");
		expect(note).toContain("recon laterally");
		expect(events.some((e) => e.type === "flag" && e.message.includes("queued to push deeper"))).toBe(true);

		// F14: the wake turn carries the forest's claimed attack surface (the
		// pending candidate itself is claimed ground — do not re-tread it);
		// the first turn ran before anything was claimed and drops the section.
		expect(note).toContain("## Claimed attack surface");
		expect(note).toContain('claimed: https://target.htb:8080 http sqli — pending "flag{one}" by t1/a0');
		const firstTurn = lastPromptText(calls.get("t1/a0")![0]);
		expect(firstTurn).not.toContain("Claimed attack surface");
	});

	it("a gate-refused candidate never queues a continuation wake", async () => {
		// (The dead/circuit/running skip branches inside scheduleContinuation are
		// defensive mirrors of rejectFlag's chain: at gate time the author is
		// always mid-successful-turn in a live tree — consecutiveFailures is
		// about to reset to 0 — so no public path can exercise them. What IS
		// observable: a candidate that fails the gate pends nothing and wakes
		// nobody.)
		const { engine, calls, events } = await makeEngine(
			{ "t1/a0": [submit({ action: "flag", solutionProof: slotProof("flag9", "flag{nope}") })] },
			{},
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		expect(calls.get("t1/a0")).toHaveLength(1);
		expect(events.some((e) => e.type === "flag" && e.message.includes("queued to push deeper"))).toBe(false);
	});

	it("F14 soft context flows record → pending → slot → flagQueue", async () => {
		const { engine } = await makeEngine(
			{
				"t1/a0": [
					submit({
						action: "flag",
						solutionProof: slotProof("flag1", "flag{one}", { port: "22", service: "ssh", vuln: "weak creds" }),
					}),
					executedStep, // the continuation wake turn
				],
			},
			{},
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		const pending = engine.state.pendingFlags![0];
		expect(pending).toEqual(
			expect.objectContaining({ target: "https://target.htb", port: "22", service: "ssh", vuln: "weak creds" }),
		);
		expect((await engine.confirmFlag(pending.recordId)).ok).toBe(true);
		expect(engine.state.flagSlots![0]).toEqual(
			expect.objectContaining({ target: "https://target.htb", port: "22", service: "ssh", vuln: "weak creds" }),
		);
		expect(engine.flagQueue().slots[0]).toEqual(
			expect.objectContaining({ port: "22", service: "ssh", vuln: "weak creds" }),
		);
	});

	it("rejecting a multi-slot candidate bounces the author back to work with the reason", async () => {
		const { engine, calls } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					submit({ action: "executed" }), // the continuation wake turn
					submit({ action: "executed" }), // the rejection wake turn
				],
			},
			{},
			{ flagCount: 2 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		expect((await engine.rejectFlag(engine.state.pendingFlags![0].recordId, "looks fabricated")).ok).toBe(true);
		expect(engine.state.flagSlots ?? []).toHaveLength(0);
		expect(engine.state.flag).toBeUndefined();
		await engine.runUntilQuiescent();
		const wakePrompt = lastPromptText(calls.get("t1/a0")![2]);
		expect(wakePrompt).toContain("REJECTED");
		expect(wakePrompt).toContain("looks fabricated");
	});

	it("flagCount=1 keeps the single-flag behavior even with a declared slot", async () => {
		const { engine, calls } = await makeEngine(
			{ "t1/a0": [submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") })] },
			{},
			{ flagCount: 1 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		const recordId = engine.state.pendingFlags![0].recordId;
		expect((await engine.confirmFlag(recordId)).ok).toBe(true);
		expect(engine.state.flag).toBe("flag{one}");
		expect(engine.state.flagSlots ?? []).toHaveLength(0); // single-slot mode never writes slots
		expect((await engine.confirmFlag(recordId)).ok).toBe(false); // halting is sticky
		// F14: single-slot turn prompts stay byte-clean of the claimed-surface section
		expect(lastPromptText(calls.get("t1/a0")![0])).not.toContain("Claimed attack surface");
	});

	it("F25 auto (flagCount 0): free-form slots pass the gate, confirmation never halts, undeclared candidates get an engine-assigned flagN", async () => {
		const { engine, events } = await makeEngine(
			{
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("web-8080", "flag{one}") }),
					submit({ action: "flag", solutionProof: slotProof(undefined, "flag{two}") }), // the continuation wake turn
					executedStep, // the trailing continuation wake turn
				],
			},
			{},
			{ flagCount: 0 },
		);
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		// the gate accepts free-form slot names; both candidates queue
		expect(engine.state.pendingFlags).toHaveLength(2);
		expect(engine.state.pendingFlags![0].slot).toBe("web-8080");
		expect(engine.state.pendingFlags![1].slot).toBeUndefined();

		// confirming the declared-slot candidate fills it — and the run KEEPS GOING
		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true);
		expect(events.some((e) => e.type === "flag" && e.message.includes("auto mode: the run keeps going"))).toBe(true);
		expect(events.some((e) => e.type === "flag" && e.message.includes("the run ends"))).toBe(false);
		expect(engine.state.flag).toBeUndefined(); // auto never writes the single-slot flag

		// the undeclared candidate lands on the engine-assigned flag1 — still no halt
		expect((await engine.confirmFlag(engine.state.pendingFlags![0].recordId)).ok).toBe(true);
		expect(engine.state.flagSlots).toEqual([
			expect.objectContaining({ slot: "web-8080", tree: "t1/a0", flag: "flag{one}" }),
			expect.objectContaining({ slot: "flag1", tree: "t1/a0", flag: "flag{two}" }),
		]);
		expect(events.some((e) => e.type === "flag" && e.message.includes("the run ends"))).toBe(false);
	});
});

describe("scheduler concurrency (§7)", () => {
	it("a turn queued for a running agent never blocks other agents' turns", async () => {
		const events: string[] = [];
		const mark =
			(label: string, step: ScriptStep): ScriptStep =>
			(ctx) => {
				events.push(label);
				return step(ctx);
			};
		// a genuinely slow tool call: `sleep` works in Git Bash and PowerShell alike
		const sleepCall =
			(seconds: string): ScriptStep =>
			() =>
				fauxAssistantMessage(fauxToolCall("bash", { command: `sleep ${seconds}` }, { id: `sleep-${seconds}` }), {
					stopReason: "toolUse",
				});
		const { engine } = await makeEngine(
			{
				"t1/a0": [
					mark("t1-call1", sleepCall("0.5")),
					mark("t1-call2", submit({ action: "executed" })),
					mark("t1-call3", exhausted()),
				],
				"t2/a0": [sleepCall("0.1"), submit({ action: "executed" })],
				"t3/a0": [mark("t3-call1", submit({ action: "executed" }))],
			},
			{ maxConcurrentAgents: 2 },
		);
		await engine.plantSeed(SEED); // t1/a0 starts (sleep 0.5s)
		await engine.plantSeed({ title: "second surface", prompt: "probe two" }); // t2/a0 starts (sleep 0.1s)
		await engine.plantSeed({ title: "third surface", prompt: "probe three" }); // t3/a0 queued — pool full
		// Simulate a §7 refill/wake landing while t1/a0 is still running (the F4
		// patrol does this). schedule() is engine-private; the test pokes it the
		// way the patrol will.
		(engine as unknown as { schedule(tree: string, agentID: string, kind: "refill"): void }).schedule(
			"t1/a0",
			"t1/a0",
			"refill",
		);
		await engine.runUntilQuiescent();

		// When t2/a0 finishes (~0.1s), t3's turn must start immediately even though
		// the queued refill for the still-running t1/a0 sits at the head — with the
		// old head-of-line break, t3 starved until t1/a0's slow turn (~0.5s) ended.
		expect(events.indexOf("t3-call1")).toBeGreaterThanOrEqual(0);
		expect(events.indexOf("t1-call2")).toBeGreaterThanOrEqual(0);
		expect(events.indexOf("t3-call1")).toBeLessThan(events.indexOf("t1-call2"));
	});
});

describe("flag sighting (F20)", () => {
	it("a flag-shaped claim is auto-filed, gate-bounced, and steered back with a seeded direction", async () => {
		const candidate = "LILCTF{4a9c6450-610a-4b2e-b034-17776ae4047f}";
		const { engine, events } = await makeEngine({
			"t1/a0": [
				submit({
					action: "executed",
					claims: [
						{
							statement: `The flag is ${candidate} — returned by https://target.htb/api/token.`,
							status: "verified",
						},
					],
				}),
				submit({ action: "executed" }), // the sighting direction's wake turn
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		const flagRecords = Object.values(tree.records).filter((record) => record.kind === "flag");
		expect(flagRecords).toHaveLength(1);
		expect(flagRecords[0].payload.candidateFlag).toBe(candidate);
		// claim-carried: no command — the deterministic gate bounces it
		expect(engine.state.flagVerifications).toEqual([
			expect.objectContaining({
				recordId: flagRecords[0].id,
				status: "failed",
				reason: "the executed command is missing",
			}),
		]);
		// never queued for the operator
		expect(engine.state.pendingFlags ?? []).toHaveLength(0);
		// the tree got a seeded steering direction naming the candidate (no reseeding loop)
		const direction = (engine.state.directions ?? []).find((entry) => entry.text.includes(candidate));
		expect(direction).toBeDefined();
		expect(direction?.seededAt).toBeDefined();
		expect(direction?.tree).toBe("t1/a0");
		expect(events.some((e) => e.type === "flag" && e.message.includes(`sighted in`))).toBe(true);
	});

	it("a shape-only match stays out of the gate — direction nudge only", async () => {
		const { engine, events } = await makeEngine({
			"t1/a0": [
				submit({
					action: "executed",
					observations: [{ summary: "config block: session{a1b2c3d4e5f6} loaded", source: "remote" }],
				}),
				submit({ action: "executed" }), // the nudge's wake turn
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		const tree = engine.state.trees["t1/a0"];
		expect(Object.values(tree.records).some((record) => record.kind === "flag")).toBe(false);
		expect(engine.state.flagVerifications ?? []).toHaveLength(0);
		const direction = (engine.state.directions ?? []).find((entry) => entry.text.includes("session{a1b2c3d4e5f6}"));
		expect(direction).toBeDefined();
		expect(direction?.seededAt).toBeDefined();
		expect(events.some((e) => e.type === "flag" && e.message.includes("no flag context"))).toBe(true);
	});

	it("a candidate already pending is never re-filed", async () => {
		const candidate = "flag{real-flag-123}";
		const { engine } = await makeEngine({
			"t1/a0": [
				submit({
					action: "flag",
					solutionProof: {
						source: "remote",
						target: "https://target.htb",
						command: "curl https://target.htb/admin",
						candidateFlag: candidate,
						observation: `server answered ${candidate}`,
					},
				}),
				submit({
					action: "executed",
					claims: [{ statement: `confirmed again: the flag is ${candidate}`, status: "verified" }],
				}),
			],
		});
		await engine.plantSeed(SEED);
		await engine.runUntilQuiescent();

		// one agent-submitted flag record, no sighting-synthesized duplicate
		const tree = engine.state.trees["t1/a0"];
		expect(Object.values(tree.records).filter((record) => record.kind === "flag")).toHaveLength(1);
		expect(engine.state.pendingFlags).toHaveLength(1);
		expect(engine.state.directions ?? []).toHaveLength(0);
	});
});

describe("F28 infra outage — worker death is not target exhaustion", () => {
	const bashFails = (): ScriptStep => () =>
		fauxAssistantMessage(fauxToolCall("bash", { command: "id" }, { id: `bash-${Math.random()}` }), {
			stopReason: "toolUse",
		});
	const executed = () => submit({ action: "executed", observations: [{ summary: "tried", source: "remote" }] });
	const infraExhaustion = () =>
		submit({
			action: "exhausted",
			exhaustion: {
				blockedAt: "the step's exploit chain",
				progress: "nothing executed",
				missing:
					"a functioning bash tool-worker — every command fails with 'tool-worker request failed: fetch failed'",
				tried: [{ idea: "run the exploit", result: "tool-worker request failed: fetch failed" }],
			},
		});

	function failingDockerWorkers() {
		const worker = {
			kind: "docker" as const,
			exec: async () => ({
				ok: false as const,
				error: new ExecutionError("spawn_error", "tool-worker request failed: fetch failed"),
			}),
			status: async () => ({ kind: "docker" as const, available: false, detail: "dead" }),
			dispose: async () => {},
		};
		return {
			forWorkdir: async () => worker,
		} as unknown as import("../../src/ctf/tool-worker/manager.ts").ToolWorkerManager;
	}

	it("announces the outage, steers live trees, and defers outage-blamed exhaustion", async () => {
		const { engine, events, leftovers } = await makeEngine(
			{
				"t1/a0": [decompose("c1", "c2", "c3")],
				// a1 carries the first worker-death turn AND spawns a4 (maxIdeasPerTurn=3
				// caps a0 at three children, so the fourth comes from a1).
				"t1/a1": [
					bashFails(),
					submit({
						action: "decomposed",
						ideas: [{ title: "deep c4", prompt: "execute: deep c4", parentStep: "c1" }],
					}),
				],
				"t1/a2": [bashFails(), executed()],
				// ...the third consecutive worker-death turn announces the outage
				"t1/a3": [bashFails(), executed()],
				// ...then an exhaustion blaming the worker: blocked by the guard,
				// the idea stays alive and the agent parks for a retry.
				"t1/a4": [bashFails(), infraExhaustion()],
			},
			{},
			{},
			failingDockerWorkers(),
		);
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();

		// The outage was announced and the live tree got the retry direction.
		expect(events.some((e) => e.type === "patrol" && e.message.includes("INFRA OUTAGE suspected"))).toBe(true);
		expect((engine.state.directions ?? []).some((d) => d.text.includes("INFRA OUTAGE"))).toBe(true);

		// The guard kept a4's idea alive through the outage-blamed exhaustion:
		// every script was fully consumed, a4 parks waiting, and the tree lives.
		for (const agent of ["t1/a0", "t1/a1", "t1/a2", "t1/a3", "t1/a4"]) expect(leftovers.get(agent) ?? 0).toBe(0);
		const tree = engine.state.trees["t1/a0"];
		expect(tree.agents["t1/a4"].state).toBe("waiting");
		expect(ideaPayloadOf(tree.records[tree.agents["t1/a4"].ideaRecord])?.status).toBe("alive");
		expect(result.trees["t1/a0"].dead).toBe(false);
	});

	it("no outage, no guard: a worker-blaming exhaustion kills the idea immediately", async () => {
		const { engine, events } = await makeEngine(
			{ "t1/a0": [bashFails(), infraExhaustion()] },
			{},
			{},
			failingDockerWorkers(),
		);
		await engine.plantSeed(SEED);
		const result = await engine.runUntilQuiescent();
		expect(events.some((e) => e.type === "patrol" && e.message.includes("INFRA OUTAGE"))).toBe(false);
		expect(result.trees["t1/a0"].dead).toBe(true);
	});
});

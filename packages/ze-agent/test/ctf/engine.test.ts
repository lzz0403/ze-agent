/**
 * engine.test.ts — the §18 engine matrix: decomposition, death percolation,
 * refill caps, forward-only, budget admission, respawn, flag race, quiescence.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner } from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { ideaPayloadOf } from "../../src/ctf/tree/merge.ts";
import { type Budgets, DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import {
	createScriptedModels,
	fauxAssistantMessage,
	fauxToolCall,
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

async function makeEngine(scripts: Record<string, ScriptStep[]>, budgetOverrides: Partial<Budgets> = {}) {
	const budgets: Budgets = { ...DEFAULT_BUDGETS, ...budgetOverrides };
	const store = await BlackboardStore.createRun(worktree, `run-${Math.random().toString(36).slice(2, 8)}`, budgets);
	const { models, model, calls } = createScriptedModels(scripts);
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope: SCOPE,
		skills: [],
		models,
		model,
		budgets,
		systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
	});
	const engine = await Engine.open({ store, runner, budgets, scope: SCOPE, now: () => 5000 });
	return { engine, store, runner, calls };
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
				// refill 1 and refill 2 both produce a new child; each child exhausts
				"t1/a0": [decompose("idea one"), decompose("idea two"), decompose("idea three")],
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
		expect(ideaPayloadOf(tree.records["t1/r1"])?.death?.reason).toContain("refill");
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

describe("flag race (§6, §14.9)", () => {
	it("the first verified flag ends the forest for every tree", async () => {
		const { engine } = await makeEngine(
			{
				"t1/a0": [
					submit({
						action: "flag",
						solutionProof: {
							source: "remote",
							target: "https://target.htb",
							command: "curl https://target.htb/admin",
							candidateFlag: "flag{real-flag-123}",
							observation: "server answered flag{real-flag-123}",
						},
					}),
				],
				"t2/a0": [submit({ action: "executed" })],
			},
			{ maxConcurrentAgents: 1 }, // deterministic: t1 runs, flags, halts before t2
		);
		await engine.plantSeed(SEED);
		await engine.plantSeed({ title: "second starting point", prompt: "elsewhere" });
		const result = await engine.runUntilQuiescent();

		expect(result.flag).toBe("flag{real-flag-123}");
		expect(engine.state.flag).toBe("flag{real-flag-123}");
		// t2 never got to run — halted before its first turn
		expect(engine.state.trees["t2/a0"].agents["t2/a0"].state).toBe("waiting");
	});

	it("a placeholder flag does not end the forest (§17)", async () => {
		const { engine } = await makeEngine({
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

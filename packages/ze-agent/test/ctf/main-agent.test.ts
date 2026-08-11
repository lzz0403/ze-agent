/**
 * main-agent.test.ts — the F4 main agent (§3.1, §7, §14.17) plus the F11
 * §13.10.5 Scout → Router phase controller: seed validation, priority
 * truncation with leftover retention, patrol-decision parsing, the forest
 * digest, the bash timeout clamp, and the harness-level turn contract
 * (offline scripted model).
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import {
	clampScoutBashTimeout,
	forestDigest,
	MainAgent,
	normalizeSeeds,
	parsePatrolDecision,
	selectSeeds,
} from "../../src/ctf/main-agent.ts";
import { killIdea } from "../../src/ctf/tree/death.ts";
import { mergeRecords } from "../../src/ctf/tree/merge.ts";
import { type Budgets, DEFAULT_BUDGETS, type Forest, type SeedProposal } from "../../src/ctf/tree/types.ts";
import {
	createScriptedModels,
	fauxAssistantMessage,
	fauxToolCall,
	lastPromptText,
	prose,
	type ScriptContext,
	type ScriptStep,
	submit,
} from "./fakes.ts";
import { makeIdeaRecord, makeTree } from "./tree/helpers.ts";

const SCOPE: ConfirmedScope = {
	category: "web",
	description: "Probe the authorized web target",
	target: "https://target.htb",
	allowed: [],
	constraints: [],
};

function seed(title: string, priority: number, prompt = `probe: ${title}`): SeedProposal {
	return { title, prompt, rationale: `why ${title}`, expectedObservation: `see ${title}`, priority };
}

// ---------------------------------------------------------------------------
// normalizeSeeds / selectSeeds (§3.1)
// ---------------------------------------------------------------------------

describe("normalizeSeeds (untrusted output, §17)", () => {
	it("rejects a payload without the seeds array", () => {
		expect(normalizeSeeds(undefined).seeds).toHaveLength(0);
		expect(normalizeSeeds({}).rejected[0]).toContain("seeds array");
		expect(normalizeSeeds({ seeds: "nope" }).seeds).toHaveLength(0);
	});

	it("keeps valid entries and rejects malformed ones without dropping them", () => {
		const { seeds, rejected } = normalizeSeeds({
			seeds: [
				{ title: "  dir leak  ", prompt: " probe /.git ", rationale: "r", expectedObservation: "e", priority: 9 },
				{ title: "no priority", prompt: "p", rationale: "r", expectedObservation: "e" },
				{ title: "", prompt: "p", rationale: "r", expectedObservation: "e", priority: 1 },
				{ title: "bad priority", prompt: "p", rationale: "r", expectedObservation: "e", priority: Number.NaN },
				"not-an-object",
			],
		});
		expect(seeds).toHaveLength(1);
		expect(seeds[0]).toEqual({
			title: "dir leak",
			prompt: "probe /.git",
			rationale: "r",
			expectedObservation: "e",
			priority: 9,
		});
		expect(rejected).toHaveLength(4);
		expect(rejected.join("\n")).toContain("priority");
	});
});

describe("selectSeeds (§3.1 truncation)", () => {
	it("keeps the top maxTrees by priority; ties break by listed order; leftovers kept", () => {
		const seeds = [
			seed("alpha", 5),
			seed("beta", 9),
			seed("gamma", 9), // tie with beta — listed later, loses
			seed("delta", 1),
		];
		const { winners, leftovers } = selectSeeds(seeds, 2);
		expect(winners.map((s) => s.title)).toEqual(["beta", "gamma"]);
		expect(leftovers.map((s) => s.title)).toEqual(["alpha", "delta"]);
	});

	it("dedups by fingerprint keeping the highest-priority copy (§2.1)", () => {
		const seeds = [
			seed("SQL Injection", 7),
			seed("sql injection", 9), // same fingerprint, higher priority
			seed("time-based blind", 3),
		];
		const { winners, leftovers } = selectSeeds(seeds, 4);
		expect(winners.map((s) => s.title)).toEqual(["sql injection", "time-based blind"]);
		expect(winners[0].priority).toBe(9); // the higher-priority copy survived
		expect(leftovers).toHaveLength(0); // duplicates are removed, not kept over
	});

	it("truncates to maxTrees even when more unique seeds remain", () => {
		const seeds = [seed("a", 1), seed("b", 2), seed("c", 3), seed("d", 4)];
		const { winners, leftovers } = selectSeeds(seeds, 1);
		expect(winners.map((s) => s.title)).toEqual(["d"]);
		expect(leftovers.map((s) => s.title)).toEqual(["c", "b", "a"]);
	});
});

// ---------------------------------------------------------------------------
// parsePatrolDecision (§7)
// ---------------------------------------------------------------------------

describe("parsePatrolDecision (§7)", () => {
	it("returns undefined for non-object payloads", () => {
		expect(parsePatrolDecision(undefined)).toBeUndefined();
		expect(parsePatrolDecision([1, 2])).toBeUndefined();
	});

	it("parses a full decision: wakes, leftover and new-seed plants, finish, note", () => {
		const parsed = parsePatrolDecision({
			wakes: ["t1/a2", " t2/a0 "],
			plants: [
				{ leftover: 1 },
				{ seed: { title: "fresh", prompt: "p", rationale: "r", expectedObservation: "e", priority: 4 } },
			],
			finish: true,
			note: "forest looks tired",
		});
		expect(parsed?.decision.wakes).toEqual(["t1/a2", "t2/a0"]);
		expect(parsed?.decision.plants[0]).toEqual({ kind: "leftover", index: 1 });
		expect(parsed?.decision.plants[1]).toMatchObject({ kind: "new", seed: { title: "fresh", priority: 4 } });
		expect(parsed?.decision.finish).toBe(true);
		expect(parsed?.decision.note).toBe("forest looks tired");
	});

	it("drops invalid entries without dropping valid ones", () => {
		const parsed = parsePatrolDecision({
			wakes: ["t1/a0", 42, ""],
			plants: [
				{ leftover: -1 },
				{ leftover: "x" },
				{ seed: { title: "", prompt: "p", priority: 1 } },
				{},
				{ leftover: 0 },
			],
			note: 7,
		});
		expect(parsed?.decision.wakes).toEqual(["t1/a0"]);
		expect(parsed?.decision.plants).toEqual([{ kind: "leftover", index: 0 }]);
		expect(parsed?.decision.finish).toBe(false);
		expect(parsed?.decision.note).toBeUndefined();
		expect(parsed?.rejected.length).toBeGreaterThanOrEqual(5);
	});

	it("an empty decision is valid (do nothing this tick)", () => {
		const parsed = parsePatrolDecision({});
		expect(parsed?.decision).toEqual({ wakes: [], plants: [], finish: false });
	});
});

// ---------------------------------------------------------------------------
// forestDigest (§7)
// ---------------------------------------------------------------------------

describe("forestDigest (§7)", () => {
	function makeForestFixture(): Forest {
		let tree = makeTree(); // newest record ts=1000; all agents waiting
		tree = killIdea(tree, "t1/r2", { reason: "WAF on every encoding", evidence: ["t1/r90"], at: 2000 });
		// an untried idea (alive, never spawned) and a blocked agent
		tree = mergeRecords(tree, [
			makeIdeaRecord("t1/r8", "t1/a0", ["t1/a0"], "Probe the login parameter surface", "second-order injection", {
				ts: 3000,
			}),
		]);
		tree = {
			...tree,
			agents: { ...tree.agents, "t1/a2": { ...tree.agents["t1/a2"], state: "failed" } },
		};
		return {
			runID: "run",
			trees: { "t1/a0": tree },
			budgets: DEFAULT_BUDGETS,
			leftoverSeeds: [seed("leftover-one", 6), seed("leftover-two", 2)],
		};
	}

	it("carries budgets, leftovers with indices, stall and wake suggestion, blocked agents, dead and untried ideas", () => {
		const forest = makeForestFixture();
		const digest = forestDigest(forest, 3000 + 121 * 1000, 120);
		expect(digest).toContain(
			`budgets: trees 1/${DEFAULT_BUDGETS.maxTrees}, agents 3/${DEFAULT_BUDGETS.maxTotalNodes}`,
		);
		expect(digest).toContain('[0] (priority 6) "leftover-one"');
		expect(digest).toContain('[1] (priority 2) "leftover-two"');
		expect(digest).toContain("STALLED — suggested wake target: t1/a0");
		expect(digest).toContain(
			'BLOCKED agent t1/a2 (0 consecutive failures) — "time-based blind injection"; may be woken',
		);
		expect(digest).toContain('"error-based injection" — WAF on every encoding');
		expect(digest).toContain('t1/r8 "second-order injection"'); // untried section
		expect(digest).toContain("untried ideas");
	});

	it("marks archived trees and is never stalled for them", () => {
		let tree = makeTree();
		tree = killIdea(tree, "t1/r2", { reason: "x", evidence: [], at: 1 });
		tree = killIdea(tree, "t1/r3", { reason: "x", evidence: [], at: 2 });
		tree = killIdea(tree, "t1/r1", { reason: "x", evidence: [], at: 3 });
		const forest: Forest = {
			runID: "run",
			trees: { "t1/a0": { ...tree, archived: true } },
			budgets: DEFAULT_BUDGETS,
		};
		const digest = forestDigest(forest, 1000 + 9999 * 1000, 120);
		expect(digest).toContain("t1/a0 — ARCHIVED");
		expect(digest).not.toContain("STALLED");
	});

	it("renders per-tree slot occupancy and the claimed attack surface (F14)", () => {
		const forest: Forest = {
			...makeForestFixture(),
			flagSlots: [
				{
					slot: "flag1",
					flag: "flag{a}",
					tree: "t1/a0",
					recordId: "t1/r9",
					target: "https://target.htb",
					port: "8080",
					service: "http",
					vuln: "sqli",
					at: 2500,
				},
			],
			pendingFlags: [
				{
					recordId: "t1/r10",
					tree: "t1/a0",
					candidateFlag: "flag{b}",
					command: "curl proof",
					slot: "flag2",
					target: "10.0.0.2",
					at: 2600,
				},
			],
		};
		const digest = forestDigest(forest, 3000 + 121 * 1000, 120, 2);
		expect(digest).toContain("t1/a0: flag1: \"flag{a}\"; flag2: open");
		expect(digest).toContain("claimed attack surface");
		expect(digest).toContain('claimed: https://target.htb:8080 http sqli — flag "flag{a}" by t1/a0');
		// missing context segments are omitted, not rendered as holes
		expect(digest).toContain('claimed: 10.0.0.2 — pending "flag{b}" by t1/a0');
	});
});

// ---------------------------------------------------------------------------
// MainAgent harness (scripted model, offline)
// ---------------------------------------------------------------------------

const SCOUT_TOOL_NAMES = ["bash", "read", "write", "edit", "save_artifact", "load_skill", "submit_seeds"];

/** A valid single-seed payload for the scripted submit_seeds call. */
const VALID_SEEDS = {
	seeds: [{ title: "dir leak", prompt: "probe /.git/", rationale: "r", expectedObservation: "e", priority: 9 }],
};

function toolNames(call: ScriptContext | undefined): string[] {
	return call?.tools?.map((tool) => tool.name) ?? [];
}

describe("MainAgent harness (§14.12 mechanics, §13.10.5 phases)", () => {
	let worktree: string;

	beforeEach(async () => {
		worktree = await mkdtemp(join(tmpdir(), "ze-f4-main-"));
	});

	afterEach(async () => {
		await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	function makeMainAgent(scripts: Parameters<typeof createScriptedModels>[0], budgetOverrides: Partial<Budgets> = {}) {
		const { models, model, calls } = createScriptedModels(scripts);
		const mainAgent = new MainAgent({
			worktree,
			runDir: join(worktree, "run"),
			scope: SCOPE,
			skills: [],
			models,
			model,
			budgets: { ...DEFAULT_BUDGETS, ...budgetOverrides },
		});
		return { mainAgent, calls };
	}

	it("a valid Scout submit_seeds ends seed generation without a Router pass", async () => {
		const { mainAgent, calls } = makeMainAgent({
			main: [
				submit(
					{
						seeds: [
							...VALID_SEEDS.seeds,
							{ title: "broken", prompt: "p" }, // missing priority — rejected
						],
					},
					"submit_seeds",
				),
			],
		});
		const result = await mainAgent.generateSeeds();
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		expect(result?.rejected).toHaveLength(1);
		expect(calls.get("main")).toHaveLength(1); // Scout submitted — Router never ran
		const call = calls.get("main")?.[0];
		expect(toolNames(call)).toEqual(SCOUT_TOOL_NAMES);
		expect(lastPromptText(call!)).toContain("Scout the challenge");
		expect(call?.systemPrompt).toContain("perform initial reconnaissance");
		expect(call?.systemPrompt).toContain("Probe the authorized web target");
		await mainAgent.shutdown();
	});

	it("a Scout pass that ends clean without seeds enters the submit-only Router (same session)", async () => {
		const { mainAgent, calls } = makeMainAgent({
			main: [prose(), submit(VALID_SEEDS, "submit_seeds")],
		});
		const result = await mainAgent.generateSeeds();
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		expect(calls.get("main")).toHaveLength(2);
		const [scoutCall, routerCall] = calls.get("main")!;
		expect(toolNames(scoutCall)).toEqual(SCOUT_TOOL_NAMES);
		expect(toolNames(routerCall)).toEqual(["submit_seeds"]); // no bash/read/write/edit/save/load
		expect(lastPromptText(routerCall)).toContain("Reconnaissance is over");
		await mainAgent.shutdown();
	});

	it("the Scout tool-call cap terminates the pass and enters the Router", async () => {
		const { mainAgent, calls } = makeMainAgent(
			{
				main: [
					submit({ command: "echo one" }, "bash"),
					submit({ command: "echo two" }, "bash"), // 2nd nonterminal tool result — cap hit
					submit(VALID_SEEDS, "submit_seeds"),
				],
			},
			{ mainReconMaxToolCalls: 2 },
		);
		const result = await mainAgent.generateSeeds();
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		const mainCalls = calls.get("main")!;
		expect(mainCalls).toHaveLength(3); // two Scout model calls, one Router call
		expect(toolNames(mainCalls[0])).toEqual(SCOUT_TOOL_NAMES);
		expect(toolNames(mainCalls[2])).toEqual(["submit_seeds"]);
		expect(lastPromptText(mainCalls[2])).toContain("Reconnaissance is over");
		await mainAgent.shutdown();
	});

	it("the strict retry is Router-only and never restores the reconnaissance tools", async () => {
		const { mainAgent, calls } = makeMainAgent({ main: [submit(VALID_SEEDS, "submit_seeds")] });
		const result = await mainAgent.generateSeeds({ strict: true });
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		expect(calls.get("main")).toHaveLength(1); // no Scout pass at all
		const call = calls.get("main")?.[0];
		expect(toolNames(call)).toEqual(["submit_seeds"]);
		expect(lastPromptText(call!)).toContain("previous answer produced no valid seeds");
		await mainAgent.shutdown();
	});

	it("a user direction starts a fresh bounded Scout pass, with the strict Router as fallback", async () => {
		const { mainAgent, calls } = makeMainAgent({
			main: [prose(), submit(VALID_SEEDS, "submit_seeds")],
		});
		const result = await mainAgent.generateSeeds({ strict: true, direction: "focus on the JWT cookie" });
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		const [scoutCall, routerCall] = calls.get("main")!;
		expect(toolNames(scoutCall)).toEqual(SCOUT_TOOL_NAMES); // direction re-opens a Scout pass
		expect(lastPromptText(scoutCall)).toContain("focus on the JWT cookie");
		expect(toolNames(routerCall)).toEqual(["submit_seeds"]);
		expect(lastPromptText(routerCall)).toContain("focus on the JWT cookie");
		expect(lastPromptText(routerCall)).toContain("previous answer produced no valid seeds");
		await mainAgent.shutdown();
	});

	it("the Scout wall clock bounds a still-running tool, then the Router completes", async () => {
		// `sleep` works in Git Bash and PowerShell alike (same pattern as the
		// engine concurrency tests). The 5s sleep carries no timeout of its
		// own, so only the Scout bounds (bash clamp to the remaining wall time
		// + the abort backstop) can end it: without them this pass takes ≥5s.
		const sleepOnce: ScriptStep = () =>
			fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 5" }, { id: "sleep-1" }), {
				stopReason: "toolUse",
			});
		// Works under either abort semantic: if the aborted turn's loop
		// continues, the scripted model answers prose (ending the Scout clean);
		// if the turn ended at the abort, this is already the Router call.
		const proseOrSubmit: ScriptStep = (ctx) =>
			toolNames(ctx).includes("bash") ? prose()(ctx) : submit(VALID_SEEDS, "submit_seeds")(ctx);
		const { mainAgent, calls } = makeMainAgent(
			{ main: [sleepOnce, proseOrSubmit, submit(VALID_SEEDS, "submit_seeds")] },
			{ mainReconTimeoutSec: 1 }, // 1s Scout wall clock; the sleep can never finish
		);
		const startedAt = performance.now();
		const result = await mainAgent.generateSeeds();
		const elapsedMs = performance.now() - startedAt;
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		expect(elapsedMs).toBeLessThan(4000); // an unbounded sleep would take ≥5s
		const mainCalls = calls.get("main")!;
		expect(toolNames(mainCalls[0])).toEqual(SCOUT_TOOL_NAMES);
		expect(toolNames(mainCalls[mainCalls.length - 1])).toEqual(["submit_seeds"]);
		await mainAgent.shutdown();
	});

	it("patrol exposes only patrol_decision, and a later Scout re-activates the recon tools", async () => {
		const { mainAgent, calls } = makeMainAgent({
			main: [
				submit({ wakes: ["t1/a1"], plants: [{ leftover: 0 }] }, "patrol_decision"),
				submit(VALID_SEEDS, "submit_seeds"),
			],
		});
		const parsed = await mainAgent.patrolDecision("## Forest digest\n(synthetic)");
		expect(parsed?.decision.wakes).toEqual(["t1/a1"]);
		expect(parsed?.decision.plants).toEqual([{ kind: "leftover", index: 0 }]);
		expect(toolNames(calls.get("main")?.[0])).toEqual(["patrol_decision"]);

		const result = await mainAgent.generateSeeds();
		expect(result?.seeds.map((s) => s.title)).toEqual(["dir leak"]);
		expect(toolNames(calls.get("main")?.[1])).toEqual(SCOUT_TOOL_NAMES);
		await mainAgent.shutdown();
	});

	it("a patrol turn answered with the wrong tool is a failed turn (undefined)", async () => {
		const { mainAgent } = makeMainAgent({ main: [submit({ seeds: [] }, "submit_seeds")] });
		expect(await mainAgent.patrolDecision("digest")).toBeUndefined();
		await mainAgent.shutdown();
	});

	it("generateSeeds returns undefined when neither phase submits", async () => {
		const { mainAgent, calls } = makeMainAgent({ main: [prose(), prose()] });
		expect(await mainAgent.generateSeeds()).toBeUndefined();
		expect(calls.get("main")).toHaveLength(2); // Scout prose, then Router prose
		await mainAgent.shutdown();
	});
});

// ---------------------------------------------------------------------------
// clampScoutBashTimeout (§13.10.5) — pure
// ---------------------------------------------------------------------------

describe("clampScoutBashTimeout (§13.10.5)", () => {
	it("passes a reasonable request through untouched", () => {
		expect(clampScoutBashTimeout(30, 90, 120)).toBe(30);
		expect(clampScoutBashTimeout(0.5, 90)).toBe(0.5);
	});

	it("clamps an excessive or absent request to the command cap", () => {
		expect(clampScoutBashTimeout(300, 90, 120)).toBe(90);
		expect(clampScoutBashTimeout(undefined, 90, 120)).toBe(90);
		expect(clampScoutBashTimeout(undefined, 90)).toBe(90); // outside a Scout pass: cap only
	});

	it("clamps to the remaining Scout time when that is tighter than the cap", () => {
		expect(clampScoutBashTimeout(300, 90, 30)).toBe(30);
		expect(clampScoutBashTimeout(undefined, 90, 30)).toBe(30);
	});

	it("always returns a finite positive number (validateTimeout rejects the rest)", () => {
		expect(clampScoutBashTimeout(undefined, 90, 0.2)).toBe(1); // remaining clamps up to 1s
		expect(clampScoutBashTimeout(Number.NaN, 90)).toBe(90);
		expect(clampScoutBashTimeout(-5, 90)).toBe(90);
		expect(clampScoutBashTimeout(Number.POSITIVE_INFINITY, 90, 10)).toBe(10);
	});
});

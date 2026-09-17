/**
 * engine-patrol.test.ts — the F4 main-agent loop (§3.1, §7, §5.4, §5.6,
 * §14.11, §14.16, §14.17, §14.19): seed truncation, stall detection and wake
 * targeting, leftover planting, tree archiving, revival accept/reject,
 * ask-user-on-empty-seeds, and the cancel-during-patrol leak test. All
 * offline: scripted models drive both the tree agents and the main agent.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner } from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine, type EngineEvent, type OrchestrationMode } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { MainAgent } from "../../src/ctf/main-agent.ts";
import { ideaPayloadOf } from "../../src/ctf/tree/merge.ts";
import { type Budgets, DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import { createScriptedModels, lastPromptText, providerError, type ScriptStep, submit } from "./fakes.ts";

const SCOPE: ConfirmedScope = {
	category: "web",
	description: "Probe the authorized web target",
	target: "https://target.htb",
	allowed: [],
	constraints: [],
};

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f4-patrol-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function waitFor(cond: () => boolean, timeoutMs = 8000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (cond()) return;
		if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

interface Rig {
	engine: Engine;
	mainAgent: MainAgent;
	store: BlackboardStore;
	calls: Map<string, { systemPrompt?: string; messages: readonly unknown[] }[]>;
	events: EngineEvent[];
	ctl: AbortController;
	setNow: (ms: number) => void;
}

async function makeRig(
	scripts: Record<string, ScriptStep[]>,
	budgetOverrides: Partial<Budgets> = {},
	options: { now?: number; scopeOverrides?: Partial<ConfirmedScope>; orchestrationMode?: OrchestrationMode } = {},
): Promise<Rig> {
	const scope: ConfirmedScope = { ...SCOPE, ...options.scopeOverrides };
	const budgets: Budgets = { ...DEFAULT_BUDGETS, ...budgetOverrides };
	const store = await BlackboardStore.createRun(worktree, `run-${Math.random().toString(36).slice(2, 8)}`, budgets);
	const { models, model, calls } = createScriptedModels(scripts);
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
	const mainAgent = new MainAgent({
		worktree,
		runDir: store.run.runDir,
		scope,
		skills: [],
		models,
		model,
		budgets,
	});
	const events: EngineEvent[] = [];
	let now = options.now ?? 5000;
	const engine = await Engine.open({
		store,
		runner,
		budgets,
		scope,
		...(options.orchestrationMode !== undefined ? { orchestrationMode: options.orchestrationMode } : {}),
		now: () => now,
		onEvent: (e) => events.push(e),
	});
	return {
		engine,
		mainAgent,
		store,
		calls,
		events,
		ctl: new AbortController(),
		setNow: (ms) => {
			now = ms;
		},
	};
}

// -- scripted steps ----------------------------------------------------------
//
// NOTE on step counts: every patrol tick consumes one scripted "main" step,
// so scripts carry a large stock of patrol steps (a run-out makes the patrol
// turn fail — a silent no-op tick — and the decision under test never lands).

function seedProposalsPayload(...entries: [title: string, priority: number][]): Record<string, unknown> {
	return {
		seeds: entries.map(([title, priority]) => ({
			title,
			prompt: `probe: ${title}`,
			rationale: `why ${title}`,
			expectedObservation: `see ${title}`,
			priority,
		})),
	};
}

const executedOnce: ScriptStep = submit({ action: "executed", observations: [{ summary: "ok", source: "tool" }] });

const exhausted: ScriptStep = submit({
	action: "exhausted",
	exhaustion: {
		blockedAt: "dead end",
		progress: "mapped the surface",
		missing: "nothing left to try",
		tried: [{ idea: "x", result: "no" }],
	},
});

// ---------------------------------------------------------------------------

describe("seed phase (§3.1)", () => {
	it("focused mode folds every ranked direction into exactly one primary tree", async () => {
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed B", 3], ["seed A", 9], ["seed C", 6]), "submit_seeds"),
					...Array.from({ length: 100 }, () => submit({}, "patrol_decision")),
				],
				"t1/a0": [executedOnce],
			},
			{ maxTrees: 6 },
			{ orchestrationMode: "focused" },
		);

		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		await waitFor(() => (rig.calls.get("t1/a0") ?? []).length === 1);
		rig.ctl.abort();
		await run;

		expect(Object.keys(rig.engine.state.trees)).toEqual(["t1/a0"]);
		expect(rig.engine.state.leftoverSeeds).toEqual([]);
		const rootIdea = ideaPayloadOf(rig.engine.state.trees["t1/a0"].records["t1/r1"]);
		expect(rootIdea?.title).toContain("seed A");
		expect(rootIdea?.prompt).toContain("1. seed A");
		expect(rootIdea?.prompt).toContain("2. seed C");
		expect(rootIdea?.prompt).toContain("3. seed B");
	});

	it("truncates winners by priority and keeps leftovers on the run record", async () => {
		const rig = await makeRig(
			{
				main: [
					submit(
						seedProposalsPayload(["seed S5", 5], ["seed S9", 9], ["seed S8", 8], ["seed S7", 7], ["seed S6", 6]),
						"submit_seeds",
					),
					// patrol turns: stay silent until the test aborts the run
					...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
				],
				"t1/a0": [executedOnce],
				"t2/a0": [executedOnce],
			},
			{ maxTrees: 2 },
		);

		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		await waitFor(() => (rig.calls.get("t1/a0") ?? []).length === 1 && (rig.calls.get("t2/a0") ?? []).length === 1);
		await waitFor(() => rig.events.some((e) => e.type === "seeds"));
		rig.ctl.abort();
		const result = await run;

		expect(result.end).toBe("aborted");
		expect(Object.keys(result.trees).sort()).toEqual(["t1/a0", "t2/a0"]);
		// winners in priority order: S9 -> t1, S8 -> t2
		expect(ideaPayloadOf(rig.engine.state.trees["t1/a0"].records["t1/r1"])?.title).toBe("seed S9");
		expect(ideaPayloadOf(rig.engine.state.trees["t2/a0"].records["t2/r1"])?.title).toBe("seed S8");
		// leftovers kept in priority order, persisted on the run record
		expect((rig.engine.state.leftoverSeeds ?? []).map((s) => s.title)).toEqual(["seed S7", "seed S6", "seed S5"]);
		const reloaded = await rig.store.loadForest();
		expect((reloaded.leftoverSeeds ?? []).map((s) => s.title)).toEqual(["seed S7", "seed S6", "seed S5"]);
	});
});

// ---------------------------------------------------------------------------

describe("patrol: stall detection and wake targeting (§7)", () => {
	it("the digest suggests the deepest waiting agent; the wake lands on it", async () => {
		let sawStallDigest = false;
		let woke = false;
		const patrolStep: ScriptStep = (ctx) => {
			const prompt = lastPromptText(ctx);
			if (!woke && prompt.includes("STALLED") && prompt.includes("suggested wake target: t1/a1")) {
				sawStallDigest = true;
				woke = true;
				return submit({ wakes: ["t1/a1"] }, "patrol_decision")(ctx);
			}
			return submit({}, "patrol_decision")(ctx);
		};
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
					...Array.from({ length: 300 }, () => patrolStep),
				],
				"t1/a0": [
					submit({
						action: "decomposed",
						ideas: [{ title: "error-based injection", prompt: "probe with quotes", parentStep: "seed A" }],
					}),
				],
				"t1/a1": [executedOnce, executedOnce],
			},
			{ patrolIntervalSec: 60 },
			{ now: 1_000_000 },
		);

		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		// let the tree finish its initial turns AND merge their records (the
		// merge stamps records with now() — aging before it lands would stamp
		// them with the aged clock and the tree would never look stalled)
		await waitFor(() => (rig.calls.get("t1/a1") ?? []).length === 1);
		await waitFor(() => Object.keys(rig.engine.state.trees["t1/a0"]?.records ?? {}).length === 3);
		rig.setNow(1_000_000 + 61_000);
		// the stall wake lands on t1/a1 (deepest waiting agent), not the root
		await waitFor(() => (rig.calls.get("t1/a1") ?? []).length === 2);
		const wakePrompt = lastPromptText(rig.calls.get("t1/a1")![1]);
		expect(wakePrompt).toContain("Wake from the patrol");
		expect(sawStallDigest).toBe(true);
		expect(rig.events.some((e) => e.type === "wake" && e.message.includes("t1/a1"))).toBe(true);
		rig.ctl.abort();
		expect((await run).end).toBe("aborted");
	});
});

// ---------------------------------------------------------------------------

describe("patrol: planting, archiving, finish (§3.1, §5.4, §14.11)", () => {
	it("archives dead trees, plants leftovers, and ends when the main agent declines", async () => {
		let plantedB = false;
		const patrolStep: ScriptStep = (ctx) => {
			const prompt = lastPromptText(ctx);
			if (!plantedB && prompt.includes("t1/a0 — ARCHIVED") && prompt.includes('[0] (priority 8) "seed B"')) {
				plantedB = true;
				return submit({ plants: [{ leftover: 0 }] }, "patrol_decision")(ctx);
			}
			if (plantedB && prompt.includes("t2/a0 — ARCHIVED")) {
				return submit({ finish: true }, "patrol_decision")(ctx);
			}
			return submit({}, "patrol_decision")(ctx);
		};
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9], ["seed B", 8]), "submit_seeds"),
					...Array.from({ length: 300 }, () => patrolStep),
				],
				"t1/a0": [exhausted],
				"t2/a0": [exhausted],
			},
			{ maxTrees: 1 },
		);

		const result = await rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });

		expect(result.end).toBe("finished");
		expect(plantedB).toBe(true);
		expect(Object.keys(result.trees).sort()).toEqual(["t1/a0", "t2/a0"]);
		expect(result.trees["t1/a0"].dead).toBe(true);
		expect(result.trees["t2/a0"].dead).toBe(true);
		// archiving persisted (blackboard flips read-only) and leftovers were consumed
		expect(rig.engine.state.trees["t1/a0"].archived).toBe(true);
		expect(rig.engine.state.trees["t2/a0"].archived).toBe(true);
		expect(rig.engine.state.leftoverSeeds ?? []).toHaveLength(0);
		const reloadedTree = await rig.store.loadTree("t1/a0");
		expect(reloadedTree?.archived).toBe(true);
		const reloadedForest = await rig.store.loadForest();
		expect(reloadedForest.leftoverSeeds ?? []).toHaveLength(0);
		// the event feed carried archive -> plant -> finish in order
		const kinds = rig.events.map((e) => e.type);
		expect(kinds.indexOf("archive")).toBeLessThan(kinds.indexOf("plant"));
		expect(kinds.indexOf("plant")).toBeLessThan(kinds.lastIndexOf("finish"));
	});

	it("discards a permanently refused leftover before deterministic finish", async () => {
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9], ["seed B", 8]), "submit_seeds"),
					...Array.from({ length: 50 }, () => submit({}, "patrol_decision")),
				],
				"t1/a0": [exhausted],
			},
			{ maxTrees: 1, maxTotalNodes: 1 },
		);
		const result = await rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		expect(result.end).toBe("finished");
		expect(rig.engine.state.leftoverSeeds).toEqual([]);
		expect(rig.events.some((event) => event.type === "plant" && event.message.includes("discarded"))).toBe(true);
	});
});

describe("hard-wall termination", () => {
	it("preserves operator abort as the run end and campaign phase", async () => {
		const wallRoot = (seed: string): ScriptStep =>
			submit({
				action: "decomposed",
				observations: [{ summary: "every route returned the same 500 response", source: "remote" }],
				ideas: [{ title: "confirm campaign blocker", prompt: "publish the blocker", parentStep: seed }],
			});
		const wallFact = (tree: string): ScriptStep =>
			submit({
				action: "executed",
				facts: [
					{
						factType: "finding",
						subject: "environmental blocker",
						asset: "target.htb",
						title: "global WAF response",
						category: "global-waf",
						status: "confirmed",
						evidence: [`${tree}/r2`],
					},
				],
			});
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9], ["seed B", 8]), "submit_seeds"),
					...Array.from({ length: 50 }, () => submit({}, "patrol_decision")),
				],
				"t1/a0": [wallRoot("seed A")],
				"t1/a1": [wallFact("t1")],
				"t2/a0": [wallRoot("seed B")],
				"t2/a1": [wallFact("t2")],
			},
			{ maxTrees: 2 },
		);
		const result = await rig.engine.runForest({
			mainAgent: rig.mainAgent,
			signal: rig.ctl.signal,
			tickDelayMs: 15,
			askUser: async () => "abort",
		});
		expect(result.end).toBe("aborted");
		expect(rig.engine.state.campaign?.phase).toBe("aborted");
		await rig.engine.enterTerminalPhase();
		expect(rig.engine.state.campaign?.phase).toBe("aborted");
	});
});

// ---------------------------------------------------------------------------

describe("user-initiated revival (§5.6, §14.19)", () => {
	it("revives a dead seed (un-archiving the tree) and rejects unknown/alive records", async () => {
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9], ["seed B", 8]), "submit_seeds"),
					...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
				],
				"t1/a0": [
					submit({
						action: "decomposed",
						ideas: [{ title: "error-based injection", prompt: "probe with quotes", parentStep: "seed A" }],
					}),
					exhausted, // refill answer: no new idea -> seed dies
					executedOnce, // the revival-resume turn
				],
				"t1/a1": [exhausted],
				"t2/a0": [executedOnce], // stays alive: the forest never auto-finishes
			},
			{ maxTrees: 2 },
		);

		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 25 });
		await waitFor(() => rig.engine.state.trees["t1/a0"]?.dead === true);
		await waitFor(() => rig.engine.state.trees["t1/a0"]?.archived === true);

		// reject: unknown record and alive record
		expect((await rig.engine.revive("t9/r1", "nope")).ok).toBe(false);
		expect((await rig.engine.revive("t2/r1", "alive seed")).ok).toBe(false);
		expect((await rig.engine.revive("t1/r99", "no such record")).ok).toBe(false);

		// accept: the dead seed idea of the archived tree
		const revived = await rig.engine.revive("t1/r1", "new intel: WAF bypass exists");
		expect(revived.ok).toBe(true);
		const tree = rig.engine.state.trees["t1/a0"];
		const idea = ideaPayloadOf(tree.records["t1/r1"]);
		expect(idea?.status).toBe("alive");
		expect(idea?.death?.reason).toBeDefined(); // death kept for history
		expect(idea?.revival).toEqual({ reason: "new intel: WAF bypass exists", by: "user", at: 5000 });
		expect(tree.dead).toBe(false); // un-archived, patrol coverage resumes
		expect(tree.archived).toBe(false);

		// the owner is woken with a revival-resume turn carrying the reason
		await waitFor(() => (rig.calls.get("t1/a0") ?? []).length === 3);
		const resumePrompt = lastPromptText(rig.calls.get("t1/a0")![2]);
		expect(resumePrompt).toContain("The user revived your step");
		expect(resumePrompt).toContain("new intel: WAF bypass exists");

		rig.ctl.abort();
		expect((await run).end).toBe("aborted");
	});
});

// ---------------------------------------------------------------------------

describe("seed-phase failure path (§14.17)", () => {
	it("re-asks once, then asks the user; an empty answer aborts the run", async () => {
		const rig = await makeRig({
			main: [
				submit({ seeds: [] }, "submit_seeds"),
				submit({ seeds: [{ title: "no priority", prompt: "p" }] }, "submit_seeds"),
			],
		});
		const asked: string[] = [];
		const result = await rig.engine.runForest({
			mainAgent: rig.mainAgent,
			signal: rig.ctl.signal,
			tickDelayMs: 15,
			askUser: async (question) => {
				asked.push(question);
				return "";
			},
		});
		expect(result.end).toBe("no-seeds");
		expect(Object.keys(result.trees)).toHaveLength(0);
		expect((rig.calls.get("main") ?? []).length).toBe(2); // initial + strict re-ask
		expect(asked).toHaveLength(1);
		const secondPrompt = lastPromptText(rig.calls.get("main")![1]);
		expect(secondPrompt).toContain("produced no valid seeds"); // the strict re-ask
	});

	it("user direction steers one more generation attempt", async () => {
		let sawDirection = false;
		const directedStep: ScriptStep = (ctx) => {
			const prompt = lastPromptText(ctx);
			if (prompt.includes("probe the backup-file surface")) sawDirection = true;
			return submit(seedProposalsPayload(["backup-file leak", 9]), "submit_seeds")(ctx);
		};
		const rig = await makeRig({
			main: [
				submit({ seeds: [] }, "submit_seeds"),
				submit({ seeds: [] }, "submit_seeds"),
				directedStep,
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		});
		const asked: string[] = [];
		const run = rig.engine.runForest({
			mainAgent: rig.mainAgent,
			signal: rig.ctl.signal,
			tickDelayMs: 15,
			askUser: async (question) => {
				asked.push(question);
				return "probe the backup-file surface";
			},
		});
		await waitFor(() => (rig.calls.get("t1/a0") ?? []).length === 1);
		rig.ctl.abort();
		const result = await run;
		expect(result.end).toBe("aborted");
		expect(sawDirection).toBe(true);
		expect(asked).toHaveLength(1);
		expect(Object.keys(result.trees)).toEqual(["t1/a0"]);
	});
});

describe("mid-run direction reseeding (§14.27)", () => {
	it("uses an operator direction for one new main-agent seed pass", async () => {
		const adaptiveMain: ScriptStep = (ctx) =>
			lastPromptText(ctx).includes("User direction")
				? submit(seedProposalsPayload(["directed alternate surface", 9]), "submit_seeds")(ctx)
				: submit({}, "patrol_decision")(ctx);
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["initial surface", 9]), "submit_seeds"),
					...Array.from({ length: 300 }, () => adaptiveMain),
				],
				"t1/a0": [executedOnce, executedOnce],
				"t2/a0": [executedOnce],
			},
			{ maxTrees: 2 },
		);
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		await waitFor(() => Object.keys(rig.engine.state.trees).length === 1);
		expect(await rig.engine.steer("probe the alternate administration surface")).toMatchObject({ ok: true });
		await waitFor(
			() =>
				Object.keys(rig.engine.state.trees).length === 2 && rig.engine.state.directions?.[0].seededAt !== undefined,
		);
		rig.ctl.abort();
		expect((await run).end).toBe("aborted");
	});
});

// ---------------------------------------------------------------------------

describe("cancel during patrol (§7, §14.16 — no leaks)", () => {
	it("aborting mid-patrol resolves promptly, aborts every harness, and schedules nothing further", async () => {
		const rig = await makeRig({
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		});
		const mainAgent = rig.mainAgent;
		// a long inter-tick sleep: the abort lands while the patrol is asleep
		const run = rig.engine.runForest({ mainAgent, signal: rig.ctl.signal, tickDelayMs: 30_000 });
		await waitFor(() => (rig.calls.get("main") ?? []).length >= 2); // seed turn + first patrol turn
		await waitFor(() => (rig.calls.get("t1/a0") ?? []).length === 1);

		const before = new Map([...rig.calls.entries()].map(([id, list]) => [id, list.length]));
		const started = Date.now();
		rig.ctl.abort();
		const result = await run;
		expect(Date.now() - started).toBeLessThan(2000); // no hang on the 30s sleep
		expect(result.end).toBe("aborted");

		// nothing runs after the abort — no harness leaks, no late turns
		await new Promise((resolve) => setTimeout(resolve, 50));
		for (const [id, count] of before) {
			expect((rig.calls.get(id) ?? []).length).toBe(count);
		}
		// the engine is shut down: revival and quiescence behave terminally
		expect((await rig.engine.revive("t1/r1", "too late")).ok).toBe(false);
	});
});

// ---------------------------------------------------------------------------

describe("flag end (§6, §14.9/F12)", () => {
	const realProof = {
		source: "remote",
		target: "https://target.htb",
		command: "curl https://target.htb/admin",
		candidateFlag: "flag{real-flag-123}",
		observation: "server answered flag{real-flag-123}",
	};

	it("a gate-passed flag pends; runForest ends with end 'flag' only after the operator confirms", async () => {
		const rig = await makeRig({
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [submit({ action: "flag", solutionProof: realProof })],
		});
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });

		// the deterministic gate alone never ends the run anymore
		await waitFor(() => (rig.engine.state.pendingFlags ?? []).length === 1);
		expect(rig.engine.state.flag).toBeUndefined();

		const recordId = rig.engine.state.pendingFlags![0].recordId;
		expect((await rig.engine.confirmFlag(recordId)).ok).toBe(true);
		const result = await run;
		expect(result.end).toBe("flag");
		expect(result.flag).toBe("flag{real-flag-123}");
	});

	it("finish is refused while a candidate awaits the operator", async () => {
		const finishWhenPending: ScriptStep = (ctx) => {
			const prompt = lastPromptText(ctx);
			if (prompt.includes("PENDING")) return submit({ finish: true }, "patrol_decision")(ctx);
			return submit({}, "patrol_decision")(ctx);
		};
		const rig = await makeRig({
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => finishWhenPending),
			],
			"t1/a0": [submit({ action: "flag", solutionProof: realProof })],
		});
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });

		// the main agent sees the queue in the digest and tries to finish — refused
		await waitFor(() => (rig.engine.state.pendingFlags ?? []).length === 1);
		await waitFor(() =>
			rig.events.some((e) => e.type === "finish" && e.message.includes("awaits operator confirmation")),
		);
		expect(rig.engine.state.flag).toBeUndefined();

		// only the operator's decision releases the run
		expect((await rig.engine.confirmFlag(rig.engine.state.pendingFlags![0].recordId)).ok).toBe(true);
		const result = await run;
		expect(result.end).toBe("flag");
	});

	it("multi-slot (F14): runForest ends with end 'flag' only when every tree's slots are confirmed", async () => {
		const slotProof = (slot: string, flag: string) => ({
			source: "remote",
			target: "https://target.htb",
			command: `curl https://target.htb/proof-${flag}`,
			candidateFlag: flag,
			observation: `server answered ${flag}`,
			slot,
		});
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9], ["seed B", 8]), "submit_seeds"),
					...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
				],
				// F14: every flag turn queues a continuation wake; pad plain steps.
				"t1/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{one}") }),
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{two}") }),
					executedOnce,
				],
				"t2/a0": [
					submit({ action: "flag", solutionProof: slotProof("flag1", "flag{three}") }),
					submit({ action: "flag", solutionProof: slotProof("flag2", "flag{four}") }),
					executedOnce,
				],
			},
			{ maxTrees: 2 },
			{ scopeOverrides: { flagCount: 2 } },
		);
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });

		// partial confirmations fill per-tree slots — the run keeps going
		await waitFor(() => (rig.engine.state.pendingFlags ?? []).length === 4);
		const confirm = async (tree: string, slot: string) => {
			const recordId = rig.engine.state.pendingFlags!.find(
				(entry) => entry.tree === tree && entry.slot === slot,
			)!.recordId;
			expect((await rig.engine.confirmFlag(recordId)).ok).toBe(true);
		};
		await confirm("t1/a0", "flag1");
		expect(rig.engine.state.flag).toBeUndefined();
		expect(rig.engine.state.flagSlots).toHaveLength(1);
		await waitFor(() => rig.events.some((e) => e.type === "flag" && e.message.includes("forest 0/2 trees complete")));
		await confirm("t1/a0", "flag2"); // t1 complete — t2 is not
		await waitFor(() => rig.events.some((e) => e.type === "flag" && e.message.includes("forest 1/2 trees complete")));
		expect(rig.events.some((e) => e.type === "flag" && e.message.includes("the run ends"))).toBe(false);
		await confirm("t2/a0", "flag1"); // queue drains but t2 stays incomplete — still no halt
		expect(rig.events.some((e) => e.type === "flag" && e.message.includes("the run ends"))).toBe(false);

		// the last open slot of the last tree halts and classifies as a flag end
		await confirm("t2/a0", "flag2");
		const result = await run;
		expect(result.end).toBe("flag");
		expect(rig.engine.state.flagSlots).toHaveLength(4);
	});

	it("an exhausted finish notes the per-tree slot progress (F14)", async () => {
		const patrolStep: ScriptStep = (ctx) => {
			const prompt = lastPromptText(ctx);
			if (prompt.includes("t1/a0 — DEAD") || prompt.includes("t1/a0 — ARCHIVED")) {
				return submit({ finish: true }, "patrol_decision")(ctx);
			}
			return submit({}, "patrol_decision")(ctx);
		};
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
					...Array.from({ length: 300 }, () => patrolStep),
				],
				"t1/a0": [
					submit({
						action: "flag",
						solutionProof: {
							source: "remote",
							target: "https://target.htb",
							command: "curl https://target.htb/proof",
							candidateFlag: "flag{one}",
							observation: "server answered flag{one}",
							slot: "flag1",
						},
					}),
					exhausted, // the continuation wake turn — the tree dies
				],
			},
			{},
			{ scopeOverrides: { flagCount: 2 } },
		);
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		// the candidate pends; the operator confirms slot flag1 of t1 (1/2)
		await waitFor(() => (rig.engine.state.pendingFlags ?? []).length === 1);
		expect((await rig.engine.confirmFlag(rig.engine.state.pendingFlags![0].recordId)).ok).toBe(true);

		const result = await run;
		expect(result.end).toBe("finished");
		expect(rig.events.some((e) => e.type === "finish" && e.message.includes("flag slots by tree: t1/a0 1/2"))).toBe(
			true,
		);
	});
});

// ---------------------------------------------------------------------------

describe("blocked agents (§14.14)", () => {
	it("the digest highlights failed agents and the main agent may wake one back to life", async () => {
		let sawBlocked = false;
		let woke = false;
		const patrolStep: ScriptStep = (ctx) => {
			const prompt = lastPromptText(ctx);
			if (!woke && prompt.includes("BLOCKED agent t1/a0")) {
				sawBlocked = true;
				woke = true;
				return submit({ wakes: ["t1/a0"] }, "patrol_decision")(ctx);
			}
			return submit({}, "patrol_decision")(ctx);
		};
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
					...Array.from({ length: 300 }, () => patrolStep),
				],
				// three provider failures -> agent failed; the wake turn recovers it
				"t1/a0": [providerError("one"), providerError("two"), providerError("three"), executedOnce],
			},
			{ maxAgentRespawns: 2 },
		);
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		await waitFor(() => rig.engine.state.trees["t1/a0"]?.agents["t1/a0"]?.state === "failed");
		await waitFor(() => (rig.calls.get("t1/a0") ?? []).length === 4);
		// the wake turn completed and the agent is back to waiting
		await waitFor(() => rig.engine.state.trees["t1/a0"]?.agents["t1/a0"]?.state === "waiting");
		expect(sawBlocked).toBe(true);
		expect(rig.engine.state.trees["t1/a0"].agents["t1/a0"].consecutiveFailures).toBe(0);
		// failure is not exhaustion (§5.5): the idea was never flipped
		expect(ideaPayloadOf(rig.engine.state.trees["t1/a0"].records["t1/r1"])?.status).toBe("alive");
		rig.ctl.abort();
		expect((await run).end).toBe("aborted");
	});

	it("refuses wakes after the retry circuit opens", async () => {
		const rig = await makeRig(
			{
				main: [
					submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
					...Array.from({ length: 50 }, () => submit({}, "patrol_decision")),
				],
				"t1/a0": [providerError("hard failure")],
			},
			{ maxAgentRespawns: 0, maxConsecutiveAgentFailures: 1 },
		);
		const run = rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		await waitFor(() => rig.engine.state.trees["t1/a0"]?.agents["t1/a0"]?.state === "failed");
		const result = await rig.engine.wake("t1/a0");
		expect(result).toMatchObject({ ok: false });
		expect(result.error).toContain("circuit open");
		rig.ctl.abort();
		expect((await run).end).toBe("aborted");
	});
});

// ---------------------------------------------------------------------------

describe("run timing (F12)", () => {
	it("runForest stamps finishedAt once on the end path and persists it", async () => {
		const rig = await makeRig({
			main: [submit({ seeds: [] }, "submit_seeds"), submit({ seeds: [] }, "submit_seeds")],
		});
		const result = await rig.engine.runForest({ mainAgent: rig.mainAgent, signal: rig.ctl.signal, tickDelayMs: 15 });
		expect(result.end).toBe("no-seeds");
		// the rig's fake clock starts at 5000 — the stamp comes from this.now()
		expect(rig.engine.state.finishedAt).toBe(5000);
		expect((await rig.store.loadForest()).finishedAt).toBe(5000);
		// createRun stamped startedAt (real wall clock — not the fake engine clock)
		expect(typeof rig.engine.state.startedAt).toBe("number");
	});
});

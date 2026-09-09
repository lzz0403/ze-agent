/**
 * supervisor.test.ts — the F7 supervisor (§13.9, §19.11): wizard validation
 * accepts/rejects, the maxConcurrentRuns gate, registry isolation between two
 * runs, the console input path reaching reviveIdea (and wake), the §14.17
 * askUser question surfacing as console state, abort-all on shutdown, and the
 * settings/skills surfaces. Engine drives are offline (scripted models via
 * the manager's live injection); HTTP paths go through the real control plane.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Skill } from "../../src/ctf/pi.ts";
import type { Budgets } from "../../src/ctf/tree/types.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import { startWebControlPlane, type WebControlPlane } from "../../src/ctf/web/server.ts";
import { createSettingsStore, createSkillsApi } from "../../src/ctf/web/settings.ts";
import { RunManager, validateWizardPayload } from "../../src/ctf/web/supervisor.ts";
import { createScriptedModels, type ScriptStep, submit } from "./fakes.ts";

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f7-supervisor-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 12_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await cond()) return;
		if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

// -- scripted steps (same shapes as engine-patrol.test.ts) --------------------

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

const TEST_BUDGETS: Budgets = {
	...DEFAULT_BUDGETS,
	maxTrees: 1,
	maxRefillsPerIdea: 1,
	patrolIntervalSec: 1,
	agentTurnTimeoutSec: 30,
	maxAgentRespawns: 1,
};

// ---------------------------------------------------------------------------
// Wizard validation
// ---------------------------------------------------------------------------

describe("wizard payload validation (§13.9)", () => {
	it("accepts a minimal payload and applies defaults", () => {
		const { spec, problems } = validateWizardPayload({
			category: "pwn",
			description: "Exploit the supplied service",
			target: " https://lab.htb ",
		});
		expect(problems).toEqual([]);
		expect(spec).toMatchObject({
			category: "pwn",
			description: "Exploit the supplied service",
			target: "https://lab.htb",
			scope: [],
			constraints: [],
			budgets: {},
		});
	});

	it("accepts a targetless local challenge", () => {
		const { spec, problems } = validateWizardPayload({ category: "re", description: "Reverse ./chall" });
		expect(problems).toEqual([]);
		expect(spec).toMatchObject({ category: "re", description: "Reverse ./chall" });
		expect(spec).not.toHaveProperty("target");
	});

	it("rejects additional network scope without a target", () => {
		const { spec, problems } = validateWizardPayload({
			category: "crypto",
			description: "Solve the supplied ciphertext",
			scope: ["example.com"],
		});
		expect(spec).toBeUndefined();
		expect(problems).toContain('"scope" requires a non-empty "target"');
	});

	it("accepts a full payload", () => {
		const { spec, problems } = validateWizardPayload({
			category: "web",
			description: "Probe the authorized lab",
			target: "https://lab.htb",
			scope: ["lab.htb", "10.0.0.0/24"],
			constraints: ["no brute force"],
			budgets: { maxTrees: 2 },
			mainModel: "kimi/k3",
		});
		expect(problems).toEqual([]);
		expect(spec?.scope).toEqual(["lab.htb", "10.0.0.0/24"]);
		expect(spec?.budgets).toEqual({ maxTrees: 2 });
		expect(spec?.roleModels.main).toBe("kimi/k3");
	});

	it("accepts a compiling flagTemplate and rejects a broken one (§6.1)", () => {
		const ok = validateWizardPayload({
			category: "web",
			description: "Probe the authorized lab",
			flagTemplate: "flag\\{[0-9a-f]{32}\\}",
		});
		expect(ok.problems).toEqual([]);
		expect(ok.spec?.flagTemplate).toBe("flag\\{[0-9a-f]{32}\\}");

		const bad = validateWizardPayload({ category: "web", description: "x", flagTemplate: "(" });
		expect(bad.spec).toBeUndefined();
		expect(bad.problems.join("\n")).toMatch(/"flagTemplate" does not compile as a regex/);
	});

	it("rejects malformed fields with every problem listed", () => {
		const { spec, problems } = validateWizardPayload({
			scope: [""],
			budgets: { maxTrees: -1, bogusBudget: 3 },
			mainModel: 42,
		});
		expect(spec).toBeUndefined();
		expect(problems.join("\n")).toMatch(/"category" is required/);
		expect(problems.join("\n")).toMatch(/"description" is required/);
		expect(problems.join("\n")).toMatch(/"scope" must be an array/);
		expect(problems.join("\n")).toMatch(/maxTrees/);
		expect(problems.join("\n")).toMatch(/unknown budget "bogusBudget"/);
		expect(problems.join("\n")).toMatch(/"mainModel" must be a non-empty string/);
	});
});

// ---------------------------------------------------------------------------
// Launch, cap, console — through the real control plane
// ---------------------------------------------------------------------------

interface Rig {
	manager: RunManager;
	plane: WebControlPlane;
}

async function makeRig(
	scripts: Record<string, ScriptStep[]>,
	maxConcurrentRuns = 2,
	budgetOverrides: Partial<Budgets> = {},
): Promise<Rig> {
	const { models, model } = createScriptedModels(scripts);
	const manager = new RunManager({
		worktree,
		budgets: { ...TEST_BUDGETS, ...budgetOverrides },
		maxConcurrentRuns,
		skills: [],
		live: { models, model },
		configPath: join(worktree, "ze-agent.json"),
	});
	const plane = await startWebControlPlane({ worktree, port: 0, supervisor: manager });
	manager.attachControlPlane(plane);
	return { manager, plane };
}

async function post(plane: WebControlPlane, path: string, body: Record<string, unknown>): Promise<Response> {
	const payload =
		path === "/api/runs" && typeof body.target === "string"
			? { category: "web", description: "Test the authorized web target", ...body }
			: body;
	return fetch(`${plane.url}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
}

async function getJSON(plane: WebControlPlane, path: string): Promise<unknown> {
	const response = await fetch(`${plane.url}${path}`);
	return response.json();
}

describe("supervisor launches (§13.9)", () => {
	it("refuses an invalid wizard payload with the problem list", async () => {
		const { manager, plane } = await makeRig({});
		try {
			const response = await post(plane, "/api/runs", { budgets: { maxTrees: 0 } });
			expect(response.status).toBe(409);
			const body = (await response.json()) as { error: string; problems: string[] };
			expect(body.error).toMatch(/launch refused/);
			expect(body.problems.join("\n")).toMatch(/"category" is required/);
			expect(body.problems.join("\n")).toMatch(/"description" is required/);
			expect(body.problems.join("\n")).toMatch(/maxTrees/);
			expect(manager.activeCount).toBe(0);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	});

	it("refuses launches beyond maxConcurrentRuns with the reason", async () => {
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		};
		const { manager, plane } = await makeRig(scripts, 1);
		try {
			const first = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(first.status).toBe(201);
			const { runID } = (await first.json()) as { runID: string };
			await waitFor(async () => {
				const view = (await getJSON(plane, `/api/runs/${runID}/console`)) as { active: boolean };
				return view.active === true;
			});

			const second = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(second.status).toBe(409);
			const body = (await second.json()) as { problems: string[] };
			expect(body.problems.join("\n")).toMatch(/run cap reached: 1\/1/);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 20_000);

	it("reloads global budgets and maxConcurrentRuns for every launch", async () => {
		const { manager, plane } = await makeRig({}, 1);
		try {
			await writeFile(
				join(worktree, "ze-agent.json"),
				JSON.stringify({ budgets: { maxTrees: 3, maxTotalNodes: 30 }, maxConcurrentRuns: 2 }),
			);

			const first = await post(plane, "/api/runs", { target: "https://one.target.htb" });
			expect(first.status).toBe(201);
			const { runID } = (await first.json()) as { runID: string };
			const forest = (await getJSON(plane, `/api/runs/${runID}/forest`)) as { budgets: Budgets };
			expect(forest.budgets.maxTrees).toBe(3);
			expect(forest.budgets.maxTotalNodes).toBe(30);

			const second = await post(plane, "/api/runs", { target: "https://two.target.htb" });
			expect(second.status).toBe(201);
			const third = await post(plane, "/api/runs", { target: "https://three.target.htb" });
			expect(third.status).toBe(409);
			expect(((await third.json()) as { problems: string[] }).problems.join("\n")).toMatch(/run cap reached: 2\/2/);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 30_000);

	it("filters skills.disabled out of every launch, re-resolved from disk each time", async () => {
		const skill = (name: string) =>
			({
				name,
				description: `${name} tradecraft`,
				filePath: `/nonexistent/${name}/SKILL.md`,
				content: `${name} body`,
			}) as unknown as Skill;
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 600 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		};
		const { models, model, calls } = createScriptedModels(scripts);
		const manager = new RunManager({
			worktree,
			budgets: TEST_BUDGETS,
			maxConcurrentRuns: 2,
			skills: [skill("alpha-skill"), skill("beta-skill")],
			live: { models, model },
			configPath: join(worktree, "ze-agent.json"),
		});
		const plane = await startWebControlPlane({ worktree, port: 0, supervisor: manager });
		manager.attachControlPlane(plane);
		try {
			await writeFile(join(worktree, "ze-agent.json"), JSON.stringify({ skills: { disabled: ["beta-skill"] } }));
			const first = await post(plane, "/api/runs", { target: "https://one.target.htb" });
			expect(first.status).toBe(201);
			await waitFor(async () => (calls.get("main")?.length ?? 0) > 0);
			const firstPrompt = calls.get("main")![0]!.systemPrompt ?? "";
			expect(firstPrompt).toContain("alpha-skill");
			expect(firstPrompt).not.toContain("beta-skill");

			// Re-enable and launch again: the second run sees the full library.
			await writeFile(join(worktree, "ze-agent.json"), JSON.stringify({ skills: { disabled: [] } }));
			const second = await post(plane, "/api/runs", { target: "https://two.target.htb" });
			expect(second.status).toBe(201);
			// Both runs' main agents share the "main" script key and run 1 keeps
			// patrolling, so scan every captured prompt for the re-enabled skill.
			await waitFor(async () =>
				(calls.get("main") ?? []).some((call) => (call.systemPrompt ?? "").includes("beta-skill")),
			);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 30_000);

	it("the operator channel rides the run registry: list pending, answer, resolve", async () => {
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		};
		const { manager, plane } = await makeRig(scripts, 1);
		try {
			const launched = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(launched.status).toBe(201);
			const { runID } = (await launched.json()) as { runID: string };
			await waitFor(async () => plane.getRun(runID)?.operator !== undefined);

			// an agent asks; the console view surfaces the pending request
			const pending = plane.getRun(runID)!.operator!.askQuestion("t1/a0", "need a bigger wordlist");
			await waitFor(async () => (manager.consoleView(runID).operatorRequests?.length ?? 0) > 0);
			const view = manager.consoleView(runID);
			expect(view.operatorRequests![0]).toMatchObject({ kind: "question", agentID: "t1/a0" });

			const answered = manager.operatorAnswer(runID, view.operatorRequests![0]!.id, { text: "/opt/rockyou.txt" });
			expect(answered.ok).toBe(true);
			expect(await pending).toBe("/opt/rockyou.txt");
			expect(manager.consoleView(runID).operatorRequests ?? []).toHaveLength(0);
			expect(manager.operatorAnswer(runID, "q99", { text: "x" }).ok).toBe(false);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 30_000);

	it("reloads an explicit config path while preserving CLI budget precedence", async () => {
		const configPath = join(worktree, "config", "custom-ze-agent.json");
		await mkdir(join(worktree, "config"), { recursive: true });
		await writeFile(
			configPath,
			JSON.stringify({ budgets: { maxTrees: 3, maxTotalNodes: 30 }, maxConcurrentRuns: 2 }),
		);
		const { models, model } = createScriptedModels({});
		const manager = new RunManager({
			worktree,
			budgets: TEST_BUDGETS,
			maxConcurrentRuns: 1,
			skills: [],
			live: { models, model },
			configPath,
			cliBudgets: ["maxTrees=4"],
		});
		const plane = await startWebControlPlane({ worktree, port: 0, supervisor: manager });
		manager.attachControlPlane(plane);
		try {
			const launched = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(launched.status).toBe(201);
			const { runID } = (await launched.json()) as { runID: string };
			const forest = (await getJSON(plane, `/api/runs/${runID}/forest`)) as { budgets: Budgets };
			expect(forest.budgets.maxTrees).toBe(4);
			expect(forest.budgets.maxTotalNodes).toBe(30);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 30_000);

	it("two simultaneous launches admit only one at the cap (no check-then-set race)", async () => {
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		};
		const { manager } = await makeRig(scripts, 1);
		try {
			// Both launch() calls run synchronously up to the createRun await;
			// without the pending-slot reservation the second also passes the cap
			// check and two runs start under maxConcurrentRuns=1.
			const [first, second] = await Promise.all([
				manager.launch({ category: "web", description: "First race launch", target: "https://target.htb" }),
				manager.launch({ category: "web", description: "Second race launch", target: "https://target.htb" }),
			]);
			const outcomes = [first, second];
			expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
			const refused = outcomes.find((outcome) => !outcome.ok);
			expect(refused?.problems?.join("\n")).toMatch(/run cap reached: 1\/1/);
		} finally {
			await manager.shutdown();
		}
	}, 20_000);

	it("launch picks up credentials written after boot — no supervisor restart needed", async () => {
		vi.stubEnv("ZE_KIMI_TOKEN", undefined);
		vi.stubEnv("SPIKE_KIMI_TOKEN", undefined);
		vi.stubEnv("ZE_KIMI_CREDENTIALS", "C:/nonexistent/env-creds.json");
		vi.stubEnv("SPIKE_KIMI_CREDENTIALS", undefined);
		// Boot WITHOUT any model config (no injected live, empty worktree).
		const manager = new RunManager({
			worktree,
			budgets: TEST_BUDGETS,
			maxConcurrentRuns: 1,
			skills: [],
			configPath: join(worktree, "ze-agent.json"),
		});
		const plane = await startWebControlPlane({ worktree, port: 0, supervisor: manager });
		manager.attachControlPlane(plane);
		try {
			const refused = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(refused.status).toBe(409);
			expect(((await refused.json()) as { problems: string[] }).problems.join("\n")).toMatch(/no live model/);

			// The user then writes credentials through the settings surface…
			await writeFile(
				join(worktree, "ze-agent.json"),
				JSON.stringify({ model: "k3", baseUrl: "http://127.0.0.1:1", token: "tok" }),
			);
			// …and the very next launch resolves them — no restart needed.
			const accepted = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(accepted.status).toBe(201);
		} finally {
			vi.unstubAllEnvs();
			await manager.shutdown();
			await plane.close();
		}
	}, 20_000);

	it("keeps two runs' registries isolated: controls address their run by id", async () => {
		const plane = await startWebControlPlane({ worktree, port: 0 });
		try {
			const mkEngine = () => ({
				state: { runID: "", trees: {}, budgets: DEFAULT_BUDGETS },
				revive: vi.fn(async () => ({ ok: true })),
				wake: vi.fn(async () => ({ ok: true })),
				steer: vi.fn(async () => ({ ok: true, directionId: "direction-1" })),
				resolveHardWall: vi.fn(async () => ({ ok: true })),
				killAgent: vi.fn(async () => ({ ok: true, killed: [] })),
				updateBudgets: vi.fn(async () => ({ ok: true })),
				confirmFlag: vi.fn(async () => ({ ok: true })),
				rejectFlag: vi.fn(async () => ({ ok: true })),
				flagQueue: () => ({ pending: [], rejected: [], flagCount: 1, slots: [], trees: [] }),
			});
			const engineA = mkEngine();
			const engineB = mkEngine();
			const { BlackboardStore } = await import("../../src/ctf/blackboard.ts");
			const runA = await BlackboardStore.createRun(worktree, "run-a", DEFAULT_BUDGETS);
			const runB = await BlackboardStore.createRun(worktree, "run-b", DEFAULT_BUDGETS);
			plane.registerRun({
				run: runA.run,
				scope: { category: "web", description: "Run A", target: "a", allowed: [], constraints: [] },
				store: runA,
				engine: engineA,
				abort: new AbortController(),
			});
			plane.registerRun({
				run: runB.run,
				scope: { category: "web", description: "Run B", target: "b", allowed: [], constraints: [] },
				store: runB,
				engine: engineB,
				abort: new AbortController(),
			});

			const revive = await post(plane, "/api/runs/run-a/revive", { recordID: "t1/r9", reason: "why" });
			expect(revive.status).toBe(200);
			expect(engineA.revive).toHaveBeenCalledWith("t1/r9", "why");
			expect(engineB.revive).not.toHaveBeenCalled();

			const runs = (await getJSON(plane, "/api/runs")) as { runs: { id: string; active: boolean }[] };
			expect(runs.runs.find((run) => run.id === "run-a")?.active).toBe(true);
			expect(runs.runs.find((run) => run.id === "run-b")?.active).toBe(true);

			plane.unregisterRun("run-a");
			const after = (await getJSON(plane, "/api/runs")) as { runs: { id: string; active: boolean }[] };
			expect(after.runs.find((run) => run.id === "run-a")?.active).toBe(false);
			expect(after.runs.find((run) => run.id === "run-b")?.active).toBe(true);
		} finally {
			await plane.close();
		}
	});

	it("drives wake, kill (F15), and revive from the console input line (§13.9, §14.19)", async () => {
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit(seedProposalsPayload(["seed A", 9], ["seed B", 8]), "submit_seeds"),
				...Array.from({ length: 600 }, () => submit({}, "patrol_decision")),
			],
			// turn 1: the exhaustion report doubles as a "none" refill answer
			// (§14.13) → the seed idea dies immediately; step 2+ are the
			// post-revival wake turns (must NOT re-kill the idea).
			"t1/a0": [exhausted, executedOnce, executedOnce, executedOnce],
			"t2/a0": Array.from({ length: 10 }, () => executedOnce),
		};
		const { manager, plane } = await makeRig(scripts, 2, { maxTrees: 2 });
		try {
			const launched = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(launched.status).toBe(201);
			const { runID } = (await launched.json()) as { runID: string };

			// Wait for t1's seed idea to die while t2 stays alive (the run
			// remains active, holding the dead idea revivable) — and for t2/a0
			// to have merged its first turn and gone waiting, since engine.wake
			// rejects an agent that is currently running.
			await waitFor(async () => {
				const forest = (await getJSON(plane, `/api/runs/${runID}/forest`)) as {
					trees: { root: string; dead: boolean; activeAgents: number; records: number }[];
				};
				const t1 = forest.trees.find((tree) => tree.root === "t1/a0");
				const t2 = forest.trees.find((tree) => tree.root === "t2/a0");
				return t1?.dead === true && t2 !== undefined && t2.records >= 2 && t2.activeAgents === 0;
			});

			// wake via the console input line (t2/a0 is alive and waiting — but the
			// scheduler may pick it up again between the forest check and this POST,
			// and engine.wake rejects a running agent, so retry into a waiting window).
			let wakeOk = false;
			await waitFor(async () => {
				const wake = await post(plane, `/api/runs/${runID}/console/input`, { line: "wake t2/a0" });
				if (wake.status !== 200) return false;
				wakeOk = ((await wake.json()) as { ok: boolean }).ok;
				return wakeOk;
			});
			expect(wakeOk).toBe(true);

			// revive the dead seed idea via the console input line.
			const revive = await post(plane, `/api/runs/${runID}/console/input`, {
				line: "revive t1/r1 fresh intel: re-probe slowly",
			});
			expect(revive.status).toBe(200);
			expect(((await revive.json()) as { ok: boolean }).ok).toBe(true);

			// The seed idea is alive again (reviveIdea landed, §5.6).
			await waitFor(async () => {
				const tree = (await getJSON(plane, `/api/runs/${runID}/trees/t1%2Fa0`)) as {
					tree: { records: Record<string, { payload?: { status?: string } }> };
				};
				return tree.tree.records["t1/r1"]?.payload?.status === "alive";
			}, 30_000);

			// F15: kill t2's root via the console input line — the seed idea dies
			// and the tree with it (t1 is alive again, so the run stays active).
			const kill = await post(plane, `/api/runs/${runID}/console/input`, { line: "kill t2/a0" });
			expect(kill.status).toBe(200);
			expect(((await kill.json()) as { ok: boolean }).ok).toBe(true);
			await waitFor(async () => {
				const forest = (await getJSON(plane, `/api/runs/${runID}/forest`)) as {
					trees: { root: string; dead: boolean }[];
				};
				return forest.trees.find((tree) => tree.root === "t2/a0")?.dead === true;
			});
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 60_000);

	it("surfaces the §14.17 askUser question in the console and consumes the answer", async () => {
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit({ seeds: [] }, "submit_seeds"),
				submit({ seeds: [] }, "submit_seeds"),
				submit(seedProposalsPayload(["directed seed", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [executedOnce],
		};
		const { manager, plane } = await makeRig(scripts, 1);
		try {
			const launched = await post(plane, "/api/runs", { target: "https://target.htb" });
			const { runID } = (await launched.json()) as { runID: string };

			await waitFor(async () => {
				const view = (await getJSON(plane, `/api/runs/${runID}/console`)) as { pendingQuestion?: string };
				return typeof view.pendingQuestion === "string" && view.pendingQuestion.length > 0;
			});

			const answer = await post(plane, `/api/runs/${runID}/console/input`, {
				line: "steer probe the backup-file surface",
			});
			expect(((await answer.json()) as { ok: boolean }).ok).toBe(true);

			// The question clears and the directed seed gets planted.
			await waitFor(async () => {
				const view = (await getJSON(plane, `/api/runs/${runID}/console`)) as { pendingQuestion?: string };
				const forest = (await getJSON(plane, `/api/runs/${runID}/forest`)) as { trees: unknown[] };
				return view.pendingQuestion === undefined && forest.trees.length === 1;
			});
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 30_000);
});

// ---------------------------------------------------------------------------
// Settings and skills surfaces
// ---------------------------------------------------------------------------

describe("settings store (§13.9)", () => {
	it("round-trips ze-agent.json and keeps a .bak of the previous generation", async () => {
		await writeFile(join(worktree, "ze-agent.json"), JSON.stringify({ budgets: { maxTrees: 3 }, webPort: 4444 }));
		const store = createSettingsStore({
			cwd: worktree,
			userConfigPath: join(worktree, "user-home", "ze-agent.json"),
		});

		const before = (await store.get()) as { path: string; exists: boolean; config: { budgets?: object } };
		expect(before.exists).toBe(true);
		expect(before.path).toBe(join(worktree, "ze-agent.json"));
		expect(before.config.budgets).toEqual({ maxTrees: 3 });

		const put = await store.put({ budgets: { maxTrees: 5 }, model: "k3" });
		expect(put).toMatchObject({ ok: true });
		const after = (await store.get()) as { config: { budgets?: object; model?: string } };
		expect(after.config.budgets).toEqual({ maxTrees: 5 });
		expect(after.config.model).toBe("k3");

		const bak = JSON.parse(await readFile(`${join(worktree, "ze-agent.json")}.bak`, "utf8")) as {
			budgets: object;
		};
		expect(bak.budgets).toEqual({ maxTrees: 3 });
	});

	it("rejects an invalid document with the full problem list and leaves the file untouched", async () => {
		await writeFile(join(worktree, "ze-agent.json"), JSON.stringify({ budgets: { maxTrees: 5 } }));
		const store = createSettingsStore({ cwd: worktree, userConfigPath: join(worktree, "u", "ze-agent.json") });

		const result = await store.put({ budgets: { maxTrees: -1, bogus: 1 }, webPort: 99999 });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.problems.join("\n")).toMatch(/maxTrees/);
			expect(result.problems.join("\n")).toMatch(/webPort/);
		}
		const current = (await store.get()) as { config: { budgets?: object } };
		expect(current.config.budgets).toEqual({ maxTrees: 5 });
	});

	it("reports problems for an unreadable existing file and creates the user-level file when none exists", async () => {
		const userPath = join(worktree, "user-home", "ze-agent.json");
		const cwd = join(worktree, "empty-cwd");
		await mkdir(cwd, { recursive: true });
		const store = createSettingsStore({ cwd, userConfigPath: userPath });

		const missing = (await store.get()) as { path: string; exists: boolean; config: object };
		expect(missing.exists).toBe(false);
		expect(missing.path).toBe(userPath);

		const put = await store.put({ maxConcurrentRuns: 3 });
		expect(put).toMatchObject({ ok: true, path: userPath });
		const created = (await store.get()) as { config: { maxConcurrentRuns?: number } };
		expect(created.config.maxConcurrentRuns).toBe(3);

		await writeFile(userPath, "{ not json");
		const broken = (await store.get()) as { exists: boolean; problems: string[] };
		expect(broken.exists).toBe(true);
		expect(broken.problems.length).toBeGreaterThan(0);
	});
});

describe("skills API (§13.9, §13.7)", () => {
	it("lists the user library and returns bodies", async () => {
		const skillsDir = join(worktree, "skills");
		await mkdir(join(skillsDir, "web-sqli"), { recursive: true });
		await writeFile(
			join(skillsDir, "web-sqli", "SKILL.md"),
			"---\nname: web-sqli\ndescription: SQL injection tradecraft\n---\nuse error-based probes first\n",
		);
		const api = createSkillsApi(skillsDir);

		const list = (await api.list()) as { skills: { name: string; description: string }[] };
		// the user entry plus the bundled base library (§13.7)
		const userSkill = list.skills.find((s) => s.name === "web-sqli");
		expect(userSkill).toMatchObject({ name: "web-sqli", description: "SQL injection tradecraft" });
		expect(list.skills.some((s) => s.name === "ctf-web")).toBe(true);

		const body = (await api.body("web-sqli")) as { content: string };
		expect(body.content).toContain("error-based probes");
		expect(await api.body("nope")).toBeUndefined();
	});

	it("marks the source tier and removes only user skills", async () => {
		const skillsDir = join(worktree, "skills");
		await mkdir(join(skillsDir, "web-sqli"), { recursive: true });
		await writeFile(
			join(skillsDir, "web-sqli", "SKILL.md"),
			"---\nname: web-sqli\ndescription: SQL injection tradecraft\n---\nuse error-based probes first\n",
		);
		const api = createSkillsApi(skillsDir);

		const list = (await api.list()) as { skills: { name: string; source: string }[] };
		expect(list.skills.find((s) => s.name === "web-sqli")?.source).toBe("user");
		expect(list.skills.find((s) => s.name === "ctf-web")?.source).toBe("bundled");

		// bundled skills are not removable — they are re-materialized anyway
		const bundled = await api.remove("ctf-web");
		expect(bundled.ok).toBe(false);
		expect(((await api.list()) as { skills: { name: string }[] }).skills.some((s) => s.name === "ctf-web")).toBe(
			true,
		);

		expect((await api.remove("nope")).ok).toBe(false);
		expect((await api.remove("web-sqli")).ok).toBe(true);
		const after = (await api.list()) as { skills: { name: string }[] };
		expect(after.skills.some((s) => s.name === "web-sqli")).toBe(false);
	});
});

describe("target derivation (F21)", () => {
	it("derives an empty wizard target from the description URL", async () => {
		const { manager, plane } = await makeRig({});
		try {
			const response = await post(plane, "/api/runs", {
				category: "web",
				description: "Attack http://challenge.imxbt.cn:31482/ and grab the flag",
			});
			expect(response.status).toBe(201);
			const { runID } = (await response.json()) as { runID: string };
			const runs = (manager as unknown as { runs: Map<string, { scope: { target?: string } }> }).runs;
			expect(runs.get(runID)?.scope.target).toBe("http://challenge.imxbt.cn:31482/");
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	});

	it("an explicit target always wins over the description", async () => {
		const { manager, plane } = await makeRig({});
		try {
			const response = await post(plane, "/api/runs", {
				category: "web",
				description: "Attack http://challenge.imxbt.cn:31482/ and grab the flag",
				target: "https://explicit.htb",
			});
			expect(response.status).toBe(201);
			const { runID } = (await response.json()) as { runID: string };
			const runs = (manager as unknown as { runs: Map<string, { scope: { target?: string } }> }).runs;
			expect(runs.get(runID)?.scope.target).toBe("https://explicit.htb");
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	});

	it("stays description-driven when nothing target-shaped appears", async () => {
		const { manager, plane } = await makeRig({});
		try {
			const response = await post(plane, "/api/runs", {
				category: "re",
				description: "Reverse the attached ./chall binary",
			});
			expect(response.status).toBe(201);
			const { runID } = (await response.json()) as { runID: string };
			const runs = (manager as unknown as { runs: Map<string, { scope: { target?: string } }> }).runs;
			expect(runs.get(runID)?.scope.target).toBeUndefined();
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	});
});

describe("chat-launched runs (F23)", () => {
	it("validates the optional workdir field", () => {
		const ok = validateWizardPayload({ category: "re", description: "Reverse ./chall", workdir: " C:/ws " });
		expect(ok.problems).toEqual([]);
		expect(ok.spec?.workdir).toBe("C:/ws");

		for (const value of ["  ", 42]) {
			const bad = validateWizardPayload({ category: "re", description: "x", workdir: value });
			expect(bad.spec).toBeUndefined();
			expect(bad.problems.join("\n")).toMatch(/"workdir" must be a non-empty string/);
		}
	});

	it("refuses a launch whose workdir is not an existing directory", async () => {
		const { manager, plane } = await makeRig({});
		try {
			const response = await post(plane, "/api/runs", {
				target: "https://target.htb",
				workdir: join(worktree, "no-such-dir"),
			});
			expect(response.status).toBe(409);
			const body = (await response.json()) as { problems: string[] };
			expect(body.problems.join("\n")).toMatch(/"workdir" must be an existing directory/);
			expect(manager.activeCount).toBe(0);
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	});

	/** A run that finishes on its own: the only seed exhausts, deterministic finish. */
	function finishingScripts(): Record<string, ScriptStep[]> {
		return {
			main: [
				submit(seedProposalsPayload(["seed A", 9]), "submit_seeds"),
				...Array.from({ length: 300 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [exhausted],
		};
	}

	function fakeWorkerManager(disposeFor: (workdir: string) => Promise<void>) {
		// The run path only touches forWorkdir (per-agent bash) and disposeFor.
		return { forWorkdir: async () => undefined, disposeFor } as never;
	}

	it("executes in the session workdir and stops its workspace worker when the run ends", async () => {
		const sessionWs = await mkdtemp(join(tmpdir(), "ze-f23-ws-"));
		const { models, model } = createScriptedModels(finishingScripts());
		const disposeFor = vi.fn(async (_workdir: string) => {});
		const manager = new RunManager({
			worktree,
			budgets: TEST_BUDGETS,
			maxConcurrentRuns: 1,
			skills: [],
			live: { models, model },
			workers: fakeWorkerManager(disposeFor),
		});
		const plane = await startWebControlPlane({ worktree, port: 0, supervisor: manager });
		manager.attachControlPlane(plane);
		try {
			const launched = await post(plane, "/api/runs", {
				target: "https://target.htb",
				workdir: sessionWs,
			});
			expect(launched.status).toBe(201);
			const { runID } = (await launched.json()) as { runID: string };
			const runs = (manager as unknown as { runs: Map<string, { workdir?: string; task: Promise<void> }> }).runs;
			expect(runs.get(runID)?.workdir).toBe(sessionWs);
			await runs.get(runID)!.task;
			expect(disposeFor).toHaveBeenCalledTimes(1);
			expect(disposeFor).toHaveBeenCalledWith(sessionWs);
			const view = (await getJSON(plane, `/api/runs/${runID}/console`)) as {
				active: boolean;
				result?: { end?: string };
			};
			expect(view.active).toBe(false);
			expect(view.result?.end).toBe("finished");
		} finally {
			await manager.shutdown();
			await plane.close();
			await rm(sessionWs, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 90_000);

	it("leaves workspace workers alone when a wizard run has no workdir", async () => {
		const { models, model } = createScriptedModels(finishingScripts());
		const disposeFor = vi.fn(async (_workdir: string) => {});
		const manager = new RunManager({
			worktree,
			budgets: TEST_BUDGETS,
			maxConcurrentRuns: 1,
			skills: [],
			live: { models, model },
			workers: fakeWorkerManager(disposeFor),
		});
		const plane = await startWebControlPlane({ worktree, port: 0, supervisor: manager });
		manager.attachControlPlane(plane);
		try {
			const launched = await post(plane, "/api/runs", { target: "https://target.htb" });
			expect(launched.status).toBe(201);
			const { runID } = (await launched.json()) as { runID: string };
			const runs = (manager as unknown as { runs: Map<string, { workdir?: string; task: Promise<void> }> }).runs;
			expect(runs.get(runID)?.workdir).toBeUndefined();
			await runs.get(runID)!.task;
			expect(disposeFor).not.toHaveBeenCalled();
		} finally {
			await manager.shutdown();
			await plane.close();
		}
	}, 90_000);
});

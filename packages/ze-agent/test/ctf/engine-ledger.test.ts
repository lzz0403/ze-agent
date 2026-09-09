import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner } from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine, type EngineEvent } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import type { MainAgent } from "../../src/ctf/main-agent.ts";
import { findTarget } from "../../src/ctf/tree/targets.ts";
import { type Budgets, DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import {
	createScriptedModels,
	fauxAssistantMessage,
	fauxToolCall,
	providerError,
	type ScriptStep,
	submit,
} from "./fakes.ts";

const SCOPE: ConfirmedScope = {
	category: "pentest",
	description: "Authorized lab target",
	allowed: [],
	constraints: [],
};

const LOCAL_EXEC_SCOPE: ConfirmedScope = { ...SCOPE, category: "web" };

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-engine-ledger-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function makeEngine(
	scripts: Record<string, ScriptStep[]>,
	overrides: Partial<Budgets> = {},
	scope: ConfirmedScope = SCOPE,
) {
	const budgets = { ...DEFAULT_BUDGETS, ...overrides };
	const store = await BlackboardStore.createRun(worktree, "run-ledger", budgets);
	const { models, model, calls } = createScriptedModels(scripts);
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope,
		skills: [],
		models,
		model,
		budgets,
		systemPromptFor: (agent) => `You are agent ${agent.id} in an authorized lab.`,
	});
	const events: EngineEvent[] = [];
	let now = 1_000;
	const engine = await Engine.open({
		store,
		runner,
		budgets,
		scope,
		now: () => now,
		onEvent: (event) => events.push(event),
	});
	return {
		engine,
		store,
		calls,
		events,
		setNow: (value: number) => {
			now = value;
		},
	};
}

const exhausted = submit({
	action: "exhausted",
	exhaustion: {
		blockedAt: "the tested service path",
		progress: "completed the planned probe",
		missing: "a new evidence-backed direction",
		tried: [{ idea: "repeat the same probe", result: "no matching result" }],
	},
});

describe("engine work-ledger integration", () => {
	it("uses the target claim as coordination metadata while allowing a distinct same-port hypothesis", async () => {
		const { engine, store } = await makeEngine({});
		await engine.pause();

		expect(
			await engine.plantSeed({
				title: "Primary HTTP probe",
				prompt: "inspect the login path",
				target: "https://APP.HTB/login",
			}),
		).toBe("t1/a0");
		expect(
			await engine.plantSeed({
				title: "Competing HTTP probe",
				prompt: "repeat the same host",
				target: "app.htb:443",
			}),
		).toBe("t2/a0");
		expect(Object.keys(engine.state.trees)).toEqual(["t1/a0", "t2/a0"]);
		expect(findTarget(engine.state.targets ?? [], "app.htb", "443")).toMatchObject({
			claimedBy: "t1/a0",
			state: "claimed",
		});

		await engine.shutdown();
		expect(findTarget(engine.state.targets ?? [], "app.htb", "443")).toMatchObject({ state: "open" });
		expect(findTarget((await store.loadForest()).targets ?? [], "app.htb", "443")).toMatchObject({ state: "open" });
	});

	it("deduplicates synonymous seeds across admission batches without merging different targets", async () => {
		const { engine } = await makeEngine({});
		await engine.pause();
		const prompt = "compare response behavior";

		expect(
			await engine.plantSeed({
				title: "Test SQL injection on the login endpoint",
				prompt,
				target: "app-a.htb",
				port: "8443",
			}),
		).toBe("t1/a0");
		expect(
			await engine.plantSeed({
				title: "Probe the login endpoint for SQLi",
				prompt,
				target: "APP-A.HTB:8443",
			}),
		).toBeUndefined();
		expect(
			await engine.plantSeed({
				title: "Probe the login endpoint for SQLi",
				prompt,
				target: "app-b.htb",
				port: "8443",
			}),
		).toBe("t2/a0");

		expect(Object.keys(engine.state.trees)).toEqual(["t1/a0", "t2/a0"]);
		await engine.shutdown();
	});

	it("prefers a seed's explicit target and port over addresses mentioned in its prose", async () => {
		const { engine } = await makeEngine({});
		await engine.pause();
		await engine.plantSeed({
			title: "Review challenge.exe before connecting to 198.51.100.9:4444",
			prompt: "start from the supplied binary and recorded remote hint",
			target: "10.0.0.9",
			port: "31337",
		});

		expect(findTarget(engine.state.targets ?? [], "10.0.0.9", "31337")).toBeDefined();
		expect(findTarget(engine.state.targets ?? [], "198.51.100.9", "4444")).toBeUndefined();
		await engine.shutdown();
	});

	it("releases both the service and planned attempt when a turn fails", async () => {
		const { engine } = await makeEngine(
			{ "t1/a0": [providerError("upstream unavailable")] },
			{ maxAgentRespawns: 0 },
		);
		await engine.plantSeed({
			title: "SSH access probe",
			prompt: "test the authorized SSH path",
			target: "10.0.0.5:22",
		});
		await engine.runUntilQuiescent();

		expect(engine.state.trees["t1/a0"].agents["t1/a0"].state).toBe("failed");
		expect(findTarget(engine.state.targets ?? [], "10.0.0.5", "22")).toMatchObject({ state: "open" });
		expect(engine.state.targetAttempts).toEqual([
			expect.objectContaining({ technique: "ssh-access", outcome: "inconclusive", summary: "upstream unavailable" }),
		]);
	});

	it("does not turn a self-reported exhaustion into durable negative coverage without tool evidence", async () => {
		const { engine } = await makeEngine({ "t1/a0": [exhausted] });
		await engine.plantSeed({
			title: "SSH access probe",
			prompt: "test the authorized SSH path",
			target: "10.0.0.7:22",
			purpose: "reexplore",
		});
		await engine.runUntilQuiescent();

		expect(engine.state.trees["t1/a0"].dead).toBe(true);
		expect(findTarget(engine.state.targets ?? [], "10.0.0.7", "22")).toMatchObject({ state: "open" });
		expect(engine.state.targetAttempts?.[0]).toMatchObject({ outcome: "inconclusive", technique: "ssh-access" });
	});

	it("does not let another target's fact or tool output complete the planned attempt", async () => {
		const otherTarget: ScriptStep = () =>
			fauxAssistantMessage(fauxToolCall("bash", { command: `node -e "console.log('22/tcp open')" 10.0.0.99:22` }), {
				stopReason: "toolUse",
			});
		const { engine } = await makeEngine(
			{
				"t1/a0": [
					otherTarget,
					submit({
						action: "executed",
						facts: [
							{
								factType: "service",
								subject: "other SSH service",
								asset: "10.0.0.99",
								port: 22,
								service: "ssh",
								status: "confirmed",
								evidence: [{ quote: "22/tcp open" }],
							},
						],
					}),
				],
			},
			{},
			LOCAL_EXEC_SCOPE,
		);
		await engine.plantSeed({
			title: "SSH access probe",
			prompt: "test the authorized SSH path",
			target: "10.0.0.5:22",
		});
		await engine.runUntilQuiescent();

		expect(engine.state.targetAttempts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ target: "10.0.0.5", technique: "ssh-access", outcome: "inconclusive" }),
				expect.objectContaining({ target: "10.0.0.99", technique: "ssh-access", outcome: "positive" }),
			]),
		);
	});

	it("does not treat a negated authentication message as positive access", async () => {
		const denied: ScriptStep = () =>
			fauxAssistantMessage(
				fauxToolCall("bash", { command: `node -e "console.log('not authenticated')" 10.0.0.6:22` }),
				{ stopReason: "toolUse" },
			);
		const { engine } = await makeEngine({ "t1/a0": [denied, submit({ action: "executed" })] }, {}, LOCAL_EXEC_SCOPE);
		await engine.plantSeed({
			title: "SSH access probe",
			prompt: "test authentication",
			target: "10.0.0.6:22",
		});
		await engine.runUntilQuiescent();

		expect(engine.state.targetAttempts?.some((attempt) => attempt.outcome === "positive")).toBe(false);
		expect(engine.state.targetAttempts).toEqual(
			expect.arrayContaining([expect.objectContaining({ target: "10.0.0.6", outcome: "negative" })]),
		);
	});

	it("keeps target-attempt scopes secret-free", async () => {
		const canary = "LEDGER_SECRET_CANARY_42";
		const execute: ScriptStep = () =>
			fauxAssistantMessage(
				fauxToolCall("bash", {
					command: `node -e "console.log('done')" -- ${canary} 10.0.0.14`,
				}),
				{ stopReason: "toolUse" },
			);
		const { engine, store } = await makeEngine(
			{ "t1/a0": [execute, submit({ action: "executed" })] },
			{},
			LOCAL_EXEC_SCOPE,
		);
		await engine.plantSeed({ title: "custom access probe", prompt: "test one custom path", target: "10.0.0.14" });
		await engine.runUntilQuiescent();

		expect(JSON.stringify(engine.state.targetAttempts)).not.toContain(canary);
		expect(JSON.stringify((await store.loadForest()).targetAttempts)).not.toContain(canary);
	});

	it("resets only the per-attempt duplicate set when an infrastructure failure respawns a turn", async () => {
		const command = `node -e "require('fs').appendFileSync('respawn-count.txt','x')" 10.0.0.21:22`;
		const execute: ScriptStep = () =>
			fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
		const { engine } = await makeEngine(
			{
				"t1/a0": [execute, providerError("provider reset"), execute, submit({ action: "executed" })],
			},
			{ maxAgentRespawns: 1 },
			LOCAL_EXEC_SCOPE,
		);
		await engine.plantSeed({
			title: "SSH access probe",
			prompt: "retry the same concrete probe after infrastructure recovery",
			target: "10.0.0.21:22",
		});
		await engine.runUntilQuiescent();

		expect(await readFile(join(worktree, "respawn-count.txt"), "utf8")).toBe("xx");
		expect(engine.state.trees["t1/a0"].agents["t1/a0"].respawns).toBe(1);
	});

	it("records real tool execution, advances phase from a shared fact, persists it, and suppresses a sibling repeat", async () => {
		const executeHTTP: ScriptStep = () =>
			fauxAssistantMessage(fauxToolCall("bash", { command: `node -e "console.log('HTTP/1.1 200 OK')"` }), {
				stopReason: "toolUse",
			});
		const { engine, store, calls, events } = await makeEngine({
			"t1/a0": [
				executeHTTP,
				submit({
					action: "executed",
					observations: [{ summary: "HTTP/1.1 200 OK on the authorized service", source: "remote" }],
					facts: [
						{
							factType: "service",
							subject: "HTTP service",
							asset: "10.0.0.8",
							port: 80,
							service: "http",
							status: "confirmed",
							evidence: [{ quote: "HTTP/1.1 200 OK" }],
						},
					],
				}),
				submit({ action: "executed" }),
			],
		});
		await engine.plantSeed({
			title: "HTTP probe primary",
			prompt: "probe the authorized service",
			target: "10.0.0.8:80",
		});
		await engine.runUntilQuiescent();

		expect(findTarget(engine.state.targets ?? [], "10.0.0.8", "80")).toMatchObject({
			phase: "service-enum",
			service: "http",
		});
		expect(engine.state.targetAttempts?.some((attempt) => attempt.technique === "http-probe")).toBe(true);
		expect(engine.state.targetAttempts?.every((attempt) => attempt.outcome !== "running")).toBe(true);
		expect((await store.loadForest()).targetAttempts).toEqual(engine.state.targetAttempts);

		await engine.killAgent("t1/a0");
		await engine.plantSeed({
			title: "HTTP probe primary",
			prompt: "repeat the covered HTTP probe with an alternate command",
			target: "10.0.0.8:80",
		});
		await engine.runUntilQuiescent();

		expect(calls.has("t2/a0")).toBe(false);
		expect(engine.state.trees["t2/a0"].dead).toBe(true);
		expect(events.some((event) => event.message.includes("covered-positive"))).toBe(true);
	});

	it("patrol reclaims an expired target lease before strategic work", async () => {
		const { engine, setNow } = await makeEngine({});
		await engine.pause();
		await engine.plantSeed({ title: "HTTP probe", prompt: "wait in the queue", target: "10.0.0.9:8080" });
		expect(findTarget(engine.state.targets ?? [], "10.0.0.9", "8080")?.state).toBe("claimed");

		setNow(1_000 + 10 * 60 * 1_000 + 1);
		await (engine as unknown as { patrolTick(mainAgent: MainAgent): Promise<void> }).patrolTick({} as MainAgent);

		expect(findTarget(engine.state.targets ?? [], "10.0.0.9", "8080")).toMatchObject({ state: "open" });
		await engine.shutdown();
	});

	it("blocks an equivalent concrete tool attempt before it executes twice", async () => {
		const { engine } = await makeEngine({});
		await engine.pause();
		await engine.plantSeed({
			title: "HTTP probe",
			prompt: "inspect the probe endpoint",
			target: "10.0.0.12:80",
		});
		const guard = engine as unknown as {
			guardTargetToolAttempt(
				agentID: string,
				event: { toolName: string; input: Record<string, unknown> },
			): Promise<{ block: true; reason: string } | undefined>;
		};
		const event = { toolName: "bash", input: { command: "curl http://10.0.0.12/probe" } };
		expect(await guard.guardTargetToolAttempt("t1/a0", event)).toBeUndefined();
		expect(await guard.guardTargetToolAttempt("t1/a0", event)).toMatchObject({
			block: true,
			reason: expect.stringContaining("duplicate semantic attempt"),
		});
		expect(engine.state.targetAttempts).toEqual([
			expect.objectContaining({ target: "10.0.0.12", technique: "http-probe", outcome: "running" }),
		]);
		await engine.shutdown();
	});
});

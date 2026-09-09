import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner } from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine, type EngineEvent } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import {
	createScriptedModels,
	fauxAssistantMessage,
	fauxToolCall,
	lastPromptText,
	type ScriptStep,
	submit,
} from "./fakes.ts";

const SCOPE: ConfirmedScope = {
	category: "misc",
	description: "Inspect the supplied challenge",
	allowed: [],
	constraints: [],
};

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-engine-continuation-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const saveEvidence =
	(name: string): ScriptStep =>
	() =>
		fauxAssistantMessage(
			fauxToolCall("save_artifact", { category: "source", relpath: `${name}.txt`, content: name }),
			{ stopReason: "toolUse" },
		);

async function makeEngine(scripts: Record<string, ScriptStep[]>, budgets = DEFAULT_BUDGETS) {
	const store = await BlackboardStore.createRun(worktree, "run-continuation", budgets);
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
	const events: EngineEvent[] = [];
	const engine = await Engine.open({
		store,
		runner,
		budgets,
		scope: SCOPE,
		now: () => 5000,
		onEvent: (event) => events.push(event),
	});
	return { engine, calls, events };
}

describe("event-driven continuation scheduling", () => {
	it("immediately continues productive executed turns with a strict cap", async () => {
		const { engine, calls, events } = await makeEngine(
			{
				"t1/a0": [
					saveEvidence("one"),
					submit({ action: "executed", observations: [{ summary: "evidence one", source: "artifact" }] }),
					saveEvidence("two"),
					submit({ action: "executed", observations: [{ summary: "evidence two", source: "artifact" }] }),
				],
			},
			{ ...DEFAULT_BUDGETS, maxAutoContinuations: 1 },
		);

		await engine.plantSeed({ title: "Inspect evidence", prompt: "work the challenge" });
		await engine.runUntilQuiescent();

		expect(calls.get("t1/a0")).toHaveLength(4);
		expect(
			events
				.filter((event) => event.message.includes("immediate productive continuation"))
				.map((event) => event.message),
		).toHaveLength(1);
		expect(
			Object.values(engine.state.trees["t1/a0"].records).filter((record) => record.kind === "observation"),
		).toHaveLength(2);
	});

	it("starts a fresh bounded continuation chain after an external wake", async () => {
		const { engine, calls, events } = await makeEngine(
			{
				"t1/a0": [
					saveEvidence("chain-one-a"),
					submit({ action: "executed", observations: [{ summary: "chain one A", source: "artifact" }] }),
					saveEvidence("chain-one-b"),
					submit({ action: "executed", observations: [{ summary: "chain one B", source: "artifact" }] }),
					saveEvidence("chain-two-a"),
					submit({ action: "executed", observations: [{ summary: "chain two A", source: "artifact" }] }),
					saveEvidence("chain-two-b"),
					submit({ action: "executed", observations: [{ summary: "chain two B", source: "artifact" }] }),
				],
			},
			{ ...DEFAULT_BUDGETS, maxAutoContinuations: 1 },
		);

		await engine.plantSeed({ title: "Inspect two evidence chains", prompt: "work the challenge" });
		await engine.runUntilQuiescent();
		expect(calls.get("t1/a0")).toHaveLength(4);

		expect((await engine.wake("t1/a0")).ok).toBe(true);
		await engine.runUntilQuiescent();
		expect(calls.get("t1/a0")).toHaveLength(8);
		expect(events.filter((event) => event.message.includes("immediate productive continuation"))).toHaveLength(2);
	});

	it("coalesces later wake signals into one queued turn instead of dropping them", async () => {
		const { engine, calls } = await makeEngine({
			"t1/a0": [
				(ctx) => {
					const prompt = lastPromptText(ctx);
					expect(prompt).toContain("## Wake from the patrol");
					expect(prompt).toContain("Operator direction direction-1: first signal");
					expect(prompt).toContain("Operator direction direction-2: second signal");
					return fauxAssistantMessage(fauxToolCall("submit_turn_result", { action: "executed" }), {
						stopReason: "toolUse",
					});
				},
			],
		});

		await engine.pause();
		await engine.plantSeed({ title: "Queued step", prompt: "wait for direction" });
		await engine.steer("first signal", "t1/a0");
		await engine.steer("second signal", "t1/a0");
		await engine.resume();
		await engine.runUntilQuiescent();

		expect(calls.get("t1/a0")).toHaveLength(1);
	});

	it("preserves a wake signal merged behind an already queued refill", async () => {
		const { engine, calls } = await makeEngine({
			"t1/a0": [
				(ctx) => {
					const prompt = lastPromptText(ctx);
					expect(prompt).toContain("## Evidence-scored synthesis");
					expect(prompt).toContain("## New signal received while synthesis was queued");
					expect(prompt).toContain("fresh foothold on the internal service");
					return fauxAssistantMessage(fauxToolCall("submit_turn_result", { action: "executed" }), {
						stopReason: "toolUse",
					});
				},
			],
		});

		await engine.pause();
		await engine.plantSeed({ title: "Queued synthesis", prompt: "wait for evidence" });
		const schedule = engine as unknown as {
			schedule(tree: string, agentID: string, kind: "refill" | "wake", note?: string): void;
		};
		schedule.schedule("t1/a0", "t1/a0", "refill");
		schedule.schedule("t1/a0", "t1/a0", "wake", "fresh foothold on the internal service");
		await engine.resume();
		await engine.runUntilQuiescent();

		expect(calls.get("t1/a0")).toHaveLength(1);
	});
});

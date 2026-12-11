import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { QuestionManager } from "../src/question-manager.ts";
import type { AgentRuntime, AgentRuntimeRequest, AgentRuntimeResult } from "../src/types.ts";
import { QuestionWorkspace } from "../src/workspace.ts";
import { ScriptedRuntime } from "./helpers.ts";

const temporaryDirectories: string[] = [];

async function temporaryRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "ze-agent-dev4-test-"));
	temporaryDirectories.push(root);
	return root;
}

afterEach(async () => {
	for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("QuestionManager", () => {
	test("one question has one shared workspace for expert and subagents", async () => {
		const root = await temporaryRoot();
		const runtime = new ScriptedRuntime();
		const manager = new QuestionManager({ workspaceRoot: root, runtime });
		const unit = await manager.create({ id: "web-100", title: "Shared root", description: "Inspect the target" });

		await unit.start();

		const expectedRoot = join(root, "web-100");
		expect(unit.metadata.workspace).toBe(expectedRoot);
		expect(runtime.requests).toHaveLength(2);
		expect(new Set(runtime.requests.map((request) => request.question.workspace))).toEqual(new Set([expectedRoot]));
		expect(runtime.requests.map((request) => request.role).sort()).toEqual(["expert", "subagent"]);
		const state = unit.getState();
		expect(state.status).toBe("completed");
		expect(Object.values(state.subagents)).toHaveLength(1);
		expect(state.flags).toMatchObject([{ value: "flag{dev4}", status: "verified" }]);
	});

	test("question state and event history survive manager restart", async () => {
		const root = await temporaryRoot();
		const runtime = new ScriptedRuntime();
		const first = new QuestionManager({ workspaceRoot: root, runtime });
		const unit = await first.create({ id: "crypto-2", title: "Persistence", description: "Persist progress" });
		await unit.start();

		const second = new QuestionManager({ workspaceRoot: root, runtime: new ScriptedRuntime() });
		await second.load();
		const restored = second.require("crypto-2");
		expect(restored.getState()).toEqual(unit.getState());
		expect((await restored.events.history()).map((event) => event.type)).toContain("question.completed");
		const stateOnDisk = JSON.parse(await readFile(join(root, "crypto-2", ".agent", "state.json"), "utf8"));
		expect(stateOnDisk.status).toBe("completed");
	});

	test("different questions receive different roots", async () => {
		const root = await temporaryRoot();
		const manager = new QuestionManager({ workspaceRoot: root, runtime: new ScriptedRuntime() });
		const first = await manager.create({ id: "pwn-1", title: "First", description: "One" });
		const second = await manager.create({ id: "pwn-2", title: "Second", description: "Two" });
		expect(first.metadata.workspace).not.toBe(second.metadata.workspace);
	});

	test("question ids cannot escape the workspace root", async () => {
		const root = await temporaryRoot();
		expect(() => QuestionWorkspace.forQuestion(root, "../escape")).toThrow("invalid question id");
	});

	test("concurrent create returns one question unit and concurrent start admits one expert", async () => {
		const root = await temporaryRoot();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const runtime: AgentRuntime = {
			run: async (request: AgentRuntimeRequest): Promise<AgentRuntimeResult> => {
				await request.onSession?.("expert-session");
				await blocked;
				return { sessionId: "expert-session", text: "paused" };
			},
		};
		const manager = new QuestionManager({ workspaceRoot: root, runtime });
		const definition = { id: "race-1", title: "Race", description: "Check concurrency" };
		const [first, second] = await Promise.all([manager.create(definition), manager.create(definition)]);
		expect(first).toBe(second);

		const running = first.start();
		await expect(first.start()).rejects.toThrow("already running");
		release?.();
		await running;
	});

	test("stop reaches a running expert after its session is persisted", async () => {
		const root = await temporaryRoot();
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const stopped: string[] = [];
		const runtime: AgentRuntime = {
			run: async (request: AgentRuntimeRequest) => {
				await request.onSession?.("live-expert");
				await blocked;
				return { sessionId: "live-expert", text: "stopped" };
			},
			stop: async (sessionId) => {
				stopped.push(sessionId);
				release?.();
			},
		};
		const manager = new QuestionManager({ workspaceRoot: root, runtime });
		const unit = await manager.create({ id: "stop-1", title: "Stop", description: "Stop active expert" });
		const running = unit.start();
		for (let attempt = 0; attempt < 50 && unit.getState().expertSessionId === undefined; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		await unit.stop();
		await running;
		expect(stopped).toEqual(["live-expert"]);
		expect(unit.getState().status).toBe("stopped");
	});

	test("a waiting expert resumes the same durable session", async () => {
		const root = await temporaryRoot();
		const sessionInputs: Array<string | undefined> = [];
		const runtime: AgentRuntime = {
			run: async (request) => {
				sessionInputs.push(request.sessionId);
				const sessionId = request.sessionId ?? "durable-expert-session";
				await request.onSession?.(sessionId);
				return { sessionId, text: request.task };
			},
		};
		const manager = new QuestionManager({ workspaceRoot: root, runtime });
		const unit = await manager.create({ id: "resume-1", title: "Resume", description: "Continue later" });
		await unit.start();
		expect(unit.getState().status).toBe("waiting");
		await unit.steer("continue from previous findings");
		expect(sessionInputs).toEqual([undefined, "durable-expert-session"]);
		expect(unit.getState().expertSessionId).toBe("durable-expert-session");
	});
});

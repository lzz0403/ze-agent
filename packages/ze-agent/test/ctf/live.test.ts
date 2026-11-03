/**
 * live.test.ts — the 实况 live stream (src/ctf/web/live.ts) and its SSE route
 * (GET /api/runs/:id/live). LiveHub is tested with an in-memory fake harness;
 * the route test starts a real control plane and reads raw SSE bytes.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import {
	type LiveFrame,
	type LiveHarness,
	LiveHub,
	toolOutputText,
	translateStreamEvent,
} from "../../src/ctf/web/live.ts";
import { startWebControlPlane, type WebControlPlane } from "../../src/ctf/web/server.ts";
import { RunManager } from "../../src/ctf/web/supervisor.ts";
import { createScriptedModels, type ScriptStep, submit } from "./fakes.ts";

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 12_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await cond()) return;
		if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition not met in time");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

let worktree: string;
let controlPlane: WebControlPlane | undefined;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-live-"));
});

afterEach(async () => {
	await controlPlane?.close();
	controlPlane = undefined;
	await rm(worktree, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

class FakeHarness implements LiveHarness {
	readonly listeners = new Set<(event: any) => void>();
	subscribe(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	emit(event: unknown): void {
		for (const listener of [...this.listeners]) listener(event);
	}
}

const textDelta = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
const thinkDelta = (delta: string) => ({
	type: "message_update",
	assistantMessageEvent: { type: "thinking_delta", delta },
});
const toolStart = { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "id" } };
const toolEnd = {
	type: "tool_execution_end",
	toolCallId: "c1",
	toolName: "bash",
	isError: false,
	result: { content: [{ type: "text", text: "uid=0" }] },
};
const MAIN = { id: "main", role: "main" } as const;
const TREE_AGENT = { id: "t1/a0", tree: "t1", role: "tree" } as const;

// ---------------------------------------------------------------------------
// translateStreamEvent / toolOutputText (pure)
// ---------------------------------------------------------------------------

describe("translateStreamEvent", () => {
	it("maps text/thinking deltas and tool execution boundaries", () => {
		expect(translateStreamEvent(textDelta("你") as never)).toEqual({ type: "text", delta: "你" });
		expect(translateStreamEvent(thinkDelta("想") as never)).toEqual({ type: "thinking", delta: "想" });
		expect(translateStreamEvent(toolStart as never)).toEqual({
			type: "tool_start",
			id: "c1",
			name: "bash",
			args: { command: "id" },
		});
		expect(translateStreamEvent(toolEnd as never)).toEqual({
			type: "tool_end",
			id: "c1",
			name: "bash",
			isError: false,
			output: "uid=0",
		});
	});

	it("maps turn_end to done with stopReason and usage", () => {
		const frame = translateStreamEvent({
			type: "turn_end",
			message: { stopReason: "stop", usage: { input: 3, output: 1 } },
		} as never);
		expect(frame).toMatchObject({ type: "done", stopReason: "stop", usage: { input: 3, output: 1 } });
	});

	it("ignores events with no visible rendering", () => {
		expect(
			translateStreamEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta" } } as never),
		).toBeUndefined();
		expect(translateStreamEvent({ type: "turn_start" } as never)).toBeUndefined();
	});
});

describe("toolOutputText", () => {
	it("flattens text content, stringifies odd results, and caps at 8KB", () => {
		expect(
			toolOutputText({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }),
		).toBe("ab");
		expect(toolOutputText("plain")).toBe("plain");
		const big = toolOutputText({ content: [{ type: "text", text: "x".repeat(9 * 1024) }] });
		expect(big.length).toBeLessThan(9 * 1024);
		expect(big).toContain("已截断");
	});
});

// ---------------------------------------------------------------------------
// LiveHub
// ---------------------------------------------------------------------------

describe("LiveHub", () => {
	it("attach emits open, forwards translated frames with agent refs and increasing seq", () => {
		const hub = new LiveHub();
		const harness = new FakeHarness();
		const frames: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => frames.push(frame));
		hub.attach("run-1", MAIN, harness);
		harness.emit(textDelta("侦察"));
		harness.emit(toolStart);
		harness.emit(toolEnd);
		expect(frames.map((frame) => frame.event.type)).toEqual(["open", "text", "tool_start", "tool_end"]);
		expect(frames.map((frame) => frame.seq)).toEqual([1, 2, 3, 4]);
		expect(frames[1].agent).toEqual(MAIN);
		expect((frames[3].event as { output: string }).output).toBe("uid=0");
	});

	it("replays the buffer to late subscribers and honors afterSeq", () => {
		const hub = new LiveHub();
		const harness = new FakeHarness();
		hub.attach("run-1", MAIN, harness);
		harness.emit(textDelta("a"));
		harness.emit(textDelta("b"));
		const replayed: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => replayed.push(frame));
		expect(replayed.map((frame) => frame.event.type)).toEqual(["open", "text", "text"]);
		const tail: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => tail.push(frame), 2);
		expect(tail.map((frame) => frame.seq)).toEqual([3]);
	});

	it("tags frames per agent and closes a discarded harness", () => {
		const hub = new LiveHub();
		const frames: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => frames.push(frame));
		const mainHarness = new FakeHarness();
		const treeHarness = new FakeHarness();
		hub.attach("run-1", MAIN, mainHarness);
		hub.attach("run-1", TREE_AGENT, treeHarness);
		treeHarness.emit(thinkDelta("先看 80 端口"));
		expect(frames.at(-1)?.agent).toEqual(TREE_AGENT);
		hub.detach("run-1", "t1/a0");
		expect(frames.at(-1)?.event).toEqual({ type: "closed" });
		expect(frames.at(-1)?.agent).toEqual(TREE_AGENT);
		expect(treeHarness.listeners.size).toBe(0);
		treeHarness.emit(textDelta("late"));
		expect(frames.at(-1)?.event).toEqual({ type: "closed" }); // 退订后不再转发
	});

	it("a respawn re-attach replaces the stale subscription", () => {
		const hub = new LiveHub();
		const frames: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => frames.push(frame));
		const first = new FakeHarness();
		hub.attach("run-1", TREE_AGENT, first);
		const second = new FakeHarness();
		hub.attach("run-1", TREE_AGENT, second);
		expect(first.listeners.size).toBe(0);
		expect(frames.filter((frame) => frame.event.type === "open")).toHaveLength(2);
		second.emit(textDelta("x"));
		expect(frames.at(-1)?.event).toEqual({ type: "text", delta: "x" });
	});

	it("a throwing subscriber never breaks the run-side emit", () => {
		const hub = new LiveHub();
		const harness = new FakeHarness();
		hub.attach("run-1", MAIN, harness);
		hub.subscribe("run-1", () => {
			throw new Error("broken subscriber");
		});
		const frames: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => frames.push(frame));
		expect(() => harness.emit(textDelta("ok"))).not.toThrow();
		expect(frames.at(-1)?.event).toEqual({ type: "text", delta: "ok" });
	});

	it("finish drops live subscriptions but keeps the buffer for review", () => {
		const hub = new LiveHub();
		const harness = new FakeHarness();
		hub.attach("run-1", MAIN, harness);
		harness.emit(textDelta("done"));
		hub.finish("run-1");
		expect(harness.listeners.size).toBe(0);
		const replayed: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => replayed.push(frame));
		expect(replayed.map((frame) => frame.event.type)).toEqual(["open", "text", "closed"]);
	});

	it("the ring buffer is capped (oldest frames evicted)", () => {
		const hub = new LiveHub();
		const harness = new FakeHarness();
		hub.attach("run-1", MAIN, harness);
		for (let i = 0; i < 2100; i++) harness.emit(textDelta(`d${i}`));
		const replayed: LiveFrame[] = [];
		hub.subscribe("run-1", (frame) => replayed.push(frame));
		expect(replayed).toHaveLength(2000);
		expect(replayed[0].seq).toBe(102); // 1 open + 2100 deltas = 2101 total; kept 2000
	});
});

describe("LiveHub persistence (F22)", () => {
	it("persists frames to live.jsonl and cold-loads them into a fresh hub", async () => {
		const runDir = await mkdtemp(join(worktree, "run-1-"));
		const first = new LiveHub({ runDirFor: () => runDir });
		const harness = new FakeHarness();
		first.attach("run-1", MAIN, harness);
		harness.emit(textDelta("侦察"));
		harness.emit(toolStart);
		harness.emit(toolEnd);
		first.finish("run-1");
		await waitFor(async () => (await readFile(join(runDir, "live.jsonl"), "utf8").catch(() => "")).includes("uid=0"));

		// a fresh hub (server restart) cold-loads the tail, then replays it
		const second = new LiveHub({ runDirFor: () => runDir });
		await second.load("run-1");
		const replayed: LiveFrame[] = [];
		second.subscribe("run-1", (frame) => replayed.push(frame));
		expect(replayed.map((frame) => frame.event.type)).toEqual(["open", "text", "tool_start", "tool_end", "closed"]);
		expect(replayed.map((frame) => frame.seq)).toEqual([1, 2, 3, 4, 5]);
	});

	it("continues with monotonic seq after a cold load", async () => {
		const runDir = await mkdtemp(join(worktree, "run-2-"));
		const first = new LiveHub({ runDirFor: () => runDir });
		const harness = new FakeHarness();
		first.attach("run-2", MAIN, harness);
		harness.emit(textDelta("a"));
		await waitFor(async () => (await readFile(join(runDir, "live.jsonl"), "utf8").catch(() => "")).includes('"a"'));

		const second = new LiveHub({ runDirFor: () => runDir });
		await second.load("run-2");
		const respawned = new FakeHarness();
		second.attach("run-2", MAIN, respawned);
		respawned.emit(textDelta("b"));
		const replayed: LiveFrame[] = [];
		second.subscribe("run-2", (frame) => replayed.push(frame));
		expect(replayed.map((frame) => frame.event.type)).toEqual(["open", "text", "open", "text"]);
		expect(replayed.map((frame) => frame.seq)).toEqual([1, 2, 3, 4]);
	});

	it("skips a torn tail line and ignores a missing file", async () => {
		const runDir = await mkdtemp(join(worktree, "run-3-"));
		await writeFile(
			join(runDir, "live.jsonl"),
			'{"seq":1,"ts":1,"agent":{"id":"main","role":"main"},"event":{"type":"open"}}\n{"seq":2,"ts":1,"ag',
		);
		const hub = new LiveHub({ runDirFor: () => runDir });
		await hub.load("run-3");
		const replayed: LiveFrame[] = [];
		hub.subscribe("run-3", (frame) => replayed.push(frame));
		expect(replayed).toHaveLength(1);
		expect(replayed[0].seq).toBe(1);

		const other = new LiveHub({ runDirFor: () => join(worktree, "no-such-run") });
		await other.load("run-9");
		const none: LiveFrame[] = [];
		other.subscribe("run-9", (frame) => none.push(frame));
		expect(none).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// F24: paged history + roster over the full stream
// ---------------------------------------------------------------------------

describe("LiveHub paged history (F24)", () => {
	/**
	 * live.jsonl with interleaved frames: main open(1) text×5(2-6) | t1/a0
	 * open(7) text×8(8-15) closed(16) | main done(17).
	 */
	async function seedLiveFile(runDir: string): Promise<number> {
		const lines: string[] = [];
		let seq = 0;
		const push = (agent: Record<string, string>, event: Record<string, unknown>) => {
			lines.push(JSON.stringify({ seq: ++seq, ts: seq, agent, event }));
		};
		push({ id: "main", role: "main" }, { type: "open" });
		for (let i = 0; i < 5; i++) push({ id: "main", role: "main" }, { type: "text", delta: `m${i}` });
		push({ id: "t1/a0", tree: "t1/a0", role: "tree" }, { type: "open" });
		for (let i = 0; i < 8; i++) push({ id: "t1/a0", tree: "t1/a0", role: "tree" }, { type: "text", delta: `t${i}` });
		push({ id: "t1/a0", tree: "t1/a0", role: "tree" }, { type: "closed" });
		push({ id: "main", role: "main" }, { type: "done", stopReason: "stop" });
		await writeFile(join(runDir, "live.jsonl"), `${lines.join("\n")}\n`, "utf8");
		return seq;
	}

	it("pages one agent's frames backwards with hasMore and tail", async () => {
		const runDir = await mkdtemp(join(worktree, "run-h-"));
		await seedLiveFile(runDir);
		const hub = new LiveHub({ runDirFor: () => runDir });

		const page = await hub.history("run-h", { agent: "main", limit: 3 });
		expect(page.frames.map((frame) => frame.seq)).toEqual([5, 6, 17]);
		expect(page.hasMore).toBe(true);
		expect(page.tail).toBe(17);

		const older = await hub.history("run-h", { agent: "main", beforeSeq: 5, limit: 3 });
		expect(older.frames.map((frame) => frame.seq)).toEqual([2, 3, 4]);
		expect(older.hasMore).toBe(true);

		const oldest = await hub.history("run-h", { agent: "main", beforeSeq: 2, limit: 3 });
		expect(oldest.frames.map((frame) => frame.seq)).toEqual([1]);
		expect(oldest.hasMore).toBe(false);
	});

	it("unfiltered history covers every agent; unknown runs page empty", async () => {
		const runDir = await mkdtemp(join(worktree, "run-h2-"));
		await seedLiveFile(runDir);
		const hub = new LiveHub({ runDirFor: () => runDir });
		const page = await hub.history("run-h2", { limit: 4 });
		expect(page.frames.map((frame) => frame.seq)).toEqual([14, 15, 16, 17]);
		expect(page.hasMore).toBe(true);

		const empty = new LiveHub({ runDirFor: () => join(worktree, "gone") });
		expect(await empty.history("nope")).toEqual({ frames: [], hasMore: false, tail: 0 });
	});

	it("merges the in-memory tail over the persisted file (flush lag), deduped by seq", async () => {
		const runDir = await mkdtemp(join(worktree, "run-h3-"));
		await seedLiveFile(runDir);
		const hub = new LiveHub({ runDirFor: () => runDir });
		await hub.load("run-h3"); // memory now mirrors the file
		const harness = new FakeHarness();
		hub.attach("run-h3", MAIN, harness); // seq 18 lands in memory before the flush
		const page = await hub.history("run-h3", { agent: "main", limit: 2 });
		expect(page.tail).toBe(18);
		expect(page.frames.map((frame) => frame.seq)).toEqual([17, 18]);
		// no duplicated seqs from the file+memory overlap
		const all = await hub.history("run-h3", { limit: 2000 });
		expect(all.frames.map((frame) => frame.seq)).toEqual([...Array(18).keys()].map((i) => i + 1));
	});

	it("agents() derives the roster from the full stream, incl. the quiet main agent", async () => {
		const runDir = await mkdtemp(join(worktree, "run-h4-"));
		await seedLiveFile(runDir);
		const hub = new LiveHub({ runDirFor: () => runDir });
		const { agents, tail } = await hub.agents("run-h4");
		expect(tail).toBe(17);
		expect(agents.map((agent) => agent.id)).toEqual(["main", "t1/a0"]);
		expect(agents[0]).toMatchObject({ id: "main", role: "main", open: true, frames: 7 });
		expect(agents[1]).toMatchObject({ id: "t1/a0", tree: "t1/a0", role: "tree", open: false, frames: 10 });
	});

	it("agents() sees agents evicted from the ring-buffer tail (memory-only hubs page what they have)", async () => {
		const hub = new LiveHub();
		const mainHarness = new FakeHarness();
		const treeHarness = new FakeHarness();
		hub.attach("run-q", MAIN, mainHarness);
		hub.attach("run-q", TREE_AGENT, treeHarness);
		for (let i = 0; i < 2100; i++) treeHarness.emit(textDelta(`d${i}`));
		// the 2000-frame tail holds only tree deltas — the roster still lists main
		const { agents } = await hub.agents("run-q");
		expect(agents.map((agent) => agent.id)).toEqual(["main", "t1/a0"]);
		// …but without persistence, paged history only reaches the tail window
		const page = await hub.history("run-q", { agent: "main", limit: 10 });
		expect(page.frames).toHaveLength(0);
	});
});

describe("GET /api/runs/:id/live/history + /live/agents (F24)", () => {
	it("serves paged history with the agent filter and rejects bad params", async () => {
		const hub = new LiveHub();
		controlPlane = await startWebControlPlane({ worktree, port: 0, live: hub });
		const harness = new FakeHarness();
		hub.attach("run-x", MAIN, harness);
		harness.emit(textDelta("早帧"));
		harness.emit(textDelta("晚帧"));

		const page = (await fetch(`${controlPlane.url}/api/runs/run-x/live/history?agent=main&limit=1`).then((r) =>
			r.json(),
		)) as { frames: LiveFrame[]; hasMore: boolean; tail: number };
		expect(page.frames.map((frame) => frame.event)).toEqual([{ type: "text", delta: "晚帧" }]);
		expect(page.hasMore).toBe(true);
		expect(page.tail).toBe(3);

		const older = (await fetch(`${controlPlane.url}/api/runs/run-x/live/history?agent=main&beforeSeq=3&limit=5`).then(
			(r) => r.json(),
		)) as { frames: LiveFrame[]; hasMore: boolean };
		expect(older.frames.map((frame) => frame.seq)).toEqual([1, 2]);
		expect(older.hasMore).toBe(false);

		expect((await fetch(`${controlPlane.url}/api/runs/run-x/live/history?beforeSeq=abc`)).status).toBe(400);
		expect((await fetch(`${controlPlane.url}/api/runs/run-x/live/history?limit=0`)).status).toBe(400);
	});

	it("serves the roster with tail; both routes 404 without a live hub", async () => {
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		expect((await fetch(`${controlPlane.url}/api/runs/run-x/live/history`)).status).toBe(404);
		expect((await fetch(`${controlPlane.url}/api/runs/run-x/live/agents`)).status).toBe(404);
		await controlPlane.close();

		const hub = new LiveHub();
		controlPlane = await startWebControlPlane({ worktree, port: 0, live: hub });
		const harness = new FakeHarness();
		hub.attach("run-x", MAIN, harness);
		hub.attach("run-x", TREE_AGENT, new FakeHarness());
		hub.detach("run-x", "t1/a0");
		const data = (await fetch(`${controlPlane.url}/api/runs/run-x/live/agents`).then((r) => r.json())) as {
			agents: Record<string, unknown>[];
			tail: number;
		};
		expect(data.tail).toBe(3);
		expect(data.agents).toHaveLength(2);
		expect(data.agents[0]).toMatchObject({ id: "main", role: "main", open: true, frames: 1 });
		expect(data.agents[1]).toMatchObject({ id: "t1/a0", tree: "t1", role: "tree", open: false, frames: 2 });
	});

	it("the live SSE honors the ?after= anchor — no replay burst", async () => {
		const hub = new LiveHub();
		controlPlane = await startWebControlPlane({ worktree, port: 0, live: hub });
		const harness = new FakeHarness();
		hub.attach("run-x", MAIN, harness);
		harness.emit(textDelta("早帧")); // seq 2 — anchored out
		const response = await fetch(`${controlPlane.url}/api/runs/run-x/live?after=2`);
		expect(response.status).toBe(200);
		harness.emit(textDelta("晚帧")); // seq 3 — streamed
		const body = await readUntil(response.body!, (text) => text.includes("晚帧"));
		expect(body).not.toContain("早帧");
		expect(body).toContain("晚帧");
	});
});

// ---------------------------------------------------------------------------
// SSE route
// ---------------------------------------------------------------------------

/** Read SSE chunks until `stop` matches the accumulated text, then cancel. */
async function readUntil(body: ReadableStream<Uint8Array>, stop: (text: string) => boolean): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			if (stop(text)) break;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return text;
}

describe("GET /api/runs/:id/live", () => {
	it("streams replayed + live frames with id lines, then follows attach/close", async () => {
		const hub = new LiveHub();
		controlPlane = await startWebControlPlane({ worktree, port: 0, live: hub });
		const harness = new FakeHarness();
		hub.attach("run-x", MAIN, harness);
		harness.emit(textDelta("早帧"));
		const response = await fetch(`${controlPlane.url}/api/runs/run-x/live`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		const body = await readUntil(response.body!, (text) => text.includes("早帧"));
		expect(body).toContain("id: 1\n");
		expect(body).toContain('"type":"open"');
		expect(body).toContain('"delta":"早帧"');
	});

	it("404s when the plane has no live hub; unknown runs stream heartbeats", async () => {
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		expect(await fetch(`${controlPlane.url}/api/runs/run-x/live`).then((r) => r.status)).toBe(404);
		await controlPlane.close();
		controlPlane = undefined;

		const hub = new LiveHub();
		controlPlane = await startWebControlPlane({ worktree, port: 0, live: hub });
		const response = await fetch(`${controlPlane.url}/api/runs/nope/live`);
		expect(response.status).toBe(200);
		const head = await readUntil(response.body!, (text) => text.includes("event: heartbeat"));
		expect(head).toContain("event: heartbeat");
	});
});

// ---------------------------------------------------------------------------
// 端到端接线：RunManager → executeRun → AgentRunner/MainAgent 钩子 → LiveHub
// ---------------------------------------------------------------------------

describe("live wiring (supervisor → harness taps)", () => {
	it("a launched run streams main + tree agent harness frames into the hub", async () => {
		const scripts: Record<string, ScriptStep[]> = {
			main: [
				submit(
					{
						seeds: [
							{
								title: "seed A",
								prompt: "probe: seed A",
								rationale: "why seed A",
								expectedObservation: "see seed A",
								priority: 9,
							},
						],
					},
					"submit_seeds",
				),
				...Array.from({ length: 120 }, () => submit({}, "patrol_decision")),
			],
			"t1/a0": [submit({ action: "executed", observations: [{ summary: "ok", source: "tool" }] })],
		};
		const { models, model } = createScriptedModels(scripts);
		const hub = new LiveHub();
		const manager = new RunManager({
			worktree,
			budgets: {
				...DEFAULT_BUDGETS,
				maxTrees: 1,
				maxRefillsPerIdea: 1,
				patrolIntervalSec: 1,
				agentTurnTimeoutSec: 30,
				maxAgentRespawns: 1,
			},
			maxConcurrentRuns: 1,
			skills: [],
			live: { models, model },
			configPath: join(worktree, "ze-agentdev.json"),
			liveHub: hub,
		});
		controlPlane = await startWebControlPlane({ worktree, port: 0, supervisor: manager, live: hub });
		manager.attachControlPlane(controlPlane);
		try {
			const response = await fetch(`${controlPlane.url}/api/runs`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					category: "web",
					description: "Test the authorized web target",
					target: "https://target.htb",
					orchestrationMode: "forest",
				}),
			});
			expect(response.status).toBe(201);
			const { runID } = (await response.json()) as { runID: string };
			const frames: LiveFrame[] = [];
			hub.subscribe(runID, (frame) => frames.push(frame));
			await waitFor(
				() =>
					frames.some((frame) => frame.agent.id === "main" && frame.event.type === "open") &&
					frames.some((frame) => frame.agent.id === "t1/a0" && frame.event.type === "open"),
			);
			// main 的 submit_seeds 工具调用也进了实况流
			expect(
				frames.some(
					(frame) =>
						frame.agent.id === "main" && frame.event.type === "tool_end" && frame.event.name === "submit_seeds",
				),
			).toBe(true);
			expect(frames.find((frame) => frame.agent.id === "t1/a0")?.agent).toMatchObject({
				tree: "t1/a0",
				role: "tree",
			});
		} finally {
			await manager.shutdown();
		}
	}, 30_000);
});

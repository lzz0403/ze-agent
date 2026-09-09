/**
 * chat.test.ts — the free-chat service (src/ctf/web/chat.ts) and its HTTP
 * routes. ChatService runs against the real JSONL session store in a tmp
 * worktree with a scripted harness injected; the route tests stub ChatApi.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentHarnessEvent, Session } from "../../src/ctf/pi.ts";
import type { LiveRoleModels } from "../../src/ctf/run.ts";
import { ChatError, type ChatHarnessHandle, ChatService, type ChatStreamEvent } from "../../src/ctf/web/chat.ts";
import { startWebControlPlane, type WebControlPlane } from "../../src/ctf/web/server.ts";

let worktree: string;
let controlPlane: WebControlPlane | undefined;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-chat-"));
});

afterEach(async () => {
	await controlPlane?.close();
	controlPlane = undefined;
	await rm(worktree, { recursive: true, force: true });
});

const fakeLive = {} as LiveRoleModels; // pass-through: the injected factory never touches it

const USAGE = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Script = (
	emit: (event: AgentHarnessEvent) => void,
	text: string,
	session: Session,
) => Promise<Awaited<ReturnType<ChatHarnessHandle["prompt"]>>>;

/** A scripted ChatHarnessHandle: subscribe captures the listener, prompt runs the script. */
function scripted(script: Script, flags?: { aborted?: () => void }) {
	const handles: ChatHarnessHandle[] = [];
	const factory = (session: Session): ChatHarnessHandle => {
		let listener: ((event: AgentHarnessEvent) => void) | undefined;
		const handle: ChatHarnessHandle = {
			subscribe(l) {
				listener = l;
				return () => {};
			},
			prompt: (text) => script((e) => listener?.(e), text, session),
			abort: async () => {
				flags?.aborted?.();
			},
			shutdown: () => {},
		};
		handles.push(handle);
		return handle;
	};
	return { factory, handles };
}

async function collect(events: AsyncIterable<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
	const out: ChatStreamEvent[] = [];
	for await (const event of events) out.push(event);
	return out;
}

describe("ChatService", () => {
	it("creates sessions and lists them with a placeholder title", async () => {
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const { id } = await chat.create();
		const sessions = await chat.list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({ id, title: "新对话" });
		expect(typeof sessions[0]!.updatedAt).toBe("number");
	});

	it("binds a session to a chosen workspace and lists sessions across workspaces", async () => {
		const other = join(worktree, "elsewhere");
		await mkdir(other, { recursive: true });
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const home = await chat.create();
		const away = await chat.create({ workdir: other });
		const byId = new Map((await chat.list()).map((session) => [session.id, session]));
		expect(byId.size).toBe(2);
		expect(byId.get(home.id)!.workdir).toBe(worktree);
		expect(byId.get(away.id)!.workdir).toBe(resolve(other));
	});

	it("rejects a non-directory workdir at create", async () => {
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		await expect(chat.create({ workdir: join(worktree, "missing") })).rejects.toMatchObject({
			code: "invalid_workdir",
		});
	});

	it("browse lists visible subdirectories and rejects non-directories", async () => {
		await mkdir(join(worktree, "beta"));
		await mkdir(join(worktree, "alpha"));
		await mkdir(join(worktree, ".hidden"));
		await writeFile(join(worktree, "file.txt"), "x");
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const result = await chat.browse();
		expect(result.path).toBe(worktree);
		expect(result.dirs.map((dir) => dir.name)).toEqual(["alpha", "beta"]);
		expect(result.dirs[0]!.path).toBe(join(worktree, "alpha"));
		await expect(chat.browse(join(worktree, "file.txt"))).rejects.toMatchObject({ code: "invalid_workdir" });
	});

	it("streams text/thinking/tool events in order and finishes with usage", async () => {
		const { factory } = scripted(async (emit) => {
			emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "想" } } as never);
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你" } } as never);
			emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "好" } } as never);
			emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } } as never);
			emit({
				type: "tool_execution_end",
				toolCallId: "t1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "a.txt" }] },
				isError: false,
			} as never);
			return { stopReason: "stop", usage: USAGE as never };
		});
		const chat = new ChatService({ worktree, resolveLive: async () => fakeLive, createHarness: factory });
		const { id } = await chat.create();
		const events = await collect(await chat.prompt(id, "hi"));
		expect(events.map((event) => event.type)).toEqual(["thinking", "text", "text", "tool_start", "tool_end", "done"]);
		expect(events[1]).toMatchObject({ delta: "你" });
		expect(events[3]).toMatchObject({ id: "t1", name: "bash", args: { command: "ls" } });
		expect(events[4]).toMatchObject({ id: "t1", isError: false, output: "a.txt" });
		expect(events[5]).toMatchObject({ type: "done", stopReason: "stop", usage: USAGE });
	});

	it("normalizes history from the session file, toolResults matched by id", async () => {
		const now = Date.now();
		const { factory } = scripted(async (_emit, text, session) => {
			const s = session as {
				appendMessage(m: unknown): Promise<string>;
			};
			await s.appendMessage({ role: "user", content: text, timestamp: now });
			await s.appendMessage({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "先看目录" },
					{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
					{ type: "text", text: "看到 a.txt" },
				],
				api: "anthropic",
				provider: "kimi",
				model: "k3",
				usage: USAGE,
				stopReason: "toolUse",
				timestamp: now + 1,
			});
			await s.appendMessage({
				role: "toolResult",
				toolCallId: "t1",
				toolName: "bash",
				content: [{ type: "text", text: "a.txt" }],
				isError: false,
				timestamp: now + 2,
			});
			return { stopReason: "stop", usage: USAGE as never };
		});
		const chat = new ChatService({ worktree, resolveLive: async () => fakeLive, createHarness: factory });
		const { id } = await chat.create();
		await collect(await chat.prompt(id, "列一下目录"));
		const history = await chat.history(id);
		expect(history).toHaveLength(3);
		expect(history![0]).toMatchObject({ role: "user", text: "列一下目录" });
		expect(history![1]!.role).toBe("assistant");
		expect(history![1]!.parts).toEqual([
			{ kind: "thinking", text: "先看目录" },
			{ kind: "tool", id: "t1", name: "bash", args: { command: "ls" } },
			{ kind: "text", text: "看到 a.txt" },
		]);
		expect(history![2]).toMatchObject({ role: "toolResult", toolCallId: "t1", output: "a.txt", isError: false });
		// 标题派生自首条用户消息
		expect((await chat.list())[0]!.title).toBe("列一下目录");
	});

	it("rejects a second concurrent prompt with busy", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { factory } = scripted(async () => {
			await gate;
			return { stopReason: "stop" };
		});
		const chat = new ChatService({ worktree, resolveLive: async () => fakeLive, createHarness: factory });
		const { id } = await chat.create();
		const first = await chat.prompt(id, "one");
		await expect(chat.prompt(id, "two")).rejects.toMatchObject({ code: "busy" });
		release();
		await collect(first);
	});

	it("stop() aborts the cached harness; unknown ids return false", async () => {
		let aborted = false;
		const { factory } = scripted(async () => ({ stopReason: "stop" }), {
			aborted: () => {
				aborted = true;
			},
		});
		const chat = new ChatService({ worktree, resolveLive: async () => fakeLive, createHarness: factory });
		const { id } = await chat.create();
		await collect(await chat.prompt(id, "hi"));
		expect(await chat.stop(id)).toBe(true);
		expect(aborted).toBe(true);
		expect(await chat.stop("missing")).toBe(false);
	});

	it("refuses prompts without a configured model", async () => {
		const chat = new ChatService({
			worktree,
			resolveLive: async () => undefined,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const { id } = await chat.create();
		await expect(chat.prompt(id, "hi")).rejects.toMatchObject({ code: "no_model" });
	});

	it("remove() deletes the session; history then reports not-found", async () => {
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const { id } = await chat.create();
		expect(await chat.remove(id)).toBe(true);
		expect(await chat.history(id)).toBeUndefined();
		expect(await chat.remove(id)).toBe(false);
		await expect(chat.prompt(id, "hi")).rejects.toMatchObject({ code: "not_found" });
	});

	it("recordLaunch persists a launch entry that history and the title reflect", async () => {
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const { id } = await chat.create();
		expect(await chat.recordLaunch("missing", { text: "x", runID: "r0" })).toBe(false);
		expect(await chat.recordLaunch(id, { text: "Pwn the portal at 10.0.0.8", runID: "r1", category: "web" })).toBe(
			true,
		);
		const history = await chat.history(id);
		expect(history).toHaveLength(1);
		expect(history![0]).toMatchObject({
			role: "launch",
			text: "Pwn the portal at 10.0.0.8",
			runID: "r1",
			category: "web",
		});
		// 启动条目也是标题来源（首条用户消息的替代）
		expect((await chat.list())[0]!.title).toBe("Pwn the portal at 10.0.0.8");
	});

	it("setWorkdir rebinds an empty session, replacing its id", async () => {
		const other = join(worktree, "elsewhere");
		await mkdir(other, { recursive: true });
		const chat = new ChatService({
			worktree,
			resolveLive: async () => fakeLive,
			createHarness: scripted(async () => ({ stopReason: "stop" })).factory,
		});
		const { id } = await chat.create();
		const moved = await chat.setWorkdir(id, other);
		expect(moved.id).not.toBe(id);
		const sessions = await chat.list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({ id: moved.id, workdir: resolve(other) });
		expect(await chat.history(id)).toBeUndefined();
		// 同一工作区 → 幂等短路，不重建
		expect(await chat.setWorkdir(moved.id, other)).toEqual({ id: moved.id });
	});

	it("setWorkdir refuses a session that already has entries", async () => {
		const other = join(worktree, "elsewhere");
		await mkdir(other, { recursive: true });
		const { factory } = scripted(async (_emit, text, session) => {
			await (session as { appendMessage(m: unknown): Promise<string> }).appendMessage({
				role: "user",
				content: text,
				timestamp: Date.now(),
			});
			return { stopReason: "stop" };
		});
		const chat = new ChatService({ worktree, resolveLive: async () => fakeLive, createHarness: factory });
		const { id } = await chat.create();
		await collect(await chat.prompt(id, "hi"));
		await expect(chat.setWorkdir(id, other)).rejects.toMatchObject({ code: "not_empty" });
		await expect(chat.setWorkdir("missing", other)).rejects.toMatchObject({ code: "not_found" });
	});
});

describe("chat routes", () => {
	it("serves session CRUD and streams prompt events as SSE frames", async () => {
		const prompts: string[] = [];
		controlPlane = await startWebControlPlane({
			worktree,
			port: 0,
			chat: {
				list: async () => [{ id: "c1", title: "你好", createdAt: "2026-08-18T00:00:00Z", updatedAt: 1 }],
				create: async () => ({ id: "c1" }),
				browse: async () => ({ path: worktree, parent: worktree, dirs: [] }),
				history: async (id) => (id === "c1" ? [{ id: "e1", role: "user", timestamp: 1, text: "hi" }] : undefined),
				remove: async () => true,
				prompt: async (id, text) => {
					prompts.push(`${id}:${text}`);
					async function* frames(): AsyncIterable<ChatStreamEvent> {
						yield { type: "text", delta: "你" };
						yield { type: "done", stopReason: "stop" };
					}
					return frames();
				},
				stop: async () => true,
				recordLaunch: async () => true,
				setWorkdir: async () => ({ id: "c1" }),
			},
		});
		const base = controlPlane.url;
		const sessions = (await fetch(`${base}/api/chat/sessions`).then((r) => r.json())) as { sessions: unknown[] };
		expect(sessions.sessions).toHaveLength(1);

		const created = await fetch(`${base}/api/chat/sessions`, { method: "POST" });
		expect(created.status).toBe(201);

		const history = (await fetch(`${base}/api/chat/sessions/c1/messages`).then((r) => r.json())) as {
			messages: unknown[];
		};
		expect(history.messages).toHaveLength(1);
		expect(await fetch(`${base}/api/chat/sessions/nope/messages`).then((r) => r.status)).toBe(404);

		const stream = await fetch(`${base}/api/chat/sessions/c1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "你好" }),
		});
		expect(stream.status).toBe(200);
		expect(stream.headers.get("content-type")).toContain("text/event-stream");
		const body = await stream.text();
		expect(body).toContain('data: {"type":"text","delta":"你"}');
		expect(body).toContain('data: {"type":"done","stopReason":"stop"}');
		expect(prompts).toEqual(["c1:你好"]);
	});

	it("validates input and maps ChatError codes to status codes", async () => {
		controlPlane = await startWebControlPlane({
			worktree,
			port: 0,
			chat: {
				list: async () => [],
				create: async () => ({ id: "c1" }),
				browse: async () => ({ path: worktree, parent: worktree, dirs: [] }),
				history: async () => undefined,
				remove: async () => false,
				prompt: async (id) => {
					if (id === "busy") throw new ChatError("busy", "already running");
					throw new ChatError("not_found", `chat session not found: ${id}`);
				},
				stop: async () => false,
				recordLaunch: async () => false,
				setWorkdir: async () => ({ id: "c1" }),
			},
		});
		const base = controlPlane.url;
		const empty = await fetch(`${base}/api/chat/sessions/c1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "  " }),
		});
		expect(empty.status).toBe(400);
		const busy = await fetch(`${base}/api/chat/sessions/busy/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi" }),
		});
		expect(busy.status).toBe(409);
		const missing = await fetch(`${base}/api/chat/sessions/nope/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hi" }),
		});
		expect(missing.status).toBe(404);
	});

	it("passes workdir to create and serves the browse endpoint", async () => {
		const createdWith: (string | undefined)[] = [];
		controlPlane = await startWebControlPlane({
			worktree,
			port: 0,
			chat: {
				list: async () => [],
				create: async (options) => {
					createdWith.push(options?.workdir);
					return { id: "c1" };
				},
				browse: async (path) => ({
					path: path ?? worktree,
					parent: worktree,
					dirs: [{ name: "sub", path: join(worktree, "sub") }],
				}),
				history: async () => undefined,
				remove: async () => false,
				prompt: async () => {
					throw new ChatError("not_found", "nope");
				},
				stop: async () => false,
				recordLaunch: async () => true,
				setWorkdir: async (_id, dir) => ({ id: `moved:${dir}` }),
			},
		});
		const base = controlPlane.url;
		const created = await fetch(`${base}/api/chat/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workdir: "D:\\work" }),
		});
		expect(created.status).toBe(201);
		expect(createdWith).toEqual(["D:\\work"]);
		// 空 body 也允许（默认工作区）
		expect((await fetch(`${base}/api/chat/sessions`, { method: "POST" })).status).toBe(201);
		expect(createdWith).toEqual(["D:\\work", undefined]);
		const listing = (await fetch(`${base}/api/chat/browse`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		}).then((r) => r.json())) as { dirs: unknown[] };
		expect(listing.dirs).toHaveLength(1);
	});

	it("records launches and rebinds workdirs over HTTP", async () => {
		const launches: unknown[] = [];
		controlPlane = await startWebControlPlane({
			worktree,
			port: 0,
			chat: {
				list: async () => [],
				create: async () => ({ id: "c1" }),
				browse: async () => ({ path: worktree, parent: worktree, dirs: [] }),
				history: async () => [],
				remove: async () => false,
				prompt: async () => {
					throw new ChatError("not_found", "nope");
				},
				stop: async () => false,
				recordLaunch: async (id, entry) => {
					launches.push({ id, ...entry });
					return id === "c1";
				},
				setWorkdir: async (id, dir) => {
					if (id === "full") throw new ChatError("not_empty", "会话已有内容，工作区只能在首条消息前更换");
					if (id === "nope") throw new ChatError("not_found", `chat session not found: ${id}`);
					return { id: `moved:${dir}` };
				},
			},
		});
		const base = controlPlane.url;
		const launch = await fetch(`${base}/api/chat/sessions/c1/launches`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "Pwn the portal", runID: "r1", category: "web" }),
		});
		expect(launch.status).toBe(201);
		expect(launches).toEqual([{ id: "c1", text: "Pwn the portal", runID: "r1", category: "web" }]);
		expect(
			(
				await fetch(`${base}/api/chat/sessions/nope/launches`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ text: "x", runID: "r1" }),
				})
			).status,
		).toBe(404);
		expect(
			(
				await fetch(`${base}/api/chat/sessions/c1/launches`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ runID: "r1" }),
				})
			).status,
		).toBe(400);

		const moved = await fetch(`${base}/api/chat/sessions/c1/workdir`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workdir: "D:\\work" }),
		});
		expect(moved.status).toBe(200);
		expect(await moved.json()).toEqual({ id: "moved:D:\\work" });
		expect(
			(
				await fetch(`${base}/api/chat/sessions/full/workdir`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ workdir: "D:\\work" }),
				})
			).status,
		).toBe(409);
		expect(
			(
				await fetch(`${base}/api/chat/sessions/nope/workdir`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ workdir: "D:\\work" }),
				})
			).status,
		).toBe(404);
		expect(
			(
				await fetch(`${base}/api/chat/sessions/c1/workdir`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({}),
				})
			).status,
		).toBe(400);
	});

	it("reports 409 when chat is not configured (F6 posture)", async () => {
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		const response = await fetch(`${controlPlane.url}/api/chat/sessions`);
		expect(response.status).toBe(409);
		expect(((await response.json()) as { error: string }).error).toContain("chat is not configured");
	});
});

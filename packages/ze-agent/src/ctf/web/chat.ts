/**
 * chat.ts — the free-chat service behind the web UI 对话 page (#/chat).
 *
 * Multi-session, tool-enabled conversations over AgentHarness (bash / read /
 * write / edit in the session's workspace), persisted as JSONL sessions under
 * <worktree>/.ze-agent/chat-sessions/ (the same .ze-agent/ directory convention
 * as the platform coordinator). Each session is bound at creation to a workspace
 * directory (the JSONL store groups by cwd); the harness's tools run with that
 * directory as cwd. The picker dialog is fed by browse(). The harness is the
 * volatile wrapper; the session file is the durable body — restarts lose only
 * the in-memory harness cache.
 *
 * Streamed to the browser as SSE frames by the api.ts route layer; every
 * ChatStreamEvent becomes one `data: {json}` frame. Models are re-resolved
 * from ze-agentdev.json on every prompt (via the injected resolveLive), so model
 * edits in the settings view apply without a restart — same posture as the
 * launch path (§13.9).
 */

import { open, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { WebSearchSettings } from "../config.ts";
import {
	AgentHarness,
	type AgentHarnessEvent,
	createBashTool,
	createEditTool,
	createJsonlSessionStore,
	createReadTool,
	createSessionRepository,
	createWriteTool,
	type ExecutionEnv,
	type JsonlSessionStoreFileSystem,
	NodeExecutionEnv,
	type Session,
	type Usage,
} from "../pi.ts";
import type { LiveRoleModels } from "../run.ts";
import { WorkerExecutionEnv } from "../tool-worker/env.ts";
import type { ToolWorkerManager } from "../tool-worker/manager.ts";
import { createWebSearchTools } from "../web-search.ts";
import { translateStreamEvent } from "./live.ts";

/** One SSE frame's payload, streamed to the chat page during a prompt. */
export type ChatStreamEvent =
	| { type: "text"; delta: string }
	| { type: "thinking"; delta: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
	| { type: "tool_end"; id: string; name: string; isError: boolean; output: string }
	| { type: "done"; stopReason: string; usage?: Usage }
	| { type: "error"; message: string };

export interface ChatSessionSummary {
	readonly id: string;
	readonly title: string;
	readonly createdAt: string;
	/** File mtime (epoch ms) — bumps on every appended entry. */
	readonly updatedAt: number;
	/** The workspace (cwd) the session's tools run in — bound at creation. */
	readonly workdir?: string;
}

/** One directory listing for the workspace picker (POST /api/chat/browse). */
export interface ChatBrowseResult {
	readonly path: string;
	readonly parent: string;
	readonly dirs: readonly { name: string; path: string }[];
}

/** Normalized history shapes for the chat page (mirrors the transcript model). */
export type ChatPart =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "thinking"; readonly text: string }
	| { readonly kind: "tool"; readonly id: string; readonly name: string; readonly args: unknown };

export interface ChatHistoryItem {
	readonly id: string;
	readonly role: "user" | "assistant" | "toolResult" | "launch";
	readonly timestamp: number;
	/** user: the plain-text draft. launch: the run description. */
	readonly text?: string;
	/** assistant: content in the model's original order (text/thinking/toolCall). */
	readonly parts?: readonly ChatPart[];
	/** toolResult: which call this resolves, plus its (capped) text output. */
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
	readonly output?: string;
	readonly stopReason?: string;
	readonly errorMessage?: string;
	readonly usage?: Usage;
	/** launch: the solve run that was started from this conversation. */
	readonly runID?: string;
	readonly category?: string;
}

export interface ChatApi {
	list(): Promise<ChatSessionSummary[]>;
	create(options?: { workdir?: string }): Promise<{ id: string }>;
	browse(path?: string): Promise<ChatBrowseResult>;
	history(id: string): Promise<ChatHistoryItem[] | undefined>;
	remove(id: string): Promise<boolean>;
	prompt(id: string, text: string): Promise<AsyncIterable<ChatStreamEvent>>;
	stop(id: string): Promise<boolean>;
	/** Persist a solve-run launch (description + run reference) into the session. */
	recordLaunch(id: string, entry: { text: string; runID: string; category?: string }): Promise<boolean>;
	/** Rebind an empty session to a new workspace; returns the replacement session id. */
	setWorkdir(id: string, workdir: string): Promise<{ id: string }>;
}

export type ChatErrorCode = "not_found" | "busy" | "no_model" | "invalid_workdir" | "not_empty";

export class ChatError extends Error {
	readonly code: ChatErrorCode;
	constructor(code: ChatErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

/** The pi-ai Message union as stored in session MessageEntry rows. */
type StoredMessage =
	| { role: "user"; content: string | { type: string; text?: string }[]; timestamp: number }
	| {
			role: "assistant";
			content: (
				| { type: "text"; text: string }
				| { type: "thinking"; thinking: string }
				| { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
			)[];
			usage: Usage;
			stopReason: string;
			errorMessage?: string;
			timestamp: number;
	  }
	| {
			role: "toolResult";
			toolCallId: string;
			toolName: string;
			content: { type: string; text?: string }[];
			isError: boolean;
			timestamp: number;
	  };

interface StoredEntry {
	type: string;
	id: string;
	timestamp: string;
	message?: StoredMessage;
	/** custom_message entries (customType "chat-launch") carry solve-run launches. */
	customType?: string;
	content?: string | { type: string; text?: string }[];
	details?: { category?: string; runID?: string };
}

/** The tool_result payload cap streamed to the browser (the file keeps all). */
const OUTPUT_CAP = 8 * 1024;
/** Title derivation reads only the head of the session file. */
const TITLE_READ_CAP = 4096;
const TITLE_LENGTH = 40;

/** The bash guard: the same catastrophic patterns the CTF policy layer denies. */
const DANGEROUS_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
	{ pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/, reason: "recursive force delete from /" },
	{ pattern: /\bmkfs\b/, reason: "filesystem format" },
	{ pattern: /\bdd\b[^|]*\bof=\/dev\//, reason: "raw write to a device" },
	{ pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;:/, reason: "fork bomb" },
	{ pattern: /\b(shutdown|reboot|poweroff|halt)\b/, reason: "host power operation" },
];
/** The agent must not read/rewrite its own chat session files. */
const CHAT_INTERNAL_PATTERN = /[/\\]\.ze-agent[/\\]chat-sessions[/\\]/;

/** Minimal push-queue async iterable: prompt() events → SSE frames. */
class EventQueue implements AsyncIterable<ChatStreamEvent> {
	private readonly items: ChatStreamEvent[] = [];
	private readonly waiters: ((item: ChatStreamEvent | undefined) => void)[] = [];
	private closed = false;

	push(item: ChatStreamEvent): void {
		if (this.closed) return;
		const waiter = this.waiters.shift();
		if (waiter !== undefined) waiter(item);
		else this.items.push(item);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const waiter of this.waiters.splice(0)) waiter(undefined);
	}

	async *[Symbol.asyncIterator](): AsyncIterator<ChatStreamEvent> {
		for (;;) {
			const item =
				this.items.length > 0
					? this.items.shift()!
					: this.closed
						? undefined
						: await new Promise<ChatStreamEvent | undefined>((resolve) => this.waiters.push(resolve));
			if (item === undefined) return;
			yield item;
		}
	}
}

/** A live harness handle: the entry point of the test-injected factory. */
export interface ChatHarnessHandle {
	prompt(text: string): Promise<{ stopReason: string; errorMessage?: string; usage?: Usage }>;
	abort(): Promise<unknown>;
	subscribe(listener: (event: AgentHarnessEvent) => void): () => void;
	shutdown(): void;
}

interface HarnessEntry {
	readonly handle: ChatHarnessHandle;
	readonly session: Session;
}

export interface ChatServiceOptions {
	readonly worktree: string;
	/** Re-resolves ze-agentdev.json per prompt; undefined → prompts are refused. */
	readonly resolveLive: () => Promise<LiveRoleModels | undefined>;
	readonly resolveWebSearch?: () => Promise<WebSearchSettings | undefined>;
	/** Defaults to <worktree>/.ze-agent/chat-sessions. */
	readonly sessionsRoot?: string;
	/**
	 * Tool-worker manager (docker-worker-plan): bash goes through its worker
	 * (local or docker) per session workspace. Absent → plain host execution.
	 */
	readonly workers?: ToolWorkerManager;
	/** Test seam: wrap a session in a scripted harness instead of a live one. */
	readonly createHarness?: (session: Session, live: LiveRoleModels) => ChatHarnessHandle;
}

export class ChatService implements ChatApi {
	private readonly options: ChatServiceOptions;
	private readonly harnesses = new Map<string, Promise<HarnessEntry>>();
	private readonly running = new Set<string>();
	private repository?: ReturnType<typeof createSessionRepository>;

	constructor(options: ChatServiceOptions) {
		this.options = options;
	}

	private async repo(): Promise<ReturnType<typeof createSessionRepository>> {
		if (this.repository === undefined) {
			const worktree = this.options.worktree;
			const store = createJsonlSessionStore({
				fs: new NodeExecutionEnv({ cwd: worktree }) as unknown as JsonlSessionStoreFileSystem,
				sessionsRoot: this.options.sessionsRoot ?? join(worktree, ".ze-agent", "chat-sessions"),
			});
			this.repository = createSessionRepository({ store });
		}
		return this.repository;
	}

	/** All sessions, across every workspace (the store groups by cwd). */
	private async chatMetas() {
		const repo = await this.repo();
		const metas = (await repo.list(undefined as never)) as {
			id: string;
			createdAt: string;
			cwd?: string;
			path?: string;
			metadata?: Record<string, unknown>;
		}[];
		return metas.filter((meta) => meta.metadata?.kind === "chat");
	}

	private async findMeta(id: string) {
		const metas = await this.chatMetas();
		return metas.find((meta) => meta.id === id);
	}

	async list(): Promise<ChatSessionSummary[]> {
		const metas = await this.chatMetas();
		const summaries: ChatSessionSummary[] = [];
		for (const meta of metas) {
			let title = "新对话";
			let updatedAt = Date.parse(meta.createdAt) || 0;
			if (meta.path !== undefined) {
				try {
					const [head, info] = await Promise.all([readHead(meta.path, TITLE_READ_CAP), stat(meta.path)]);
					updatedAt = info.mtimeMs;
					title = deriveTitle(head) ?? title;
				} catch {
					// The file vanished mid-list — keep the placeholder title.
				}
			}
			summaries.push({ id: meta.id, title, createdAt: meta.createdAt, updatedAt, workdir: meta.cwd });
		}
		summaries.sort((a, b) => b.updatedAt - a.updatedAt);
		return summaries;
	}

	/** Validate a caller-supplied workspace; undefined/empty → the supervisor worktree. */
	private async resolveWorkdir(workdir?: string): Promise<string> {
		if (workdir === undefined || workdir.trim() === "") return this.options.worktree;
		const resolved = resolve(workdir);
		try {
			if (!(await stat(resolved)).isDirectory()) throw new Error("not a directory");
		} catch {
			throw new ChatError("invalid_workdir", `not a directory: ${workdir}`);
		}
		return resolved;
	}

	async create(options?: { workdir?: string }): Promise<{ id: string }> {
		const workdir = await this.resolveWorkdir(options?.workdir);
		const repo = await this.repo();
		const session = await repo.create({
			cwd: workdir,
			metadata: { kind: "chat" },
		} as never);
		const meta = (await session.getMetadata()) as { id: string };
		return { id: meta.id };
	}

	/** Directory listing for the workspace picker; defaults to the worktree. */
	async browse(path?: string): Promise<ChatBrowseResult> {
		const target = path === undefined || path.trim() === "" ? this.options.worktree : resolve(path);
		try {
			if (!(await stat(target)).isDirectory()) throw new Error("not a directory");
		} catch {
			throw new ChatError("invalid_workdir", `not a directory: ${target}`);
		}
		const entries = await readdir(target, { withFileTypes: true });
		const dirs = entries
			.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
			.map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
			.sort((left, right) => left.name.localeCompare(right.name));
		return { path: target, parent: dirname(target), dirs };
	}

	async history(id: string): Promise<ChatHistoryItem[] | undefined> {
		const meta = await this.findMeta(id);
		if (meta === undefined) return undefined;
		const repo = await this.repo();
		const session = await repo.open(meta as never);
		const entries = (await session.getBranch()) as StoredEntry[];
		const items: ChatHistoryItem[] = [];
		for (const entry of entries) {
			if (entry.type === "custom_message" && entry.customType === "chat-launch") {
				const text =
					typeof entry.content === "string"
						? entry.content
						: (entry.content ?? [])
								.filter((part) => part.type === "text" && typeof part.text === "string")
								.map((part) => part.text!)
								.join("");
				items.push({
					id: entry.id,
					role: "launch",
					timestamp: Date.parse(entry.timestamp) || 0,
					text,
					...(entry.details?.category !== undefined ? { category: entry.details.category } : {}),
					...(entry.details?.runID !== undefined ? { runID: entry.details.runID } : {}),
				});
				continue;
			}
			if (entry.type !== "message" || entry.message === undefined) continue;
			const message = entry.message;
			const base = { id: entry.id, timestamp: message.timestamp || Date.parse(entry.timestamp) || 0 };
			if (message.role === "user") {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.filter((part) => part.type === "text" && typeof part.text === "string")
								.map((part) => part.text!)
								.join("");
				items.push({ ...base, role: "user", text });
			} else if (message.role === "assistant") {
				const parts: ChatPart[] = [];
				for (const part of message.content) {
					if (part.type === "text") parts.push({ kind: "text", text: part.text });
					else if (part.type === "thinking") parts.push({ kind: "thinking", text: part.thinking });
					else if (part.type === "toolCall")
						parts.push({ kind: "tool", id: part.id, name: part.name, args: part.arguments });
				}
				items.push({
					...base,
					role: "assistant",
					parts,
					stopReason: message.stopReason,
					...(message.errorMessage !== undefined ? { errorMessage: message.errorMessage } : {}),
					usage: message.usage,
				});
			} else {
				const text = message.content
					.filter((part) => part.type === "text" && typeof part.text === "string")
					.map((part) => part.text!)
					.join("");
				items.push({
					...base,
					role: "toolResult",
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					isError: message.isError,
					output: text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n…（输出过长，已截断）` : text,
				});
			}
		}
		return items;
	}

	async remove(id: string): Promise<boolean> {
		const cached = this.harnesses.get(id);
		this.harnesses.delete(id);
		if (cached !== undefined) {
			try {
				(await cached).handle.shutdown();
			} catch {
				// already shut down — the session file is what matters
			}
		}
		const meta = await this.findMeta(id);
		if (meta === undefined) return false;
		const repo = await this.repo();
		await repo.delete(meta as never);
		return true;
	}

	async stop(id: string): Promise<boolean> {
		const cached = this.harnesses.get(id);
		if (cached === undefined) return false;
		try {
			await (await cached).handle.abort();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Persist a solve launch: one custom_message entry (customType
	 * "chat-launch") holding the description text + run reference. Custom
	 * entries never enter the model's context — the run has its own engine.
	 */
	async recordLaunch(id: string, entry: { text: string; runID: string; category?: string }): Promise<boolean> {
		const meta = await this.findMeta(id);
		if (meta === undefined) return false;
		const repo = await this.repo();
		const session = await repo.open(meta as never);
		await session.appendCustomMessageEntry("chat-launch", entry.text, true, {
			runID: entry.runID,
			...(entry.category !== undefined ? { category: entry.category } : {}),
		});
		return true;
	}

	/**
	 * Rebind the workspace of a session that has no entries yet. The JSONL store
	 * groups sessions by cwd, so this recreates the session under the new
	 * workdir and deletes the old one — the returned id replaces the old one.
	 */
	async setWorkdir(id: string, workdir: string): Promise<{ id: string }> {
		const meta = await this.findMeta(id);
		if (meta === undefined) throw new ChatError("not_found", `chat session not found: ${id}`);
		const resolved = await this.resolveWorkdir(workdir);
		if (resolved === meta.cwd) return { id };
		const repo = await this.repo();
		const session = await repo.open(meta as never);
		const entries = await session.getBranch();
		if (entries.length > 0) {
			throw new ChatError("not_empty", "会话已有内容，工作区只能在首条消息前更换");
		}
		const cached = this.harnesses.get(id);
		this.harnesses.delete(id);
		if (cached !== undefined) {
			try {
				(await cached).handle.shutdown();
			} catch {
				// already shut down
			}
		}
		const created = await repo.create({ cwd: resolved, metadata: { kind: "chat" } } as never);
		const newMeta = (await created.getMetadata()) as { id: string };
		await repo.delete(meta as never);
		return { id: newMeta.id };
	}

	async prompt(id: string, text: string): Promise<AsyncIterable<ChatStreamEvent>> {
		// Preflight: surface not-found/busy/no-model as HTTP status codes (the
		// route maps ChatError.code) instead of mid-stream error frames.
		if (this.running.has(id)) throw new ChatError("busy", "this conversation is already running a turn");
		const entry = await this.ensureHarness(id);
		if (this.running.has(id)) throw new ChatError("busy", "this conversation is already running a turn");
		this.running.add(id);
		const queue = new EventQueue();
		const bridge = this.bridge(entry.handle, queue);
		void this.drive(entry.handle, text, queue, bridge, id);
		return queue;
	}

	/** Subscribe to the harness and translate AgentEvents into ChatStreamEvents. */
	private bridge(handle: ChatHarnessHandle, queue: EventQueue): () => void {
		return handle.subscribe((event) => {
			const translated = translateStreamEvent(event);
			// turn_end translates to "done" — in chat the done frame is pushed by
			// drive() from the prompt result (it carries the final stopReason).
			if (
				translated !== undefined &&
				translated.type !== "done" &&
				translated.type !== "retry" &&
				translated.type !== "open" &&
				translated.type !== "closed"
			) {
				queue.push(translated);
			}
		});
	}

	private async drive(
		handle: ChatHarnessHandle,
		text: string,
		queue: EventQueue,
		unsubscribe: () => void,
		id: string,
	): Promise<void> {
		try {
			const result = await handle.prompt(text);
			if (result.stopReason === "error") {
				queue.push({ type: "error", message: result.errorMessage ?? "model request failed" });
			} else {
				queue.push({
					type: "done",
					stopReason: result.stopReason,
					...(result.usage !== undefined ? { usage: result.usage } : {}),
				});
			}
		} catch (cause) {
			queue.push({ type: "error", message: cause instanceof Error ? cause.message : String(cause) });
		} finally {
			unsubscribe();
			this.running.delete(id);
			queue.close();
		}
	}

	private async ensureHarness(id: string): Promise<HarnessEntry> {
		const cached = this.harnesses.get(id);
		if (cached !== undefined) return cached;
		const built = this.buildHarness(id);
		this.harnesses.set(id, built);
		try {
			return await built;
		} catch (cause) {
			this.harnesses.delete(id);
			throw cause;
		}
	}

	private async buildHarness(id: string): Promise<HarnessEntry> {
		const meta = await this.findMeta(id);
		if (meta === undefined) throw new ChatError("not_found", `chat session not found: ${id}`);
		const live = await this.options.resolveLive();
		if (live === undefined) {
			throw new ChatError(
				"no_model",
				"no live model configured — set the model/API settings (model, baseUrl, token or credentials) " +
					"via the settings view or the ZE_* environment",
			);
		}
		const repo = await this.repo();
		const session = await repo.open(meta as never);
		const handle =
			this.options.createHarness !== undefined
				? this.options.createHarness(session, live)
				: await this.defaultHarness(session, live, meta.cwd ?? this.options.worktree);
		return { handle, session };
	}

	/**
	 * The live AgentHarness: bash/read/write/edit in the session workspace + the
	 * bash guard. With a worker manager configured, bash routes through the
	 * resolved ToolWorker (local or docker); the filesystem tools stay on host.
	 */
	private async defaultHarness(session: Session, live: LiveRoleModels, workdir: string): Promise<ChatHarnessHandle> {
		const webSearch = await this.options.resolveWebSearch?.();
		const host = new NodeExecutionEnv({ cwd: workdir });
		const worker = await this.options.workers?.forWorkdir(workdir);
		const env = worker === undefined ? host : new WorkerExecutionEnv(host, worker);
		const harness = new AgentHarness({
			session: session as never,
			models: live.models,
			model: live.mainModel,
			tools: [
				createBashTool(),
				createReadTool(),
				createWriteTool(),
				createEditTool(),
				...createWebSearchTools<{ env: ExecutionEnv }>(webSearch),
			],
			toolContext: { env },
			systemPrompt:
				`你是 ze-agent 的内置对话助手，工作区目录是 ${workdir}。` +
				"你可以使用 bash / read / write / edit 工具帮用户完成编程、调试、安全分析等任务，文件操作默认都在该工作区内。" +
				(worker?.kind === "docker"
					? "bash 命令在 docker 工具容器中执行，工作区挂载在容器内 /workspace；read/write/edit 直接操作宿主机工作区。"
					: "") +
				"回答默认使用中文（用户用其它语言时跟随用户），简洁直接；代码和命令要可直接运行。",
			streamOptions: { timeoutMs: 300_000, maxRetries: 2 },
			thinkingLevel: "medium",
		});
		harness.on("tool_call", (event) => {
			if (event.toolName === "bash") {
				const command = String(event.input.command ?? "");
				for (const { pattern, reason } of DANGEROUS_PATTERNS) {
					if (pattern.test(command)) return { block: true, reason: `dangerous command denied: ${reason}` };
				}
				if (CHAT_INTERNAL_PATTERN.test(command)) {
					return { block: true, reason: "chat session files under .ze-agent/chat-sessions/ are off-limits" };
				}
			}
			if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
				const path = String(event.input.path ?? "");
				if (CHAT_INTERNAL_PATTERN.test(path)) {
					return { block: true, reason: "chat session files under .ze-agent/chat-sessions/ are off-limits" };
				}
			}
			return undefined;
		});
		return {
			prompt: (text) => harness.prompt(text),
			abort: () => harness.abort(),
			subscribe: (listener) => harness.subscribe(listener),
			shutdown: () => harness.requestShutdown(),
		};
	}
}

/** The session title: the first user message's head, single-lined. */
async function readHead(path: string, bytes: number): Promise<string> {
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(bytes);
		const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} finally {
		await handle.close();
	}
}

function deriveTitle(head: string): string | undefined {
	for (const line of head.split("\n")) {
		const isUser = line.includes('"role":"user"');
		const isLaunch = line.includes('"customType":"chat-launch"');
		if (!isUser && !isLaunch) continue;
		try {
			const entry = JSON.parse(line) as StoredEntry;
			const content = isLaunch ? entry.content : entry.message?.role === "user" ? entry.message.content : undefined;
			if (content === undefined) continue;
			const text =
				typeof content === "string"
					? content
					: content
							.filter((part) => part.type === "text" && typeof part.text === "string")
							.map((part) => part.text!)
							.join("");
			const flat = text.replace(/\s+/g, " ").trim();
			if (flat === "") continue;
			return flat.length > TITLE_LENGTH ? `${flat.slice(0, TITLE_LENGTH)}…` : flat;
		} catch {
			// a truncated final line — keep scanning
		}
	}
	return undefined;
}

// toolOutputText now lives in ./live.ts (shared with the 实况 stream).

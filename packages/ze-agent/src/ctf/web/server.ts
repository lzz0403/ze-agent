import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import type { EngineEvent } from "../engine.ts";
import type { IntakeIo } from "../intake.ts";
import type { PlatformCampaignApi } from "../platform/campaign.ts";
import type { PlatformSkillGenerator } from "../platform/generator.ts";
import type { ToolWorkerManager } from "../tool-worker/manager.ts";
import type {
	ActiveRun,
	ApiContext,
	IntakeController,
	IntakeView,
	SettingsApi,
	SkillsApi,
	SupervisorApi,
} from "./api.ts";
import { handleApi } from "./api.ts";
import type { ChatApi } from "./chat.ts";
import { WebEventBus } from "./events.ts";
import type { LiveHub } from "./live.ts";
import { UI_EMBEDDED } from "./ui-embedded.ts";

export interface WebServerOptions {
	readonly worktree: string;
	readonly host?: string;
	readonly port?: number;
	readonly allowRemote?: boolean;
	readonly token?: string;
	/** §13.9 supervisor routes (POST /api/runs, per-run console); absent in F6 posture. */
	readonly supervisor?: SupervisorApi;
	/** ze-agent.json CRUD (§13.9); absent in F6 posture. */
	readonly settings?: SettingsApi;
	/** User skill library reads (§13.9); absent in F6 posture. */
	readonly skills?: SkillsApi;
	/** Free-chat service (#/chat 对话页); absent in F6 posture. */
	readonly chat?: ChatApi;
	/** Tool-worker manager: GET /api/worker status + POST /api/worker/reprobe. */
	readonly workers?: ToolWorkerManager;
	/** Live agent stream hub: GET /api/runs/:id/live SSE (the 实况 view). */
	readonly live?: LiveHub;
	readonly platformSkillGenerator?: PlatformSkillGenerator;
}

export interface WebControlPlane {
	readonly host: string;
	readonly port: number;
	readonly url: string;
	readonly events: WebEventBus;
	readonly intake: IntakeController & IntakeIo;
	/** Register an active run's controls (F7: one entry per in-process run). */
	registerRun(run: ActiveRun): void;
	/** Remove a run from the active registry (finished/aborted). */
	unregisterRun(runID: string): void;
	/** Look up a registered run's controls (the supervisor's wake path). */
	getRun(runID: string): ActiveRun | undefined;
	registerPlatform(platform: PlatformCampaignApi): void;
	publishEngineEvent(runID: string, event: EngineEvent): void;
	/** F29: push an out-of-band console line (operator request notifications). */
	publishConsoleLine(runID: string, line: string): void;
	close(): Promise<void>;
}

class BrowserIntake implements IntakeController, IntakeIo {
	private readonly messages: string[] = [];
	private pending?: { readonly prompt: string; readonly resolve: (answer: string) => void };
	readonly runID: string;
	private readonly events: WebEventBus;

	constructor(runID: string, events: WebEventBus) {
		this.runID = runID;
		this.events = events;
	}

	ask(question: string): Promise<string> {
		if (this.pending !== undefined) throw new Error("browser intake already has a pending question");
		this.events.publish({ type: "intake", message: question, runID: this.runID });
		return new Promise((resolve) => {
			this.pending = { prompt: question, resolve };
		});
	}

	print(text: string): void {
		this.messages.push(text);
		if (this.messages.length > 100) this.messages.shift();
		this.events.publish({ type: "intake", message: text, runID: this.runID });
	}

	view(): IntakeView {
		return {
			runID: this.runID,
			messages: [...this.messages],
			waiting: this.pending !== undefined,
			...(this.pending !== undefined ? { prompt: this.pending.prompt } : {}),
		};
	}

	answer(answer: string): { ok: boolean; error?: string } {
		const pending = this.pending;
		if (pending === undefined) return { ok: false, error: "intake is not waiting for an answer" };
		this.pending = undefined;
		pending.resolve(answer);
		return { ok: true };
	}
}

function isLoopback(host: string): boolean {
	return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function contentType(path: string): string | undefined {
	switch (extname(path)) {
		case ".html":
			return "text/html; charset=utf-8";
		case ".js":
			return "text/javascript; charset=utf-8";
		case ".css":
			return "text/css; charset=utf-8";
		case ".svg":
			return "image/svg+xml";
		default:
			return undefined;
	}
}

async function requestFrom(req: IncomingMessage, origin: string): Promise<Request> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	const body = chunks.length === 0 ? undefined : Buffer.concat(chunks);
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (Array.isArray(value)) for (const item of value) headers.append(name, item);
		else if (value !== undefined) headers.set(name, value);
	}
	return new Request(new URL(req.url ?? "/", origin), {
		method: req.method,
		headers,
		...(body !== undefined && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
	});
}

async function sendResponse(response: Response, res: ServerResponse): Promise<void> {
	res.statusCode = response.status;
	response.headers.forEach((value, name) => {
		res.setHeader(name, value);
	});
	if (response.body === null) {
		res.end();
		return;
	}
	Readable.fromWeb(response.body as NodeReadableStream).pipe(res);
}

async function serveUi(pathname: string): Promise<Response> {
	const name =
		pathname === "/" || !pathname.includes(".")
			? "index.html"
			: pathname.replace(/^\/assets\//, "").replace(/^\//, "");
	// The built posture serves the bundled ui-dist; the source posture serves
	// the ui/ module tree as-is (dev without a build step). Subpaths are
	// allowed for the module tree, extension-allowlisted and containment-checked.
	const type = contentType(name);
	if (type === undefined || name.includes("..")) return new Response("Not found", { status: 404 });
	const roots = [new URL("./ui-dist/", import.meta.url), new URL("./ui/", import.meta.url)];
	for (const root of roots) {
		try {
			const path = resolve(fileURLToPath(new URL(name, root)));
			if (!path.startsWith(`${resolve(fileURLToPath(root))}${sep}`)) continue;
			return new Response(await readFile(path), {
				headers: {
					"content-type": type,
					"cache-control": name === "index.html" ? "no-store" : "public, max-age=300",
				},
			});
		} catch {
			// Try the next root.
		}
	}
	// Compiled-binary fallback: loose UI files are unreachable inside the
	// binary, so the build embeds them (scripts/build-web.mjs → ui-embedded.ts).
	const embedded = UI_EMBEDDED[name];
	if (embedded !== undefined) {
		return new Response(embedded, {
			headers: { "content-type": type, "cache-control": "no-store" },
		});
	}
	return new Response("Not found", { status: 404 });
}

function handleSse(req: IncomingMessage, res: ServerResponse, context: ApiContext, runID: string): void {
	const requestUrl = new URL(req.url ?? "/", "http://localhost");
	if (
		context.token !== undefined &&
		req.headers.authorization !== `Bearer ${context.token}` &&
		requestUrl.searchParams.get("token") !== context.token
	) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "unauthorized" }));
		return;
	}
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache, no-transform",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	res.write(": connected\n\n");
	const lastID = Number(req.headers["last-event-id"] ?? 0);
	const write = (event: ReturnType<WebEventBus["publish"]>) => {
		if (event.runID !== undefined && event.runID !== runID) return;
		res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	};
	for (const event of context.events.since(Number.isFinite(lastID) ? lastID : 0)) write(event);
	const unsubscribe = context.events.subscribe(write);
	const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
	const close = () => {
		clearInterval(heartbeat);
		unsubscribe();
	};
	req.once("close", close);
	res.once("close", close);
}

/**
 * The 实况 stream: per-run token-level agent frames from the LiveHub. Unlike
 * the engine-event SSE above, frames are JSON data-only (no event:/id:) and
 * the hub replays its per-run ring buffer on subscribe, so a late viewer
 * gets immediate context. Runs unknown to the hub simply stream heartbeats.
 */
async function handleLiveSse(
	req: IncomingMessage,
	res: ServerResponse,
	context: ApiContext,
	runID: string,
): Promise<void> {
	const requestUrl = new URL(req.url ?? "/", "http://localhost");
	if (
		context.token !== undefined &&
		req.headers.authorization !== `Bearer ${context.token}` &&
		requestUrl.searchParams.get("token") !== context.token
	) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "unauthorized" }));
		return;
	}
	if (context.live === undefined) {
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "live stream not available" }));
		return;
	}
	// F22: cold-load the persisted stream (live.jsonl) before subscribing, so
	// the replay covers history from before a restart/eviction.
	await context.live.load(runID);
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache, no-transform",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	res.write(": connected\n\n");
	// Last-Event-ID (EventSource auto-reconnect) wins; ?after= anchors the
	// initial connect so the client can fetch history first, then resume the
	// stream without a replay burst (F24).
	const afterParam = requestUrl.searchParams.get("after");
	const lastSeq = Number(req.headers["last-event-id"] ?? afterParam ?? 0);
	const unsubscribe = context.live.subscribe(
		runID,
		(frame) => {
			res.write(`id: ${frame.seq}\ndata: ${JSON.stringify(frame)}\n\n`);
		},
		Number.isFinite(lastSeq) ? lastSeq : 0,
	);
	const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
	const close = () => {
		clearInterval(heartbeat);
		unsubscribe();
	};
	req.once("close", close);
	res.once("close", close);
}

/** The live routes' bearer-token check (same rule as the run-event SSE). */
function liveAuthorized(req: IncomingMessage, requestUrl: URL, context: ApiContext): boolean {
	return (
		context.token === undefined ||
		req.headers.authorization === `Bearer ${context.token}` ||
		requestUrl.searchParams.get("token") === context.token
	);
}

/** F24: 404 + undefined-narrowing shared by the two live JSON routes. */
function liveOr404(res: ServerResponse, context: ApiContext): LiveHub | undefined {
	if (context.live !== undefined) return context.live;
	res.writeHead(404, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: "live stream not available" }));
	return undefined;
}

/**
 * F24: dsh-style paged history over the full live stream —
 * GET /api/runs/:id/live/history?agent=<id>&beforeSeq=<n>&limit=<m>.
 */
async function handleLiveHistory(
	req: IncomingMessage,
	res: ServerResponse,
	context: ApiContext,
	runID: string,
): Promise<void> {
	const requestUrl = new URL(req.url ?? "/", "http://localhost");
	if (!liveAuthorized(req, requestUrl, context)) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "unauthorized" }));
		return;
	}
	const live = liveOr404(res, context);
	if (live === undefined) return;
	const agent = requestUrl.searchParams.get("agent") ?? undefined;
	const beforeSeqRaw = requestUrl.searchParams.get("beforeSeq");
	const beforeSeq = beforeSeqRaw === null ? undefined : Number(beforeSeqRaw);
	const limitRaw = requestUrl.searchParams.get("limit");
	const limit = limitRaw === null ? undefined : Number(limitRaw);
	if (
		(beforeSeqRaw !== null && !Number.isInteger(beforeSeq)) ||
		(limitRaw !== null && (!Number.isInteger(limit) || (limit as number) < 1))
	) {
		res.writeHead(400, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "beforeSeq/limit must be positive integers" }));
		return;
	}
	const page = await live.history(runID, {
		...(agent !== undefined ? { agent } : {}),
		...(beforeSeq !== undefined ? { beforeSeq } : {}),
		...(limit !== undefined ? { limit } : {}),
	});
	res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(page));
}

/**
 * F24: the 实况 roster from the full stream (incl. agents absent from the
 * ring-buffer tail) — GET /api/runs/:id/live/agents.
 */
async function handleLiveAgents(
	req: IncomingMessage,
	res: ServerResponse,
	context: ApiContext,
	runID: string,
): Promise<void> {
	const requestUrl = new URL(req.url ?? "/", "http://localhost");
	if (!liveAuthorized(req, requestUrl, context)) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "unauthorized" }));
		return;
	}
	const live = liveOr404(res, context);
	if (live === undefined) return;
	const { agents, tail } = await live.agents(runID);
	res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify({ agents, tail }));
}

export async function startWebControlPlane(options: WebServerOptions): Promise<WebControlPlane> {
	const host = options.host ?? "127.0.0.1";
	if (
		!isLoopback(host) &&
		(options.allowRemote !== true || options.token === undefined || options.token.length < 16)
	) {
		throw new Error(
			"non-localhost web binding requires allowRemote=true and a bearer token of at least 16 characters",
		);
	}
	const events = new WebEventBus();
	const pendingID = `pending-${Date.now().toString(36)}`;
	const intake = new BrowserIntake(pendingID, events);
	const activeRuns = new Map<string, ActiveRun>();
	let platform: PlatformCampaignApi | undefined;
	const context: ApiContext = {
		worktree: options.worktree,
		events,
		...(options.token !== undefined ? { token: options.token } : {}),
		intake,
		getRun: (runID: string) => activeRuns.get(runID),
		getPlatform: () => platform,
		...(options.supervisor !== undefined ? { supervisor: options.supervisor } : {}),
		...(options.settings !== undefined ? { settings: options.settings } : {}),
		...(options.skills !== undefined ? { skills: options.skills } : {}),
		...(options.chat !== undefined ? { chat: options.chat } : {}),
		...(options.workers !== undefined ? { workers: options.workers } : {}),
		...(options.live !== undefined ? { live: options.live } : {}),
		...(options.platformSkillGenerator !== undefined
			? { platformSkillGenerator: options.platformSkillGenerator }
			: {}),
	};
	const server = createServer(async (req, res) => {
		try {
			const origin = `http://${host}:${(server.address() as { port?: number } | null)?.port ?? options.port ?? 0}`;
			const url = new URL(req.url ?? "/", origin);
			const eventMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
			if (req.method === "GET" && eventMatch !== null) {
				handleSse(req, res, context, decodeURIComponent(eventMatch[1]));
				return;
			}
			const liveMatch = /^\/api\/runs\/([^/]+)\/live$/.exec(url.pathname);
			if (req.method === "GET" && liveMatch !== null) {
				await handleLiveSse(req, res, context, decodeURIComponent(liveMatch[1]));
				return;
			}
			// F24: dsh-style paged live history + roster (the 实况 tab).
			const liveHistoryMatch = /^\/api\/runs\/([^/]+)\/live\/history$/.exec(url.pathname);
			if (req.method === "GET" && liveHistoryMatch !== null) {
				await handleLiveHistory(req, res, context, decodeURIComponent(liveHistoryMatch[1]));
				return;
			}
			const liveAgentsMatch = /^\/api\/runs\/([^/]+)\/live\/agents$/.exec(url.pathname);
			if (req.method === "GET" && liveAgentsMatch !== null) {
				await handleLiveAgents(req, res, context, decodeURIComponent(liveAgentsMatch[1]));
				return;
			}
			const response = await handleApi(await requestFrom(req, origin), context);
			await sendResponse(response ?? (await serveUi(url.pathname)), res);
		} catch (cause) {
			res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: (cause as Error).message }));
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 4317, host, () => {
			server.removeListener("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string")
		throw new Error("web control plane failed to resolve its listen address");
	const port = address.port;
	return {
		host,
		port,
		url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
		events,
		intake,
		registerPlatform(value: PlatformCampaignApi): void {
			platform = value;
		},
		registerRun(run: ActiveRun): void {
			activeRuns.set(run.run.runID, run);
			events.publish({ type: "run", message: `run ${run.run.runID} attached`, runID: run.run.runID });
		},
		unregisterRun(runID: string): void {
			if (activeRuns.delete(runID)) {
				events.publish({ type: "run", message: `run ${runID} detached`, runID });
			}
		},
		getRun: (runID: string) => activeRuns.get(runID),
		publishEngineEvent(runID: string, event: EngineEvent): void {
			events.publish({ type: event.type, message: event.message, runID });
		},
		publishConsoleLine(runID: string, line: string): void {
			events.publish({ type: "console", message: line, runID });
		},
		close(): Promise<void> {
			return new Promise((resolve, reject) => server.close((cause) => (cause ? reject(cause) : resolve())));
		},
	};
}

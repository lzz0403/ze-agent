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
import { WebEventBus } from "./events.ts";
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
		close(): Promise<void> {
			return new Promise((resolve, reject) => server.close((cause) => (cause ? reject(cause) : resolve())));
		},
	};
}

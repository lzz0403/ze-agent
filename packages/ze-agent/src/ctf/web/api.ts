import type { Dirent } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import type { BlackboardStore, RunInfo } from "../blackboard.ts";
import { BlackboardStore as Store } from "../blackboard.ts";
import { parseBudgetOverrides } from "../config.ts";
import type { ConfirmedScope } from "../intake.ts";
import type { OperatorRequest, OperatorRequestService } from "../operator-requests.ts";
import type { PlatformCampaignApi } from "../platform/campaign.ts";
import type { PlatformSkillGenerator } from "../platform/generator.ts";
import { progressSnapshot } from "../progress.ts";
import type { ToolWorkerManager } from "../tool-worker/manager.ts";
import { buildAssetGraph } from "../tree/asset-graph.ts";
import type { Budgets, FlagSlot, Forest, PendingFlag, RejectedFlag, Tree } from "../tree/types.ts";
import { type ChatApi, ChatError, type ChatStreamEvent } from "./chat.ts";
import type { WebEventBus } from "./events.ts";
import type { LiveHub } from "./live.ts";

export interface IntakeView {
	readonly runID: string;
	readonly prompt?: string;
	readonly messages: readonly string[];
	readonly waiting: boolean;
}

export interface IntakeController {
	view(): IntakeView;
	answer(answer: string): { ok: boolean; error?: string };
}

export interface EngineControls {
	readonly state: Forest;
	revive(recordID: string, reason: string): Promise<{ ok: boolean; error?: string }>;
	wake(agentID: string): Promise<{ ok: boolean; error?: string }>;
	steer(text: string, tree?: string): Promise<{ ok: boolean; error?: string; directionId?: string }>;
	resolveHardWall(
		action: "continue" | "steer" | "abort",
		direction?: string,
	): Promise<{ ok: boolean; error?: string }>;
	pause?(): Promise<{ ok: boolean; error?: string }>;
	resume?(): Promise<{ ok: boolean; error?: string }>;
	/** F15: operator shutdown — kill one agent and its whole descendant subtree. */
	killAgent(agentID: string): Promise<{ ok: boolean; killed?: string[]; error?: string }>;
	updateBudgets(budgets: Partial<Budgets>): Promise<{ ok: boolean; error?: string }>;
	/** §14.9/F12 operator flag queue. */
	confirmFlag(recordId: string, slot?: string): Promise<{ ok: boolean; error?: string }>;
	rejectFlag(recordId: string, reason: string): Promise<{ ok: boolean; error?: string }>;
	flagQueue(): {
		flag?: string;
		pending: readonly PendingFlag[];
		rejected: readonly RejectedFlag[];
		flagCount: number;
		slots: readonly FlagSlot[];
	};
}

export interface ActiveRun {
	readonly run: RunInfo;
	readonly scope: ConfirmedScope;
	readonly store: BlackboardStore;
	readonly engine: EngineControls;
	readonly abort: AbortController;
	/** F29: the per-run operator request channel (dangerous-op auth + agent questions). */
	readonly operator?: OperatorRequestService;
}

/** §13.9 supervisor surface (F7): launch + per-run console. */
export interface SupervisorLaunchOutcome {
	readonly ok: boolean;
	readonly runID?: string;
	readonly problems?: readonly string[];
}

export interface RunConsoleResult {
	readonly end?: string;
	readonly flag?: string;
	readonly finishedAt: number;
}

export interface RunConsoleView {
	readonly active: boolean;
	readonly pendingQuestion?: string;
	/** F29: pending operator requests (dangerous-op auth + agent questions). */
	readonly operatorRequests?: readonly OperatorRequest[];
	/** F12 run timing: run start (epoch ms), available while the run is active. */
	readonly startedAt?: number;
	readonly result?: RunConsoleResult;
}

export interface SupervisorApi {
	launch(payload: unknown): Promise<SupervisorLaunchOutcome>;
	consoleView(runID: string): RunConsoleView;
	consoleInput(runID: string, line: string): Promise<{ ok: boolean; error?: string }>;
	/** F29: answer a pending operator request (auth decision or question text). */
	operatorAnswer(
		runID: string,
		requestID: string,
		answer: { approved?: boolean; scope?: "once" | "target"; note?: string; text?: string },
	): { ok: boolean; error?: string };
}

/** §13.9 settings surface (F7): ze-agent.json CRUD. */
export interface SettingsApi {
	get(): Promise<unknown>;
	put(document: unknown): Promise<{ ok: true; path: string } | { ok: false; problems: readonly string[] }>;
}

/** §13.9 user skill library reads (F7). */
export interface SkillsApi {
	list(): Promise<unknown>;
	body(name: string): Promise<unknown | undefined>;
	install(content: string): Promise<{ ok: boolean; name?: string; error?: string }>;
	/** Remove a user-tier skill directory; bundled skills are not removable. */
	remove(name: string): Promise<{ ok: boolean; error?: string }>;
}

export interface ApiContext {
	readonly worktree: string;
	readonly events: WebEventBus;
	readonly token?: string;
	readonly intake?: IntakeController;
	getRun(runID: string): ActiveRun | undefined;
	readonly supervisor?: SupervisorApi;
	readonly settings?: SettingsApi;
	readonly skills?: SkillsApi;
	/** Free-chat service (#/chat 对话页): multi-session tool-enabled AgentHarness chats. */
	readonly chat?: ChatApi;
	/** Tool-worker manager (docker-worker-plan): status + re-probe for the settings card. */
	readonly workers?: ToolWorkerManager;
	/** Live agent stream hub: GET /api/runs/:id/live (the 实况 view). */
	readonly live?: LiveHub;
	readonly platformSkillGenerator?: PlatformSkillGenerator;
	getPlatform(): PlatformCampaignApi | undefined;
}

interface RunSummary {
	readonly id: string;
	readonly updatedAt: number;
	/** F12 run timing: forest.startedAt, falling back to the runID timestamp, then mtime. */
	readonly startedAt: number;
	readonly finishedAt?: number;
	readonly trees: number;
	readonly liveTrees: number;
	readonly deadTrees: number;
	readonly agents: number;
	readonly records: number;
	readonly flag?: string;
	readonly active: boolean;
}

/**
 * The start time encoded in a `run-<yyyymmdd>-<hhmmss>-<suffix>` id (local
 * time, the generateRunID format) — the fallback for runs whose forest.json
 * predates the F12 `startedAt` field. Undefined when the id does not parse.
 */
export function parseRunIDTimestamp(runID: string): number | undefined {
	const match = /^run-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(runID);
	if (match === null) return undefined;
	const parsed = new Date(
		Number(match[1]),
		Number(match[2]) - 1,
		Number(match[3]),
		Number(match[4]),
		Number(match[5]),
		Number(match[6]),
	);
	return Number.isNaN(parsed.getTime()) ? undefined : parsed.getTime();
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: JSON_HEADERS });
}

function error(message: string, status = 400): Response {
	return json({ error: message }, status);
}

function bearer(request: Request): string | undefined {
	const value = request.headers.get("authorization");
	if (!value?.startsWith("Bearer ")) return undefined;
	return value.slice(7);
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
	try {
		const value: unknown = await request.json();
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new Error("body must be an object");
		return value as Record<string, unknown>;
	} catch (cause) {
		throw new Error(`invalid JSON body: ${(cause as Error).message}`);
	}
}

/**
 * The free-chat SSE response: one `data: {json}` frame per ChatStreamEvent
 * plus 15s heartbeat comments. sendResponse pipes the body as-is, so no
 * server.ts dispatch change is needed; a client disconnect cancels the
 * stream, which stops the harness turn via onCancel.
 */
function chatStreamResponse(events: AsyncIterable<ChatStreamEvent>, onCancel: () => void): Response {
	const encoder = new TextEncoder();
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			heartbeat = setInterval(() => {
				try {
					controller.enqueue(encoder.encode(": heartbeat\n\n"));
				} catch {
					// stream already closed
				}
			}, 15_000);
			try {
				for await (const event of events) {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
				}
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : String(cause);
				try {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", message })}\n\n`));
				} catch {
					// stream already closed
				}
			} finally {
				if (heartbeat !== undefined) clearInterval(heartbeat);
				controller.close();
			}
		},
		cancel() {
			if (heartbeat !== undefined) clearInterval(heartbeat);
			onCancel();
		},
	});
	return new Response(stream, {
		headers: {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			"x-accel-buffering": "no",
		},
	});
}

function safeRunDir(worktree: string, runID: string): string | undefined {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runID) || runID.includes("..")) return undefined;
	const root = resolve(worktree, ".ctf");
	const candidate = resolve(root, runID);
	return candidate.startsWith(`${root}${sep}`) ? candidate : undefined;
}

async function loadForest(context: ApiContext, runID: string): Promise<Forest | undefined> {
	const active = context.getRun(runID);
	if (active !== undefined) return active.engine.state;
	const runDir = safeRunDir(context.worktree, runID);
	if (runDir === undefined) return undefined;
	try {
		return await Store.open(runDir).loadForest();
	} catch {
		return undefined;
	}
}

async function listRuns(context: ApiContext): Promise<readonly RunSummary[]> {
	const root = resolve(context.worktree, ".ctf");
	let entries: Dirent[];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw cause;
	}
	const summaries = await Promise.all(
		entries
			.filter((entry) => entry.isDirectory())
			.map(async (entry): Promise<RunSummary | undefined> => {
				const forest = await loadForest(context, entry.name);
				if (forest === undefined) return undefined;
				const snapshot = progressSnapshot(forest);
				const info = await stat(join(root, entry.name, "forest.json"));
				return {
					id: entry.name,
					updatedAt: info.mtimeMs,
					startedAt: forest.startedAt ?? parseRunIDTimestamp(entry.name) ?? info.mtimeMs,
					...(forest.finishedAt !== undefined ? { finishedAt: forest.finishedAt } : {}),
					trees: Object.keys(forest.trees).length,
					liveTrees: snapshot.liveTrees,
					deadTrees: snapshot.deadTrees,
					agents: snapshot.totalAgents,
					records: snapshot.totalRecords,
					...(forest.flag !== undefined ? { flag: forest.flag } : {}),
					active: context.getRun(entry.name) !== undefined,
				};
			}),
	);
	return summaries
		.filter((summary): summary is RunSummary => summary !== undefined)
		.sort((a, b) => b.updatedAt - a.updatedAt);
}

function forestView(forest: Forest, flagCount = 1): Record<string, unknown> {
	return {
		runID: forest.runID,
		budgets: forest.budgets,
		flag: forest.flag,
		startedAt: forest.startedAt,
		finishedAt: forest.finishedAt,
		leftoverSeeds: forest.leftoverSeeds ?? [],
		directions: forest.directions ?? [],
		hardWalls: forest.hardWalls ?? [],
		campaign: forest.campaign,
		flagCount,
		sharedFacts: forest.sharedFacts ?? [],
		assetGraph: buildAssetGraph(forest.sharedFacts ?? []),
		...(forest.flagSlots !== undefined ? { flagSlots: forest.flagSlots } : {}),
		snapshot: progressSnapshot(forest),
		trees: Object.values(forest.trees).map((tree) => ({
			root: tree.root,
			seedIdea: tree.seedIdea,
			dead: tree.dead,
			archived: tree.archived === true,
			agents: Object.keys(tree.agents).length,
			records: Object.keys(tree.records).length,
			activeAgents: Object.values(tree.agents).filter((agent) => agent.state === "active").length,
			seed: tree.records[tree.seedIdea]?.payload,
		})),
	};
}

async function findSessionFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	async function walk(path: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await readdir(path, { withFileTypes: true });
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
			throw cause;
		}
		for (const entry of entries) {
			const child = join(path, entry.name);
			if (entry.isDirectory()) await walk(child);
			else if (entry.isFile() && extname(entry.name) === ".jsonl") files.push(child);
		}
	}
	await walk(root);
	return files;
}

async function transcript(runDir: string, tree: Tree, agentID: string): Promise<Record<string, unknown>> {
	if (tree.agents[agentID] === undefined) throw new Error(`unknown agent ${agentID}`);
	const sessionsRoot = join(runDir, "trees", tree.root, "sessions");
	const files = await findSessionFiles(sessionsRoot);
	const matches: { path: string; entries: unknown[] }[] = [];
	for (const path of files) {
		const lines = (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean);
		const entries: unknown[] = [];
		let belongs = basename(path).includes(agentID);
		for (const line of lines) {
			try {
				const entry: unknown = JSON.parse(line);
				entries.push(entry);
				if (typeof entry === "object" && entry !== null) {
					const metadata = (entry as { metadata?: unknown }).metadata;
					if (
						typeof metadata === "object" &&
						metadata !== null &&
						(metadata as { agentID?: unknown }).agentID === agentID
					) {
						belongs = true;
					}
				}
			} catch {
				entries.push({ type: "invalid", raw: line });
			}
		}
		if (belongs) matches.push({ path: relative(runDir, path).replaceAll("\\", "/"), entries });
	}
	return { agent: tree.agents[agentID], sessions: matches };
}

const ARTIFACT_ROOTS = ["exploit", "mirror", "source", "local-lab"] as const;

async function listArtifacts(runDir: string): Promise<readonly Record<string, unknown>[]> {
	const items: Record<string, unknown>[] = [];
	async function walk(rootName: string, path: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await readdir(path, { withFileTypes: true });
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
			throw cause;
		}
		for (const entry of entries) {
			const child = join(path, entry.name);
			if (entry.isDirectory()) await walk(rootName, child);
			else if (entry.isFile()) {
				const info = await stat(child);
				items.push({
					path: `${rootName}/${relative(join(runDir, rootName), child).replaceAll("\\", "/")}`,
					size: info.size,
					updatedAt: info.mtimeMs,
				});
			}
		}
	}
	for (const root of ARTIFACT_ROOTS) await walk(root, join(runDir, root));
	try {
		const info = await stat(join(runDir, "writeup.md"));
		items.unshift({ path: "writeup.md", size: info.size, updatedAt: info.mtimeMs });
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
	}
	return items;
}

function artifactPath(runDir: string, requested: string): string | undefined {
	const normalized = requested.replaceAll("\\", "/");
	if (normalized === "writeup.md") return join(runDir, normalized);
	if (!ARTIFACT_ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`))) return undefined;
	const candidate = resolve(runDir, normalized);
	const root = resolve(runDir);
	return candidate.startsWith(`${root}${sep}`) ? candidate : undefined;
}

function runPath(pathname: string): { runID: string; rest: string[] } | undefined {
	const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
	if (parts[0] !== "api" || parts[1] !== "runs" || parts[2] === undefined) return undefined;
	return { runID: parts[2], rest: parts.slice(3) };
}

export async function handleApi(request: Request, context: ApiContext): Promise<Response | undefined> {
	const url = new URL(request.url);
	if (!url.pathname.startsWith("/api/")) return undefined;
	if (context.token !== undefined && bearer(request) !== context.token) return error("unauthorized", 401);
	if (request.method === "GET" && url.pathname === "/api/platform") {
		const platform = context.getPlatform();
		return platform === undefined ? error("platform campaign is not configured", 409) : json(platform.view());
	}
	// ---- 混合赛题 console reads (api_doc.md: match-info / overview / notices) ----
	if (request.method === "GET" && url.pathname === "/api/platform/match-info") {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		try {
			return json(await platform.matchInfo());
		} catch (cause) {
			return error((cause as Error).message, 409);
		}
	}
	if (request.method === "GET" && url.pathname === "/api/platform/overview") {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		try {
			return json(await platform.overview());
		} catch (cause) {
			return error((cause as Error).message, 409);
		}
	}
	const noticeDetail = /^\/api\/platform\/notices\/(\d+)$/.exec(url.pathname);
	if (request.method === "GET" && noticeDetail !== null) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		try {
			return json(await platform.noticeDetail(Number(noticeDetail[1])));
		} catch (cause) {
			return error((cause as Error).message, 409);
		}
	}
	const attachmentFile = /^\/api\/platform\/exercises\/(\d+)\/attachments\/(.+)$/.exec(url.pathname);
	if (request.method === "GET" && attachmentFile !== null) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		const path = await platform.attachmentPath(Number(attachmentFile[1]), decodeURIComponent(attachmentFile[2]!));
		if (path === undefined) return error("attachment not found", 404);
		return new Response(await readFile(path), {
			headers: {
				"content-type": "application/octet-stream",
				"content-disposition": `attachment; filename="${basename(path)}"`,
			},
		});
	}
	const attachmentList = /^\/api\/platform\/exercises\/(\d+)\/attachments$/.exec(url.pathname);
	if (attachmentList !== null) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		const exerciseId = Number(attachmentList[1]);
		try {
			if (request.method === "GET") return json({ files: await platform.listAttachments(exerciseId) });
			// POST …/attachments re-downloads the exercise's attachments from the platform.
			if (request.method === "POST") return json({ files: await platform.downloadAttachments(exerciseId) });
			return error("not found", 404);
		} catch (cause) {
			return error((cause as Error).message, 409);
		}
	}
	const exerciseDetail = /^\/api\/platform\/exercises\/(\d+)$/.exec(url.pathname);
	if (request.method === "GET" && exerciseDetail !== null) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		try {
			return json(await platform.exerciseDetail(Number(exerciseDetail[1])));
		} catch (cause) {
			return error((cause as Error).message, 409);
		}
	}
	if (request.method === "POST" && url.pathname === "/api/platform/skills/generate") {
		if (context.platformSkillGenerator === undefined) return error("platform model generator is not configured", 409);
		const body = await request.json();
		if (typeof body !== "object" || body === null || Array.isArray(body))
			return error("invalid generation request", 400);
		const input = body as Record<string, unknown>;
		if (typeof input.document !== "string") return error("document must be a string", 400);
		if (input.document.trim() === "") return error("document must not be empty", 400);
		if (Buffer.byteLength(input.document, "utf8") > 192 * 1024) return error("document exceeds 192 KiB", 400);
		const draft = await context.platformSkillGenerator.generate(
			input.document,
			typeof input.filename === "string" ? input.filename : undefined,
		);
		return json(draft);
	}
	const reviewedSubmit = /^\/api\/platform\/exercises\/(\d+)\/submit$/.exec(url.pathname);
	if (request.method === "POST" && reviewedSubmit !== null) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		const exerciseId = Number(reviewedSubmit[1]);
		const result = await platform.submitReviewed(exerciseId);
		return result.ok ? json(result) : error(result.error ?? "reviewed flag submission failed", 409);
	}
	const exerciseControl = /^\/api\/platform\/exercises\/(\d+)\/(start|pause|resume|close|restart)$/.exec(url.pathname);
	if (request.method === "POST" && exerciseControl !== null) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		const result = await platform.controlExercise(
			Number(exerciseControl[1]),
			exerciseControl[2] as "start" | "pause" | "resume" | "close" | "restart",
		);
		return result.ok ? json(result) : error(result.error ?? "exercise control failed", 409);
	}
	if (request.method === "POST" && url.pathname.startsWith("/api/platform/")) {
		const platform = context.getPlatform();
		if (platform === undefined) return error("platform campaign is not configured", 409);
		const action = url.pathname.slice("/api/platform/".length);
		const result =
			action === "start"
				? await platform.start()
				: action === "stop"
					? await platform.stop()
					: action === "sync"
						? await platform.sync()
						: undefined;
		if (result === undefined) return error("not found", 404);
		if (result.ok) return json(result);
		const message = "error" in result && typeof result.error === "string" ? result.error : "platform action failed";
		return error(message, 409);
	}

	if (request.method === "GET" && url.pathname === "/api/runs")
		return json({ runs: await listRuns(context), intake: context.intake?.view() });
	if (request.method === "GET" && url.pathname === "/api/intake")
		return json(context.intake?.view() ?? { waiting: false, messages: [] });
	if (request.method === "POST" && url.pathname === "/api/intake/confirm") {
		if (context.intake === undefined) return error("intake is not available", 409);
		const body = await readBody(request);
		const answer = typeof body.answer === "string" ? body.answer : "yes";
		const result = context.intake.answer(answer);
		return result.ok ? json({ ok: true }) : error(result.error ?? "intake answer rejected", 409);
	}

	// ---- §13.9 supervisor routes (F7) --------------------------------------
	if (url.pathname === "/api/settings") {
		if (context.settings === undefined) return error("settings are not available", 409);
		if (request.method === "GET") return json(await context.settings.get());
		if (request.method === "PUT") {
			const result = await context.settings.put(await readBody(request));
			return result.ok ? json(result) : json({ error: "settings rejected", problems: result.problems }, 400);
		}
		return error("not found", 404);
	}
	if (request.method === "GET" && url.pathname === "/api/skills") {
		if (context.skills === undefined) return error("skills are not available", 409);
		return json(await context.skills.list());
	}
	const skillMatch = /^\/api\/skills\/([^/]+)$/.exec(url.pathname);
	if (skillMatch !== null && request.method === "GET") {
		if (context.skills === undefined) return error("skills are not available", 409);
		const body = await context.skills.body(decodeURIComponent(skillMatch[1]!));
		return body === undefined ? error(`skill not found: ${decodeURIComponent(skillMatch[1]!)}`, 404) : json(body);
	}
	if (skillMatch !== null && request.method === "DELETE") {
		if (context.skills === undefined) return error("skills are not available", 409);
		const name = decodeURIComponent(skillMatch[1]!);
		const result = await context.skills.remove(name);
		return result.ok ? json(result) : error(result.error ?? `skill not removable: ${name}`, 400);
	}
	if (request.method === "POST" && url.pathname === "/api/skills/import") {
		if (context.skills === undefined) return error("skills are not available", 409);
		const body = await request.json();
		if (
			typeof body !== "object" ||
			body === null ||
			Array.isArray(body) ||
			typeof (body as Record<string, unknown>).content !== "string"
		)
			return error("content must be a Markdown string", 400);
		const result = await context.skills.install((body as { content: string }).content);
		return result.ok ? json(result, 201) : error(result.error ?? "skill import failed", 400);
	}

	// ---- 对话页 (free chat) routes — backed by ChatService (web/chat.ts) ------
	// Tool-worker status (settings page card): GET reads, POST re-probes docker.
	if (url.pathname === "/api/worker" && request.method === "GET") {
		if (context.workers === undefined) return error("tool worker is not configured", 409);
		return json(await context.workers.status());
	}
	if (url.pathname === "/api/worker/reprobe" && request.method === "POST") {
		if (context.workers === undefined) return error("tool worker is not configured", 409);
		return json(await context.workers.reprobe());
	}
	// The settings card's 启动/关闭/重启: start/stop also persist
	// toolWorker.mode ("docker"/"local") into ze-agent.json so the switch
	// survives restarts; restart only cycles the runtime containers.
	if (url.pathname === "/api/worker/control" && request.method === "POST") {
		if (context.workers === undefined) return error("tool worker is not configured", 409);
		const body = await readBody(request).catch(() => ({}) as Record<string, unknown>);
		const action = typeof body.action === "string" ? body.action : "";
		if (action !== "start" && action !== "stop" && action !== "restart") {
			return error('action must be "start", "stop", or "restart"');
		}
		const workers = context.workers;
		const persistMode = async (mode: "docker" | "local"): Promise<Response | undefined> => {
			if (context.settings === undefined) return undefined;
			const view = (await context.settings.get()) as { config?: unknown };
			const doc = { ...((view.config ?? {}) as Record<string, unknown>) };
			doc.toolWorker = { ...((doc.toolWorker as Record<string, unknown> | undefined) ?? {}), mode };
			const put = await context.settings.put(doc);
			return put.ok ? undefined : json({ error: "settings rejected", problems: put.problems }, 400);
		};
		if (action === "stop") {
			const status = await workers.setMode("local");
			const failed = await persistMode("local");
			return failed ?? json(status);
		}
		if (action === "start") await workers.setMode("docker");
		else await workers.restart(); // dispose containers + drop the probe cache
		const probed = await workers.reprobe();
		if (!probed.enabled || probed.effective !== "docker") {
			return error(`docker worker 不可用：${probed.detail}`, 409);
		}
		if (action === "start") {
			const failed = await persistMode("docker");
			if (failed !== undefined) return failed;
		}
		try {
			return json(await workers.warm(context.worktree));
		} catch (cause) {
			return error(`worker 容器启动失败：${cause instanceof Error ? cause.message : String(cause)}`, 409);
		}
	}
	if (request.method === "POST" && url.pathname === "/api/chat/browse") {
		if (context.chat === undefined) return error("chat is not configured", 409);
		const body = await readBody(request).catch(() => ({}) as Record<string, unknown>);
		try {
			return json(await context.chat.browse(typeof body.path === "string" ? body.path : undefined));
		} catch (cause) {
			if (cause instanceof ChatError) return error(cause.message, 400);
			throw cause;
		}
	}
	const chatMatch = /^\/api\/chat\/sessions(?:\/([^/]+))?(?:\/(messages|stop|launches|workdir))?$/.exec(url.pathname);
	if (chatMatch !== null) {
		if (context.chat === undefined) return error("chat is not configured", 409);
		const chatID = chatMatch[1] !== undefined ? decodeURIComponent(chatMatch[1]) : undefined;
		const action = chatMatch[2];
		if (chatID === undefined) {
			if (request.method === "GET") return json({ sessions: await context.chat.list() });
			if (request.method === "POST") {
				// Body is optional: { workdir } binds the session's workspace.
				const body = await readBody(request).catch(() => ({}) as Record<string, unknown>);
				try {
					return json(
						await context.chat.create(typeof body.workdir === "string" ? { workdir: body.workdir } : undefined),
						201,
					);
				} catch (cause) {
					if (cause instanceof ChatError)
						return error(cause.message, cause.code === "invalid_workdir" ? 400 : 409);
					throw cause;
				}
			}
			return error("not found", 404);
		}
		if (action === undefined) {
			if (request.method === "DELETE") {
				return (await context.chat.remove(chatID))
					? json({ ok: true })
					: error(`chat session not found: ${chatID}`, 404);
			}
			return error("not found", 404);
		}
		if (action === "messages" && request.method === "GET") {
			const items = await context.chat.history(chatID);
			return items === undefined ? error(`chat session not found: ${chatID}`, 404) : json({ messages: items });
		}
		if (action === "stop" && request.method === "POST") return json({ ok: await context.chat.stop(chatID) });
		if (action === "launches" && request.method === "POST") {
			// Persist a solve-run launch so the conversation survives reloads.
			const body = await readBody(request);
			if (typeof body.text !== "string" || body.text.trim() === "") return error("text is required");
			if (typeof body.runID !== "string" || body.runID.trim() === "") return error("runID is required");
			if (Buffer.byteLength(body.text, "utf8") > 64 * 1024) return error("text exceeds 64 KiB");
			const recorded = await context.chat.recordLaunch(chatID, {
				text: body.text,
				runID: body.runID.trim(),
				...(typeof body.category === "string" && body.category.trim() !== ""
					? { category: body.category.trim() }
					: {}),
			});
			return recorded ? json({ ok: true }, 201) : error(`chat session not found: ${chatID}`, 404);
		}
		if (action === "workdir" && request.method === "POST") {
			// Rebind an empty session's workspace; returns the replacement id.
			const body = await readBody(request);
			if (typeof body.workdir !== "string" || body.workdir.trim() === "") return error("workdir is required");
			try {
				return json(await context.chat.setWorkdir(chatID, body.workdir));
			} catch (cause) {
				if (cause instanceof ChatError) {
					return error(
						cause.message,
						cause.code === "not_found" ? 404 : cause.code === "invalid_workdir" ? 400 : 409,
					);
				}
				throw cause;
			}
		}
		if (action === "messages" && request.method === "POST") {
			const body = await readBody(request);
			if (typeof body.text !== "string" || body.text.trim() === "") return error("text is required");
			if (Buffer.byteLength(body.text, "utf8") > 64 * 1024) return error("text exceeds 64 KiB");
			let events: AsyncIterable<ChatStreamEvent>;
			try {
				events = await context.chat.prompt(chatID, body.text);
			} catch (cause) {
				if (cause instanceof ChatError) {
					return error(cause.message, cause.code === "not_found" ? 404 : 409);
				}
				throw cause;
			}
			return chatStreamResponse(events, () => void context.chat?.stop(chatID));
		}
		return error("not found", 404);
	}

	if (request.method === "POST" && url.pathname === "/api/runs") {
		if (context.supervisor === undefined) return error("the supervisor is not running", 409);
		const outcome = await context.supervisor.launch(await readBody(request));
		return outcome.ok
			? json({ ok: true, runID: outcome.runID }, 201)
			: json({ error: "launch refused", problems: outcome.problems ?? [] }, 409);
	}

	const parsed = runPath(url.pathname);
	if (parsed === undefined) return error("not found", 404);
	const { runID, rest } = parsed;
	if (request.method === "GET" && rest.length === 1 && rest[0] === "console") {
		if (context.supervisor === undefined) return error("the supervisor is not running", 409);
		return json(context.supervisor.consoleView(runID));
	}
	if (request.method === "POST" && rest.join("/") === "console/input") {
		if (context.supervisor === undefined) return error("the supervisor is not running", 409);
		const body = await readBody(request);
		if (typeof body.line !== "string" || body.line.trim() === "") return error("line is required");
		const result = await context.supervisor.consoleInput(runID, body.line);
		return result.ok ? json(result) : error(result.error ?? "console input rejected", 409);
	}
	// F29: answer a pending operator request (dangerous-op auth / agent question).
	const operatorMatch = /^operator\/([^/]+)$/.exec(rest.join("/"));
	if (request.method === "POST" && operatorMatch !== null) {
		if (context.supervisor === undefined) return error("the supervisor is not running", 409);
		const body = (await readBody(request)) as Record<string, unknown>;
		const result = context.supervisor.operatorAnswer(runID, decodeURIComponent(operatorMatch[1]!), {
			...(typeof body.approved === "boolean" ? { approved: body.approved } : {}),
			...(body.scope === "once" || body.scope === "target" ? { scope: body.scope } : {}),
			...(typeof body.note === "string" ? { note: body.note } : {}),
			...(typeof body.text === "string" ? { text: body.text } : {}),
		});
		return result.ok ? json(result) : error(result.error ?? "operator answer rejected", 409);
	}
	if (request.method === "POST" && rest.join("/") === "intake/confirm") {
		if (context.intake === undefined || context.intake.view().runID !== runID)
			return error("intake is not waiting for this run", 409);
		const body = await readBody(request);
		const answer = typeof body.answer === "string" ? body.answer : "yes";
		const result = context.intake.answer(answer);
		return result.ok ? json({ ok: true }) : error(result.error ?? "intake answer rejected", 409);
	}
	const forest = await loadForest(context, runID);
	if (forest === undefined) return error(`run not found: ${runID}`, 404);
	const runDir = safeRunDir(context.worktree, runID)!;
	const controls = context.getRun(runID);

	if (request.method === "GET" && rest.length === 1 && rest[0] === "forest")
		return json(forestView(forest, forest.flagCount ?? controls?.scope.flagCount ?? 1));
	// §14.9/F12: the operator flag queue — readable for active and ended runs.
	// F13: flagCount comes from the run's scope (default 1); slots are the
	// operator-confirmed flag slots so far. F25: the forest carries the
	// launched slot mode so ended runs still report it (0 = auto).
	if (request.method === "GET" && rest.length === 1 && rest[0] === "flags") {
		return json({
			...(forest.flag !== undefined ? { flag: forest.flag } : {}),
			pending: forest.pendingFlags ?? [],
			rejected: forest.rejectedFlags ?? [],
			flagCount: forest.flagCount ?? controls?.scope.flagCount ?? 1,
			slots: forest.flagSlots ?? [],
			// F14: tree roots — the console groups slot occupancy per tree.
			trees: Object.keys(forest.trees),
			// F26: the engine-maintained target ledger (who works which host:port).
			targets: forest.targets ?? [],
			// F27: the persisted-access registry (attack graph owned-host cards).
			access: forest.access ?? [],
		});
	}
	if (request.method === "GET" && rest.length === 2 && rest[0] === "trees") {
		const tree = forest.trees[rest[1]];
		if (tree === undefined) return error(`tree not found: ${rest[1]}`, 404);
		return json({ tree });
	}
	if (
		request.method === "GET" &&
		rest.length === 5 &&
		rest[0] === "trees" &&
		rest[2] === "agents" &&
		rest[4] === "transcript"
	) {
		const tree = forest.trees[rest[1]];
		if (tree === undefined) return error(`tree not found: ${rest[1]}`, 404);
		try {
			return json(await transcript(runDir, tree, rest[3]));
		} catch (cause) {
			return error((cause as Error).message, 404);
		}
	}
	if (request.method === "GET" && rest.length === 1 && rest[0] === "artifacts")
		return json({ artifacts: await listArtifacts(runDir) });
	if (request.method === "GET" && rest[0] === "artifacts" && rest.length > 1) {
		const requested = rest.slice(1).join("/");
		const path = artifactPath(runDir, requested);
		if (path === undefined) return error("artifact path is outside the allowed run artifact roots", 403);
		try {
			await access(path);
			const realRunDir = await realpath(runDir);
			const realArtifact = await realpath(path);
			const artifactRoot = requested === "writeup.md" ? undefined : requested.split("/")[0];
			const allowed =
				artifactRoot === undefined
					? realArtifact === join(realRunDir, "writeup.md")
					: realArtifact.startsWith(`${await realpath(join(runDir, artifactRoot))}${sep}`);
			if (!allowed) {
				return error("artifact symlink escapes the run directory", 403);
			}
			return new Response(await readFile(realArtifact), {
				headers: {
					"content-type":
						requested.endsWith(".md") || requested.endsWith(".txt")
							? "text/plain; charset=utf-8"
							: "application/octet-stream",
				},
			});
		} catch {
			return error("artifact not found", 404);
		}
	}
	if (request.method === "GET" && rest.length === 1 && rest[0] === "events") return undefined;
	if (request.method !== "POST") return error("not found", 404);
	if (controls === undefined) return error("run is not active", 409);

	if (rest.length === 1 && rest[0] === "abort") {
		controls.abort.abort();
		context.events.publish({ type: "abort", message: "run aborted from web control plane", runID });
		return json({ ok: true });
	}
	if (rest.length === 1 && rest[0] === "revive") {
		const body = await readBody(request);
		if (typeof body.recordID !== "string" || typeof body.reason !== "string" || body.reason.trim() === "")
			return error("recordID and reason are required");
		const result = await controls.engine.revive(body.recordID, body.reason.trim());
		return result.ok ? json(result) : error(result.error ?? "revive rejected", 409);
	}
	if (rest.length === 1 && rest[0] === "wake") {
		const body = await readBody(request);
		if (typeof body.agentID !== "string") return error("agentID is required");
		const result = await controls.engine.wake(body.agentID);
		return result.ok ? json(result) : error(result.error ?? "wake rejected", 409);
	}
	if (rest.length === 1 && rest[0] === "steer") {
		const body = await readBody(request);
		if (typeof body.text !== "string" || body.text.trim() === "") return error("text is required");
		const tree = typeof body.tree === "string" && body.tree.trim() !== "" ? body.tree.trim() : undefined;
		const result = await controls.engine.steer(body.text.trim(), tree);
		return result.ok ? json(result) : error(result.error ?? "steering rejected", 409);
	}
	if (rest.length === 1 && rest[0] === "hard-wall") {
		const body = await readBody(request);
		if (body.action !== "continue" && body.action !== "steer" && body.action !== "abort") {
			return error("action must be continue, steer, or abort");
		}
		const direction = typeof body.direction === "string" ? body.direction.trim() : undefined;
		const pending = context.supervisor?.consoleView(runID).pendingQuestion;
		if (pending?.startsWith("Hard wall detected") === true) {
			const answer = body.action === "steer" ? `steer ${direction ?? ""}`.trim() : body.action;
			const routed = await context.supervisor?.consoleInput(runID, answer);
			return routed?.ok === true ? json(routed) : error(routed?.error ?? "hard-wall answer rejected", 409);
		}
		const result = await controls.engine.resolveHardWall(body.action, direction);
		return result.ok ? json(result) : error(result.error ?? "hard-wall resolution rejected", 409);
	}
	if (rest.length === 1 && rest[0] === "kill") {
		const body = await readBody(request);
		if (typeof body.agentID !== "string") return error("agentID is required");
		const result = await controls.engine.killAgent(body.agentID);
		return result.ok ? json(result) : error(result.error ?? "shutdown rejected", 409);
	}
	// §14.9/F12: the operator's accept/reject land on the live engine only.
	// F13: an optional slot assigns the candidate to that flag1..flagN slot.
	if (rest.length === 2 && rest[0] === "flags" && rest[1] === "accept") {
		const body = await readBody(request);
		if (typeof body.recordId !== "string" || body.recordId.trim() === "") return error("recordId is required");
		const recordId = body.recordId.trim();
		const slot = typeof body.slot === "string" && body.slot.trim() !== "" ? body.slot.trim() : undefined;
		const result = await controls.engine.confirmFlag(recordId, slot);
		if (result.ok)
			context.events.publish({ type: "flag", message: `operator confirmed flag candidate ${recordId}`, runID });
		return result.ok ? json(result) : error(result.error ?? "flag accept rejected", 409);
	}
	if (rest.length === 2 && rest[0] === "flags" && rest[1] === "reject") {
		const body = await readBody(request);
		if (typeof body.recordId !== "string" || body.recordId.trim() === "") return error("recordId is required");
		const recordId = body.recordId.trim();
		const reason =
			typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.trim() : "no reason given";
		const result = await controls.engine.rejectFlag(recordId, reason);
		if (result.ok)
			context.events.publish({
				type: "flag",
				message: `operator rejected flag candidate ${recordId}: ${reason}`,
				runID,
			});
		return result.ok ? json(result) : error(result.error ?? "flag reject rejected", 409);
	}
	if (rest.length === 1 && rest[0] === "budgets") {
		const body = await readBody(request);
		const parsedBudgets = parseBudgetOverrides(body);
		if (parsedBudgets.problems.length > 0) return error(parsedBudgets.problems.join("; "));
		const result = await controls.engine.updateBudgets(parsedBudgets.budgets);
		return result.ok
			? json({ ...result, budgets: controls.engine.state.budgets })
			: error(result.error ?? "budget update rejected", 409);
	}
	return error("not found", 404);
}

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import type { PlatformCoordinatorApi } from "../../src/ctf/platform/coordinator.ts";
import type { Budgets, Forest } from "../../src/ctf/tree/types.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import { parseRunIDTimestamp } from "../../src/ctf/web/api.ts";
import { startWebControlPlane, type WebControlPlane } from "../../src/ctf/web/server.ts";
import { makeTree } from "./tree/helpers.ts";

let worktree: string;
let controlPlane: WebControlPlane | undefined;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f6-web-"));
});

afterEach(async () => {
	await controlPlane?.close();
	controlPlane = undefined;
	await rm(worktree, { recursive: true, force: true });
});

async function fixtureRun(): Promise<{ runID: string; forest: Forest; store: BlackboardStore }> {
	const runID = "20260802-120000-fixture";
	const store = await BlackboardStore.createRun(worktree, runID, DEFAULT_BUDGETS);
	await store.addTree(makeTree());
	return { runID, forest: await store.loadForest(), store };
}

/** Full coordinator stub for the TSec Benchmark console routes (web/api.ts). */
function platformStub({
	controlExercise,
	controlEnvironment,
	requestHint,
	steer,
	setWorkdir,
	submitFlag,
	retryFlag,
}: {
	controlExercise?: PlatformCoordinatorApi["controlExercise"];
	controlEnvironment?: PlatformCoordinatorApi["controlEnvironment"];
	requestHint?: PlatformCoordinatorApi["requestHint"];
	steer?: PlatformCoordinatorApi["steer"];
	setWorkdir?: PlatformCoordinatorApi["setWorkdir"];
	submitFlag?: PlatformCoordinatorApi["submitFlag"];
	retryFlag?: PlatformCoordinatorApi["retryFlag"];
}): PlatformCoordinatorApi {
	return {
		view: () => ({
			version: 4,
			provider: "tsec",
			baseUrl: "https://benchmark.example",
			workdir: worktree,
			modelRoute: "default",
			maxConcurrentExercises: 3,
			running: true,
			exercises: {
				web_sql_01: {
					exerciseId: "web_sql_01",
					category: "web",
					categoryName: "WEB",
					name: "SQL challenge",
					description: "find both flags",
					difficulty: "easy",
					level: 1,
					totalScore: 100,
					flagCount: 2,
					correctFlagCount: 0,
					containerStatus: "available",
					containerAddresses: ["10.0.1.5:8080"],
					status: "running",
					runID: "run-focused",
					submissions: [],
					acceptedFlagHashes: [],
					solverStage: "focused",
					runHistory: [],
				},
			},
			events: [],
		}),
		start: async () => ({ ok: true }),
		submitFlag: submitFlag ?? (async () => ({ ok: true, accepted: true })),
		retryFlag: retryFlag ?? (async () => ({ ok: true, accepted: true })),
		setWorkdir:
			setWorkdir ?? (async (selected) => ({ ok: true, ...(selected !== null ? { workdir: selected } : {}) })),
		stop: async () => ({ ok: true }),
		sync: async () => ({ ok: true }),
		controlExercise: controlExercise ?? (async () => ({ ok: true })),
		controlEnvironment: controlEnvironment ?? (async () => ({ ok: true })),
		steer: steer ?? (async () => ({ ok: true, appliedTo: [] })),
		requestHint: requestHint ?? (async () => ({ ok: true, hint: "look at the alternate route" })),
	};
}

describe("F6 web control plane", () => {
	it("parses the runID timestamp fallback (F12 run timing)", () => {
		expect(parseRunIDTimestamp("run-20260802-101212-abcd")).toBe(new Date(2026, 7, 2, 10, 12, 12).getTime());
		expect(parseRunIDTimestamp("20260802-120000-fixture")).toBeUndefined(); // no run- prefix
		expect(parseRunIDTimestamp("run-not-a-date")).toBeUndefined();
		expect(parseRunIDTimestamp("")).toBeUndefined();
	});

	it("projects startedAt/finishedAt in the runs list, falling back to the runID timestamp", async () => {
		// a current run: createRun stamped startedAt; finish it via saveForest
		const fixture = await fixtureRun();
		const forest = await fixture.store.loadForest();
		expect(typeof forest.startedAt).toBe("number");
		await fixture.store.saveForest({ ...forest, finishedAt: (forest.startedAt ?? 0) + 61_000 });

		// a pre-F12 run: no startedAt on disk — the runID timestamp is the fallback
		const legacyID = "run-20260802-101212-abcd";
		const legacy = await BlackboardStore.createRun(worktree, legacyID, DEFAULT_BUDGETS);
		await legacy.saveForest({ runID: legacyID, trees: {}, budgets: DEFAULT_BUDGETS }); // strip startedAt

		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		const { runs } = (await fetch(`${controlPlane.url}/api/runs`).then((response) => response.json())) as {
			runs: { id: string; startedAt: number; finishedAt?: number }[];
		};
		const current = runs.find((run) => run.id === fixture.runID);
		expect(current?.startedAt).toBe(forest.startedAt);
		expect(current?.finishedAt).toBe((forest.startedAt ?? 0) + 61_000);
		const legacyRun = runs.find((run) => run.id === legacyID);
		expect(legacyRun?.startedAt).toBe(new Date(2026, 7, 2, 10, 12, 12).getTime());
		expect(legacyRun?.finishedAt).toBeUndefined();
	});

	it("serves the SPA and projects fixture runs", async () => {
		await fixtureRun();
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		const html = await fetch(controlPlane.url).then((response) => response.text());
		expect(html).toContain("澤agent");

		const runs = (await fetch(`${controlPlane.url}/api/runs`).then((response) => response.json())) as {
			runs: { id: string; trees: number; agents: number; records: number }[];
		};
		expect(runs.runs).toHaveLength(1);
		expect(runs.runs[0]).toMatchObject({ id: "20260802-120000-fixture", trees: 1, agents: 3, records: 3 });

		const forest = (await fetch(`${controlPlane.url}/api/runs/20260802-120000-fixture/forest`).then((response) =>
			response.json(),
		)) as { snapshot: { liveTrees: number; totalAgents: number; totalRecords: number } };
		expect(forest.snapshot).toMatchObject({ liveTrees: 1, totalAgents: 3, totalRecords: 3 });
	});

	it("routes revive, wake, budgets, abort, and intake through controllers", async () => {
		const fixture = await fixtureRun();
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		const revive = vi.fn(async () => ({ ok: true }));
		const wake = vi.fn(async () => ({ ok: true }));
		const killAgent = vi.fn(async (agentID: string) =>
			agentID === "t1/a9" ? { ok: false, error: `unknown agent "${agentID}"` } : { ok: true, killed: [agentID] },
		);
		const updateBudgets = vi.fn(async (budgets: Partial<Budgets>) => {
			fixture.forest = { ...fixture.forest, budgets: { ...fixture.forest.budgets, ...budgets } };
			return { ok: true };
		});
		const confirmFlag = vi.fn(async () => ({ ok: true }));
		const completePlatformSolved = vi.fn(async () => ({ ok: true }));
		const rejectFlag = vi.fn(async () => ({ ok: true }));
		const steer = vi.fn(async () => ({ ok: true, directionId: "direction-1" }));
		const resolveHardWall = vi.fn(async () => ({ ok: true }));
		const flagQueue = () => ({ pending: [], rejected: [], flagCount: 1, slots: [], trees: ["t1/a0"] });
		const abort = new AbortController();
		controlPlane.registerRun({
			run: fixture.store.run,
			scope: {
				category: "web",
				description: "Test the active web controller",
				target: "ctf.test",
				allowed: [],
				constraints: [],
			},
			store: fixture.store,
			engine: {
				get state() {
					return fixture.forest;
				},
				revive,
				wake,
				killAgent,
				updateBudgets,
				confirmFlag,
				completePlatformSolved,
				rejectFlag,
				steer,
				resolveHardWall,
				flagQueue,
			},
			abort,
		});
		const post = (path: string, body: Record<string, unknown> = {}) =>
			fetch(`${controlPlane!.url}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		expect(
			(await post(`/api/runs/${fixture.runID}/revive`, { recordID: "t1/r2", reason: "new evidence" })).status,
		).toBe(200);
		expect((await post(`/api/runs/${fixture.runID}/wake`, { agentID: "t1/a1" })).status).toBe(200);
		expect((await post(`/api/runs/${fixture.runID}/kill`, { agentID: "t1/a1" })).status).toBe(200);
		expect((await post(`/api/runs/${fixture.runID}/budgets`, { maxTrees: 6 })).status).toBe(200);
		expect((await post(`/api/runs/${fixture.runID}/abort`)).status).toBe(200);
		expect(revive).toHaveBeenCalledWith("t1/r2", "new evidence");
		expect(wake).toHaveBeenCalledWith("t1/a1");
		expect(killAgent).toHaveBeenCalledWith("t1/a1");
		// a rejected shutdown surfaces as 409 with the engine's reason
		const killRejected = await post(`/api/runs/${fixture.runID}/kill`, { agentID: "t1/a9" });
		expect(killRejected.status).toBe(409);
		expect(((await killRejected.json()) as { error: string }).error).toContain("unknown agent");
		expect(updateBudgets).toHaveBeenCalledWith({ maxTrees: 6 });
		expect(abort.signal.aborted).toBe(true);

		const intakeAnswer = controlPlane.intake.ask("Confirm this scope?");
		expect((await post("/api/intake/confirm", { answer: "yes" })).status).toBe(200);
		await expect(intakeAnswer).resolves.toBe("yes");
	});

	it("serves the §14.9/F12 operator flag queue endpoints", async () => {
		const fixture = await fixtureRun();
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		const pendingEntry = {
			recordId: "t1/r5",
			tree: "t1/a0",
			candidateFlag: "flag{abc}",
			command: "cat /flag",
			at: 1,
		};
		const confirmFlag = vi.fn(async (recordId: string) =>
			recordId === "t1/r5"
				? { ok: true }
				: { ok: false, error: `no pending flag candidate for record "${recordId}"` },
		);
		const rejectFlag = vi.fn(async () => ({ ok: true }));
		controlPlane.registerRun({
			run: fixture.store.run,
			scope: { category: "web", description: "flag queue", target: "ctf.test", allowed: [], constraints: [] },
			store: fixture.store,
			engine: {
				get state() {
					return fixture.forest;
				},
				revive: async () => ({ ok: true }),
				wake: async () => ({ ok: true }),
				updateBudgets: async () => ({ ok: true }),
				confirmFlag,
				completePlatformSolved: async () => ({ ok: true }),
				rejectFlag,
				steer: async () => ({ ok: true, directionId: "direction-1" }),
				resolveHardWall: async () => ({ ok: true }),
				killAgent: async () => ({ ok: true, killed: [] }),
				flagQueue: () => ({ pending: [pendingEntry], rejected: [], flagCount: 1, slots: [], trees: ["t1/a0"] }),
			},
			abort: new AbortController(),
		});
		const post = (path: string, body: Record<string, unknown> = {}) =>
			fetch(`${controlPlane!.url}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		// the GET projects the queue off the engine state
		fixture.forest = { ...fixture.forest, pendingFlags: [pendingEntry] };
		const flags = (await fetch(`${controlPlane.url}/api/runs/${fixture.runID}/flags`).then((response) =>
			response.json(),
		)) as { pending: { recordId: string }[]; rejected: unknown[]; flagCount: number; slots: unknown[] };
		expect(flags.pending.map((entry) => entry.recordId)).toEqual(["t1/r5"]);
		expect(flags.rejected).toEqual([]);
		// F13: the queue reports the scope's slot count (default 1) and the confirmed slots
		expect(flags.flagCount).toBe(1);
		expect(flags.slots).toEqual([]);

		// accept/reject dispatch to the engine and publish an SSE event
		expect((await post(`/api/runs/${fixture.runID}/flags/accept`, { recordId: "t1/r5" })).status).toBe(200);
		expect(confirmFlag).toHaveBeenCalledWith("t1/r5", undefined);
		// F13: an optional slot in the body is forwarded to the engine
		expect((await post(`/api/runs/${fixture.runID}/flags/accept`, { recordId: "t1/r5", slot: "flag2" })).status).toBe(
			200,
		);
		expect(confirmFlag).toHaveBeenCalledWith("t1/r5", "flag2");
		expect((await post(`/api/runs/${fixture.runID}/flags/accept`, { recordId: "t1/r9" })).status).toBe(409);
		expect((await post(`/api/runs/${fixture.runID}/flags/reject`, { recordId: "t1/r5" })).status).toBe(200);
		expect(rejectFlag).toHaveBeenCalledWith("t1/r5", "no reason given");
		expect(
			(await post(`/api/runs/${fixture.runID}/flags/reject`, { recordId: "t1/r5", reason: "fabricated" })).status,
		).toBe(200);
		expect(rejectFlag).toHaveBeenCalledWith("t1/r5", "fabricated");
		expect((await post(`/api/runs/${fixture.runID}/flags/accept`, {})).status).toBe(400);
	});

	it("reads the flag queue of an ended run from forest.json", async () => {
		const fixture = await fixtureRun();
		await fixture.store.saveForest({
			...fixture.forest,
			pendingFlags: [{ recordId: "t1/r7", tree: "t1/a0", candidateFlag: "flag{disk}", command: "./solve", at: 2 }],
			rejectedFlags: [{ recordId: "t1/r6", candidateFlag: "flag{nope}", reason: "fabricated", at: 1 }],
			flagSlots: [
				{
					slot: "flag1",
					flag: "flag{disk}",
					tree: "t1/a0",
					recordId: "t1/r4",
					target: "https://target.htb",
					port: "8080",
					service: "http",
					vuln: "sqli",
					at: 3,
				},
			],
		});
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		// no registerRun: the run is not active — the queue comes off disk
		const flags = (await fetch(`${controlPlane.url}/api/runs/${fixture.runID}/flags`).then((response) =>
			response.json(),
		)) as {
			pending: { candidateFlag: string }[];
			rejected: { reason: string }[];
			slots: { slot: string; port?: string; service?: string; vuln?: string }[];
			trees: string[];
		};
		expect(flags.pending.map((entry) => entry.candidateFlag)).toEqual(["flag{disk}"]);
		expect(flags.rejected.map((entry) => entry.reason)).toEqual(["fabricated"]);
		// F13: confirmed slots survive on disk too
		expect(flags.slots.map((entry) => entry.slot)).toEqual(["flag1"]);
		// F14: the slots keep their soft context, and the tree list comes along
		// so the console can group occupancy per tree
		expect(flags.slots[0]).toEqual(
			expect.objectContaining({ target: "https://target.htb", port: "8080", service: "http", vuln: "sqli" }),
		);
		expect(flags.trees).toContain("t1/a0");
		// mutating an inactive run is refused
		const response = await fetch(`${controlPlane.url}/api/runs/${fixture.runID}/flags/accept`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ recordId: "t1/r7" }),
		});
		expect(response.status).toBe(409);
	});

	it("does not let a platform run be locally confirmed before the coordinator submits it", async () => {
		const fixture = await fixtureRun();
		const consoleInput = vi.fn(async () => ({ ok: true }));
		controlPlane = await startWebControlPlane({
			worktree,
			port: 0,
			supervisor: {
				launch: async () => ({ ok: false }),
				consoleView: () => ({ active: true }),
				consoleInput,
			},
		});
		const confirmFlag = vi.fn(async () => ({ ok: true }));
		controlPlane.registerRun({
			run: fixture.store.run,
			scope: {
				category: "web",
				description: "platform flag queue",
				target: "ctf.test",
				allowed: [],
				constraints: [],
				platformExerciseId: "12452",
			},
			store: fixture.store,
			engine: {
				get state() {
					return fixture.forest;
				},
				confirmFlag,
			} as never,
			abort: new AbortController(),
		});
		const post = (path: string, body: Record<string, unknown>) =>
			fetch(`${controlPlane!.url}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		const direct = await post(`/api/runs/${fixture.runID}/flags/accept`, { recordId: "t1/r5" });
		expect(direct.status).toBe(409);
		expect(await direct.json()).toMatchObject({ error: expect.stringContaining("coordinator") });
		const console_ = await post(`/api/runs/${fixture.runID}/console/input`, { line: "flag accept t1/r5" });
		expect(console_.status).toBe(409);
		expect(confirmFlag).not.toHaveBeenCalled();
		expect(consoleInput).not.toHaveBeenCalled();
	});

	it("serves transcripts, artifacts, and SSE merge events", async () => {
		const fixture = await fixtureRun();
		const sessions = join(fixture.store.run.runDir, "trees", "t1", "a0", "sessions", "cwd");
		await mkdir(sessions, { recursive: true });
		await writeFile(
			join(sessions, "session.jsonl"),
			`${JSON.stringify({ type: "session", metadata: { agentID: "t1/a0" } })}\n${JSON.stringify({ type: "message", role: "assistant", content: "probe complete" })}\n`,
		);
		await writeFile(join(fixture.store.run.runDir, "writeup.md"), "# Result\n", "utf8");
		controlPlane = await startWebControlPlane({ worktree, port: 0 });

		const transcript = (await fetch(
			`${controlPlane.url}/api/runs/${fixture.runID}/trees/t1%2Fa0/agents/t1%2Fa0/transcript`,
		).then((response) => response.json())) as { sessions: { entries: Record<string, unknown>[] }[] };
		expect(transcript.sessions[0].entries[1]).toMatchObject({ content: "probe complete" });
		const artifacts = (await fetch(`${controlPlane.url}/api/runs/${fixture.runID}/artifacts`).then((response) =>
			response.json(),
		)) as { artifacts: { path: string }[] };
		expect(artifacts.artifacts[0].path).toBe("writeup.md");

		const signal = new AbortController();
		const response = await fetch(`${controlPlane.url}/api/runs/${fixture.runID}/events`, { signal: signal.signal });
		const reader = response.body!.getReader();
		controlPlane.events.publish({ type: "turn", message: "merged 2 records", runID: fixture.runID });
		let text = "";
		while (!text.includes("merged 2 records")) text += new TextDecoder().decode((await reader.read()).value);
		expect(text).toContain("event: turn");
		signal.abort();
	});

	it("routes per-exercise platform lifecycle controls", async () => {
		const controlExercise = vi.fn(async () => ({ ok: true }));
		const controlEnvironment = vi.fn(async () => ({ ok: true }));
		const steer = vi.fn(async () => ({ ok: true, appliedTo: ["web_sql_01"] }));
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		controlPlane.registerPlatform(platformStub({ controlExercise, controlEnvironment, steer }));
		for (const action of ["start", "pause", "resume", "close", "restart"] as const) {
			const response = await fetch(`${controlPlane.url}/api/platform/exercises/web_sql_01/${action}`, {
				method: "POST",
			});
			expect(response.status).toBe(200);
		}
		expect(controlExercise.mock.calls).toEqual([
			["web_sql_01", "start"],
			["web_sql_01", "pause"],
			["web_sql_01", "resume"],
			["web_sql_01", "close"],
			["web_sql_01", "restart"],
		]);
		for (const action of ["close", "restart"] as const) {
			const response = await fetch(`${controlPlane.url}/api/platform/exercises/web_sql_01/container/${action}`, {
				method: "POST",
			});
			expect(response.status).toBe(200);
		}
		expect(controlEnvironment.mock.calls).toEqual([
			["web_sql_01", "close"],
			["web_sql_01", "restart"],
		]);
		const steered = await fetch(`${controlPlane.url}/api/platform/steer`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "prioritize web_sql_01" }),
		});
		expect(steered.status).toBe(200);
		expect(steer).toHaveBeenCalledWith("prioritize web_sql_01");
	});

	it("serves coordinator state and challenge detail", async () => {
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		controlPlane.registerPlatform(platformStub({}));
		const state = await fetch(`${controlPlane.url}/api/platform`);
		expect(state.status).toBe(200);
		expect(await state.json()).toMatchObject({ version: 4, modelRoute: "default" });
		const detail = await fetch(`${controlPlane.url}/api/platform/exercises/web_sql_01`);
		expect(detail.status).toBe(200);
		expect(await detail.json()).toMatchObject({
			exerciseId: "web_sql_01",
			name: "SQL challenge",
			flagCount: 2,
		});
	});

	it("validates and dispatches platform workspace changes", async () => {
		const setWorkdir = vi.fn<PlatformCoordinatorApi["setWorkdir"]>(async (selected) => ({
			ok: true,
			...(selected !== null ? { workdir: selected } : {}),
		}));
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		controlPlane.registerPlatform(platformStub({ setWorkdir }));
		const postWorkdir = (body: Record<string, unknown>) =>
			fetch(`${controlPlane!.url}/api/platform/workdir`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await postWorkdir({})).status).toBe(400);
		expect((await postWorkdir({ workdir: worktree })).status).toBe(200);
		expect(setWorkdir).toHaveBeenCalledWith(worktree);
		expect((await postWorkdir({ workdir: null })).status).toBe(200);
		expect(setWorkdir).toHaveBeenCalledWith(null);
	});

	it("requests score-bearing hints through an explicit platform action", async () => {
		const requestHint = vi.fn(async () => ({ ok: true, hint: "look at the alternate route" }));
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		controlPlane.registerPlatform(platformStub({ requestHint }));

		const response = await fetch(`${controlPlane.url}/api/platform/exercises/web_sql_01/hint`, {
			method: "POST",
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, hint: "look at the alternate route" });
		expect(requestHint).toHaveBeenCalledWith("web_sql_01");
	});

	it("routes manual flag submissions and confirmed retries to the platform coordinator", async () => {
		const submitFlag = vi.fn<PlatformCoordinatorApi["submitFlag"]>(async () => ({
			ok: true,
			accepted: false,
			message: "incorrect flag",
		}));
		const retryFlag = vi.fn<PlatformCoordinatorApi["retryFlag"]>(async () => ({ ok: true, accepted: true }));
		controlPlane = await startWebControlPlane({ worktree, port: 0 });
		controlPlane.registerPlatform(platformStub({ submitFlag, retryFlag }));
		const submit = await fetch(`${controlPlane.url}/api/platform/exercises/web_sql_01/submit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ flag: "flag{manual}" }),
		});
		expect(submit.status).toBe(200);
		expect(await submit.json()).toMatchObject({ accepted: false, message: "incorrect flag" });
		expect(submitFlag).toHaveBeenCalledWith("web_sql_01", "flag{manual}");
		const retry = await fetch(`${controlPlane.url}/api/platform/exercises/web_sql_01/retry-submit`, {
			method: "POST",
		});
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({ accepted: true });
		expect(retryFlag).toHaveBeenCalledWith("web_sql_01");
	});

	it("rejects non-localhost binding without explicit remote mode and token", async () => {
		await expect(startWebControlPlane({ worktree, host: "0.0.0.0", port: 0 })).rejects.toThrow(
			"non-localhost web binding",
		);
	});
});

describe("UI embedding for the compiled binary", () => {
	it("embeds the UI, fresh from the source assets", async () => {
		const { UI_EMBEDDED } = await import("../../src/ctf/web/ui-embedded.ts");
		const { readFile } = await import("node:fs/promises");
		const { fileURLToPath } = await import("node:url");
		expect(Object.keys(UI_EMBEDDED).sort()).toEqual(["app.css", "app.js", "index.html"]);
		// index.html/app.css are verbatim copies — staleness is caught exactly;
		// app.js is the bundled form (unicode-escaped), so assert a stable
		// ASCII marker instead.
		expect(UI_EMBEDDED["index.html"]).toBe(
			await readFile(fileURLToPath(new URL("../../src/ctf/web/ui/index.html", import.meta.url)), "utf8"),
		);
		expect(UI_EMBEDDED["app.css"]).toBe(
			await readFile(fileURLToPath(new URL("../../src/ctf/web/ui/app.css", import.meta.url)), "utf8"),
		);
		expect(UI_EMBEDDED["app.js"]).toContain("ze-agent-token");
	});
});

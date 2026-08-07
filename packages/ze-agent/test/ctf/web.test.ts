import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import type { Budgets, Forest } from "../../src/ctf/tree/types.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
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

describe("F6 web control plane", () => {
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
		const updateBudgets = vi.fn(async (budgets: Partial<Budgets>) => {
			fixture.forest = { ...fixture.forest, budgets: { ...fixture.forest.budgets, ...budgets } };
			return { ok: true };
		});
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
				updateBudgets,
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
		expect((await post(`/api/runs/${fixture.runID}/budgets`, { maxTrees: 6 })).status).toBe(200);
		expect((await post(`/api/runs/${fixture.runID}/abort`)).status).toBe(200);
		expect(revive).toHaveBeenCalledWith("t1/r2", "new evidence");
		expect(wake).toHaveBeenCalledWith("t1/a1");
		expect(updateBudgets).toHaveBeenCalledWith({ maxTrees: 6 });
		expect(abort.signal.aborted).toBe(true);

		const intakeAnswer = controlPlane.intake.ask("Confirm this scope?");
		expect((await post("/api/intake/confirm", { answer: "yes" })).status).toBe(200);
		await expect(intakeAnswer).resolves.toBe("yes");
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

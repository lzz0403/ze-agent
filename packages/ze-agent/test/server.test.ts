import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { QuestionManager } from "../src/question-manager.ts";
import { type Dev4Server, startDev4Server } from "../src/server.ts";
import { ScriptedRuntime } from "./helpers.ts";

let temporaryDirectory: string | undefined;
let server: Dev4Server | undefined;

afterEach(async () => {
	await server?.close();
	server = undefined;
	if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true });
	temporaryDirectory = undefined;
});

test("HTTP control plane creates, starts, reads, and restores a question", async () => {
	temporaryDirectory = await mkdtemp(join(tmpdir(), "ze-agent-dev4-server-"));
	const manager = new QuestionManager({ workspaceRoot: temporaryDirectory, runtime: new ScriptedRuntime() });
	server = await startDev4Server({ manager, port: 0 });

	const health = await fetch(`${server.url}/health`);
	expect(await health.json()).toEqual({ ok: true });
	const page = await fetch(server.url);
	expect(await page.text()).toContain("一道题，一个共享工作区，一个攻击专家");

	const created = await fetch(`${server.url}/api/questions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: "misc-1", title: "Misc", description: "Solve it" }),
	});
	expect(created.status).toBe(201);

	const started = await fetch(`${server.url}/api/questions/misc-1/start`, { method: "POST", body: "{}" });
	expect(started.status).toBe(202);
	for (let attempt = 0; attempt < 50; attempt++) {
		const response = await fetch(`${server.url}/api/questions/misc-1`);
		const body = (await response.json()) as { state: { status: string } };
		if (body.state.status === "completed") break;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const question = await fetch(`${server.url}/api/questions/misc-1`);
	const detail = (await question.json()) as { state: { status: string } };
	expect(detail.state.status).toBe("completed");
	const events = await fetch(`${server.url}/api/questions/misc-1/events`);
	expect((await events.json()) as unknown[]).not.toHaveLength(0);
});

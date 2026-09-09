import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformCampaign } from "../../../src/ctf/platform/campaign.ts";
import type { WebControlPlane } from "../../../src/ctf/web/server.ts";
import type { RunManager } from "../../../src/ctf/web/supervisor.ts";

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-platform-"));
});
afterEach(async () => {
	await rm(worktree, { recursive: true, force: true });
});

function response(data: unknown): Response {
	return new Response(JSON.stringify({ code: "00000", message: "", data }), { status: 200 });
}

describe("platform campaign", () => {
	it("launches one single-tree run with the forced exact gateway model", async () => {
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({ ok: true, runID: "run-platform" }));
		const manager = { launchPlatform, consoleView: () => ({ active: true }) } as unknown as RunManager;
		const controlPlane = { getRun: () => undefined } as unknown as WebControlPlane;
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list"))
				return response([{ name: "Misc", corpus: [{ id: 42, name: "offline", isOpen: true, hasSolved: false }] }]);
			if (url.endsWith("/match/notice/now-list")) return response([]);
			if (url.includes("/ctf/exercise?"))
				return response({
					id: 42,
					name: "offline",
					description: "solve locally",
					hasSolved: false,
					attachment: null,
					endpoints: [],
					isNeedInit: false,
					isNeedCheck: false,
				});
			throw new Error(`unexpected request ${url}`);
		});
		const campaign = new PlatformCampaign({
			worktree,
			settings: { serverHost: "https://ctf.example", accessKey: "platform-secret" },
			model: {
				model: "k3-256k",
				baseUrl: "https://gateway.example/exact",
				baseUrlMode: "exact",
				api: "anthropic",
				token: "model-secret",
			},
			manager,
			controlPlane,
			fetch,
		});
		await expect(campaign.sync()).resolves.toEqual({ ok: true });
		expect(launchPlatform).toHaveBeenCalledTimes(1);
		const [wizard, liveApi, models] = launchPlatform.mock.calls[0] ?? [];
		expect(wizard).toMatchObject({ category: "misc", budgets: { maxTrees: 1 } });
		expect(liveApi).toEqual({
			baseUrl: "https://gateway.example/exact",
			baseUrlMode: "exact",
			api: "anthropic",
			token: "model-secret",
		});
		expect(models).toEqual({ default: "k3-256k", main: "k3-256k", tree: "k3-256k", verify: "k3-256k" });
		expect(JSON.stringify(campaign.view())).not.toContain("platform-secret");
		expect(JSON.stringify(campaign.view())).not.toContain("model-secret");
	});

	it("resolves relative attachment URLs against the platform host", async () => {
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({ ok: true, runID: "run-attachment" }));
		const manager = { launchPlatform, consoleView: () => ({ active: true }) } as unknown as RunManager;
		const controlPlane = { getRun: () => undefined } as unknown as WebControlPlane;
		const fetched: string[] = [];
		const fetch = vi.fn<(input: string | URL | Request) => Promise<Response>>(async (input) => {
			const url = String(input);
			fetched.push(url);
			if (url.endsWith("/ctf/exercise-list"))
				return response([
					{ name: "Crypto", corpus: [{ id: 46, name: "attachment", isOpen: true, hasSolved: false }] },
				]);
			if (url.endsWith("/match/notice/now-list")) return response([]);
			if (url.includes("/ctf/exercise?"))
				return response({
					id: 46,
					name: "attachment",
					description: "solve",
					hasSolved: false,
					attachment: { name: "task.zip", url: "/files/task.zip" },
					endpoints: [],
					isNeedInit: false,
					isNeedCheck: false,
				});
			if (url === "https://ctf.example/files/task.zip") return new Response(new Uint8Array([1, 2, 3]));
			throw new Error(`unexpected request ${url}`);
		});
		const campaign = new PlatformCampaign({
			worktree,
			settings: { serverHost: "https://ctf.example", accessKey: "secret" },
			model: {
				model: "model",
				baseUrl: "https://gateway.example",
				baseUrlMode: "exact",
				api: "anthropic",
				token: "token",
			},
			manager,
			controlPlane,
			fetch,
		});
		await expect(campaign.sync()).resolves.toEqual({ ok: true });
		expect(fetched).toContain("https://ctf.example/files/task.zip");
		expect(launchPlatform).toHaveBeenCalledTimes(1);
	});

	it("automatically submits a terminal flag and trusts the platform result", async () => {
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({ ok: true, runID: "run-terminal" }));
		const manager = {
			launchPlatform,
			consoleView: () => ({
				active: false,
				result: { end: "flag", flag: "DASCTF{terminal-answer}", finishedAt: 1 },
			}),
		} as unknown as RunManager;
		const controlPlane = { getRun: () => undefined } as unknown as WebControlPlane;
		let submittedBody: unknown;
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(
			async (input, init) => {
				const url = String(input);
				if (url.endsWith("/ctf/exercise-list"))
					return response([
						{ name: "Misc", corpus: [{ id: 43, name: "terminal", isOpen: true, hasSolved: false }] },
					]);
				if (url.endsWith("/match/notice/now-list")) return response([]);
				if (url.includes("/ctf/exercise?"))
					return response({
						id: 43,
						name: "terminal",
						description: "solve",
						hasSolved: false,
						attachment: null,
						endpoints: [],
						isNeedInit: false,
						isNeedCheck: false,
					});
				if (url.endsWith("/answer-panel/answer")) {
					submittedBody = JSON.parse(String(init?.body));
					return response({ isCorrect: true });
				}
				throw new Error(`unexpected request ${url}`);
			},
		);
		const campaign = new PlatformCampaign({
			worktree,
			settings: { serverHost: "https://ctf.example", accessKey: "secret" },
			model: {
				model: "k3-256k",
				baseUrl: "https://gateway.example/exact",
				baseUrlMode: "exact",
				api: "anthropic",
				token: "model-secret",
			},
			manager,
			controlPlane,
			fetch,
		});
		await campaign.sync();
		expect(submittedBody).toEqual({ exerciseId: 43, flag: "terminal-answer" });
		expect(campaign.view().exercises["43"]).toMatchObject({ status: "solved", submissions: [{ accepted: true }] });
	});

	it("pauses at the remaining-attempt threshold until manually confirmed", async () => {
		await mkdir(join(worktree, ".ze-agent", "platform"), { recursive: true });
		await mkdir(join(worktree, ".ctf", "run-review"), { recursive: true });
		await writeFile(
			join(worktree, ".ctf", "run-review", "forest.json"),
			JSON.stringify({ flag: "DASCTF{review-answer}" }),
		);
		await writeFile(
			join(worktree, ".ze-agent", "platform", "campaign.json"),
			JSON.stringify({
				version: 1,
				serverHost: "https://ctf.example",
				running: false,
				notices: [],
				exercises: {
					"44": {
						exerciseId: 44,
						category: "misc",
						categoryName: "Misc",
						name: "review",
						status: "running",
						runID: "run-review",
						submissions: [],
						remainingAttempts: 3,
					},
				},
			}),
		);
		const manager = { launchPlatform: vi.fn(), consoleView: () => ({ active: false }) } as unknown as RunManager;
		const controlPlane = { getRun: () => undefined } as unknown as WebControlPlane;
		let answerCalls = 0;
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list"))
				return response([{ name: "Misc", corpus: [{ id: 44, name: "review", isOpen: true, hasSolved: false }] }]);
			if (url.endsWith("/match/notice/now-list")) return response([]);
			if (url.endsWith("/answer-panel/answer")) {
				answerCalls++;
				return response({ isCorrect: true });
			}
			throw new Error(`unexpected request ${url}`);
		});
		const campaign = new PlatformCampaign({
			worktree,
			settings: { serverHost: "https://ctf.example", accessKey: "secret", manualReviewRemainingAttempts: 5 },
			model: {
				model: "k3-256k",
				baseUrl: "https://gateway.example/exact",
				baseUrlMode: "exact",
				api: "anthropic",
				token: "model-secret",
			},
			manager,
			controlPlane,
			fetch,
		});
		await campaign.load();
		await campaign.sync();
		expect(answerCalls).toBe(0);
		expect(campaign.view().exercises["44"]?.status).toBe("awaiting-review");
		await expect(campaign.submitReviewed(44)).resolves.toEqual({ ok: true });
		expect(answerCalls).toBe(1);
		expect(campaign.view().exercises["44"]?.status).toBe("solved");
	});

	it("pauses, resumes, terminates, and explicitly restarts one exercise", async () => {
		let launchIndex = 0;
		let recoverCalls = 0;
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({
			ok: true,
			runID: `run-control-${++launchIndex}`,
		}));
		const pausePlatform = vi.fn(async () => ({ ok: true }));
		const resumePlatform = vi.fn(async () => ({ ok: true }));
		const terminatePlatform = vi.fn(async () => ({ ok: true }));
		const manager = {
			launchPlatform,
			pausePlatform,
			resumePlatform,
			terminatePlatform,
			consoleView: () => ({ active: true }),
		} as unknown as RunManager;
		const controlPlane = { getRun: () => undefined } as unknown as WebControlPlane;
		const fetch = vi.fn<(input: string | URL | Request) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list"))
				return response([{ name: "Misc", corpus: [{ id: 45, name: "control", isOpen: true, hasSolved: false }] }]);
			if (url.endsWith("/match/notice/now-list")) return response([]);
			if (url.endsWith("/ctf/recover-exercise-env")) {
				recoverCalls += 1;
				return response({});
			}
			if (url.includes("/ctf/exercise?"))
				return response({
					id: 45,
					name: "control",
					description: "solve",
					hasSolved: false,
					attachment: null,
					endpoints: [],
					isNeedInit: false,
					isNeedCheck: false,
				});
			throw new Error(`unexpected request ${url}`);
		});
		const campaign = new PlatformCampaign({
			worktree,
			settings: { serverHost: "https://ctf.example", accessKey: "secret", maxConcurrentExercises: 4 },
			model: {
				model: "model",
				baseUrl: "https://gateway.example/exact",
				baseUrlMode: "exact",
				api: "anthropic",
				token: "model-secret",
			},
			manager,
			controlPlane,
			fetch,
		});
		await campaign.sync();
		expect(campaign.view().exercises["45"]).toMatchObject({ status: "running", runID: "run-control-1" });
		await expect(campaign.controlExercise(45, "pause")).resolves.toEqual({ ok: true });
		expect(pausePlatform).toHaveBeenCalledWith("run-control-1");
		expect(campaign.view().exercises["45"]?.status).toBe("paused");
		await expect(campaign.controlExercise(45, "resume")).resolves.toEqual({ ok: true });
		expect(resumePlatform).toHaveBeenCalledWith("run-control-1");
		await expect(campaign.controlExercise(45, "close")).resolves.toEqual({ ok: true });
		expect(terminatePlatform).toHaveBeenCalledWith("run-control-1");
		// 关闭随解题 run 一并回收平台环境
		expect(recoverCalls).toBe(1);
		expect(campaign.view().exercises["45"]?.status).toBe("closed");
		await campaign.sync();
		expect(launchPlatform).toHaveBeenCalledTimes(1);
		await expect(campaign.controlExercise(45, "start")).resolves.toEqual({ ok: true });
		expect(campaign.view().exercises["45"]).toMatchObject({ status: "running", runID: "run-control-2" });
		// restart = 终结当前 run + 回收环境 + sync 重建新 run
		await expect(campaign.controlExercise(45, "restart")).resolves.toEqual({ ok: true });
		expect(terminatePlatform).toHaveBeenCalledWith("run-control-2");
		expect(recoverCalls).toBe(2);
		expect(campaign.view().exercises["45"]).toMatchObject({ status: "running", runID: "run-control-3" });
	});
});

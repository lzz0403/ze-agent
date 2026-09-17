import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformCoordinator } from "../../../src/ctf/platform/coordinator.ts";
import type {
	PlatformApiClient,
	PlatformExerciseDetail,
	PlatformExerciseSummary,
	PlatformNotice,
} from "../../../src/ctf/platform/types.ts";
import type { WebControlPlane } from "../../../src/ctf/web/server.ts";
import type { RunManager } from "../../../src/ctf/web/supervisor.ts";

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-platform-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true });
});

function summary(id = 42): PlatformExerciseSummary {
	return { id, name: `exercise-${id}`, categoryName: "Misc", category: "misc", isOpen: true, hasSolved: false };
}

function detail(id = 42, description = "solve locally"): PlatformExerciseDetail {
	return {
		id,
		name: `exercise-${id}`,
		description,
		hasSolved: false,
		attachments: [],
		endpoints: [],
		isNeedInit: false,
		isNeedCheck: false,
	};
}

function fakeClient(
	options: {
		summaries?: () => PlatformExerciseSummary[];
		detail?: (exerciseId: number) => PlatformExerciseDetail;
		notices?: () => PlatformNotice[];
	} = {},
): PlatformApiClient {
	return {
		listExercises: vi.fn(async () => options.summaries?.() ?? [summary()]),
		exercise: vi.fn(async (exerciseId) => options.detail?.(exerciseId) ?? detail(exerciseId)),
		buildEnvironment: vi.fn(async () => undefined),
		notices: vi.fn(async () => options.notices?.() ?? []),
		submitFlag: vi.fn(async () => ({ accepted: false })),
		matchInfo: vi.fn(async () => ({ note: "authorized event", rule: "stay in scope" })),
		overview: vi.fn(async () => ({ stagePoint: 0, stageRank: 0 })),
		noticeDetail: vi.fn(async (id) => ({ id, title: `notice-${id}`, content: "detail", files: [] })),
		recoverEnvironment: vi.fn(async () => undefined),
	};
}

function coordinator(
	client: PlatformApiClient,
	managerOverrides: Partial<RunManager> = {},
	controlPlaneOverrides: Partial<WebControlPlane> = {},
): { coordinator: PlatformCoordinator; manager: RunManager } {
	const manager = {
		launchPlatform: vi.fn(async () => ({ ok: true, runID: "run-focused" })),
		consoleView: vi.fn(() => ({ active: true })),
		steerPlatform: vi.fn(async () => ({ ok: true })),
		terminatePlatform: vi.fn(async () => ({ ok: true })),
		pausePlatform: vi.fn(async () => ({ ok: true })),
		resumePlatform: vi.fn(async () => ({ ok: true })),
		...managerOverrides,
	} as unknown as RunManager;
	const controlPlane = {
		getRun: () => undefined,
		...controlPlaneOverrides,
	} as unknown as WebControlPlane;
	return {
		manager,
		coordinator: new PlatformCoordinator({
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
			client,
		}),
	};
}

describe("platform coordinator", () => {
	it("launches the first attempt as one focused GoT solver", async () => {
		const { coordinator: subject, manager } = coordinator(fakeClient());

		await expect(subject.sync()).resolves.toEqual({ ok: true });

		expect(manager.launchPlatform).toHaveBeenCalledTimes(1);
		const [payload, liveApi, models] = vi.mocked(manager.launchPlatform).mock.calls[0] ?? [];
		const wizard = payload as {
			readonly constraints: readonly string[];
			readonly category: string;
			readonly orchestrationMode: string;
			readonly budgets: Readonly<Record<string, number>>;
		};
		expect(wizard).toMatchObject({
			category: "misc",
			orchestrationMode: "focused",
			budgets: { maxTrees: 1 },
		});
		expect(wizard.constraints.join("\n")).toContain("rank several plausible directions");
		expect(liveApi).toEqual({
			baseUrl: "https://gateway.example/exact",
			baseUrlMode: "exact",
			api: "anthropic",
			token: "model-secret",
		});
		expect(models).toEqual({ default: "k3-256k", main: "k3-256k", tree: "k3-256k", verify: "k3-256k" });
		expect(subject.view().exercises["42"]).toMatchObject({
			status: "running",
			solverStage: "focused",
			runHistory: [{ runID: "run-focused", stage: "focused" }],
		});
		expect(JSON.stringify(subject.view())).not.toContain("platform-secret");
		expect(JSON.stringify(subject.view())).not.toContain("model-secret");
	});

	it("falls back to the full multi-agent forest when the focused run is unresolved", async () => {
		let launch = 0;
		let active = true;
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({
			ok: true,
			runID: ++launch === 1 ? "run-focused" : "run-forest",
		}));
		const { coordinator: subject } = coordinator(fakeClient(), {
			launchPlatform,
			consoleView: () => ({ active, ...(active ? {} : { result: { end: "finished", finishedAt: 1 } }) }),
		});

		await subject.sync();
		active = false;
		await subject.sync();

		expect(launchPlatform).toHaveBeenCalledTimes(2);
		expect(launchPlatform.mock.calls[1]?.[0]).toMatchObject({ orchestrationMode: "forest", budgets: {} });
		expect(subject.view().exercises["42"]).toMatchObject({
			status: "running",
			runID: "run-forest",
			solverStage: "forest",
			runHistory: [
				{ runID: "run-focused", stage: "focused", end: "finished" },
				{ runID: "run-forest", stage: "forest" },
			],
		});
		expect(subject.view().events.some((event) => event.type === "fallback")).toBe(true);
	});

	it("polls announcements and challenge updates into every active run", async () => {
		let revision = 0;
		const client = fakeClient({
			detail: (exerciseId) => detail(exerciseId, revision === 0 ? "initial statement" : "new hint in statement"),
			notices: () =>
				revision === 0 ? [] : [{ id: 9, title: "New notice", content: "check the alternate service" }],
		});
		const steerPlatform = vi.fn<RunManager["steerPlatform"]>(async () => ({ ok: true }));
		const { coordinator: subject } = coordinator(client, { steerPlatform });

		await subject.sync();
		revision = 1;
		await subject.sync();

		expect(steerPlatform.mock.calls.some(([, message]) => message.includes("New platform announcement"))).toBe(true);
		expect(steerPlatform.mock.calls.some(([, message]) => message.includes("new hint in statement"))).toBe(true);
		expect(subject.view().events.map((event) => event.type)).toEqual(expect.arrayContaining(["notice", "hint"]));
	});

	it("submits terminal candidates and trusts the fixed platform API result", async () => {
		let active = true;
		const client = fakeClient();
		vi.mocked(client.submitFlag).mockResolvedValue({ accepted: true });
		const { coordinator: subject } = coordinator(client, {
			consoleView: () => ({
				active,
				...(active ? {} : { result: { end: "flag", flag: "flag{terminal-answer}", finishedAt: 1 } }),
			}),
		});

		await subject.sync();
		active = false;
		await subject.sync();

		expect(client.submitFlag).toHaveBeenCalledWith(42, "flag{terminal-answer}");
		expect(subject.view().exercises["42"]).toMatchObject({ status: "solved", submissions: [{ accepted: true }] });
	});

	it("routes operator lifecycle controls and restarts from the focused stage", async () => {
		let launch = 0;
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({
			ok: true,
			runID: `run-${++launch}`,
		}));
		const pausePlatform = vi.fn(async () => ({ ok: true }));
		const resumePlatform = vi.fn(async () => ({ ok: true }));
		const terminatePlatform = vi.fn(async () => ({ ok: true }));
		const client = fakeClient();
		const { coordinator: subject } = coordinator(client, {
			launchPlatform,
			pausePlatform,
			resumePlatform,
			terminatePlatform,
		});

		await subject.sync();
		await expect(subject.controlExercise(42, "pause")).resolves.toEqual({ ok: true });
		expect(pausePlatform).toHaveBeenCalledWith("run-1");
		await expect(subject.controlExercise(42, "resume")).resolves.toEqual({ ok: true });
		expect(resumePlatform).toHaveBeenCalledWith("run-1");
		await expect(subject.controlExercise(42, "restart")).resolves.toEqual({ ok: true });

		expect(terminatePlatform).toHaveBeenCalledWith("run-1");
		expect(client.recoverEnvironment).toHaveBeenCalledWith(42);
		expect(subject.view().exercises["42"]).toMatchObject({
			status: "running",
			runID: "run-2",
			solverStage: "focused",
		});
	});
});

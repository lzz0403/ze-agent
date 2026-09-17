import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformModelSettings } from "../../../src/ctf/config.ts";
import { PlatformCoordinator } from "../../../src/ctf/platform/coordinator.ts";
import type {
	PlatformApiClient,
	PlatformExerciseSummary,
	PlatformSubmitResult,
} from "../../../src/ctf/platform/types.ts";
import type { EngineControls } from "../../../src/ctf/web/api.ts";
import type { WebControlPlane } from "../../../src/ctf/web/server.ts";
import type { RunManager } from "../../../src/ctf/web/supervisor.ts";

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-platform-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true });
});

function summary(id = "web_sql_01", overrides: Partial<PlatformExerciseSummary> = {}): PlatformExerciseSummary {
	return {
		id,
		name: `challenge-${id}`,
		categoryName: "WEB",
		category: "web",
		description: "solve locally",
		difficulty: "easy",
		level: 1,
		totalScore: 100,
		flagCount: 2,
		correctFlagCount: 0,
		isOpen: true,
		hasSolved: false,
		containerStatus: "available",
		containerAddresses: ["10.0.1.5:8080"],
		...overrides,
	};
}

function rejected(): PlatformSubmitResult {
	return {
		accepted: false,
		awarded: 0,
		cumulativeScore: 0,
		correctFlagCount: 0,
		totalFlagCount: 2,
		message: "incorrect flag",
	};
}

function fakeClient(options: { summaries?: () => PlatformExerciseSummary[] } = {}): PlatformApiClient {
	return {
		listExercises: vi.fn(async () => options.summaries?.() ?? [summary()]),
		startExercise: vi.fn(async (exerciseId) => ({
			exerciseId,
			containerAddresses: ["10.0.1.5:8080"],
		})),
		requestHint: vi.fn(async () => "try the alternate route"),
		submitFlag: vi.fn(async () => rejected()),
		closeExercise: vi.fn(async () => undefined),
	};
}

const gateway: PlatformModelSettings = {
	model: "k3-256k",
	baseUrl: "https://gateway.example/exact",
	baseUrlMode: "exact",
	api: "anthropic",
	token: "model-secret",
};

function coordinator(
	client: PlatformApiClient,
	options: {
		manager?: Partial<RunManager>;
		controlPlane?: Partial<WebControlPlane>;
		model?: PlatformModelSettings | false;
	} = {},
): { coordinator: PlatformCoordinator; manager: RunManager } {
	const manager = {
		launchPlatform: vi.fn(async () => ({ ok: true, runID: "run-focused" })),
		consoleView: vi.fn(() => ({ active: true })),
		steerPlatform: vi.fn(async () => ({ ok: true })),
		terminatePlatform: vi.fn(async () => ({ ok: true })),
		pausePlatform: vi.fn(async () => ({ ok: true })),
		resumePlatform: vi.fn(async () => ({ ok: true })),
		...options.manager,
	} as unknown as RunManager;
	const controlPlane = {
		getRun: () => undefined,
		...options.controlPlane,
	} as unknown as WebControlPlane;
	return {
		manager,
		coordinator: new PlatformCoordinator({
			worktree,
			settings: { baseUrl: "https://benchmark.example", benchmarkToken: "platform-secret" },
			...(options.model === false ? {} : { model: options.model ?? gateway }),
			manager,
			controlPlane,
			client,
		}),
	};
}

describe("platform coordinator", () => {
	it("launches the focused solver through the selected dedicated gateway", async () => {
		const { coordinator: subject, manager } = coordinator(fakeClient());

		await expect(subject.sync()).resolves.toEqual({ ok: true });

		expect(manager.launchPlatform).toHaveBeenCalledTimes(1);
		const [payload, liveApi, models] = vi.mocked(manager.launchPlatform).mock.calls[0] ?? [];
		expect(payload).toMatchObject({
			category: "web",
			target: "http://10.0.1.5:8080",
			flagCount: 2,
			orchestrationMode: "focused",
			budgets: { maxTrees: 1 },
		});
		expect((payload as { constraints: string[] }).constraints.join("\n")).toContain(
			"rank several plausible directions",
		);
		expect(liveApi).toEqual({
			baseUrl: "https://gateway.example/exact",
			baseUrlMode: "exact",
			api: "anthropic",
			token: "model-secret",
		});
		expect(models).toEqual({ default: "k3-256k", main: "k3-256k", tree: "k3-256k", verify: "k3-256k" });
		expect(subject.view()).toMatchObject({ modelRoute: "gateway" });
		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "running",
			solverStage: "focused",
			runHistory: [{ runID: "run-focused", stage: "focused" }],
		});
		expect(JSON.stringify(subject.view())).not.toContain("platform-secret");
		expect(JSON.stringify(subject.view())).not.toContain("model-secret");
	});

	it("inherits the default model when the dedicated gateway is not selected", async () => {
		const { coordinator: subject, manager } = coordinator(fakeClient(), { model: false });

		await subject.sync();

		expect(manager.launchPlatform).toHaveBeenCalledTimes(1);
		expect(vi.mocked(manager.launchPlatform).mock.calls[0]).toHaveLength(1);
		expect(subject.view().modelRoute).toBe("default");
	});

	it("falls back to the full multi-agent forest when the focused run is unresolved", async () => {
		let launch = 0;
		let active = true;
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({
			ok: true,
			runID: ++launch === 1 ? "run-focused" : "run-forest",
		}));
		const { coordinator: subject } = coordinator(fakeClient(), {
			manager: {
				launchPlatform,
				consoleView: () => ({ active, ...(active ? {} : { result: { end: "finished", finishedAt: 1 } }) }),
			},
		});

		await subject.sync();
		active = false;
		await subject.sync();

		expect(launchPlatform).toHaveBeenCalledTimes(2);
		expect(launchPlatform.mock.calls[1]?.[0]).toMatchObject({ orchestrationMode: "forest", budgets: {} });
		expect(subject.view().exercises.web_sql_01).toMatchObject({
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

	it("requests a score-bearing hint only after an explicit operator action", async () => {
		const client = fakeClient();
		const steerPlatform = vi.fn<RunManager["steerPlatform"]>(async () => ({ ok: true }));
		const { coordinator: subject } = coordinator(client, { manager: { steerPlatform } });

		await subject.sync();
		expect(client.requestHint).not.toHaveBeenCalled();

		await expect(subject.requestHint("web_sql_01")).resolves.toEqual({
			ok: true,
			hint: "try the alternate route",
		});
		await expect(subject.requestHint("web_sql_01")).resolves.toEqual({
			ok: true,
			hint: "try the alternate route",
		});
		expect(client.requestHint).toHaveBeenCalledWith("web_sql_01");
		expect(client.requestHint).toHaveBeenCalledTimes(1);
		expect(steerPlatform).toHaveBeenCalledWith("run-focused", expect.stringContaining("try the alternate route"));
	});

	it("keeps solving until every challenge flag is accepted", async () => {
		const client = fakeClient();
		vi.mocked(client.submitFlag)
			.mockResolvedValueOnce({
				accepted: true,
				awarded: 50,
				cumulativeScore: 50,
				correctFlagCount: 1,
				totalFlagCount: 2,
				matchedFlagIndex: 1,
			})
			.mockResolvedValueOnce({
				accepted: true,
				awarded: 50,
				cumulativeScore: 100,
				correctFlagCount: 2,
				totalFlagCount: 2,
				matchedFlagIndex: 2,
			});
		const confirmFlag = vi.fn(async () => ({ ok: true }));
		let pending = [{ recordId: "t1/r1", candidateFlag: "flag{one}" }];
		const engine = {
			flagQueue: () => ({ pending, rejected: [], flagCount: 2, slots: [] }),
			confirmFlag,
			rejectFlag: vi.fn(async () => ({ ok: true })),
		} as unknown as EngineControls;
		const { coordinator: subject } = coordinator(client, {
			controlPlane: { getRun: () => ({ engine }) as never },
		});

		await subject.sync();
		await subject.sync();
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "running", correctFlagCount: 1 });

		pending = [{ recordId: "t1/r2", candidateFlag: "flag{two}" }];
		await subject.sync();

		expect(client.submitFlag).toHaveBeenNthCalledWith(1, "web_sql_01", "flag{one}");
		expect(client.submitFlag).toHaveBeenNthCalledWith(2, "web_sql_01", "flag{two}");
		expect(confirmFlag).toHaveBeenCalledTimes(2);
		expect(client.closeExercise).toHaveBeenCalledWith("web_sql_01");
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "solved", correctFlagCount: 2 });
		await subject.sync();
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "solved", correctFlagCount: 2 });
		expect(client.submitFlag).toHaveBeenCalledTimes(2);
	});

	it("routes lifecycle controls by unique challenge code and restarts from focused mode", async () => {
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
			manager: { launchPlatform, pausePlatform, resumePlatform, terminatePlatform },
		});

		await subject.sync();
		await expect(subject.controlExercise("web_sql_01", "pause")).resolves.toEqual({ ok: true });
		expect(pausePlatform).toHaveBeenCalledWith("run-1");
		await expect(subject.controlExercise("web_sql_01", "resume")).resolves.toEqual({ ok: true });
		expect(resumePlatform).toHaveBeenCalledWith("run-1");
		vi.mocked(client.listExercises).mockResolvedValue([
			summary("web_sql_01", { containerStatus: "stopped", containerAddresses: [] }),
		]);
		await expect(subject.controlExercise("web_sql_01", "restart")).resolves.toEqual({ ok: true });

		expect(terminatePlatform).toHaveBeenCalledWith("run-1");
		expect(client.closeExercise).toHaveBeenCalledWith("web_sql_01");
		expect(client.startExercise).toHaveBeenCalledWith("web_sql_01");
		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "running",
			runID: "run-2",
			solverStage: "focused",
		});
	});
});

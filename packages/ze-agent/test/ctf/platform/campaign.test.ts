import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformModelSettings, PlatformSettings } from "../../../src/ctf/config.ts";
import { PlatformApiError } from "../../../src/ctf/platform/client.ts";
import { PlatformCoordinator, type PlatformCoordinatorOptions } from "../../../src/ctf/platform/coordinator.ts";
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
	vi.restoreAllMocks();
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
	const closed = new Set<string>();
	return {
		listExercises: vi.fn(async () =>
			(options.summaries?.() ?? [summary()]).map((exercise) =>
				closed.has(exercise.id)
					? { ...exercise, containerStatus: "stopped" as const, containerAddresses: [] }
					: exercise,
			),
		),
		startExercise: vi.fn(async (exerciseId) => {
			closed.delete(exerciseId);
			return { exerciseId, containerAddresses: ["10.0.1.5:8080"] };
		}),
		requestHint: vi.fn(async () => "try the alternate route"),
		submitFlag: vi.fn(async () => rejected()),
		closeExercise: vi.fn(async (exerciseId) => {
			closed.add(exerciseId);
			return { exerciseId, closed: true };
		}),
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
		settings?: PlatformSettings;
		gateway?: PlatformCoordinatorOptions["gateway"];
	} = {},
): { coordinator: PlatformCoordinator; manager: RunManager } {
	const manager = {
		launchPlatform: vi.fn(async () => ({ ok: true, runID: "run-focused" })),
		consoleView: vi.fn(() => ({ active: true })),
		steerPlatform: vi.fn(async () => ({ ok: true })),
		terminatePlatform: vi.fn(async () => ({ ok: true })),
		pausePlatform: vi.fn(async () => ({ ok: true })),
		resumePlatform: vi.fn(async () => ({ ok: true })),
		releasePlatformCapacity: vi.fn(),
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
			settings: options.settings ?? { baseUrl: "https://benchmark.example", benchmarkToken: "platform-secret" },
			...(options.model === false ? {} : { model: options.model ?? gateway }),
			...(options.gateway !== undefined ? { gateway: options.gateway } : {}),
			manager,
			controlPlane,
			client,
		}),
	};
}

describe("platform coordinator", () => {
	it("keeps polling after an initial platform rate limit", async () => {
		let calls = 0;
		const client = {
			...fakeClient(),
			listExercises: vi.fn(async () => {
				calls++;
				if (calls === 1) throw new PlatformApiError(429, "40001", "请求过于频繁，请稍后重试");
				return [summary("7", { isOpen: false })];
			}),
		};
		const { coordinator: subject } = coordinator(client, {
			settings: { provider: "slab-match", baseUrl: "https://match.example", accessKey: "key" },
			model: false,
		});
		try {
			await expect(subject.start()).resolves.toEqual({ ok: true });
			expect(subject.view().running).toBe(true);
			await expect(subject.sync()).resolves.toEqual({ ok: true });
			expect(calls).toBe(2);
		} finally {
			await subject.stop();
		}
	});

	it("launches Slab Match attachment tasks with the default model unless its gateway is enabled", async () => {
		const slabSettings: PlatformSettings = {
			provider: "slab-match",
			baseUrl: "https://match.example",
			accessKey: "agent-only-key",
		};
		const client = fakeClient({
			summaries: () => [
				summary("7", {
					category: "misc",
					categoryName: "MISC",
					containerStatus: "available",
					containerAddresses: [],
					attachmentUrls: ["https://files.example/archive.zip"],
					runnableWithoutContainer: true,
				}),
			],
		});
		const inherited = coordinator(client, { settings: slabSettings, model: false });
		await inherited.coordinator.sync();
		expect(inherited.coordinator.view().modelRoute).toBe("default");
		expect(inherited.manager.launchPlatform).toHaveBeenCalledWith(
			expect.objectContaining({
				platformExerciseId: "7",
				scope: expect.arrayContaining(["https://files.example/archive.zip"]),
			}),
		);
		expect(client.startExercise).not.toHaveBeenCalled();

		const routed = coordinator(client, {
			settings: slabSettings,
			model: false,
			gateway: {
				baseUrl: "https://match.example/llm-gateway/proxy/e/code",
				liveApi: { api: "openai", token: "original-model-key", baseUrl: "https://model.example/v1" },
				roleModels: { default: "deepseek-v4.1-flash" },
			},
		});
		await routed.coordinator.sync();
		expect(routed.coordinator.view().modelRoute).toBe("gateway");
		expect(routed.manager.launchPlatform).toHaveBeenCalledWith(
			expect.objectContaining({ platformExerciseId: "7" }),
			{
				api: "openai",
				token: "original-model-key",
				baseUrl: "https://match.example/llm-gateway/proxy/e/code",
				baseUrlMode: "base",
			},
			{ default: "deepseek-v4.1-flash" },
		);
		expect(JSON.stringify(vi.mocked(routed.manager.launchPlatform).mock.calls)).not.toContain("agent-only-key");
		const exact = coordinator(client, {
			settings: slabSettings,
			model: false,
			gateway: {
				baseUrl: "https://match.example/llm-gateway/proxy/e/exact",
				liveApi: {
					api: "opencode-go",
					token: "original-model-key",
					baseUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
					baseUrlMode: "exact",
				},
				roleModels: { default: "deepseek-v4.1-flash" },
			},
		});
		await exact.coordinator.sync();
		expect(exact.manager.launchPlatform).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ baseUrl: "https://match.example/llm-gateway/proxy/e/exact", baseUrlMode: "exact" }),
			expect.anything(),
		);
	});

	it("does not repeatedly request an asynchronous Slab Match environment while it starts", async () => {
		const startExercise = vi.fn(async (exerciseId: string) => ({ exerciseId, containerAddresses: [] }));
		const client = {
			...fakeClient({ summaries: () => [summary("1001", { containerStatus: "stopped", containerAddresses: [] })] }),
			startExercise,
		};
		const { coordinator: subject, manager } = coordinator(client, {
			settings: { provider: "slab-match", baseUrl: "https://match.example", accessKey: "key" },
			model: false,
		});
		await subject.sync();
		await subject.sync();
		expect(startExercise).toHaveBeenCalledTimes(1);
		expect(manager.launchPlatform).not.toHaveBeenCalled();
	});

	it("persists a selected workspace and uses it for new platform runs", async () => {
		const selected = join(worktree, "challenge-files");
		await mkdir(selected);
		const { coordinator: subject, manager } = coordinator(fakeClient());

		await expect(subject.setWorkdir(join(worktree, "missing"))).resolves.toMatchObject({ ok: false });
		expect(subject.view().workdir).toBeUndefined();
		await expect(subject.setWorkdir(selected)).resolves.toEqual({ ok: true, workdir: selected });
		await subject.sync();
		expect(manager.launchPlatform).toHaveBeenCalledWith(
			expect.objectContaining({ workdir: selected }),
			expect.anything(),
			expect.anything(),
		);

		const { coordinator: restored } = coordinator(fakeClient());
		await restored.load();
		expect(restored.view().workdir).toBe(selected);
		await expect(restored.setWorkdir(null)).resolves.toEqual({ ok: true });
		expect(restored.view().workdir).toBeUndefined();
	});

	it("launches the main-solver-first mode through the selected dedicated gateway", async () => {
		const { coordinator: subject, manager } = coordinator(fakeClient());

		await expect(subject.sync()).resolves.toEqual({ ok: true });

		expect(manager.launchPlatform).toHaveBeenCalledTimes(1);
		const [payload, liveApi, models] = vi.mocked(manager.launchPlatform).mock.calls[0] ?? [];
		expect(payload).not.toHaveProperty("workdir");
		expect(payload).toMatchObject({
			category: "web",
			target: "http://10.0.1.5:8080",
			flagCount: 2,
			orchestrationMode: "solo-hero",
			budgets: {},
		});
		expect((payload as { constraints: string[] }).constraints.join("\n")).toContain(
			"one main solver doing direct reconnaissance",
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
			solverStage: "solo-hero",
			runHistory: [{ runID: "run-focused", stage: "solo-hero" }],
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

	it("keeps every dynamic address as an exact host-and-port scope entry for ordinary CTF", async () => {
		const client = fakeClient({
			summaries: () => [
				summary("web_multi", {
					containerAddresses: ["10.0.1.5:8080", "10.0.1.6:9000"],
				}),
			],
		});
		const { coordinator: subject, manager } = coordinator(client);

		await subject.sync();

		const [payload] = vi.mocked(manager.launchPlatform).mock.calls[0] ?? [];
		expect(payload).toMatchObject({
			target: "http://10.0.1.5:8080",
			scope: ["http://10.0.1.5:8080", "http://10.0.1.6:9000"],
		});
	});

	it("opens every exact entry host, but no broad private network, for a multi-stage pentest", async () => {
		const client = fakeClient({
			summaries: () => [
				summary("multi_stage_01", {
					category: "pentest",
					categoryName: "PENTEST",
					description: "gain a foothold and pivot through the internal network",
					containerAddresses: ["10.44.2.9:8080", "http://172.20.4.7:9000/path"],
				}),
			],
		});
		const { coordinator: subject, manager } = coordinator(client);

		await subject.sync();

		const [payload] = vi.mocked(manager.launchPlatform).mock.calls[0] ?? [];
		expect(payload).toMatchObject({
			category: "pentest",
			target: "10.44.2.9:8080",
			scope: ["10.44.2.9", "172.20.4.7"],
			platformExerciseId: "multi_stage_01",
		});
		const constraints = (payload as { constraints: readonly string[] }).constraints.join("\n");
		expect(constraints).toContain("verify a reusable foothold");
		expect(constraints).toContain("evidenced as reachable");
	});

	it("keeps solo-to-HERO in one run and exhausts only after that run ends unresolved", async () => {
		let launch = 0;
		let active = true;
		const launchPlatform = vi.fn<RunManager["launchPlatform"]>(async () => ({
			ok: true,
			runID: ++launch === 1 ? "run-focused" : "run-forest",
		}));
		const client = fakeClient();
		const { coordinator: subject } = coordinator(client, {
			manager: {
				launchPlatform,
				consoleView: () => ({ active, ...(active ? {} : { result: { end: "finished", finishedAt: 1 } }) }),
			},
		});

		await subject.sync();
		active = false;
		await subject.sync();

		expect(launchPlatform).toHaveBeenCalledTimes(1);
		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "exhausted",
			solverStage: "solo-hero",
			runHistory: [{ runID: "run-focused", stage: "solo-hero", end: "finished" }],
		});
		expect(subject.view().events.some((event) => event.type === "fallback")).toBe(false);

		await mkdir(join(worktree, ".ctf", "run-focused"), { recursive: true });
		await writeFile(join(worktree, ".ctf", "run-focused", "writeup.md"), "# unresolved\n", "utf8");
		await subject.sync();
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "exhausted", runID: undefined });
		expect(client.closeExercise).toHaveBeenCalledWith("web_sql_01");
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

	it("counts every active platform container before starting another challenge", async () => {
		const client = fakeClient({
			summaries: () => [
				summary("a", { containerStatus: "available" }),
				summary("b", { containerStatus: "pending", containerAddresses: [] }),
				summary("c", { containerStatus: "stop_pending", containerAddresses: [] }),
				summary("d", { containerStatus: "stopped", containerAddresses: [] }),
			],
		});
		const { coordinator: subject } = coordinator(client);

		await subject.sync();

		expect(client.startExercise).not.toHaveBeenCalled();
		expect(subject.view().exercises.d).toMatchObject({ status: "discovered", containerStatus: "stopped" });
	});

	it("schedules labeled challenges from easy to medium to hard", async () => {
		const client = fakeClient({
			summaries: () => [
				summary("hard", { difficulty: "hard", level: 3, containerStatus: "stopped", containerAddresses: [] }),
				summary("easy", { difficulty: "easy", level: 1, containerStatus: "stopped", containerAddresses: [] }),
				summary("medium", {
					difficulty: "medium",
					level: 2,
					containerStatus: "stopped",
					containerAddresses: [],
				}),
			],
		});
		const { coordinator: subject } = coordinator(client);

		await subject.sync();

		expect(vi.mocked(client.startExercise).mock.calls.map(([exerciseId]) => exerciseId)).toEqual([
			"easy",
			"medium",
			"hard",
		]);
	});

	it("retries a temporary platform capacity error instead of permanently poisoning the challenge", async () => {
		let now = 1_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const client = fakeClient({
			summaries: () => [summary("retry_me", { containerStatus: "stopped", containerAddresses: [] })],
		});
		vi.mocked(client.startExercise)
			.mockRejectedValueOnce(new Error("maximum active challenge capacity reached"))
			.mockResolvedValueOnce({ exerciseId: "retry_me", containerAddresses: ["10.0.1.5:8080"] });
		const { coordinator: subject, manager } = coordinator(client);

		await subject.sync();
		const retryAt = subject.view().exercises.retry_me?.retryAt;
		expect(retryAt).toBeGreaterThan(now);
		expect(subject.view().exercises.retry_me).toMatchObject({ status: "waiting", retryCount: 1 });
		expect(manager.launchPlatform).not.toHaveBeenCalled();

		now = (retryAt ?? now) + 1;
		await subject.sync();
		expect(client.startExercise).toHaveBeenCalledTimes(2);
		expect(subject.view().exercises.retry_me).toMatchObject({ status: "running", retryCount: 0 });
	});

	it("retries a start invalid_state capacity error immediately after the next platform refresh", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_000);
		const client = fakeClient({
			summaries: () => [summary("retry_on_refresh", { containerStatus: "stopped", containerAddresses: [] })],
		});
		vi.mocked(client.startExercise)
			.mockRejectedValueOnce(new PlatformApiError(409, "invalid_state", "当前活跃的题目实例数已达到上限"))
			.mockResolvedValueOnce({ exerciseId: "retry_on_refresh", containerAddresses: ["10.0.1.5:8080"] });
		const { coordinator: subject, manager } = coordinator(client);

		await subject.sync();
		expect(subject.view().exercises.retry_on_refresh).toMatchObject({
			status: "waiting",
			retryKind: "capacity",
			retryCount: 1,
		});
		expect(subject.view().exercises.retry_on_refresh?.retryAt).toBeGreaterThan(Date.now());

		await subject.sync();

		expect(client.startExercise).toHaveBeenCalledTimes(2);
		expect(manager.launchPlatform).toHaveBeenCalledTimes(1);
		expect(subject.view().exercises.retry_on_refresh).toMatchObject({
			status: "running",
			retryCount: 0,
		});
		expect(subject.view().exercises.retry_on_refresh?.retryKind).toBeUndefined();
	});

	it("migrates recoverable version 3 errors back into the retry queue", async () => {
		const client = fakeClient();
		const { coordinator: original } = coordinator(client);
		await original.sync();
		const exercise = original.view().exercises.web_sql_01!;
		await mkdir(join(worktree, ".ze-agent", "platform"), { recursive: true });
		await writeFile(
			join(worktree, ".ze-agent", "platform", "coordinator.json"),
			JSON.stringify({
				...original.view(),
				version: 3,
				exercises: {
					web_sql_01: {
						...exercise,
						status: "error",
						runID: undefined,
						lastError: "maximum active challenge capacity reached",
					},
				},
			}),
			"utf8",
		);
		const { coordinator: reloaded } = coordinator(client);

		await reloaded.load();

		expect(reloaded.view()).toMatchObject({ version: 4, running: false });
		expect(reloaded.view().exercises.web_sql_01).toMatchObject({
			status: "waiting",
			retryCount: 1,
			retryKind: "capacity",
		});
	});

	it("keeps solving until every challenge flag is accepted", async () => {
		const platformSolved = false;
		const client = fakeClient({
			summaries: () => [summary("web_sql_01", { hasSolved: platformSolved, isOpen: !platformSolved })],
		});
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
		let platformCompletion: EngineControls["state"]["platformCompletion"];
		const completePlatformSolved = vi.fn(async (details: Parameters<EngineControls["completePlatformSolved"]>[0]) => {
			platformCompletion = { ...details, acceptedAt: Date.now() };
			return { ok: true };
		});
		let pending = [{ recordId: "t1/r1", candidateFlag: "flag{one}" }];
		const engine = {
			get state() {
				return { platformCompletion };
			},
			flagQueue: () => ({ pending, rejected: [], flagCount: 2, slots: [] }),
			confirmFlag,
			completePlatformSolved,
			rejectFlag: vi.fn(async () => ({ ok: true })),
		} as unknown as EngineControls;
		const { coordinator: subject, manager } = coordinator(client, {
			controlPlane: { getRun: () => ({ engine }) as never },
		});

		await subject.sync();
		await subject.sync();
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "running", correctFlagCount: 1 });

		pending = [{ recordId: "t1/r2", candidateFlag: "flag{two}" }];
		await subject.sync();

		expect(client.submitFlag).toHaveBeenNthCalledWith(1, "web_sql_01", "flag{one}");
		expect(client.submitFlag).toHaveBeenNthCalledWith(2, "web_sql_01", "flag{two}");
		expect(confirmFlag).toHaveBeenCalledTimes(1);
		expect(client.closeExercise).toHaveBeenCalledWith("web_sql_01");
		expect(manager.pausePlatform).toHaveBeenCalledWith("run-focused");
		expect(manager.releasePlatformCapacity).toHaveBeenCalledWith("run-focused");
		expect(completePlatformSolved).toHaveBeenCalledWith({
			exerciseId: "web_sql_01",
			recordId: "t1/r2",
			matchedFlagIndex: 2,
			correctFlagCount: 2,
			totalFlagCount: 2,
		});
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "solved", correctFlagCount: 2 });

		await mkdir(join(worktree, ".ctf", "run-focused"), { recursive: true });
		await writeFile(join(worktree, ".ctf", "run-focused", "writeup.md"), "# solved\n", "utf8");
		await subject.sync();
		expect(manager.terminatePlatform).toHaveBeenCalledWith("run-focused");
		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "solved",
			correctFlagCount: 2,
			runID: undefined,
		});
		expect(client.submitFlag).toHaveBeenCalledTimes(2);
	});

	it("waits for operator confirmation before retrying a finished run's platform error", async () => {
		let now = 1_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const client = fakeClient({ summaries: () => [summary("web_01", { flagCount: 1 })] });
		vi.mocked(client.submitFlag)
			.mockRejectedValueOnce(new PlatformApiError(429, "rate_limited", "请求过于频繁"))
			.mockResolvedValueOnce({
				accepted: true,
				awarded: 100,
				cumulativeScore: 100,
				correctFlagCount: 1,
				totalFlagCount: 1,
			});
		const { coordinator: subject, manager } = coordinator(client, {
			manager: {
				consoleView: vi.fn(() => ({
					active: false,
					result: { end: "flag", flag: "flag{candidate}", finishedAt: now },
				})),
			},
		});

		await subject.sync();
		await subject.sync();
		expect(subject.view().exercises.web_01).toMatchObject({
			status: "running",
			runID: "run-focused",
			lastError: expect.stringContaining("请求过于频繁"),
			pendingSubmission: { candidateFlag: "flag{candidate}", recordId: "terminal:run-focused" },
		});
		expect(subject.view().exercises.web_01?.retryAt).toBeUndefined();
		expect(client.closeExercise).not.toHaveBeenCalled();
		await subject.sync();
		expect(client.submitFlag).toHaveBeenCalledTimes(1);
		vi.mocked(manager.consoleView).mockReturnValue({ active: false, result: { end: "error", finishedAt: now } });
		await subject.sync();
		expect(subject.view().exercises.web_01?.pendingSubmission).toMatchObject({ candidateFlag: "flag{candidate}" });
		expect(client.closeExercise).not.toHaveBeenCalled();

		now += 1;
		await expect(subject.retryFlag("web_01")).resolves.toMatchObject({ ok: true, accepted: true });
		expect(client.submitFlag).toHaveBeenCalledTimes(2);
		expect(subject.view().exercises.web_01).toMatchObject({ status: "solved", correctFlagCount: 1 });
		expect(subject.view().exercises.web_01?.pendingSubmission).toBeUndefined();
	});

	it("submits only the content of an automatically discovered Slab Match flag", async () => {
		const client = fakeClient({ summaries: () => [summary("12452", { flagCount: 1 })] });
		vi.mocked(client.submitFlag).mockResolvedValueOnce({
			accepted: true,
			awarded: 100,
			cumulativeScore: 100,
			correctFlagCount: 1,
			totalFlagCount: 1,
		});
		const { coordinator: subject } = coordinator(client, {
			settings: { provider: "slab-match", baseUrl: "https://match.example", accessKey: "key" },
			manager: {
				consoleView: () => ({ active: false, result: { end: "flag", flag: "DASCTF{answer}", finishedAt: 1 } }),
			},
		});
		await subject.sync();
		await subject.sync();
		expect(client.submitFlag).toHaveBeenCalledExactlyOnceWith("12452", "answer");
		expect(subject.view().exercises["12452"]).toMatchObject({ status: "solved", correctFlagCount: 1 });
	});

	it("submits a manually entered flag and reports the platform verdict", async () => {
		const client = fakeClient({ summaries: () => [summary("web_01", { flagCount: 1 })] });
		vi.mocked(client.submitFlag).mockResolvedValueOnce({
			accepted: true,
			awarded: 100,
			cumulativeScore: 100,
			correctFlagCount: 1,
			totalFlagCount: 1,
		});
		const { coordinator: subject } = coordinator(client);
		await subject.sync();

		await expect(subject.submitFlag("web_01", " flag{manual} ")).resolves.toMatchObject({ ok: true, accepted: true });
		expect(client.submitFlag).toHaveBeenCalledWith("web_01", "flag{manual}");
		expect(subject.view().exercises.web_01).toMatchObject({
			status: "solved",
			correctFlagCount: 1,
			submissions: [{ accepted: true, source: "manual" }],
		});
		expect(client.closeExercise).toHaveBeenCalledWith("web_01");
	});

	it("tries the second format only after an explicit platform rejection", async () => {
		const client = fakeClient({ summaries: () => [summary("12452", { flagCount: 1 })] });
		vi.mocked(client.submitFlag)
			.mockResolvedValueOnce({
				accepted: false,
				awarded: 0,
				cumulativeScore: 0,
				correctFlagCount: 0,
				totalFlagCount: 1,
				message: "wrong format",
			})
			.mockResolvedValueOnce({
				accepted: true,
				awarded: 100,
				cumulativeScore: 100,
				correctFlagCount: 1,
				totalFlagCount: 1,
			});
		const { coordinator: subject } = coordinator(client, {
			settings: {
				provider: "slab-match",
				baseUrl: "https://match.example",
				accessKey: "key",
				flagSubmissionFormat: "both",
			},
		});
		await subject.sync();
		await expect(subject.submitFlag("12452", "DASCTF{answer}")).resolves.toMatchObject({ ok: true, accepted: true });
		expect(client.submitFlag).toHaveBeenNthCalledWith(1, "12452", "answer");
		expect(client.submitFlag).toHaveBeenNthCalledWith(2, "12452", "DASCTF{answer}");
		expect(subject.view().exercises["12452"]?.submissions).toMatchObject([
			{ accepted: false, submittedFormat: "content" },
			{ accepted: true, submittedFormat: "wrapped" },
		]);
	});

	it("holds the exact failed format for confirmation before continuing both-mode submission", async () => {
		const client = fakeClient({ summaries: () => [summary("12452", { flagCount: 1 })] });
		vi.mocked(client.submitFlag)
			.mockResolvedValueOnce({
				accepted: false,
				awarded: 0,
				cumulativeScore: 0,
				correctFlagCount: 0,
				totalFlagCount: 1,
				message: "wrong format",
			})
			.mockRejectedValueOnce(new PlatformApiError(503, "unavailable", "platform unavailable"))
			.mockResolvedValueOnce({
				accepted: true,
				awarded: 100,
				cumulativeScore: 100,
				correctFlagCount: 1,
				totalFlagCount: 1,
			});
		const { coordinator: subject } = coordinator(client, {
			settings: {
				provider: "slab-match",
				baseUrl: "https://match.example",
				accessKey: "key",
				flagSubmissionFormat: "both",
			},
		});
		await subject.sync();
		await expect(subject.submitFlag("12452", "DASCTF{answer}")).resolves.toMatchObject({ ok: false });
		expect(subject.view().exercises["12452"]?.pendingSubmission).toMatchObject({
			candidateFlag: "DASCTF{answer}",
			submittedFlag: "DASCTF{answer}",
			submittedFormat: "wrapped",
		});
		await subject.sync();
		expect(client.submitFlag).toHaveBeenCalledTimes(2);
		await expect(subject.retryFlag("12452")).resolves.toMatchObject({ ok: true, accepted: true });
		expect(client.submitFlag).toHaveBeenCalledTimes(3);
		expect(client.submitFlag).toHaveBeenNthCalledWith(3, "12452", "DASCTF{answer}");
	});

	it("does not spend the second attempt when the first format returns an API error", async () => {
		const client = fakeClient({ summaries: () => [summary("12452", { flagCount: 1 })] });
		vi.mocked(client.submitFlag).mockRejectedValueOnce(new PlatformApiError(429, "rate_limited", "retry later"));
		const { coordinator: subject } = coordinator(client, {
			settings: {
				provider: "slab-match",
				baseUrl: "https://match.example",
				accessKey: "key",
				flagSubmissionFormat: "both",
			},
		});
		await subject.sync();
		await expect(subject.submitFlag("12452", "DASCTF{answer}")).resolves.toMatchObject({ ok: false });
		expect(client.submitFlag).toHaveBeenCalledExactlyOnceWith("12452", "answer");
		expect(subject.view().exercises["12452"]?.pendingSubmission).toMatchObject({ submittedFlag: "answer" });
	});

	it("keeps a failed manual submission pending across reload until the operator retries", async () => {
		const client = fakeClient({ summaries: () => [summary("web_01", { flagCount: 1 })] });
		vi.mocked(client.submitFlag)
			.mockRejectedValueOnce(new PlatformApiError(503, "unavailable", "platform unavailable"))
			.mockResolvedValueOnce({
				accepted: true,
				awarded: 100,
				cumulativeScore: 100,
				correctFlagCount: 1,
				totalFlagCount: 1,
			});
		const { coordinator: original } = coordinator(client);
		await original.sync();
		await expect(original.submitFlag("web_01", "flag{manual}")).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("platform unavailable"),
		});
		await expect(original.submitFlag("web_01", "flag{manual}")).resolves.toMatchObject({
			ok: false,
			needsConfirmation: true,
		});
		expect(client.submitFlag).toHaveBeenCalledTimes(1);

		const { coordinator: restored, manager } = coordinator(client);
		await restored.load();
		await restored.sync();
		expect(restored.view().exercises.web_01).toMatchObject({
			status: "waiting",
			runID: undefined,
			pendingSubmission: { candidateFlag: "flag{manual}" },
		});
		expect(manager.launchPlatform).not.toHaveBeenCalled();
		expect(client.submitFlag).toHaveBeenCalledTimes(1);

		await expect(restored.retryFlag("web_01")).resolves.toMatchObject({ ok: true, accepted: true });
		expect(restored.view().exercises.web_01).toMatchObject({ status: "solved", correctFlagCount: 1 });
		expect(client.submitFlag).toHaveBeenCalledTimes(2);
	});

	it("refuses a dynamic flag after its Slab Match container has been closed", async () => {
		const client = fakeClient({ summaries: () => [summary("12452", { flagCount: 1 })] });
		const { coordinator: subject } = coordinator(client, {
			settings: { provider: "slab-match", baseUrl: "https://match.example", accessKey: "key" },
		});
		await subject.sync();
		await subject.controlExercise("12452", "close");

		await expect(subject.submitFlag("12452", "flag{stale}")).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("start the challenge container"),
		});
		expect(client.submitFlag).not.toHaveBeenCalled();
	});

	it("keeps an incorrect platform verdict visible after closing the finished run", async () => {
		const client = fakeClient({ summaries: () => [summary("web_01", { flagCount: 1 })] });
		vi.mocked(client.submitFlag).mockResolvedValue({
			accepted: false,
			awarded: 0,
			cumulativeScore: 0,
			correctFlagCount: 0,
			totalFlagCount: 1,
			message: "提交flag错误",
		});
		const { coordinator: subject } = coordinator(client, {
			manager: {
				consoleView: () => ({ active: false, result: { end: "flag", flag: "flag{wrong}", finishedAt: 1 } }),
			},
		});

		await subject.sync();
		await subject.sync();
		expect(subject.view().exercises.web_01).toMatchObject({
			status: "exhausted",
			lastError: expect.stringContaining("提交flag错误"),
			submissions: [{ accepted: false, message: "提交flag错误" }],
		});
		expect(subject.view().events.some((event) => event.type === "error" && event.exerciseId === "web_01")).toBe(true);

		await mkdir(join(worktree, ".ctf", "run-focused"), { recursive: true });
		await writeFile(join(worktree, ".ctf", "run-focused", "writeup.md"), "# rejected\n", "utf8");
		await subject.sync();
		expect(subject.view().exercises.web_01).toMatchObject({
			status: "exhausted",
			runID: undefined,
			containerStatus: "available",
			lastError: expect.stringContaining("提交flag错误"),
		});
		expect(client.submitFlag).toHaveBeenCalledTimes(1);
		expect(client.closeExercise).not.toHaveBeenCalled();
	});

	it("closes an already-solved platform target even when no local run survived", async () => {
		const client = fakeClient({
			summaries: () => [summary("already_solved", { hasSolved: true, isOpen: false })],
		});
		const { coordinator: subject, manager } = coordinator(client);

		await subject.sync();

		expect(client.closeExercise).toHaveBeenCalledWith("already_solved");
		expect(manager.launchPlatform).not.toHaveBeenCalled();
		expect(subject.view().exercises.already_solved).toMatchObject({
			status: "solved",
			containerStatus: "stopped",
			runID: undefined,
		});
	});

	it("never submits a pending flag owned by another exercise or run", async () => {
		const client = fakeClient();
		const rejectFlag = vi.fn(async () => ({ ok: true }));
		const engine = {
			state: { platformCompletion: undefined },
			flagQueue: () => ({
				pending: [
					{
						recordId: "t1/r9",
						candidateFlag: "flag{belongs-elsewhere}",
						exerciseId: "other_challenge",
						runID: "other-run",
					},
				],
				rejected: [],
				flagCount: 1,
				slots: [],
			}),
			rejectFlag,
		} as unknown as EngineControls;
		const { coordinator: subject } = coordinator(client, {
			controlPlane: { getRun: () => ({ engine }) as never },
		});

		await subject.sync();
		await subject.sync();

		expect(client.submitFlag).not.toHaveBeenCalled();
		expect(rejectFlag).toHaveBeenCalledWith("t1/r9", expect.stringContaining("ownership mismatch"));
	});

	it("routes lifecycle controls by unique challenge code and restarts from solo mode", async () => {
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
			solverStage: "solo-hero",
		});
	});

	it("pauses active solvers when the coordinator stops and resumes only coordinator-owned pauses", async () => {
		const pausePlatform = vi.fn(async () => ({ ok: true }));
		const resumePlatform = vi.fn(async () => ({ ok: true }));
		const { coordinator: subject } = coordinator(fakeClient(), {
			manager: { pausePlatform, resumePlatform },
		});
		await subject.sync();

		await subject.stop();
		expect(pausePlatform).toHaveBeenCalledTimes(1);
		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "paused",
			pausedByCoordinator: true,
		});

		await subject.start();
		expect(resumePlatform).toHaveBeenCalledTimes(1);
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "running" });
		expect(subject.view().exercises.web_sql_01?.pausedByCoordinator).toBeUndefined();

		await subject.controlExercise("web_sql_01", "pause");
		await subject.stop();
		await subject.start();
		expect(resumePlatform).toHaveBeenCalledTimes(1);
		expect(subject.view().exercises.web_sql_01).toMatchObject({ status: "paused" });
		await subject.stop();
	});

	it("closes only the container after pause and keeps the paused solver run", async () => {
		const client = fakeClient();
		const { coordinator: subject } = coordinator(client);

		await subject.sync();
		await expect(subject.controlEnvironment("web_sql_01", "close")).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("pause"),
		});
		await subject.controlExercise("web_sql_01", "pause");
		await expect(subject.controlEnvironment("web_sql_01", "close")).resolves.toEqual({ ok: true });

		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "paused",
			runID: "run-focused",
			containerStatus: "stopped",
		});
	});

	it("surfaces container close failures and leaves the real container status intact", async () => {
		const client = fakeClient();
		vi.mocked(client.closeExercise).mockRejectedValue(new Error("platform close unavailable"));
		const { coordinator: subject } = coordinator(client);

		await subject.sync();
		await subject.controlExercise("web_sql_01", "pause");
		await expect(subject.controlEnvironment("web_sql_01", "close")).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("platform close unavailable"),
		});
		expect(subject.view().exercises.web_sql_01).toMatchObject({
			status: "paused",
			containerStatus: "available",
			lastError: expect.stringContaining("platform close unavailable"),
		});
		expect(subject.view().events.some((event) => event.type === "error")).toBe(true);
	});

	it("records operator directives and forwards challenge-specific messages to the active solver", async () => {
		const steerPlatform = vi.fn<RunManager["steerPlatform"]>(async () => ({ ok: true }));
		const { coordinator: subject } = coordinator(fakeClient(), { manager: { steerPlatform } });

		await subject.sync();
		await expect(subject.steer("web_sql_01 先检查登录绕过")).resolves.toEqual({
			ok: true,
			appliedTo: ["web_sql_01"],
		});
		expect(steerPlatform).toHaveBeenCalledWith("run-focused", expect.stringContaining("先检查登录绕过"));
		expect(subject.view().exercises.web_sql_01?.directive).toContain("登录绕过");
		expect(
			subject
				.view()
				.events.slice(-2)
				.map((event) => event.type),
		).toEqual(["operator", "coordinator"]);
	});
});

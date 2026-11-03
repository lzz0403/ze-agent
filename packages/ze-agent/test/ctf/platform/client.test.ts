import { describe, expect, it, vi } from "vitest";
import { mapPlatformCategory } from "../../../src/ctf/platform/category.ts";
import { candidateHash, normalizeFlagCandidate, PlatformApiHttpClient } from "../../../src/ctf/platform/client.ts";

const config = {
	baseUrl: "https://benchmark.example",
	benchmarkToken: "benchmark-secret",
};
const response = (data: unknown, status = 200): Response =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const challenge = (overrides: Record<string, unknown> = {}) => ({
	unique_code: "web_sql_injection_01",
	description: "SQL injection",
	difficulty: "easy",
	level: 1,
	total_score: 100,
	flag_count: 2,
	correct_flag_count: 1,
	is_completed: false,
	container_status: "available",
	container_addr: ["10.0.1.5:8080"],
	...overrides,
});

describe("TSec Benchmark platform client", () => {
	it("preserves the complete flag value for the benchmark submit API", () => {
		expect(normalizeFlagCandidate("  flag{answer}  ")).toBe("flag{answer}");
		expect(candidateHash("flag{answer}")).not.toBe(candidateHash("answer"));
	});

	it("maps challenge progress and sends BENCHMARK_TOKEN", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
			response([challenge()]),
		);
		const client = new PlatformApiHttpClient(config, fetch);

		await expect(client.listExercises()).resolves.toEqual([
			{
				id: "web_sql_injection_01",
				name: "web_sql_injection_01",
				categoryName: "PENTEST",
				category: "pentest",
				description: "SQL injection",
				difficulty: "easy",
				level: 1,
				totalScore: 100,
				flagCount: 2,
				correctFlagCount: 1,
				isOpen: true,
				hasSolved: false,
				containerStatus: "available",
				containerAddresses: ["10.0.1.5:8080"],
			},
		]);
		expect(String(fetch.mock.calls[0]?.[0])).toBe("https://benchmark.example/openapi/v1/challenges");
		expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ BENCHMARK_TOKEN: "benchmark-secret" });
	});

	it("classifies every multi-flag challenge as pentest by default", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
			response([
				challenge({
					unique_code: "web_multi_stage_01",
					description: "从 Web 入口取得立足点后横向进入内网并收集多个 flag",
					flag_count: 4,
				}),
			]),
		);
		const client = new PlatformApiHttpClient(config, fetch);

		await expect(client.listExercises()).resolves.toEqual([
			expect.objectContaining({
				id: "web_multi_stage_01",
				category: "pentest",
				categoryName: "PENTEST",
				flagCount: 4,
			}),
		]);
		expect(mapPlatformCategory("web login then privilege escalation", { flagCount: 2 })).toBe("pentest");
		expect(mapPlatformCategory("web sql injection", { flagCount: 2 })).toBe("pentest");
		expect(mapPlatformCategory("web sql injection", { flagCount: 1 })).toBe("web");
	});

	it("starts, requests a hint, submits, and closes by unique_code", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.includes("/start?")) return response({ unique_code: "web/a", container_addr: ["10.0.1.5:8080"] });
			if (url.includes("/hint?")) return response({ unique_code: "web/a", hint: "try quotes" });
			if (url.endsWith("/submit"))
				return response({
					correct: true,
					awarded: 50,
					cumulative_score: 50,
					correct_flag_count: 1,
					total_flag_count: 2,
					matched_flag_index: 0,
				});
			if (url.includes("/close?")) return response({ unique_code: "web/a", closed: true });
			throw new Error(`unexpected request ${url}`);
		});
		const client = new PlatformApiHttpClient(config, fetch);

		await expect(client.startExercise("web/a")).resolves.toEqual({
			exerciseId: "web/a",
			containerAddresses: ["10.0.1.5:8080"],
		});
		await expect(client.requestHint("web/a")).resolves.toBe("try quotes");
		await expect(client.submitFlag("web/a", " flag{answer} ")).resolves.toMatchObject({
			accepted: true,
			correctFlagCount: 1,
			totalFlagCount: 2,
			matchedFlagIndex: 0,
		});
		await expect(client.closeExercise("web/a")).resolves.toEqual({ exerciseId: "web/a", closed: true });
		expect(String(fetch.mock.calls[0]?.[0])).toContain("unique_code=web%2Fa");
		expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({
			unique_code: "web/a",
			flag: "flag{answer}",
		});
	});

	it("retries HTTP 429 without converting it into a flag rejection", async () => {
		const fetch = vi
			.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
			.mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "0.001" } }))
			.mockResolvedValueOnce(
				response({
					correct: false,
					awarded: 0,
					cumulative_score: 0,
					correct_flag_count: 0,
					total_flag_count: 1,
					matched_flag_index: null,
				}),
			);
		const client = new PlatformApiHttpClient(config, fetch);
		await expect(client.submitFlag("misc_01", "flag{x}")).resolves.toMatchObject({ accepted: false });
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("surfaces documented business errors and resolves duplicate submissions from fresh progress", async () => {
		const invalid = new PlatformApiHttpClient(
			config,
			vi.fn(async () => response({ code: "task_not_found", message: "task missing", detail: {} }, 404)),
		);
		await expect(invalid.listExercises()).rejects.toMatchObject({
			status: 404,
			code: "task_not_found",
		});

		const fetch = vi
			.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
			.mockResolvedValueOnce(response({ code: "duplicate", message: "already accepted", detail: {} }, 409))
			.mockResolvedValueOnce(response([challenge({ correct_flag_count: 2, is_completed: true })]));
		const client = new PlatformApiHttpClient(config, fetch);
		await expect(client.submitFlag("web_sql_injection_01", "flag{x}")).resolves.toMatchObject({
			accepted: true,
			duplicate: true,
			correctFlagCount: 2,
			totalFlagCount: 2,
		});
	});
});

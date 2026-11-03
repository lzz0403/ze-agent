import { describe, expect, it, vi } from "vitest";
import { SlabMatchApiClient } from "../../../src/ctf/platform/slab-match.ts";

const response = (data: unknown, code = "00000", status = 200): Response =>
	new Response(JSON.stringify({ code, message: code === "00000" ? "success" : "incorrect flag", data }), {
		status,
		headers: { "content-type": "application/json" },
	});

describe("Slab Match platform client", () => {
	it("serializes platform requests and reuses stable detail and notice responses", async () => {
		let inFlight = 0;
		let peakInFlight = 0;
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			inFlight++;
			peakInFlight = Math.max(peakInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 1));
			inFlight--;
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list"))
				return response([
					{
						name: "Misc",
						corpus: [
							{ id: 1, isOpen: true },
							{ id: 2, isOpen: true },
						],
					},
				]);
			if (url.endsWith("/match/notice/match-info")) return response({});
			if (url.endsWith("/match/notice/now-list")) return response([]);
			if (url.includes("/ctf/exercise?"))
				return response({ description: "Static challenge", endpoints: [], isNeedInit: false, isNeedCheck: false });
			throw new Error(`unexpected ${url}`);
		});
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "key" }, fetch, {
			minRequestIntervalMs: 0,
		});
		await client.listExercises();
		await client.listExercises();
		expect(peakInFlight).toBe(1);
		expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/ctf/exercise-list"))).toHaveLength(2);
		expect(fetch.mock.calls.filter(([url]) => String(url).includes("/ctf/exercise?"))).toHaveLength(2);
		expect(fetch.mock.calls.filter(([url]) => String(url).includes("/match/notice/"))).toHaveLength(2);
	});

	it("retries a throttled GET once, including a platform error inside HTTP 200", async () => {
		let lists = 0;
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list")) {
				lists++;
				return lists === 1
					? new Response(JSON.stringify({ code: "40001", message: "请求过于频繁，请稍后重试", data: null }))
					: response([]);
			}
			if (url.endsWith("/match/notice/match-info")) return response({});
			if (url.endsWith("/match/notice/now-list")) return response([]);
			throw new Error(`unexpected ${url}`);
		});
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "key" }, fetch, {
			minRequestIntervalMs: 0,
			rateLimitRetryMs: 0,
		});
		await expect(client.listExercises()).resolves.toEqual([]);
		expect(lists).toBe(2);
	});

	it("loads grouped exercises, attachments, targets, and notices with the agent key", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list"))
				return response([
					{
						id: 10,
						name: "Web",
						corpus: [{ id: 1001, name: "easy-web", order: 1, isOpen: true, hasSolved: false }],
					},
				]);
			if (url.endsWith("/match/notice/match-info")) return response({ note: "VPN required", rule: "one flag" });
			if (url.endsWith("/match/notice/now-list")) return response([{ title: "Notice", content: "new target" }]);
			if (url.endsWith("/ctf/exercise?exerciseId=1001"))
				return response({
					id: 1001,
					name: "easy-web",
					description: "Find the flag",
					score: "100",
					difficulty: "EASY",
					attachment: { files: [{ name: "source.zip", url: "https://files.example/source.zip" }] },
					endpoints: [
						{
							exposeIps: ["10.0.0.10"],
							ports: ["80"],
							isProxy: true,
							proxyIps: ["1.2.3.4"],
							portMappings: [{ port: "80", proxy: "30080" }],
						},
					],
					isNeedInit: false,
					isNeedCheck: false,
				});
			throw new Error(`unexpected ${url}`);
		});
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "agent-secret" }, fetch, {
			minRequestIntervalMs: 0,
		});
		await expect(client.listExercises()).resolves.toEqual([
			expect.objectContaining({
				id: "1001",
				category: "web",
				totalScore: 100,
				containerStatus: "available",
				containerAddresses: ["1.2.3.4:30080"],
				attachmentUrls: ["https://files.example/source.zip"],
				description: expect.stringContaining("VPN required"),
			}),
		]);
		expect(
			fetch.mock.calls.every(
				([, init]) =>
					(init?.headers as Record<string, string>)["X-Agent-AccessKey"] === "agent-secret" &&
					!Object.hasOwn(init?.headers ?? {}, "Authorization"),
			),
		).toBe(true);
		expect(String(fetch.mock.calls[0]?.[0])).toBe("https://match.example/slab-match/api/v1/agent/ctf/exercise-list");
	});

	it("waits for asynchronous environment readiness before returning an entry point", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/build-exercise-env")) return response(null);
			if (url.endsWith("/ctf/exercise?exerciseId=1001"))
				return response({ isNeedCheck: true, endpoints: [{ exposeIps: ["10.0.0.10"], ports: ["80"] }] });
			throw new Error(`unexpected ${url}`);
		});
		const client = new SlabMatchApiClient(
			{ baseUrl: "https://match.example/slab-match/api/v1/agent", accessKey: "key" },
			fetch,
			{ minRequestIntervalMs: 0 },
		);
		await expect(client.startExercise("1001")).resolves.toEqual({ exerciseId: "1001", containerAddresses: [] });
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ exerciseId: 1001 });
		expect(String(fetch.mock.calls[0]?.[0])).toBe(
			"https://match.example/slab-match/api/v1/agent/ctf/build-exercise-env",
		);
	});

	it("does not treat a temporarily empty target as an attachment-only task", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
			const url = String(input);
			if (url.endsWith("/ctf/exercise-list"))
				return response([{ name: "Web", corpus: [{ id: 1001, isOpen: true }] }]);
			if (url.endsWith("/match/notice/match-info")) return response({});
			if (url.endsWith("/match/notice/now-list")) return response([]);
			if (url.endsWith("/ctf/exercise?exerciseId=1001"))
				return response({
					endpointType: "monopoly",
					attachment: [{ url: "https://files.example/array.zip" }],
					endpoints: [],
					isNeedInit: false,
					isNeedCheck: false,
				});
			throw new Error(`unexpected ${url}`);
		});
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "key" }, fetch, {
			minRequestIntervalMs: 0,
		});
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		try {
			const exercises = await client.listExercises();
			expect(exercises[0]?.containerStatus).toBe("pending");
			expect(exercises[0]?.runnableWithoutContainer).toBeUndefined();
			expect(exercises[0]?.attachmentUrls).toEqual(["https://files.example/array.zip"]);
			now.mockReturnValue(17_000);
			await client.listExercises();
			expect(fetch.mock.calls.filter(([url]) => String(url).includes("/ctf/exercise?"))).toHaveLength(2);
		} finally {
			now.mockRestore();
		}
	});

	it("handles attachment-only tasks, flag verdicts, and environment recovery", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(
			async (input, init) => {
				const url = String(input);
				if (url.endsWith("/ctf/exercise-list"))
					return response([{ name: "Misc", corpus: [{ id: 7, name: "archive", isOpen: true }] }]);
				if (url.endsWith("/match/notice/match-info")) return response({});
				if (url.endsWith("/match/notice/now-list")) return response([]);
				if (url.endsWith("/ctf/exercise?exerciseId=7"))
					return response({
						name: "archive",
						score: "50",
						attachment: { url: "https://files.example/archive.zip", name: "archive.zip" },
						endpoints: [],
						isNeedInit: false,
						isNeedCheck: false,
					});
				if (url.endsWith("/answer-panel/answer"))
					return response({ isCorrect: JSON.parse(String(init?.body)).flag === "flag{right}" });
				if (url.endsWith("/ctf/recover-exercise-env")) return response(null);
				throw new Error(`unexpected ${url}`);
			},
		);
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "key" }, fetch, {
			minRequestIntervalMs: 0,
		});
		await expect(client.listExercises()).resolves.toEqual([
			expect.objectContaining({
				runnableWithoutContainer: true,
				containerAddresses: [],
				attachmentUrls: ["https://files.example/archive.zip"],
			}),
		]);
		await expect(client.submitFlag("7", " flag{wrong} ")).resolves.toMatchObject({ accepted: false });
		await expect(client.submitFlag("7", " flag{right} ")).resolves.toMatchObject({ accepted: true, awarded: 50 });
		await expect(client.closeExercise("7")).resolves.toEqual({ exerciseId: "7", closed: true });
		expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toEqual({ exerciseId: 7 });
	});

	it("does not count platform API errors as rejected flags", async () => {
		const fetch = vi.fn(async () => response(null, "42901", 429));
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "key" }, fetch, {
			minRequestIntervalMs: 0,
		});
		await expect(client.submitFlag("7", "flag{candidate}")).rejects.toMatchObject({ status: 429 });
	});

	it("records the platform's incorrect-flag verdict instead of treating it as a transport error", async () => {
		const fetch = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						code: "40001",
						message: "提交flag错误，请重新提交（当前还有49次提交机会）",
						data: null,
					}),
				),
		);
		const client = new SlabMatchApiClient({ baseUrl: "https://match.example", accessKey: "key" }, fetch, {
			minRequestIntervalMs: 0,
		});

		await expect(client.submitFlag("7", "flag{candidate}")).resolves.toMatchObject({
			accepted: false,
			message: expect.stringContaining("提交flag错误"),
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

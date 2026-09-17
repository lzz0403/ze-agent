import { describe, expect, it, vi } from "vitest";
import {
	candidateHash,
	normalizeFlagCandidate,
	PlatformApiHttpClient,
	parseAttachments,
	remainingAttemptsFromMessage,
} from "../../../src/ctf/platform/client.ts";

const config = {
	serverHost: "https://ctf.example",
	accessKey: "secret",
};
const response = (data: unknown): Response =>
	new Response(JSON.stringify({ code: "00000", message: "", data }), { status: 200 });

describe("platform client", () => {
	it("supports documented and real attachment shapes", () => {
		expect(parseAttachments({ files: [{ name: "a.zip", url: "https://files/a", ext: "zip" }] })).toEqual([
			{ name: "a.zip", url: "https://files/a", extension: "zip" },
		]);
		expect(parseAttachments({ name: "b.zip", url: "https://files/b", extension: "zip" })).toEqual([
			{ name: "b.zip", url: "https://files/b", extension: "zip" },
		]);
	});

	it("normalizes exactly one supported flag wrapper", () => {
		expect(normalizeFlagCandidate("flag{answer}")).toBe("answer");
		expect(normalizeFlagCandidate("prefix flag{answer}")).toBe("prefix flag{answer}");
		expect(candidateHash("flag{answer}")).toBe(candidateHash("answer"));
	});

	it("extracts the remaining submission count from rejection messages", () => {
		expect(remainingAttemptsFromMessage("提交flag错误，请重新提交（当前还有43次提交机会）")).toBe(43);
		expect(remainingAttemptsFromMessage("剩余 5 次机会")).toBe(5);
		expect(remainingAttemptsFromMessage("wrong flag")).toBeUndefined();
	});

	it("maps categories and sends the access key only from the coordinator", async () => {
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
			response([{ name: "Web", corpus: [{ id: 7, name: "demo", isOpen: true, hasSolved: false }] }]),
		);
		const client = new PlatformApiHttpClient(config, fetch);
		await expect(client.listExercises()).resolves.toEqual([
			{ id: 7, name: "demo", categoryName: "Web", category: "web", isOpen: true, hasSolved: false },
		]);
		expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ "X-Agent-AccessKey": "secret" });
	});

	it("retries HTTP 429 without converting it into a flag rejection", async () => {
		const fetch = vi
			.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
			.mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "0.001" } }))
			.mockResolvedValueOnce(response({ isCorrect: true }));
		const client = new PlatformApiHttpClient(config, fetch);
		await expect(client.submitFlag(7, "flag{answer}")).resolves.toEqual({ accepted: true });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ exerciseId: 7, flag: "answer" });
	});

	it("covers the console extras: match-info, overview, notice detail, recover env", async () => {
		const calls: { url: string; method?: string }[] = [];
		const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(
			async (input, init) => {
				const url = String(input);
				calls.push({ url, ...(init?.method !== undefined ? { method: init.method } : {}) });
				if (url.endsWith("/match/notice/match-info")) return response({ note: "注意", rule: "规则" });
				if (url.endsWith("/answer-panel/overview")) return response({ stagePoint: 88.5, stageRank: 7 });
				if (url.includes("/match/notice/detail?id=501"))
					return response({
						id: 501,
						title: "公告标题",
						content: "公告内容",
						isFile: true,
						file: { files: [{ name: "notice.pdf", url: "https://ctf.example/notice.pdf", ext: "pdf" }] },
						createdTime: 1780000000000,
						url: "https://ctf.example/notice.pdf",
					});
				if (url.endsWith("/ctf/recover-exercise-env")) return response({});
				if (url.includes("/ctf/exercise?"))
					return response({
						id: 7,
						name: "demo",
						description: "d",
						hasSolved: false,
						attachment: null,
						endpoints: [],
						isNeedInit: false,
						isNeedCheck: false,
						score: "100",
						difficulty: "EASY",
					});
				throw new Error(`unexpected request ${url}`);
			},
		);
		const client = new PlatformApiHttpClient(config, fetch);
		await expect(client.matchInfo()).resolves.toEqual({ note: "注意", rule: "规则" });
		await expect(client.overview()).resolves.toEqual({ stagePoint: 88.5, stageRank: 7 });
		await expect(client.noticeDetail(501)).resolves.toEqual({
			id: 501,
			title: "公告标题",
			content: "公告内容",
			files: [{ name: "notice.pdf", url: "https://ctf.example/notice.pdf", extension: "pdf" }],
			createdTime: 1780000000000,
			url: "https://ctf.example/notice.pdf",
		});
		await expect(client.recoverEnvironment(7)).resolves.toBeUndefined();
		await expect(client.exercise(7)).resolves.toMatchObject({ id: 7, score: "100", difficulty: "EASY" });
		expect(calls.find((call) => call.url.endsWith("/ctf/recover-exercise-env"))?.method).toBe("POST");
	}, 10_000);
});

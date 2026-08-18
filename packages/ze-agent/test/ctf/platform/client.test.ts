import { describe, expect, it, vi } from "vitest";
import {
	candidateHash,
	normalizeFlagCandidate,
	PlatformClient,
	parseAttachments,
	remainingAttemptsFromMessage,
} from "../../../src/ctf/platform/client.ts";

const config = {
	serverHost: "https://ctf.example",
	accessKey: "secret",
	pollIntervalSec: 30,
	autoStartEnvironments: true,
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
		expect(normalizeFlagCandidate("DASCTF{answer}")).toBe("answer");
		expect(normalizeFlagCandidate("flag{answer}")).toBe("answer");
		expect(normalizeFlagCandidate("prefix DASCTF{answer}")).toBe("prefix DASCTF{answer}");
		expect(candidateHash("DASCTF{answer}")).toBe(candidateHash("answer"));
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
		const client = new PlatformClient(config, fetch);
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
		const client = new PlatformClient(config, fetch);
		await expect(client.submitFlag(7, "flag{answer}")).resolves.toEqual({ accepted: true });
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

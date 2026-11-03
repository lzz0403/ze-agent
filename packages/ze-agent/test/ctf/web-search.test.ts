import { describe, expect, it, vi } from "vitest";
import { createWebSearchTools } from "../../src/ctf/web-search.ts";

const settings = { enabled: true, token: "search-key", baseUrl: "https://api.deepseek.com" };

describe("DeepSeek web tools", () => {
	it("does not expose the tools when search is disabled", () => {
		expect(createWebSearchTools({ enabled: false })).toEqual([]);
	});

	it("uses the separate Search endpoint and returns bounded results", async () => {
		const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(JSON.stringify({ results: [{ title: "A", url: "https://example.com/a", summary: "answer" }] }), {
				status: 200,
			}),
		);
		const tool = createWebSearchTools(settings, fetchFn)[0]!;
		const result = await tool.execute("call", { query: " CTF writeup ", count: 1 }, undefined, undefined, undefined);
		expect(fetchFn).toHaveBeenCalledWith(
			"https://api.deepseek.com/v1/tools/search",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ authorization: "Bearer search-key" }),
				body: JSON.stringify({ query: "CTF writeup", count: 1, need_content: false }),
			}),
		);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("https://example.com/a") });
	});

	it("fetches a page and retries a transient server error", async () => {
		const fetchFn = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response("busy", { status: 503 }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ title: "Guide", content: "procedure" }), { status: 200 }),
			);
		const tool = createWebSearchTools(settings, fetchFn)[1]!;
		const result = await tool.execute("call", { url: "https://example.com/guide" }, undefined, undefined, undefined);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("procedure") });
		await expect(tool.execute("call", { url: "file:///secret" }, undefined, undefined, undefined)).rejects.toThrow(
			"HTTP/HTTPS",
		);
	});
});

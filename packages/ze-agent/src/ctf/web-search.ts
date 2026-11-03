/** Optional DeepSeek Search/Fetch tools, separate from the model provider. */
import type { WebSearchSettings } from "./config.ts";
import { type AgentHarnessTool, Type } from "./pi.ts";

const SearchSchema = Type.Object({
	query: Type.String({ description: "Search query (1-128 Unicode characters)." }),
	count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Number of results, 1-10; default 5." })),
});
const FetchSchema = Type.Object({
	url: Type.String({ description: "HTTP or HTTPS page URL from a search result." }),
});

function endpoint(settings: WebSearchSettings, path: "search" | "fetch"): string {
	return `${(settings.baseUrl ?? "https://api.deepseek.com").replace(/\/+$/, "")}/v1/tools/${path}`;
}

async function callSearchApi(
	settings: WebSearchSettings,
	path: "search" | "fetch",
	body: Record<string, unknown>,
	signal: AbortSignal | undefined,
	fetchFn: typeof fetch,
): Promise<Record<string, unknown>> {
	if (!settings.token) throw new Error("Web search is enabled without a DeepSeek Search API key.");
	for (let attempt = 0; attempt < 3; attempt++) {
		const timeout = AbortSignal.timeout(20_000);
		const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
		let response: Response;
		try {
			response = await fetchFn(endpoint(settings, path), {
				method: "POST",
				headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: requestSignal,
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			if (attempt < 2) {
				await new Promise((resolvePromise) => setTimeout(resolvePromise, 500 * (attempt + 1)));
				continue;
			}
			throw error;
		}
		if (response.ok) {
			const payload: unknown = await response.json();
			if (typeof payload !== "object" || payload === null || Array.isArray(payload))
				throw new Error("DeepSeek Search returned an invalid response.");
			return payload as Record<string, unknown>;
		}
		if ((response.status === 408 || response.status === 429 || response.status >= 500) && attempt < 2) {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 500 * (attempt + 1)));
			if (signal?.aborted) throw new Error("Web search cancelled.");
			continue;
		}
		const payload: unknown = await response.json().catch(() => undefined);
		const detail =
			typeof payload === "object" && payload !== null && "error" in payload
				? (payload.error as { message?: unknown })?.message
				: undefined;
		throw new Error(`DeepSeek ${path} HTTP ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}`);
	}
	throw new Error("DeepSeek Search retry limit reached.");
}

export function createWebSearchTools<TContext extends object | undefined>(
	settings: WebSearchSettings | undefined,
	fetchFn: typeof fetch = fetch,
): [] | [AgentHarnessTool<TContext, typeof SearchSchema>, AgentHarnessTool<TContext, typeof FetchSchema>] {
	if (settings?.enabled !== true) return [];
	const searchTool: AgentHarnessTool<TContext, typeof SearchSchema> = {
		name: "web_search",
		label: "Web search",
		description:
			"Search public web pages for documentation, CTF writeups, vulnerability details, and solving ideas. Returns titles, URLs, and summaries; use web_fetch for full page text.",
		parameters: SearchSchema,
		execute: async (_toolCallId, params, signal) => {
			const query = params.query.trim();
			if (Array.from(query).length < 1 || Array.from(query).length > 128)
				throw new Error("Search query must contain 1-128 Unicode characters.");
			const payload = await callSearchApi(
				settings,
				"search",
				{ query, count: params.count ?? 5, need_content: false },
				signal,
				fetchFn,
			);
			if (!Array.isArray(payload.results)) throw new Error("DeepSeek Search response has no results array.");
			const results = payload.results.slice(0, params.count ?? 5).map((value) => {
				const item = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
				return {
					title: String(item.title ?? "").slice(0, 300),
					url: String(item.url ?? "").slice(0, 8192),
					summary: String(item.summary || item.snippet || "").slice(0, 3000),
				};
			});
			return { content: [{ type: "text" as const, text: JSON.stringify({ query, results }) }], details: undefined };
		},
	};
	const fetchTool: AgentHarnessTool<TContext, typeof FetchSchema> = {
		name: "web_fetch",
		label: "Fetch web page",
		description:
			"Fetch a public HTTP/HTTPS page through DeepSeek Fetch and return its Markdown content. Use a search result URL.",
		parameters: FetchSchema,
		execute: async (_toolCallId, params, signal) => {
			let url: URL;
			try {
				url = new URL(params.url);
			} catch {
				throw new Error("Fetch URL is invalid.");
			}
			if (
				!["http:", "https:"].includes(url.protocol) ||
				!url.hostname ||
				url.username ||
				url.password ||
				params.url.length > 8192
			)
				throw new Error("Fetch URL must be HTTP/HTTPS with a host and no credentials.");
			const payload = await callSearchApi(settings, "fetch", { url: url.toString() }, signal, fetchFn);
			if (typeof payload.content !== "string") throw new Error("DeepSeek Fetch response has no page content.");
			return {
				content: [
					{
						type: "text" as const,
						text: `${String(payload.title ?? "")}\n${url}\n\n${payload.content.slice(0, 30_000)}`,
					},
				],
				details: undefined,
			};
		},
	};
	return [searchTool, fetchTool];
}

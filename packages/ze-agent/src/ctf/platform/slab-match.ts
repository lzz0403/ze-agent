import { mapPlatformCategory } from "./category.ts";
import { normalizeFlagCandidate, PlatformApiError } from "./client.ts";
import type {
	PlatformApiClient,
	PlatformCloseResult,
	PlatformExerciseSummary,
	PlatformStartResult,
	PlatformSubmitResult,
} from "./types.ts";

type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function entries(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.map((item) => object(item, "platform list item")) : [];
}

function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
		: [];
}

function attachmentUrls(value: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (Array.isArray(value))
		return entries(value)
			.map((file) => text(file.url))
			.filter(Boolean);
	if (typeof value !== "object") return [];
	const attachment = value as Record<string, unknown>;
	return [text(attachment.url), ...entries(attachment.files).map((file) => text(file.url))].filter(Boolean);
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function exerciseId(value: unknown): string {
	if ((typeof value === "number" && Number.isInteger(value)) || (typeof value === "string" && /^\d+$/.test(value)))
		return String(value);
	throw new Error(`invalid Slab Match exercise ID: ${String(value)}`);
}

function addresses(detail: Record<string, unknown>): string[] {
	const found: string[] = [];
	for (const endpoint of entries(detail.endpoints)) {
		const mappings = entries(endpoint.portMappings);
		const proxyIps = strings(endpoint.proxyIps);
		if (endpoint.isProxy === true && proxyIps.length > 0 && mappings.length > 0) {
			for (const ip of proxyIps)
				for (const mapping of mappings) {
					const port = text(mapping.proxy) || String(mapping.proxy ?? "");
					if (port) found.push(`${ip}:${port}`);
				}
			continue;
		}
		for (const ip of strings(endpoint.exposeIps)) {
			const ports = strings(endpoint.ports);
			if (ports.length === 0) found.push(ip);
			else for (const port of ports) found.push(`${ip}:${port}`);
		}
	}
	return [...new Set(found)];
}

export class SlabMatchApiClient implements PlatformApiClient {
	private readonly baseUrl: string;
	private readonly accessKey: string;
	private readonly fetch: FetchFunction;
	private readonly minRequestIntervalMs: number;
	private readonly rateLimitRetryMs: number;
	private readonly scores = new Map<string, number>();
	private readonly detailCache = new Map<string, { value: Record<string, unknown>; expiresAt: number }>();
	private contextCache?: { value: string; expiresAt: number };
	private requestChain: Promise<unknown> = Promise.resolve();
	private nextRequestAt = 0;

	constructor(
		config: { baseUrl: string; accessKey: string },
		fetchFunction: FetchFunction = globalThis.fetch,
		options: { minRequestIntervalMs?: number; rateLimitRetryMs?: number } = {},
	) {
		this.baseUrl = `${config.baseUrl.replace(/\/+$/, "")}${config.baseUrl.replace(/\/+$/, "").endsWith("/slab-match/api/v1/agent") ? "" : "/slab-match/api/v1/agent"}`;
		this.accessKey = config.accessKey;
		this.fetch = fetchFunction;
		this.minRequestIntervalMs = Math.max(0, options.minRequestIntervalMs ?? 2_000);
		this.rateLimitRetryMs = Math.max(0, options.rateLimitRetryMs ?? 5_000);
	}

	private request(path: string, init?: RequestInit): Promise<unknown> {
		const pending = this.requestChain.then(() => this.send(path, init));
		this.requestChain = pending.then(
			() => undefined,
			() => undefined,
		);
		return pending;
	}

	private async send(path: string, init?: RequestInit): Promise<unknown> {
		for (let attempt = 0; ; attempt++) {
			const wait = this.nextRequestAt - Date.now();
			if (wait > 0) await delay(wait);
			this.nextRequestAt = Date.now() + this.minRequestIntervalMs;
			const response = await this.fetch(`${this.baseUrl}${path}`, {
				...init,
				headers: {
					"X-Agent-AccessKey": this.accessKey,
					...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
					...init?.headers,
				},
			});
			const body = object(await response.json(), "Slab Match response");
			const code = text(body.code);
			const message = text(body.message) || "Slab Match request failed";
			const rateLimited = response.status === 429 || /请求过于频繁|too many requests|rate limit/i.test(message);
			if (!response.ok || code !== "00000") {
				if (rateLimited && (init?.method ?? "GET") === "GET" && attempt === 0) {
					const retryAfter = Number(response.headers.get("retry-after"));
					this.nextRequestAt =
						Date.now() + Math.max(this.rateLimitRetryMs, Number.isFinite(retryAfter) ? retryAfter * 1_000 : 0);
					continue;
				}
				throw new PlatformApiError(rateLimited ? 429 : response.status, code || `http_${response.status}`, message);
			}
			return body.data;
		}
	}

	private async detail(id: string, force = false): Promise<Record<string, unknown>> {
		const cached = this.detailCache.get(id);
		if (!force && cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
		const value = object(
			await this.request(`/ctf/exercise?exerciseId=${encodeURIComponent(id)}`),
			"Slab Match exercise",
		);
		const endpointType = text(value.endpointType).toLowerCase();
		const preparing =
			value.isNeedInit === true ||
			value.isNeedCheck === true ||
			(endpointType !== "" && endpointType !== "none" && addresses(value).length === 0);
		this.detailCache.set(id, { value, expiresAt: Date.now() + (preparing ? 15_000 : 120_000) });
		return value;
	}

	private async sharedContext(): Promise<string> {
		if (this.contextCache !== undefined && this.contextCache.expiresAt > Date.now()) return this.contextCache.value;
		const context = await Promise.allSettled([
			this.request("/match/notice/match-info"),
			this.request("/match/notice/now-list"),
		]);
		const matchInfo =
			context[0]?.status === "fulfilled" && context[0].value !== null
				? object(context[0].value, "Slab Match rules")
				: undefined;
		const notices = context[1]?.status === "fulfilled" ? entries(context[1].value) : [];
		const value = [
			...(matchInfo ? [text(matchInfo.note), text(matchInfo.rule)] : []),
			...notices.slice(0, 5).map((notice) => `${text(notice.title)}: ${text(notice.content)}`),
		]
			.filter(Boolean)
			.join("\n");
		this.contextCache = {
			value,
			expiresAt: Date.now() + (context.every((entry) => entry.status === "fulfilled") ? 300_000 : 30_000),
		};
		return value;
	}

	async listExercises(): Promise<PlatformExerciseSummary[]> {
		const groups = await this.request("/ctf/exercise-list");
		if (!Array.isArray(groups)) throw new Error("Slab Match exercise list must be an array");
		const shared = await this.sharedContext();
		const listed = entries(groups).flatMap((group) =>
			entries(group.corpus).map((item) => ({ group, item, id: exerciseId(item.id) })),
		);
		const summaries: PlatformExerciseSummary[] = [];
		for (let index = 0; index < listed.length; index += 4) {
			const batch = listed.slice(index, index + 4);
			const details = await Promise.all(batch.map((entry) => this.detail(entry.id)));
			for (const [offset, entry] of batch.entries()) {
				const detail = details[offset]!;
				const categoryName = text(entry.group.name) || "MISC";
				const name = text(detail.name) || text(entry.item.name) || entry.id;
				const category = mapPlatformCategory(`${categoryName} ${name}`);
				const files = attachmentUrls(detail.attachment);
				const endpoints = entries(detail.endpoints);
				const targetAddresses = addresses(detail);
				const endpointType = text(detail.endpointType).toLowerCase();
				const expectsEndpoint = endpointType !== "" && endpointType !== "none";
				const runnableWithoutContainer =
					detail.isNeedInit !== true && detail.isNeedCheck !== true && !expectsEndpoint && endpoints.length === 0;
				const credentials = endpoints
					.flatMap((endpoint) => entries(endpoint.users))
					.map((user) => `${text(user.username)} / ${text(user.password)}`)
					.filter((value) => value !== " / ");
				const description = [
					text(detail.description) || "No description supplied.",
					...files.map((url) => `Attachment: ${url}`),
					...credentials.map((value) => `Provided target credential: ${value}`),
					...(shared ? [`Competition notice and rules:\n${shared}`] : []),
				].join("\n");
				const solved = detail.hasSolved === true || entry.item.hasSolved === true;
				const score = Number(detail.score);
				const totalScore = Number.isFinite(score) ? score : 0;
				this.scores.set(entry.id, totalScore);
				summaries.push({
					id: entry.id,
					name,
					categoryName,
					category,
					description,
					difficulty: text(detail.difficulty) || "unknown",
					level: typeof entry.item.order === "number" ? entry.item.order : 0,
					totalScore,
					flagCount: 1,
					correctFlagCount: solved ? 1 : 0,
					isOpen: entry.item.isOpen === true,
					hasSolved: solved,
					containerStatus:
						detail.isNeedCheck !== true && targetAddresses.length > 0
							? "available"
							: detail.isNeedInit === true
								? "stopped"
								: detail.isNeedCheck === true || (!runnableWithoutContainer && targetAddresses.length === 0)
									? "pending"
									: "available",
					containerAddresses: targetAddresses,
					attachmentUrls: files,
					...(runnableWithoutContainer ? { runnableWithoutContainer: true } : {}),
				});
			}
		}
		return summaries;
	}

	async startExercise(id: string): Promise<PlatformStartResult> {
		await this.request("/ctf/build-exercise-env", {
			method: "POST",
			body: JSON.stringify({ exerciseId: Number(exerciseId(id)) }),
		});
		const detail = await this.detail(id, true);
		return {
			exerciseId: id,
			containerAddresses: detail.isNeedCheck === true ? [] : addresses(detail),
		};
	}

	async requestHint(): Promise<string | undefined> {
		return undefined;
	}

	async submitFlag(id: string, candidate: string): Promise<PlatformSubmitResult> {
		const flag = normalizeFlagCandidate(candidate);
		if (flag.length > 256) throw new Error("Slab Match flag exceeds 256 characters");
		let answer: unknown;
		try {
			answer = await this.request("/answer-panel/answer", {
				method: "POST",
				body: JSON.stringify({ exerciseId: Number(exerciseId(id)), flag }),
			});
		} catch (cause) {
			if (
				cause instanceof PlatformApiError &&
				cause.status < 400 &&
				/提交\s*flag\s*错误|incorrect flag|wrong flag/i.test(cause.message)
			)
				return {
					accepted: false,
					awarded: 0,
					cumulativeScore: 0,
					correctFlagCount: 0,
					totalFlagCount: 1,
					message: cause.message,
				};
			throw cause;
		}
		const result = object(answer, "Slab Match answer");
		const accepted = result.isCorrect === true;
		return {
			accepted,
			awarded: accepted ? (this.scores.get(id) ?? 0) : 0,
			cumulativeScore: 0,
			correctFlagCount: accepted ? 1 : 0,
			totalFlagCount: 1,
		};
	}

	async closeExercise(id: string): Promise<PlatformCloseResult> {
		await this.request("/ctf/recover-exercise-env", {
			method: "POST",
			body: JSON.stringify({ exerciseId: Number(exerciseId(id)) }),
		});
		this.detailCache.delete(id);
		return { exerciseId: id, closed: true };
	}
}

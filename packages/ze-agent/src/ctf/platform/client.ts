import { createHash } from "node:crypto";
import { mapPlatformCategory } from "./category.ts";
import type {
	PlatformApiConfig,
	PlatformAttachment,
	PlatformEndpoint,
	PlatformExerciseDetail,
	PlatformExerciseSummary,
	PlatformMatchInfo,
	PlatformNotice,
	PlatformNoticeDetail,
	PlatformOverview,
} from "./types.ts";

type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

class PlatformResponseError extends Error {}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string, fallback = ""): string {
	if (value === undefined && fallback !== "") return fallback;
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	return value;
}

function numberValue(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a number`);
	return value;
}

function booleanValue(value: unknown, fallback = false): boolean {
	return typeof value === "boolean" ? value : fallback;
}
function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function attachmentFrom(value: unknown): PlatformAttachment | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const doc = value as Record<string, unknown>;
	if (typeof doc.name !== "string" || typeof doc.url !== "string") return undefined;
	const extension =
		typeof doc.extension === "string" ? doc.extension : typeof doc.ext === "string" ? doc.ext : undefined;
	return { name: doc.name, url: doc.url, ...(extension !== undefined ? { extension } : {}) };
}

export function parseAttachments(value: unknown): PlatformAttachment[] {
	if (value === undefined || value === null) return [];
	const single = attachmentFrom(value);
	if (single !== undefined) return [single];
	if (typeof value !== "object" || Array.isArray(value)) return [];
	const files = (value as Record<string, unknown>).files;
	return Array.isArray(files)
		? files.map(attachmentFrom).filter((entry): entry is PlatformAttachment => entry !== undefined)
		: [];
}

function parseEndpoint(value: unknown): PlatformEndpoint {
	const doc = object(value, "endpoint");
	const users = Array.isArray(doc.users)
		? doc.users.flatMap((entry) => {
				if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
				const user = entry as Record<string, unknown>;
				return typeof user.username === "string" && typeof user.password === "string"
					? [{ username: user.username, password: user.password }]
					: [];
			})
		: [];
	const portMappings = Array.isArray(doc.portMappings)
		? doc.portMappings.flatMap((entry) => {
				if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
				const mapping = entry as Record<string, unknown>;
				if (typeof mapping.port !== "string" || typeof mapping.proxy !== "string") return [];
				return [
					{
						port: mapping.port,
						proxy: mapping.proxy,
						...(typeof mapping.type === "string" ? { type: mapping.type } : {}),
					},
				];
			})
		: [];
	return {
		exposeIps: stringArray(doc.exposeIps),
		ports: stringArray(doc.ports),
		users,
		portMappings,
		proxyIps: stringArray(doc.proxyIps),
		isProxy: booleanValue(doc.isProxy),
		...(typeof doc.expireTime === "number" ? { expireTime: doc.expireTime } : {}),
	};
}

export function normalizeFlagCandidate(candidate: string): string {
	const trimmed = candidate.trim();
	const match = /^flag\{([^{}]+)\}$/i.exec(trimmed);
	return (match?.[1] ?? trimmed).trim();
}

export function candidateHash(candidate: string): string {
	return createHash("sha256").update(normalizeFlagCandidate(candidate)).digest("hex");
}

export function remainingAttemptsFromMessage(message: string): number | undefined {
	const match = /(?:当前还有|剩余|还有)\s*(\d+)\s*次(?:提交)?机会/.exec(message);
	if (match?.[1] === undefined) return undefined;
	const remaining = Number(match[1]);
	return Number.isInteger(remaining) && remaining >= 0 ? remaining : undefined;
}

export class PlatformApiHttpClient {
	private readonly config: PlatformApiConfig;
	private readonly fetch: FetchFunction;
	private requestGate: Promise<void> = Promise.resolve();
	private nextRequestAt = 0;

	constructor(config: PlatformApiConfig, fetchFunction: FetchFunction = globalThis.fetch) {
		this.config = config;
		this.fetch = fetchFunction;
	}

	private async request(path: string, init?: RequestInit): Promise<unknown> {
		const previous = this.requestGate;
		let release = (): void => {};
		this.requestGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		await delay(Math.max(0, this.nextRequestAt - Date.now()));
		let response: Response | undefined;
		try {
			for (let attempt = 0; attempt < 5; attempt++) {
				response = await this.fetch(`${this.config.serverHost.replace(/\/$/, "")}/slab-match/api/v1/agent${path}`, {
					...init,
					headers: {
						"X-Agent-AccessKey": this.config.accessKey,
						...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
						...init?.headers,
					},
				});
				this.nextRequestAt = Date.now() + 1500;
				if (response.status !== 429) break;
				const retryAfter = Number(response.headers.get("retry-after"));
				await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * 2 ** attempt);
			}
		} finally {
			release();
		}
		if (response === undefined || !response.ok) throw new Error(`platform HTTP ${response?.status ?? "unavailable"}`);
		const envelope = object(await response.json(), "platform response");
		if (envelope.code !== "00000")
			throw new PlatformResponseError(
				typeof envelope.message === "string" && envelope.message !== ""
					? envelope.message
					: `platform code ${String(envelope.code)}`,
			);
		return envelope.data;
	}

	async listExercises(): Promise<PlatformExerciseSummary[]> {
		const data = await this.request("/ctf/exercise-list");
		if (!Array.isArray(data)) throw new Error("exercise list data must be an array");
		return data.flatMap((categoryValue) => {
			const category = object(categoryValue, "exercise category");
			const categoryName = stringValue(category.name, "category.name");
			if (!Array.isArray(category.corpus)) return [];
			return category.corpus.map((exerciseValue) => {
				const exercise = object(exerciseValue, "exercise summary");
				return {
					id: numberValue(exercise.id, "exercise.id"),
					name: stringValue(exercise.name, "exercise.name"),
					categoryName,
					category: mapPlatformCategory(categoryName),
					isOpen: booleanValue(exercise.isOpen),
					hasSolved: booleanValue(exercise.hasSolved),
				};
			});
		});
	}

	async exercise(exerciseId: number): Promise<PlatformExerciseDetail> {
		const doc = object(
			await this.request(`/ctf/exercise?exerciseId=${encodeURIComponent(exerciseId)}`),
			"exercise detail",
		);
		return {
			id: numberValue(doc.id, "exercise.id"),
			name: stringValue(doc.name, "exercise.name"),
			description: stringValue(doc.description, "exercise.description", "No description supplied."),
			hasSolved: booleanValue(doc.hasSolved),
			attachments: parseAttachments(doc.attachment),
			endpoints: Array.isArray(doc.endpoints) ? doc.endpoints.map(parseEndpoint) : [],
			isNeedInit: booleanValue(doc.isNeedInit),
			isNeedCheck: booleanValue(doc.isNeedCheck),
			...(typeof doc.score === "string" || typeof doc.score === "number" ? { score: String(doc.score) } : {}),
			...(typeof doc.difficulty === "string" ? { difficulty: doc.difficulty } : {}),
		};
	}

	async buildEnvironment(exerciseId: number): Promise<void> {
		await this.request("/ctf/build-exercise-env", { method: "POST", body: JSON.stringify({ exerciseId }) });
	}

	async recoverEnvironment(exerciseId: number): Promise<void> {
		await this.request("/ctf/recover-exercise-env", { method: "POST", body: JSON.stringify({ exerciseId }) });
	}

	async matchInfo(): Promise<PlatformMatchInfo> {
		const doc = object(await this.request("/match/notice/match-info"), "match info");
		return {
			note: typeof doc.note === "string" ? doc.note : "",
			rule: typeof doc.rule === "string" ? doc.rule : "",
		};
	}

	async overview(): Promise<PlatformOverview> {
		const doc = object(await this.request("/answer-panel/overview"), "answer panel overview");
		return {
			stagePoint: numberValue(doc.stagePoint, "overview.stagePoint"),
			stageRank: numberValue(doc.stageRank, "overview.stageRank"),
		};
	}

	async noticeDetail(id: number): Promise<PlatformNoticeDetail> {
		const doc = object(await this.request(`/match/notice/detail?id=${encodeURIComponent(id)}`), "notice detail");
		return {
			id: numberValue(doc.id, "notice.id"),
			title: stringValue(doc.title, "notice.title"),
			content: typeof doc.content === "string" ? doc.content : "",
			files: parseAttachments(doc.file),
			...(typeof doc.url === "string" ? { url: doc.url } : {}),
			...(typeof doc.createdTime === "number" ? { createdTime: doc.createdTime } : {}),
		};
	}

	async notices(): Promise<PlatformNotice[]> {
		const data = await this.request("/match/notice/now-list");
		if (!Array.isArray(data)) return [];
		return data.flatMap((value) => {
			if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
			const notice = value as Record<string, unknown>;
			if (typeof notice.id !== "number" || typeof notice.title !== "string") return [];
			return [
				{
					id: notice.id,
					title: notice.title,
					content: typeof notice.content === "string" ? notice.content : "",
					...(typeof notice.createdTime === "number" ? { createdTime: notice.createdTime } : {}),
				},
			];
		});
	}

	async submitFlag(
		exerciseId: number,
		candidate: string,
	): Promise<{ accepted: boolean; message?: string; remainingAttempts?: number }> {
		try {
			const data = object(
				await this.request("/answer-panel/answer", {
					method: "POST",
					body: JSON.stringify({ exerciseId, flag: normalizeFlagCandidate(candidate) }),
				}),
				"answer result",
			);
			return { accepted: data.isCorrect === true };
		} catch (error) {
			if (!(error instanceof PlatformResponseError)) throw error;
			const message = error.message;
			const remainingAttempts = remainingAttemptsFromMessage(message);
			return {
				accepted: false,
				message,
				...(remainingAttempts !== undefined ? { remainingAttempts } : {}),
			};
		}
	}
}

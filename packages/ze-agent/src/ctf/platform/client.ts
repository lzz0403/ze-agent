import { createHash } from "node:crypto";
import { mapPlatformCategory } from "./category.ts";
import type {
	PlatformApiClient,
	PlatformApiConfig,
	PlatformCloseResult,
	PlatformContainerStatus,
	PlatformExerciseSummary,
	PlatformStartResult,
	PlatformSubmitResult,
} from "./types.ts";

type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class PlatformApiError extends Error {
	readonly status: number;
	readonly code: string;
	readonly detail?: unknown;

	constructor(status: number, code: string, message: string, detail?: unknown) {
		super(message);
		this.name = "PlatformApiError";
		this.status = status;
		this.code = code;
		this.detail = detail;
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string, fallback?: string): string {
	if ((value === null || value === undefined) && fallback !== undefined) return fallback;
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	return value;
}

function integerValue(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${label} must be an integer`);
	return value;
}

function booleanValue(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
	return value;
}

function stringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
		throw new Error(`${label} must be a string array`);
	return value as string[];
}

function containerStatus(value: unknown): PlatformContainerStatus {
	if (value === "pending" || value === "available" || value === "stop_pending" || value === "stopped") return value;
	throw new Error(`challenge.container_status has unknown value ${JSON.stringify(value)}`);
}

export function normalizeFlagCandidate(candidate: string): string {
	return candidate.trim();
}

export function candidateHash(candidate: string): string {
	return createHash("sha256").update(normalizeFlagCandidate(candidate)).digest("hex");
}

export class PlatformApiHttpClient implements PlatformApiClient {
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
				response = await this.fetch(`${this.config.baseUrl.replace(/\/$/, "")}${path}`, {
					...init,
					headers: {
						BENCHMARK_TOKEN: this.config.benchmarkToken,
						...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
						...init?.headers,
					},
				});
				this.nextRequestAt = Date.now() + 250;
				if (response.status !== 429) break;
				const retryAfter = Number(response.headers.get("retry-after"));
				await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt);
			}
		} finally {
			release();
		}
		if (response === undefined) throw new Error("platform HTTP unavailable");
		if (!response.ok) {
			const body = (await response.json().catch(() => undefined)) as unknown;
			if (typeof body === "object" && body !== null && !Array.isArray(body)) {
				const error = body as Record<string, unknown>;
				throw new PlatformApiError(
					response.status,
					typeof error.code === "string" ? error.code : `http_${response.status}`,
					typeof error.message === "string" ? error.message : `platform HTTP ${response.status}`,
					error.detail,
				);
			}
			throw new PlatformApiError(
				response.status,
				`http_${response.status}`,
				`platform HTTP ${response.status}`,
				body,
			);
		}
		return response.status === 204 ? undefined : response.json();
	}

	async listExercises(): Promise<PlatformExerciseSummary[]> {
		const data = await this.request("/openapi/v1/challenges");
		if (!Array.isArray(data)) throw new Error("challenge list must be an array");
		return data.map((value) => {
			const challenge = object(value, "challenge");
			const id = stringValue(challenge.unique_code, "challenge.unique_code");
			const description = stringValue(challenge.description, "challenge.description", "No description supplied.");
			const flagCount = integerValue(challenge.flag_count, "challenge.flag_count");
			const category = mapPlatformCategory(`${id} ${description}`, { flagCount });
			const correctFlagCount = integerValue(challenge.correct_flag_count, "challenge.correct_flag_count");
			const hasSolved = booleanValue(challenge.is_completed, "challenge.is_completed");
			return {
				id,
				name: id,
				categoryName: category.toUpperCase(),
				category,
				description,
				difficulty: stringValue(challenge.difficulty, "challenge.difficulty"),
				level: integerValue(challenge.level, "challenge.level"),
				totalScore: integerValue(challenge.total_score, "challenge.total_score"),
				flagCount,
				correctFlagCount,
				isOpen: !hasSolved,
				hasSolved,
				containerStatus: containerStatus(challenge.container_status),
				containerAddresses: stringArray(challenge.container_addr, "challenge.container_addr"),
			};
		});
	}

	async startExercise(exerciseId: string): Promise<PlatformStartResult> {
		const query = `?unique_code=${encodeURIComponent(exerciseId)}`;
		const result = object(
			await this.request(`/openapi/v1/challenges/start${query}`, { method: "POST" }),
			"challenge start result",
		);
		return {
			exerciseId: stringValue(result.unique_code, "start.unique_code"),
			containerAddresses: stringArray(result.container_addr, "start.container_addr"),
		};
	}

	async requestHint(exerciseId: string): Promise<string | undefined> {
		const result = object(
			await this.request(`/openapi/v1/challenges/hint?unique_code=${encodeURIComponent(exerciseId)}`),
			"challenge hint result",
		);
		const hint = result.hint;
		if (hint === null || hint === undefined) return undefined;
		return stringValue(hint, "hint.hint");
	}

	async submitFlag(exerciseId: string, candidate: string): Promise<PlatformSubmitResult> {
		try {
			const result = object(
				await this.request("/openapi/v1/challenges/submit", {
					method: "POST",
					body: JSON.stringify({ unique_code: exerciseId, flag: normalizeFlagCandidate(candidate) }),
				}),
				"challenge submit result",
			);
			const matched = result.matched_flag_index;
			return {
				accepted: booleanValue(result.correct, "submit.correct"),
				awarded: integerValue(result.awarded, "submit.awarded"),
				cumulativeScore: integerValue(result.cumulative_score, "submit.cumulative_score"),
				correctFlagCount: integerValue(result.correct_flag_count, "submit.correct_flag_count"),
				totalFlagCount: integerValue(result.total_flag_count, "submit.total_flag_count"),
				...(typeof matched === "number" && Number.isInteger(matched) ? { matchedFlagIndex: matched } : {}),
			};
		} catch (error) {
			if (!(error instanceof PlatformApiError) || error.code !== "duplicate") throw error;
			const summary = (await this.listExercises()).find((entry) => entry.id === exerciseId);
			if (summary === undefined) throw error;
			return {
				accepted: true,
				awarded: 0,
				cumulativeScore: 0,
				correctFlagCount: summary.correctFlagCount,
				totalFlagCount: summary.flagCount,
				duplicate: true,
				message: error.message,
			};
		}
	}

	async closeExercise(exerciseId: string): Promise<PlatformCloseResult> {
		const result = object(
			await this.request(`/openapi/v1/challenges/close?unique_code=${encodeURIComponent(exerciseId)}`, {
				method: "POST",
			}),
			"challenge close result",
		);
		return {
			exerciseId: stringValue(result.unique_code, "close.unique_code"),
			closed: booleanValue(result.closed, "close.closed"),
		};
	}
}

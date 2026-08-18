import { mapPlatformCategory } from "./category.ts";
import { normalizeFlagCandidate, parseAttachments, remainingAttemptsFromMessage } from "./client.ts";
import type { PlatformSkillDefinition, PlatformSkillOperation } from "./skill.ts";
import type {
	PlatformApiClient,
	PlatformEndpoint,
	PlatformExerciseDetail,
	PlatformExerciseSummary,
	PlatformNotice,
} from "./types.ts";

type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
class GenericPlatformResponseError extends Error {}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function at(value: unknown, path: string | undefined): unknown {
	if (path === undefined || path === "$" || path === "") return value;
	let current = value;
	for (const part of path.split(".")) {
		if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

function substitute(value: string, variables: Readonly<Record<string, string>>): string {
	return value.replace(/\$\{(exerciseId|flag)\}/g, (_match, name: string) => variables[name] ?? "");
}

function materialize(
	values: Readonly<Record<string, string>> | undefined,
	variables: Readonly<Record<string, string>>,
) {
	return values === undefined
		? undefined
		: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, substitute(value, variables)]));
}

function endpoint(value: unknown): PlatformEndpoint {
	const doc = object(value, "endpoint");
	return {
		exposeIps: Array.isArray(doc.exposeIps) ? doc.exposeIps.filter((v): v is string => typeof v === "string") : [],
		ports: Array.isArray(doc.ports) ? doc.ports.filter((v): v is string => typeof v === "string") : [],
		users: Array.isArray(doc.users)
			? doc.users.flatMap((v) => {
					if (typeof v !== "object" || v === null || Array.isArray(v)) return [];
					const user = v as Record<string, unknown>;
					return typeof user.username === "string" && typeof user.password === "string"
						? [{ username: user.username, password: user.password }]
						: [];
				})
			: [],
		portMappings: Array.isArray(doc.portMappings)
			? doc.portMappings.flatMap((v) => {
					if (typeof v !== "object" || v === null || Array.isArray(v)) return [];
					const mapping = v as Record<string, unknown>;
					return typeof mapping.port === "string" && typeof mapping.proxy === "string"
						? [
								{
									port: mapping.port,
									proxy: mapping.proxy,
									...(typeof mapping.type === "string" ? { type: mapping.type } : {}),
								},
							]
						: [];
				})
			: [],
		proxyIps: Array.isArray(doc.proxyIps) ? doc.proxyIps.filter((v): v is string => typeof v === "string") : [],
		isProxy: doc.isProxy === true,
		...(typeof doc.expireTime === "number" ? { expireTime: doc.expireTime } : {}),
	};
}

export class GenericPlatformClient implements PlatformApiClient {
	private readonly definition: PlatformSkillDefinition;
	private readonly serverHost: string;
	private readonly accessKey: string;
	private readonly fetch: FetchFunction;
	private requestGate: Promise<void> = Promise.resolve();
	private nextRequestAt = 0;

	constructor(
		definition: PlatformSkillDefinition,
		serverHost: string,
		accessKey: string,
		fetch: FetchFunction = globalThis.fetch,
	) {
		this.definition = definition;
		this.serverHost = serverHost.replace(/\/$/, "");
		this.accessKey = accessKey;
		this.fetch = fetch;
	}

	private async request(
		operation: PlatformSkillOperation,
		variables: Readonly<Record<string, string>> = {},
	): Promise<unknown> {
		const query = materialize(operation.query, variables);
		const suffix = query === undefined ? "" : `?${new URLSearchParams(query)}`;
		const body = materialize(operation.body, variables);
		const manifest = this.definition.manifest;
		const previous = this.requestGate;
		let release = (): void => {};
		this.requestGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		await delay(Math.max(0, this.nextRequestAt - Date.now()));
		let response: Response | undefined;
		try {
			for (let attempt = 0; attempt < (manifest.transport.maxRetries ?? 5); attempt++) {
				response = await this.fetch(`${this.serverHost}${manifest.transport.apiPrefix}${operation.path}${suffix}`, {
					method: operation.method,
					headers: {
						[manifest.auth.name]: this.accessKey,
						...(body !== undefined ? { "content-type": "application/json" } : {}),
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				});
				this.nextRequestAt = Date.now() + (manifest.transport.minimumIntervalMs ?? 0);
				if (response.status !== 429) break;
				const retryAfter = Number(response.headers.get("retry-after"));
				await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
			}
		} finally {
			release();
		}
		if (response === undefined || !response.ok) throw new Error(`platform HTTP ${response?.status ?? "unavailable"}`);
		const envelope = object(await response.json(), "platform response");
		if (envelope.code !== undefined && envelope.code !== "00000")
			throw new GenericPlatformResponseError(
				typeof envelope.message === "string" ? envelope.message : `platform code ${String(envelope.code)}`,
			);
		return envelope.data ?? envelope;
	}

	async listExercises(): Promise<PlatformExerciseSummary[]> {
		const manifest = this.definition.manifest;
		const data = await this.request(manifest.operations.listExercises);
		const groups = at(data, manifest.mapping.exerciseList.groups);
		if (!Array.isArray(groups)) throw new Error("platform skill exercise groups must resolve to an array");
		const fields = manifest.mapping.fields;
		return groups.flatMap((groupValue) => {
			const group = object(groupValue, "exercise group");
			const categoryName = String(at(group, fields.groupName) ?? "misc");
			const items =
				manifest.mapping.exerciseList.mode === "grouped" ? at(group, manifest.mapping.exerciseList.items) : [group];
			if (!Array.isArray(items)) return [];
			return items.flatMap((itemValue) => {
				const item = object(itemValue, "exercise");
				const id = at(item, fields.exerciseId);
				const name = at(item, fields.exerciseName);
				if (typeof id !== "number" || typeof name !== "string") return [];
				return [
					{
						id,
						name,
						categoryName,
						category: mapPlatformCategory(categoryName),
						isOpen: at(item, fields.isOpen) === true,
						hasSolved: at(item, fields.hasSolved) === true,
					},
				];
			});
		});
	}

	async exercise(exerciseId: number): Promise<PlatformExerciseDetail> {
		const manifest = this.definition.manifest;
		const data = object(
			await this.request(manifest.operations.getExercise, { exerciseId: String(exerciseId) }),
			"exercise detail",
		);
		const map = manifest.mapping.detail;
		const endpoints = at(data, map.endpoints);
		return {
			id: typeof data.id === "number" ? data.id : exerciseId,
			name: typeof data.name === "string" ? data.name : `exercise-${exerciseId}`,
			description: String(at(data, map.description) ?? "No description supplied."),
			hasSolved: data.hasSolved === true,
			attachments: parseAttachments(at(data, map.attachments)),
			endpoints: Array.isArray(endpoints) ? endpoints.map(endpoint) : [],
			isNeedInit: at(data, map.isNeedInit) === true,
			isNeedCheck: at(data, map.isNeedCheck) === true,
		};
	}

	async buildEnvironment(exerciseId: number): Promise<void> {
		await this.request(this.definition.manifest.operations.startEnvironment, { exerciseId: String(exerciseId) });
	}

	async notices(): Promise<PlatformNotice[]> {
		const data = await this.request(this.definition.manifest.operations.listNotices);
		if (!Array.isArray(data)) return [];
		return data.flatMap((value) => {
			if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
			const notice = value as Record<string, unknown>;
			return typeof notice.id === "number" && typeof notice.title === "string"
				? [
						{
							id: notice.id,
							title: notice.title,
							content: typeof notice.content === "string" ? notice.content : "",
							...(typeof notice.createdTime === "number" ? { createdTime: notice.createdTime } : {}),
						},
					]
				: [];
		});
	}

	async submitFlag(exerciseId: number, candidate: string) {
		const manifest = this.definition.manifest;
		const flag = manifest.flag.submitInnerValue === false ? candidate.trim() : normalizeFlagCandidate(candidate);
		try {
			const data = object(
				await this.request(manifest.operations.submitFlag, { exerciseId: String(exerciseId), flag }),
				"submission result",
			);
			return { accepted: at(data, manifest.mapping.submission.accepted) === true };
		} catch (error) {
			if (!(error instanceof GenericPlatformResponseError)) throw error;
			const message = error.message;
			const remainingAttempts = remainingAttemptsFromMessage(message);
			return { accepted: false, message, ...(remainingAttempts !== undefined ? { remainingAttempts } : {}) };
		}
	}
}

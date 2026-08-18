import type { Skill } from "../pi.ts";

export type PlatformOperationName = "listExercises" | "getExercise" | "startEnvironment" | "listNotices" | "submitFlag";

export interface PlatformSkillOperation {
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly query?: Readonly<Record<string, string>>;
	readonly body?: Readonly<Record<string, string>>;
}

export interface PlatformSkillManifest {
	readonly schemaVersion: 1;
	readonly platformId: string;
	readonly displayName: string;
	readonly auth: { readonly placement: "header"; readonly name: string };
	readonly transport: {
		readonly apiPrefix: string;
		readonly minimumIntervalMs?: number;
		readonly maxRetries?: number;
	};
	readonly operations: Readonly<Record<PlatformOperationName, PlatformSkillOperation>>;
	readonly mapping: {
		readonly exerciseList: { readonly mode: "grouped" | "flat"; readonly groups: string; readonly items?: string };
		readonly fields: Readonly<Record<string, string>>;
		readonly detail: Readonly<Record<string, string>>;
		readonly submission: Readonly<Record<string, string>>;
	};
	readonly flag: {
		readonly acceptedPatterns: readonly string[];
		readonly submitInnerValue?: boolean;
		readonly manualReviewRemainingAttemptsDefault?: number;
	};
}

export interface PlatformSkillDefinition {
	readonly name: string;
	readonly description: string;
	readonly manifest: PlatformSkillManifest;
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
	const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
	if (unknown.length > 0) throw new Error(`${label} contains unsupported keys: ${unknown.join(", ")}`);
}

function stringMap(value: unknown, label: string): Readonly<Record<string, string>> {
	const entries = object(value, label);
	for (const [key, item] of Object.entries(entries)) {
		if (typeof item !== "string") throw new Error(`${label}.${key} must be a string`);
		const variables = [...item.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]);
		if (variables.some((name) => name !== "exerciseId" && name !== "flag"))
			throw new Error(`${label}.${key} contains an unsupported template variable`);
	}
	return entries as Readonly<Record<string, string>>;
}

function mappingPath(value: unknown, label: string): string {
	if (typeof value !== "string" || !/^(?:\$|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)$/.test(value))
		throw new Error(`${label} must be a safe dotted field path`);
	return value;
}

function integer(value: unknown, label: string, minimum: number, maximum: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum)
		throw new Error(`${label} must be an integer from ${minimum} to ${maximum}`);
	return value;
}

export function parsePlatformSkill(skill: Skill): PlatformSkillDefinition {
	const blocks = [...skill.content.matchAll(/```ze-agent-platform\s*([\s\S]*?)\s*```/g)];
	if (blocks.length !== 1) throw new Error(`${skill.name}: expected exactly one ze-agent-platform manifest`);
	const raw = JSON.parse(blocks[0]![1]!) as unknown;
	const doc = object(raw, `${skill.name} manifest`);
	exactKeys(
		doc,
		["schemaVersion", "platformId", "displayName", "auth", "transport", "operations", "mapping", "flag"],
		`${skill.name} manifest`,
	);
	if (doc.schemaVersion !== 1) throw new Error(`${skill.name}: unsupported schemaVersion`);
	if (typeof doc.platformId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(doc.platformId))
		throw new Error(`${skill.name}: invalid platformId`);
	if (typeof doc.displayName !== "string" || doc.displayName.trim() === "")
		throw new Error(`${skill.name}: missing displayName`);
	const auth = object(doc.auth, `${skill.name}.auth`);
	exactKeys(auth, ["placement", "name"], `${skill.name}.auth`);
	if (auth.placement !== "header" || typeof auth.name !== "string" || !/^[A-Za-z0-9-]+$/.test(auth.name))
		throw new Error(`${skill.name}: invalid header authentication`);
	const transport = object(doc.transport, `${skill.name}.transport`);
	exactKeys(transport, ["apiPrefix", "minimumIntervalMs", "maxRetries"], `${skill.name}.transport`);
	if (
		typeof transport.apiPrefix !== "string" ||
		!transport.apiPrefix.startsWith("/") ||
		transport.apiPrefix.includes("://")
	)
		throw new Error(`${skill.name}: apiPrefix must be relative`);
	if (transport.apiPrefix.includes("..") || transport.apiPrefix.includes("\\") || transport.apiPrefix.startsWith("//"))
		throw new Error(`${skill.name}: apiPrefix contains an unsafe path`);
	integer(transport.minimumIntervalMs, `${skill.name}.transport.minimumIntervalMs`, 0, 300_000);
	integer(transport.maxRetries, `${skill.name}.transport.maxRetries`, 1, 20);
	const operations = object(doc.operations, `${skill.name}.operations`);
	exactKeys(
		operations,
		["listExercises", "getExercise", "startEnvironment", "listNotices", "submitFlag"],
		`${skill.name}.operations`,
	);
	for (const name of ["listExercises", "getExercise", "startEnvironment", "listNotices", "submitFlag"] as const) {
		const operation = object(operations[name], `${skill.name}.operations.${name}`);
		exactKeys(operation, ["method", "path", "query", "body"], `${skill.name}.operations.${name}`);
		if (operation.method !== "GET" && operation.method !== "POST")
			throw new Error(`${skill.name}: unsupported method for ${name}`);
		if (typeof operation.path !== "string" || !operation.path.startsWith("/") || operation.path.includes("://"))
			throw new Error(`${skill.name}: ${name}.path must be relative`);
		if (operation.path.includes("..") || operation.path.includes("\\") || operation.path.startsWith("//"))
			throw new Error(`${skill.name}: ${name}.path contains an unsafe path`);
		if (operation.query !== undefined) stringMap(operation.query, `${skill.name}.operations.${name}.query`);
		if (operation.body !== undefined) stringMap(operation.body, `${skill.name}.operations.${name}.body`);
	}
	const mapping = object(doc.mapping, `${skill.name}.mapping`);
	exactKeys(mapping, ["exerciseList", "fields", "detail", "submission"], `${skill.name}.mapping`);
	const exerciseList = object(mapping.exerciseList, `${skill.name}.mapping.exerciseList`);
	exactKeys(exerciseList, ["mode", "groups", "items"], `${skill.name}.mapping.exerciseList`);
	if (exerciseList.mode !== "grouped" && exerciseList.mode !== "flat")
		throw new Error(`${skill.name}: invalid exercise list mode`);
	mappingPath(exerciseList.groups, `${skill.name}.mapping.exerciseList.groups`);
	if (exerciseList.mode === "grouped") mappingPath(exerciseList.items, `${skill.name}.mapping.exerciseList.items`);
	for (const section of ["fields", "detail", "submission"] as const) {
		const values = stringMap(mapping[section], `${skill.name}.mapping.${section}`);
		for (const [key, value] of Object.entries(values)) mappingPath(value, `${skill.name}.mapping.${section}.${key}`);
	}
	const fields = object(mapping.fields, `${skill.name}.mapping.fields`);
	for (const name of ["groupName", "exerciseId", "exerciseName", "isOpen", "hasSolved"])
		if (typeof fields[name] !== "string") throw new Error(`${skill.name}: missing mapping.fields.${name}`);
	const detail = object(mapping.detail, `${skill.name}.mapping.detail`);
	for (const name of ["description", "attachments", "endpoints", "isNeedInit", "isNeedCheck"])
		if (typeof detail[name] !== "string") throw new Error(`${skill.name}: missing mapping.detail.${name}`);
	const submission = object(mapping.submission, `${skill.name}.mapping.submission`);
	if (typeof submission.accepted !== "string") throw new Error(`${skill.name}: missing mapping.submission.accepted`);
	const flag = object(doc.flag, `${skill.name}.flag`);
	exactKeys(
		flag,
		["acceptedPatterns", "submitInnerValue", "manualReviewRemainingAttemptsDefault"],
		`${skill.name}.flag`,
	);
	if (!Array.isArray(flag.acceptedPatterns) || flag.acceptedPatterns.length === 0)
		throw new Error(`${skill.name}: acceptedPatterns must be a non-empty string array`);
	for (const pattern of flag.acceptedPatterns) {
		if (typeof pattern !== "string") throw new Error(`${skill.name}: acceptedPatterns must contain strings`);
		try {
			new RegExp(pattern);
		} catch {
			throw new Error(`${skill.name}: invalid accepted flag pattern`);
		}
	}
	if (flag.submitInnerValue !== undefined && typeof flag.submitInnerValue !== "boolean")
		throw new Error(`${skill.name}: submitInnerValue must be boolean`);
	integer(
		flag.manualReviewRemainingAttemptsDefault,
		`${skill.name}.flag.manualReviewRemainingAttemptsDefault`,
		0,
		1_000_000,
	);
	const serialized = JSON.stringify(doc);
	if (
		/(?:ak_live_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|access[_-]?key\s*[=:]\s*[A-Za-z0-9_-]{8,})/i.test(
			`${serialized}\n${skill.content}`,
		)
	)
		throw new Error(`${skill.name}: skill appears to contain a credential`);
	return { name: skill.name, description: skill.description, manifest: doc as unknown as PlatformSkillManifest };
}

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

export function parsePlatformSkill(skill: Skill): PlatformSkillDefinition {
	const blocks = [...skill.content.matchAll(/```ze-agent-platform\s*([\s\S]*?)\s*```/g)];
	if (blocks.length !== 1) throw new Error(`${skill.name}: expected exactly one ze-agent-platform manifest`);
	const raw = JSON.parse(blocks[0]![1]!) as unknown;
	const doc = object(raw, `${skill.name} manifest`);
	if (doc.schemaVersion !== 1) throw new Error(`${skill.name}: unsupported schemaVersion`);
	if (typeof doc.platformId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(doc.platformId))
		throw new Error(`${skill.name}: invalid platformId`);
	if (typeof doc.displayName !== "string" || doc.displayName.trim() === "")
		throw new Error(`${skill.name}: missing displayName`);
	const auth = object(doc.auth, `${skill.name}.auth`);
	if (auth.placement !== "header" || typeof auth.name !== "string" || !/^[A-Za-z0-9-]+$/.test(auth.name))
		throw new Error(`${skill.name}: invalid header authentication`);
	const transport = object(doc.transport, `${skill.name}.transport`);
	if (
		typeof transport.apiPrefix !== "string" ||
		!transport.apiPrefix.startsWith("/") ||
		transport.apiPrefix.includes("://")
	)
		throw new Error(`${skill.name}: apiPrefix must be relative`);
	const operations = object(doc.operations, `${skill.name}.operations`);
	for (const name of ["listExercises", "getExercise", "startEnvironment", "listNotices", "submitFlag"] as const) {
		const operation = object(operations[name], `${skill.name}.operations.${name}`);
		if (operation.method !== "GET" && operation.method !== "POST")
			throw new Error(`${skill.name}: unsupported method for ${name}`);
		if (typeof operation.path !== "string" || !operation.path.startsWith("/") || operation.path.includes("://"))
			throw new Error(`${skill.name}: ${name}.path must be relative`);
	}
	object(doc.mapping, `${skill.name}.mapping`);
	object(doc.flag, `${skill.name}.flag`);
	const serialized = JSON.stringify(doc);
	if (/(?:ak_live_|sk-[A-Za-z0-9_-]{16,}|access[_-]?key\s*[=:])/i.test(serialized))
		throw new Error(`${skill.name}: manifest appears to contain a credential`);
	return { name: skill.name, description: skill.description, manifest: doc as unknown as PlatformSkillManifest };
}

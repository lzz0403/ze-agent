import { normalizeIdeaKey } from "./fingerprint.ts";
import type { BlackboardRecord, Forest, SharedFact, SharedFactPayload, SharedFactSource, Tree } from "./types.ts";

export const SHARED_FACT_PAYLOAD_FIELDS = [
	"factType",
	"subject",
	"asset",
	"address",
	"assetType",
	"port",
	"protocol",
	"service",
	"version",
	"title",
	"category",
	"status",
	"severity",
	"level",
	"method",
	"from",
	"to",
	"relation",
	"principal",
	"secretType",
	"secretRef",
	"credentialStatus",
	"sessionType",
	"endpoint",
	"credentialId",
	"sessionStatus",
	"accessKind",
	"usage",
	"scriptPath",
	"reentryProven",
] as const;

const SHARED_FACT_PAYLOAD_FIELD_SET = new Set<string>(SHARED_FACT_PAYLOAD_FIELDS);
const SHARED_FACT_NUMBER_FIELDS = new Set<string>(["port"]);
const SHARED_FACT_BOOL_FIELDS = new Set<string>(["reentryProven"]);

function text(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

export function sharedFactProblem(payload: Record<string, unknown>, refs: readonly string[]): string | undefined {
	const unsupported = Object.keys(payload).filter((key) => !SHARED_FACT_PAYLOAD_FIELD_SET.has(key));
	if (unsupported.length > 0) return `structured fact contains unsupported fields: ${unsupported.sort().join(", ")}`;
	for (const [key, value] of Object.entries(payload)) {
		if (SHARED_FACT_NUMBER_FIELDS.has(key)) {
			if (typeof value !== "number" || !Number.isFinite(value))
				return `structured fact field "${key}" must be a number`;
		} else if (SHARED_FACT_BOOL_FIELDS.has(key)) {
			if (typeof value !== "boolean") return `structured fact field "${key}" must be a boolean`;
		} else if (typeof value !== "string") {
			return `structured fact field "${key}" must be a string`;
		}
	}
	if (
		!text(payload.factType) ||
		!["asset", "service", "finding", "access", "route", "credential", "session"].includes(payload.factType)
	)
		return "factType must be asset/service/finding/access/route/credential/session";
	if (!text(payload.subject)) return "structured fact missing subject";
	if (refs.length === 0) return "structured fact requires at least one evidence reference";
	if (
		payload.assetType !== undefined &&
		!["host", "domain", "url", "network", "application"].includes(String(payload.assetType))
	)
		return "invalid assetType";
	if (payload.protocol !== undefined && !["tcp", "udp", "http", "https", "other"].includes(String(payload.protocol)))
		return "invalid protocol";
	if (
		payload.status !== undefined &&
		!["observed", "suspected", "confirmed", "exploited"].includes(String(payload.status))
	)
		return "invalid fact status";
	if (
		payload.severity !== undefined &&
		!["info", "low", "medium", "high", "critical"].includes(String(payload.severity))
	)
		return "invalid severity";
	if (payload.level !== undefined && !["user", "admin", "root", "system"].includes(String(payload.level)))
		return "invalid access level";
	if (
		payload.relation !== undefined &&
		!["reachable", "resolves-to", "hosts", "proxies-to", "trusts"].includes(String(payload.relation))
	)
		return "invalid route relation";
	if (payload.factType === "asset" && (!text(payload.address) || !text(payload.assetType)))
		return "asset fact requires address and assetType";
	if (payload.factType === "service" && (!text(payload.asset) || !text(payload.service)))
		return "service fact requires asset and service";
	if (
		payload.factType === "service" &&
		payload.port !== undefined &&
		(!Number.isInteger(payload.port) || Number(payload.port) < 1 || Number(payload.port) > 65535)
	)
		return "service fact port must be 1..65535";
	if (
		payload.factType === "finding" &&
		(!text(payload.asset) || !text(payload.title) || !text(payload.category) || !text(payload.status))
	)
		return "finding fact requires asset, title, category, and status";
	if (payload.factType === "access" && (!text(payload.asset) || !text(payload.level) || !text(payload.method)))
		return "access fact requires asset, level, and method";
	// F27: an access fact is only graph-worthy when it says HOW to re-enter —
	// usage (exact command/URL/script) and accessKind are mandatory; proven
	// re-entry (reentryProven: true) is what makes it "persisted".
	if (payload.factType === "access" && (!text(payload.usage) || !text(payload.accessKind)))
		return 'access fact requires usage (how to re-enter) and accessKind ("ssh-key"/"webshell"/"creds"/"exploit-rerun"/"other")';
	if (
		payload.factType === "access" &&
		payload.accessKind !== undefined &&
		!["ssh-key", "webshell", "creds", "exploit-rerun", "other"].includes(String(payload.accessKind))
	)
		return "invalid accessKind";
	if (payload.factType === "route" && (!text(payload.from) || !text(payload.to) || !text(payload.relation)))
		return "route fact requires from, to, and relation";
	if (
		payload.factType === "credential" &&
		(!text(payload.principal) ||
			!text(payload.secretType) ||
			!text(payload.secretRef) ||
			!text(payload.credentialStatus))
	)
		return "credential fact requires principal, secretType, secretRef, and credentialStatus";
	if (
		payload.factType === "credential" &&
		!["password", "hash", "token", "key", "certificate", "other"].includes(String(payload.secretType))
	)
		return "invalid credential secretType";
	if (
		payload.factType === "credential" &&
		!["unknown", "valid", "invalid", "rotated"].includes(String(payload.credentialStatus))
	)
		return "invalid credential status";
	if (payload.factType === "credential" && /(?:password|token|secret|key)=/i.test(String(payload.secretRef)))
		return "credential secretRef must reference an artifact or vault entry, not contain a raw secret";
	if (
		payload.factType === "session" &&
		(!text(payload.asset) || !text(payload.sessionType) || !text(payload.sessionStatus))
	)
		return "session fact requires asset, sessionType, and sessionStatus";
	if (
		payload.factType === "session" &&
		!["shell", "ssh", "web", "api", "database", "vpn", "other"].includes(String(payload.sessionType))
	)
		return "invalid sessionType";
	if (payload.factType === "session" && !["active", "expired", "closed"].includes(String(payload.sessionStatus)))
		return "invalid session status";
	return undefined;
}

export function sharedFactKey(payload: SharedFactPayload): string {
	return normalizeIdeaKey(
		JSON.stringify(Object.fromEntries(Object.entries(payload).sort(([left], [right]) => left.localeCompare(right)))),
	);
}

export function sharedFactSources(fact: SharedFact): readonly SharedFactSource[] {
	return (
		fact.sources ?? [
			{
				tree: fact.tree,
				recordId: fact.recordId,
				lineage: fact.lineage,
				ts: fact.ts,
				...(fact.refs !== undefined ? { refs: fact.refs } : {}),
			},
		]
	);
}

export function promoteSharedFacts(forest: Forest, tree: Tree, records: readonly BlackboardRecord[]): Forest {
	const existing = new Map((forest.sharedFacts ?? []).map((fact) => [fact.key, fact]));
	for (const record of records) {
		if (record.kind !== "fact" || tree.records[record.id] === undefined) continue;
		const payload = record.payload as unknown as SharedFactPayload;
		const key = sharedFactKey(payload);
		const source: SharedFactSource = {
			tree: tree.root,
			recordId: record.id,
			lineage: record.lineage,
			ts: record.ts,
			refs: record.refs,
		};
		const current = existing.get(key);
		if (current === undefined) {
			existing.set(key, {
				key,
				tree: tree.root,
				recordId: record.id,
				lineage: record.lineage,
				ts: record.ts,
				refs: record.refs,
				payload,
				sources: [source],
			});
			continue;
		}
		const sources = sharedFactSources(current);
		if (!sources.some((entry) => entry.tree === source.tree && entry.recordId === source.recordId)) {
			existing.set(key, { ...current, sources: [...sources, source].sort((a, b) => a.ts - b.ts) });
		}
	}
	const sharedFacts = [...existing.values()].sort((a, b) => a.ts - b.ts);
	const credentials = sharedFacts
		.filter((fact) => fact.payload.factType === "credential")
		.map((fact) => ({
			id: fact.payload.subject,
			tree: fact.tree,
			recordId: fact.recordId,
			principal: fact.payload.principal ?? "unknown",
			...(fact.payload.asset ? { asset: fact.payload.asset } : {}),
			secretType: fact.payload.secretType ?? "other",
			secretRef: fact.payload.secretRef ?? "",
			status: fact.payload.credentialStatus ?? "unknown",
			refs: fact.refs ?? [],
			ts: fact.ts,
		}));
	const sessions = sharedFacts
		.filter((fact) => fact.payload.factType === "session")
		.map((fact) => ({
			id: fact.payload.subject,
			tree: fact.tree,
			recordId: fact.recordId,
			asset: fact.payload.asset ?? "unknown",
			sessionType: fact.payload.sessionType ?? "other",
			...(fact.payload.endpoint ? { endpoint: fact.payload.endpoint } : {}),
			...(fact.payload.principal ? { principal: fact.payload.principal } : {}),
			...(fact.payload.credentialId ? { credentialId: fact.payload.credentialId } : {}),
			status: fact.payload.sessionStatus ?? "active",
			refs: fact.refs ?? [],
			ts: fact.ts,
		}));
	return { ...forest, sharedFacts, credentials, sessions };
}

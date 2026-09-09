import type { AssetGraph, AssetGraphNode, SharedFact, SharedFactPayload } from "./types.ts";

export function buildAssetGraph(facts: readonly SharedFact[]): AssetGraph {
	const nodes = new Map<string, AssetGraphNode>();
	const edges: AssetGraph["edges"][number][] = [];
	const upsert = (id: string, kind: AssetGraphNode["kind"], label: string, fact: SharedFact) => {
		const current = nodes.get(id);
		nodes.set(id, {
			id,
			kind,
			label,
			factKeys: current ? [...new Set([...current.factKeys, fact.key])] : [fact.key],
			data: compact(fact.payload),
		});
	};
	for (const fact of facts) {
		const value = fact.payload;
		if (value.factType === "asset") upsert(value.subject, "asset", value.address ?? value.subject, fact);
		if (value.factType === "service") {
			upsert(
				value.subject,
				"service",
				`${value.service ?? value.subject}${value.port ? `:${value.port}` : ""}`,
				fact,
			);
			if (value.asset)
				edges.push({
					id: `${fact.key}:hosts`,
					from: value.asset,
					to: value.subject,
					relation: "hosts",
					factKey: fact.key,
				});
		}
		if (value.factType === "finding") {
			upsert(value.subject, "finding", value.title ?? value.subject, fact);
			if (value.asset)
				edges.push({
					id: `${fact.key}:finding`,
					from: value.asset,
					to: value.subject,
					relation: "has-finding",
					factKey: fact.key,
				});
		}
		if (value.factType === "access") {
			upsert(value.subject, "access", `${value.level ?? "access"} via ${value.method ?? "unknown"}`, fact);
			if (value.asset)
				edges.push({
					id: `${fact.key}:access`,
					from: value.asset,
					to: value.subject,
					relation: "has-access",
					factKey: fact.key,
				});
		}
		if (value.factType === "credential") {
			upsert(
				value.subject,
				"credential",
				`${value.principal ?? "credential"} (${value.secretType ?? "other"})`,
				fact,
			);
			if (value.asset)
				edges.push({
					id: `${fact.key}:credential`,
					from: value.asset,
					to: value.subject,
					relation: "has-credential",
					factKey: fact.key,
				});
		}
		if (value.factType === "session") {
			upsert(value.subject, "session", `${value.sessionType ?? "session"} ${value.principal ?? ""}`.trim(), fact);
			if (value.asset)
				edges.push({
					id: `${fact.key}:session`,
					from: value.asset,
					to: value.subject,
					relation: "has-session",
					factKey: fact.key,
				});
			if (value.credentialId)
				edges.push({
					id: `${fact.key}:uses`,
					from: value.credentialId,
					to: value.subject,
					relation: "opens-session",
					factKey: fact.key,
				});
		}
		if (value.factType === "route" && value.from && value.to)
			edges.push({
				id: `${fact.key}:route`,
				from: value.from,
				to: value.to,
				relation: value.relation ?? "reachable",
				factKey: fact.key,
			});
	}
	return { nodes: [...nodes.values()], edges };
}

function compact(value: SharedFactPayload): Record<string, string | number> {
	return Object.fromEntries(
		Object.entries(value).filter(
			(entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number",
		),
	);
}

import type {
	AssetGraph,
	AssetGraphNode,
	AssetInventoryEntry,
	AssetInventoryFoothold,
	AssetInventoryService,
	SharedFact,
	SharedFactPayload,
} from "./types.ts";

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
	const ensureAsset = (id: string, fact: SharedFact) => {
		if (!nodes.has(id)) upsert(id, "asset", id.replace(/^asset:/, ""), fact);
	};
	for (const fact of [...facts].sort((left, right) => left.ts - right.ts)) {
		const value = fact.payload;
		if (value.factType === "asset") upsert(value.subject, "asset", value.address ?? value.subject, fact);
		if (value.factType === "service") {
			upsert(
				value.subject,
				"service",
				`${value.service ?? value.subject}${value.port ? `:${value.port}` : ""}`,
				fact,
			);
			if (value.asset) {
				ensureAsset(value.asset, fact);
				edges.push({
					id: `${fact.key}:hosts`,
					from: value.asset,
					to: value.subject,
					relation: "hosts",
					factKey: fact.key,
				});
			}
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
		if (value.factType === "foothold") {
			upsert(
				value.subject,
				"foothold",
				`${value.footholdStatus ?? "established"} · ${value.persistence ?? "ephemeral"}`,
				fact,
			);
			if (value.asset) {
				ensureAsset(value.asset, fact);
				edges.push({
					id: `${fact.key}:foothold`,
					from: value.asset,
					to: value.subject,
					relation: "has-foothold",
					factKey: fact.key,
				});
			}
			if (value.sessionId)
				edges.push({
					id: `${fact.key}:session`,
					from: value.sessionId,
					to: value.subject,
					relation: "persists-as",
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
		if (value.factType === "route" && value.from && value.to) {
			ensureAsset(value.from, fact);
			ensureAsset(value.to, fact);
			edges.push({
				id: `${fact.key}:route`,
				from: value.from,
				to: value.to,
				relation: value.relation ?? "reachable",
				factKey: fact.key,
			});
		}
	}
	return { nodes: [...nodes.values()], edges, inventory: buildAssetInventory(facts) };
}

/** A compact host/port/foothold view derived from the same evidence-backed facts as the graph. */
export function buildAssetInventory(facts: readonly SharedFact[]): AssetInventoryEntry[] {
	type MutableEntry = {
		id: string;
		address: string;
		assetType?: AssetInventoryEntry["assetType"];
		services: Map<string, AssetInventoryService>;
		footholds: Map<string, AssetInventoryFoothold>;
		reachableFrom: Set<string>;
		reaches: Set<string>;
	};
	const entries = new Map<string, MutableEntry>();
	const entryFor = (id: string): MutableEntry => {
		const current = entries.get(id);
		if (current !== undefined) return current;
		const created: MutableEntry = {
			id,
			address: id.replace(/^asset:/, ""),
			services: new Map(),
			footholds: new Map(),
			reachableFrom: new Set(),
			reaches: new Set(),
		};
		entries.set(id, created);
		return created;
	};

	for (const fact of [...facts].sort((left, right) => left.ts - right.ts)) {
		const value = fact.payload;
		if (value.factType === "asset") {
			const entry = entryFor(value.subject);
			entry.address = value.address ?? entry.address;
			entry.assetType = value.assetType;
		}
		if (value.factType === "service" && value.asset) {
			entryFor(value.asset).services.set(value.subject, {
				id: value.subject,
				service: value.service ?? "unknown",
				...(value.port !== undefined ? { port: value.port } : {}),
				...(value.protocol !== undefined ? { protocol: value.protocol } : {}),
				...(value.version !== undefined ? { version: value.version } : {}),
			});
		}
		if (value.factType === "foothold" && value.asset) {
			entryFor(value.asset).footholds.set(value.subject, {
				id: value.subject,
				method: value.method ?? "unknown",
				persistence: value.persistence ?? "ephemeral",
				status: value.footholdStatus ?? "established",
				...(value.level !== undefined ? { level: value.level } : {}),
				...(value.endpoint !== undefined ? { endpoint: value.endpoint } : {}),
				...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
				...(value.executionRef !== undefined ? { executionRef: value.executionRef } : {}),
			});
		}
		if (value.factType === "route" && value.from && value.to) {
			entryFor(value.from).reaches.add(value.to);
			entryFor(value.to).reachableFrom.add(value.from);
		}
	}

	return [...entries.values()]
		.map((entry) => ({
			id: entry.id,
			address: entry.address,
			...(entry.assetType !== undefined ? { assetType: entry.assetType } : {}),
			services: [...entry.services.values()].sort(
				(left, right) => (left.port ?? Number.MAX_SAFE_INTEGER) - (right.port ?? Number.MAX_SAFE_INTEGER),
			),
			footholds: [...entry.footholds.values()],
			reachableFrom: [...entry.reachableFrom].sort(),
			reaches: [...entry.reaches].sort(),
		}))
		.sort((left, right) => left.address.localeCompare(right.address));
}

function compact(value: SharedFactPayload): Record<string, string | number> {
	return Object.fromEntries(
		Object.entries(value).filter(
			(entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number",
		),
	);
}

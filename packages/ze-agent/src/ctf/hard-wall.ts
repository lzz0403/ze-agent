import { sharedFactSources } from "./tree/shared-facts.ts";
import type { Forest, HardWallKind, HardWallState, SharedFact } from "./tree/types.ts";

const HARD_WALL_KINDS = new Set<HardWallKind>(["target-unreachable", "uniform-error", "global-waf"]);

function wallKind(fact: SharedFact): HardWallKind | undefined {
	const category = fact.payload.category;
	return typeof category === "string" && HARD_WALL_KINDS.has(category as HardWallKind)
		? (category as HardWallKind)
		: undefined;
}

function wallAsset(fact: SharedFact): string {
	return fact.payload.asset ?? fact.payload.address ?? fact.payload.subject;
}

export function detectHardWall(
	forest: Forest,
	now: number,
	ignoredSignatures: ReadonlySet<string> = new Set<string>(),
): HardWallState | undefined {
	const liveTrees = Object.values(forest.trees)
		.filter((tree) => !tree.dead)
		.map((tree) => tree.root)
		.sort();
	if (liveTrees.length === 0) return undefined;
	const live = new Set(liveTrees);
	const groups = new Map<string, { kind: HardWallKind; asset: string; trees: Set<string> }>();
	for (const fact of forest.sharedFacts ?? []) {
		if (!live.has(fact.tree) || fact.payload.factType !== "finding" || fact.payload.status !== "confirmed") continue;
		const kind = wallKind(fact);
		if (kind === undefined) continue;
		const asset = wallAsset(fact).trim().toLowerCase();
		if (asset === "") continue;
		const signature = `${kind}:${asset}`;
		if (ignoredSignatures.has(signature)) continue;
		const group = groups.get(signature) ?? { kind, asset, trees: new Set<string>() };
		for (const source of sharedFactSources(fact)) {
			if (live.has(source.tree)) group.trees.add(source.tree);
		}
		groups.set(signature, group);
	}
	for (const [signature, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		if (liveTrees.every((tree) => group.trees.has(tree))) {
			return {
				signature,
				kind: group.kind,
				asset: group.asset,
				trees: liveTrees,
				detectedAt: now,
				status: "active",
			};
		}
	}
	return undefined;
}

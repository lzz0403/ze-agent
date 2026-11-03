/** HERO-GoT hypothesis bookkeeping. All assessments are attributed reports. */
import type { HeroHypothesis, HeroState, SeedProposal, Tree } from "./types.ts";

export interface HeroAssessment {
	readonly status: "supported" | "refuted" | "inconclusive";
	readonly actualObservation: string;
	readonly evidenceRefs: readonly string[];
}

export function addHeroHypothesis(
	state: HeroState | undefined,
	seed: SeedProposal,
	tree: string,
	now: number,
): HeroState {
	return {
		hypotheses: [
			...(state?.hypotheses ?? []),
			{
				id: tree,
				title: seed.title,
				rationale: seed.rationale,
				expectedObservation: seed.expectedObservation,
				priority: seed.priority,
				tree,
				status: "untested",
				updatedAt: now,
			},
		],
		revision: state?.revision ?? 0,
	};
}

/** Validate citations against accepted records, never against a model's invented IDs. */
export function assessHeroHypothesis(
	state: HeroState,
	tree: Tree,
	author: string,
	raw: unknown,
	now: number,
): { state: HeroState; problem?: string; changed: boolean } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return { state, problem: "hypothesisCheck must be an object", changed: false };
	const input = raw as Record<string, unknown>;
	if (input.status !== "supported" && input.status !== "refuted" && input.status !== "inconclusive")
		return { state, problem: "hypothesisCheck.status must be supported, refuted, or inconclusive", changed: false };
	if (typeof input.actualObservation !== "string" || input.actualObservation.trim() === "")
		return { state, problem: "hypothesisCheck.actualObservation must be non-empty", changed: false };
	if (!Array.isArray(input.evidenceRefs) || !input.evidenceRefs.every((ref) => typeof ref === "string"))
		return { state, problem: "hypothesisCheck.evidenceRefs must be record IDs", changed: false };
	const evidenceRefs = [...new Set(input.evidenceRefs as string[])];
	if (input.status !== "inconclusive" && evidenceRefs.length === 0)
		return { state, problem: "a supported or refuted check needs evidence", changed: false };
	for (const ref of evidenceRefs) {
		const record = tree.records[ref];
		if (record === undefined || !["observation", "tool-evidence", "fact", "flag"].includes(record.kind))
			return { state, problem: `hypothesisCheck cites missing or ineligible evidence ${ref}`, changed: false };
	}
	const current = state.hypotheses.find((hypothesis) => hypothesis.tree === tree.root);
	if (current === undefined) return { state, problem: `no HERO hypothesis for ${tree.root}`, changed: false };
	const update: HeroHypothesis = {
		...current,
		status: input.status,
		actualObservation: input.actualObservation.trim(),
		evidenceRefs,
		assessedBy: author,
		updatedAt: now,
	};
	const changed =
		current.status !== update.status ||
		current.actualObservation !== update.actualObservation ||
		JSON.stringify(current.evidenceRefs ?? []) !== JSON.stringify(evidenceRefs);
	return {
		state: {
			hypotheses: state.hypotheses.map((hypothesis) => (hypothesis.id === current.id ? update : hypothesis)),
			revision: state.revision + (changed ? 1 : 0),
		},
		changed,
	};
}

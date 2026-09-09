/**
 * merge.ts — `mergeRecords` with all §10 validations.
 *
 * The only way records enter a tree blackboard. Content is immutable (§2.6):
 * records are never edited, never deleted, and an existing record ID is never
 * re-merged. Invalid records are rejected — they never land on the blackboard
 * — while valid records in the same batch merge normally. Use `validateRecord`
 * to get the rejection reason for a single record (engine logging, tests).
 *
 * Validations (§10):
 *  - lineage: non-empty, rooted at the tree's root agent, every element an
 *    existing agent of the tree, forming the parent chain, ending at the
 *    author (unless the author is "main");
 *  - idea: fingerprint unique per tree, alive AND dead (§14.20), and must be
 *    the real normalizeIdeaKey(title + prompt) — agent output is untrusted
 *    (§4.1), a caller-supplied fingerprint would bypass dedup; `parentStep`
 *    must be the author's own step (forward-only, §2.3); new ideas are alive;
 *  - exhaustion: all four mandatory fields present (§5.1); rejected while the
 *    author's own idea record is alive (upward-report rule, §5.3);
 *  - record ID unique; `tree` matches; payload shape sane.
 */

import { normalizeIdeaKey } from "./fingerprint.ts";
import { sharedFactProblem } from "./shared-facts.ts";
import { refInsideAgentSubtree } from "./synthesis.ts";
import type { BlackboardRecord, ExhaustionPayload, IdeaPayload, Tree } from "./types.ts";

/** Type-narrowing accessor for an idea record's payload. */
export function ideaPayloadOf(record: BlackboardRecord | undefined): IdeaPayload | undefined {
	if (!record || record.kind !== "idea") return undefined;
	return record.payload as unknown as IdeaPayload;
}

/** Type-narrowing accessor for an exhaustion record's payload. */
export function exhaustionPayloadOf(record: BlackboardRecord | undefined): ExhaustionPayload | undefined {
	if (!record || record.kind !== "exhaustion") return undefined;
	return record.payload as unknown as ExhaustionPayload;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** The step an agent owns: the title of the idea record it was spawned for. */
function authorStep(tree: Tree, author: string): string | undefined {
	const agent = tree.agents[author];
	if (!agent) return undefined;
	return ideaPayloadOf(tree.records[agent.ideaRecord])?.title;
}

/** Every idea fingerprint on the tree, alive or dead (§14.20). */
export function treeFingerprints(tree: Tree): Set<string> {
	const fingerprints = new Set<string>();
	for (const record of Object.values(tree.records)) {
		const idea = ideaPayloadOf(record);
		if (idea && isNonEmptyString(idea.fingerprint)) fingerprints.add(idea.fingerprint);
	}
	return fingerprints;
}

function validateLineage(tree: Tree, record: BlackboardRecord): string | undefined {
	if (!Array.isArray(record.lineage) || record.lineage.length === 0) return "lineage is empty";
	if (record.lineage[0] !== tree.root) {
		return `lineage root "${record.lineage[0]}" is not the tree root "${tree.root}"`;
	}
	for (let i = 0; i < record.lineage.length; i++) {
		const agentID = record.lineage[i];
		const agent = tree.agents[agentID];
		if (!agent) return `lineage agent "${agentID}" does not exist in the tree`;
		if (i === 0) {
			if (agent.parent !== undefined) return `lineage root agent "${agentID}" has a parent`;
		} else if (agent.parent !== record.lineage[i - 1]) {
			return `lineage broken: agent "${agentID}" has parent "${agent.parent}", expected "${record.lineage[i - 1]}"`;
		}
	}
	const last = record.lineage[record.lineage.length - 1];
	if (record.author !== "main" && last !== record.author) {
		return `lineage ends at "${last}" but author is "${record.author}"`;
	}
	if (record.author === "main" && record.kind !== "idea") {
		return `main-authored records must be ideas (seed), got "${record.kind}"`;
	}
	return undefined;
}

function validateIdea(
	tree: Tree,
	record: BlackboardRecord,
	batchFingerprints: ReadonlySet<string>,
	batchRecords?: ReadonlyMap<string, BlackboardRecord>,
): string | undefined {
	const idea = record.payload as unknown as IdeaPayload;
	if (!isNonEmptyString(idea.title)) return "idea payload missing title";
	if (!isNonEmptyString(idea.prompt)) return "idea payload missing prompt";
	if (!isNonEmptyString(idea.fingerprint)) return "idea payload missing fingerprint";
	// §4.1 untrusted pipeline: recompute, never trust the caller's value — a
	// forged fingerprint would bypass dedup and re-tread dead ground.
	const expected = normalizeIdeaKey(idea.title + idea.prompt);
	if (idea.fingerprint !== expected) {
		return `idea fingerprint "${idea.fingerprint}" does not match normalizeIdeaKey(title + prompt)`;
	}
	if (!isNonEmptyString(idea.parentStep) && record.author !== "main") {
		return "idea payload missing parentStep";
	}
	if (idea.status !== "alive") {
		return `new idea records must be alive (status flips only via killIdea/reviveIdea), got "${idea.status}"`;
	}
	if (treeFingerprints(tree).has(idea.fingerprint) || batchFingerprints.has(idea.fingerprint)) {
		return `duplicate idea fingerprint "${idea.fingerprint}" on tree (alive or dead)`;
	}
	if (record.author !== "main") {
		const step = authorStep(tree, record.author);
		if (step === undefined) return `author "${record.author}" has no step (unknown agent or missing idea record)`;
		if (idea.parentStep !== step) {
			return `forward-only violation: parentStep "${idea.parentStep}" is not the author's own step "${step}"`;
		}
		for (const ref of record.refs) {
			const evidence = tree.records[ref] ?? batchRecords?.get(ref);
			if (evidence === undefined) return `idea evidence "${ref}" is not on this tree`;
			if (!["observation", "claim", "exhaustion"].includes(evidence.kind))
				return `idea evidence "${ref}" is not usable synthesis evidence`;
			if (!refInsideAgentSubtree(tree, record.author, evidence))
				return `idea evidence "${ref}" is outside the author's subtree`;
		}
	}
	return undefined;
}

function validateExhaustion(tree: Tree, record: BlackboardRecord): string | undefined {
	const payload = record.payload as unknown as ExhaustionPayload;
	for (const field of ["blockedAt", "progress", "missing"] as const) {
		if (!isNonEmptyString(payload[field])) return `exhaustion report missing mandatory field "${field}"`;
	}
	if (!Array.isArray(payload.tried)) return `exhaustion report missing mandatory field "tried"`;
	for (const entry of payload.tried) {
		if (!entry || typeof entry.idea !== "string" || typeof entry.result !== "string") {
			return `exhaustion "tried" entries must be { idea: string, result: string }`;
		}
	}
	// Upward-report rule (§5.3): the report to the parent may only be merged
	// after the author's own idea record is dead.
	const authorAgent = tree.agents[record.author];
	if (!authorAgent) return `exhaustion author "${record.author}" is not an agent of the tree`;
	if (ideaPayloadOf(tree.records[authorAgent.ideaRecord])?.status !== "dead") {
		return `upward exhaustion report rejected while the author's idea record "${authorAgent.ideaRecord}" is alive`;
	}
	return undefined;
}

/**
 * Returns the rejection reason for a record, or undefined when the record is
 * mergeable. `batchFingerprints` carries idea fingerprints already accepted in
 * the same merge call (dedup within the batch); `batchRecords` carries records
 * already accepted in the same submission — evidence references resolve
 * against the tree OR that overlay, so a fact may cite an observation filed
 * earlier in the same submit_turn_result call (loose-on-input {quote}
 * promotion, output.ts).
 */
export function validateRecord(
	tree: Tree,
	record: BlackboardRecord,
	batchFingerprints: ReadonlySet<string> = new Set(),
	batchRecords?: ReadonlyMap<string, BlackboardRecord>,
): string | undefined {
	if (!record || typeof record !== "object") return "record is not an object";
	if (!isNonEmptyString(record.id)) return "record id missing";
	if (tree.records[record.id]) return `record id "${record.id}" already exists (content is immutable)`;
	if (record.tree !== tree.root) return `record.tree "${record.tree}" does not match tree root "${tree.root}"`;
	if (!Number.isFinite(record.ts)) return "record ts missing";
	const lineageProblem = validateLineage(tree, record);
	if (lineageProblem) return lineageProblem;
	switch (record.kind) {
		case "idea":
			return validateIdea(tree, record, batchFingerprints, batchRecords);
		case "exhaustion":
			return validateExhaustion(tree, record);
		case "fact":
			for (const ref of record.refs) {
				const evidence = tree.records[ref] ?? batchRecords?.get(ref);
				if (evidence === undefined) {
					return `structured fact evidence "${ref}" is not on this tree (cite a record ID from your projection, or submit {quote: "verbatim output"} instead)`;
				}
				if (evidence.kind !== "observation" && evidence.kind !== "claim" && evidence.kind !== "tool-evidence")
					return `structured fact evidence "${ref}" is not an observation/claim/tool-evidence record`;
			}
			return sharedFactProblem(record.payload, record.refs);
		case "observation":
		case "claim":
		case "flag":
		case "tool-evidence":
		case "note":
			return undefined;
		default:
			return `unknown record kind "${record.kind}"`;
	}
}

/**
 * Merge records into the tree. Returns a NEW Tree; the input is never
 * mutated (§2.6 — the only mutations anywhere are killIdea/reviveIdea).
 * Invalid records are skipped without dropping valid ones; check
 * `validateRecord` for individual reasons.
 */
export function mergeRecords(tree: Tree, records: readonly BlackboardRecord[]): Tree {
	const batchFingerprints = new Set<string>();
	const batchIds = new Set<string>();
	const accepted: BlackboardRecord[] = [];
	// Records accepted earlier in this same batch resolve as evidence for
	// later ones (a fact may cite an observation filed just before it in the
	// same submission).
	const acceptedById = new Map<string, BlackboardRecord>();
	for (const record of records) {
		if (batchIds.has(record?.id)) continue; // duplicate id within the batch
		if (validateRecord(tree, record, batchFingerprints, acceptedById) !== undefined) continue;
		const fingerprint = ideaPayloadOf(record)?.fingerprint;
		if (fingerprint !== undefined) batchFingerprints.add(fingerprint);
		batchIds.add(record.id);
		accepted.push(record);
		acceptedById.set(record.id, record);
	}
	if (accepted.length === 0) return tree;
	const nextRecords = { ...tree.records };
	for (const record of accepted) nextRecords[record.id] = record;
	return { ...tree, records: nextRecords };
}

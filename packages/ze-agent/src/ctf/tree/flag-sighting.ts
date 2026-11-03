/**
 * flag-sighting.ts — engine-side detection of flag-shaped strings in newly
 * merged records (F20). Flag formats are competition-specific, so the
 * matcher is NEVER a hardcoded prefix: the scope flagTemplate (§6.1) wins
 * when set, otherwise the generic brace shape `WORD{...}`.
 *
 * A sighting is "marked" when it matched the template or the surrounding
 * record text talks about flags (a ±80-char context window, excluding the
 * candidate span itself) — marked sightings are auto-synthesized into a §6
 * flag candidate record and evaluated by the deterministic gate in the same
 * turn. "bare" sightings (shape only, no flag context) never enter the gate:
 * the engine steers the tree with a direction so the agent — who can judge
 * the challenge context — formally submits what it believes is the flag.
 * That split is the false-positive control: shape-only matches (code
 * fragments, template literals, config blocks) stay out of the operator
 * queue, and placeholder vocabulary is filtered everywhere
 * (isLocalPlaceholderFlag, flag.ts).
 */

import { isLocalPlaceholderFlag } from "./flag.ts";
import type { BlackboardRecord, Forest } from "./types.ts";

export interface FlagSighting {
	/** The exact flag-shaped string, verbatim. */
	readonly candidate: string;
	/** The record the string was spotted in. */
	readonly carrierId: string;
	readonly tree: string;
	readonly author: string;
	readonly lineage: readonly string[];
	/** ~300-char verbatim window around the first occurrence. */
	readonly excerpt: string;
	/** The tool command, when the carrier is a tool-evidence record. */
	readonly command?: string;
	/** Derived §6 proof source for the synthesized candidate. */
	readonly source: "local" | "remote";
	/** Scope target carried into the synthesized records (remote proofs). */
	readonly target?: string;
	readonly runID?: string;
	readonly exerciseId?: string;
	/** True when the template matched or flag vocabulary surrounds the match. */
	readonly marked: boolean;
}

export interface FlagSightingOptions {
	/** @deprecated Use flagDetectionPattern. Retained for direct callers. */
	readonly flagTemplate?: string;
	/** Extraction-only regex; never used by the deterministic acceptance gate. */
	readonly flagDetectionPattern?: string;
	/** Primary scope target carried into synthesized remote proof records. */
	readonly target?: string;
	/** Every platform-issued target used by the remote-source heuristic. */
	readonly targets?: readonly string[];
}

/** The competition-agnostic flag shape: a short word, then a braced body. */
const GENERIC_FLAG_PATTERN = /\b[A-Za-z][A-Za-z0-9_]{1,31}\{[^\s{}]{4,100}\}/g;

/** Vocabulary that marks a match as flag talk (checked around, never inside, the candidate). */
const FLAG_CONTEXT_PATTERN = /flag|ctf/i;

const CONTEXT_WINDOW = 80;
const EXCERPT_WINDOW = 300;

/** Carrier preference when one candidate appears in several records: real commands first. */
const CARRIER_RANK: Partial<Record<BlackboardRecord["kind"], number>> = {
	"tool-evidence": 0,
	observation: 1,
	claim: 2,
};

/** The scan text of a record, or undefined for kinds the detector ignores. */
function carrierText(record: BlackboardRecord): string | undefined {
	if (record.kind === "claim" || record.kind === "observation") {
		const text = record.kind === "claim" ? record.payload.statement : record.payload.summary;
		return typeof text === "string" ? text : undefined;
	}
	if (record.kind === "tool-evidence") {
		const input = typeof record.payload.input === "string" ? record.payload.input : "";
		const output = typeof record.payload.outputPreview === "string" ? record.payload.outputPreview : "";
		return `${input}\n${output}`;
	}
	return undefined;
}

/** Compile the search regex: the scope template (anchors stripped) or the generic shape. */
function searchPattern(flagTemplate: string | undefined): RegExp {
	if (flagTemplate !== undefined) {
		try {
			return new RegExp(flagTemplate.replace(/^\^+|\$+$/g, ""), "g");
		} catch {
			// a template that does not compile fails every candidate at the gate
			// anyway (flag.ts) — the detector falls back to the generic shape
		}
	}
	return new RegExp(GENERIC_FLAG_PATTERN.source, "g");
}

/** The host literal of the scope target for the remote heuristic. */
function targetHost(target: string | undefined): string | undefined {
	if (target === undefined) return undefined;
	try {
		return new URL(target.includes("://") ? target : `http://${target}`).hostname.toLowerCase();
	} catch {
		return target.trim().toLowerCase() || undefined;
	}
}

function targetHosts(options: FlagSightingOptions): string[] {
	return [
		...new Set(
			[options.target, ...(options.targets ?? [])]
				.map(targetHost)
				.filter((host): host is string => host !== undefined),
		),
	];
}

/** Remote when the text talks to the scope target (or any URL); local otherwise. */
function textSource(text: string, hosts: readonly string[]): "local" | "remote" {
	const lowered = text.toLowerCase();
	if (hosts.some((host) => lowered.includes(host))) return "remote";
	if (/https?:\/\//i.test(text)) return "remote";
	return "local";
}

function observationSource(record: BlackboardRecord, text: string, hosts: readonly string[]): "local" | "remote" {
	const source = record.payload.source;
	if (source === "remote") return "remote";
	if (source === "local" || source === "artifact") return "local";
	return textSource(text, hosts); // "tool" observations: judge by content
}

/** Derive the §6 proof source for a sighting from its carrier (and refs for claims). */
function deriveSource(
	record: BlackboardRecord,
	text: string,
	allRecords: Readonly<Record<string, BlackboardRecord>>,
	hosts: readonly string[],
): "local" | "remote" {
	if (record.kind === "observation") return observationSource(record, text, hosts);
	if (record.kind === "tool-evidence") return textSource(text, hosts);
	// claims: the first observation/tool-evidence ref decides; no refs — the statement itself
	for (const ref of record.refs) {
		const evidence = allRecords[ref];
		if (evidence === undefined) continue;
		if (evidence.kind === "observation") return observationSource(evidence, text, hosts);
		if (evidence.kind === "tool-evidence") return textSource(carrierText(evidence) ?? text, hosts);
	}
	return textSource(text, hosts);
}

/**
 * Scan newly merged records for flag-shaped strings. One sighting per
 * distinct candidate (the highest-ranked carrier wins); placeholders are
 * filtered; callers dedup against knownFlagCandidates(forest).
 */
export function findFlagSightings(
	newRecords: readonly BlackboardRecord[],
	allRecords: Readonly<Record<string, BlackboardRecord>>,
	options: FlagSightingOptions = {},
): FlagSighting[] {
	const detectionPattern = options.flagDetectionPattern ?? options.flagTemplate;
	const pattern = searchPattern(detectionPattern);
	const templateMatching = detectionPattern !== undefined && pattern.source !== GENERIC_FLAG_PATTERN.source;
	const hosts = targetHosts(options);
	const sightings = new Map<string, FlagSighting>();
	const carrierRanks = new Map<string, number>();
	for (const record of newRecords) {
		const text = carrierText(record);
		if (text === undefined) continue;
		pattern.lastIndex = 0;
		for (const match of text.matchAll(pattern)) {
			const candidate = match[0];
			const index = match.index ?? 0;
			if (isLocalPlaceholderFlag(candidate)) continue;
			const before = text.slice(Math.max(0, index - CONTEXT_WINDOW), index);
			const after = text.slice(index + candidate.length, index + candidate.length + CONTEXT_WINDOW);
			// the brace prefix itself is flag vocabulary for competition-branded
			// flags (LILCTF{...}, picoCTF{...}, FLAG{...}) — code fragments and
			// config blocks (div.content{...}, server{...}) never match it
			const prefix = /^[A-Za-z][A-Za-z0-9_]{1,31}/.exec(candidate)?.[0] ?? "";
			const marked =
				templateMatching ||
				FLAG_CONTEXT_PATTERN.test(prefix) ||
				FLAG_CONTEXT_PATTERN.test(before) ||
				FLAG_CONTEXT_PATTERN.test(after);
			const start = Math.max(0, index - Math.floor((EXCERPT_WINDOW - candidate.length) / 2));
			const excerpt = text.slice(start, start + EXCERPT_WINDOW).trim();
			const rank = CARRIER_RANK[record.kind] ?? 3;
			if ((carrierRanks.get(candidate) ?? Number.POSITIVE_INFINITY) <= rank) continue;
			carrierRanks.set(candidate, rank);
			const source = deriveSource(record, text, allRecords, hosts);
			sightings.set(candidate, {
				candidate,
				carrierId: record.id,
				tree: record.tree,
				author: record.author,
				lineage: record.lineage,
				excerpt,
				...(record.kind === "tool-evidence" && typeof record.payload.input === "string"
					? { command: record.payload.input }
					: {}),
				source,
				...(source === "remote" && options.target !== undefined ? { target: options.target } : {}),
				...(typeof record.payload.runID === "string" ? { runID: record.payload.runID } : {}),
				...(typeof record.payload.exerciseId === "string" ? { exerciseId: record.payload.exerciseId } : {}),
				marked,
			});
		}
	}
	return [...sightings.values()];
}

/**
 * Every candidate string the run already knows about — blackboard flag
 * records, the operator queue, operator rejections, confirmed slots — so a
 * sighting is never re-filed (FlagVerification carries no candidate, hence
 * the record scan).
 */
export function knownFlagCandidates(forest: Forest): Set<string> {
	const known = new Set<string>();
	for (const tree of Object.values(forest.trees)) {
		for (const record of Object.values(tree.records)) {
			if (record.kind !== "flag") continue;
			const candidate = record.payload.candidateFlag;
			if (typeof candidate === "string") known.add(candidate);
		}
	}
	for (const entry of forest.pendingFlags ?? []) known.add(entry.candidateFlag);
	for (const entry of forest.rejectedFlags ?? []) known.add(entry.candidateFlag);
	for (const entry of forest.flagSlots ?? []) known.add(entry.flag);
	return known;
}

/**
 * Synthesize the §6 proof pair for a marked sighting: an observation record
 * carrying the excerpt, then the flag candidate record citing it — the exact
 * shape flagProofProblem (flag.ts) demands. `allocId` hands out fresh record
 * IDs (observation first, flag second).
 */
export function synthesizeSightingRecords(
	sighting: FlagSighting,
	allocId: () => string,
	now: number,
): BlackboardRecord[] {
	const observation: BlackboardRecord = {
		id: allocId(),
		tree: sighting.tree,
		lineage: sighting.lineage,
		author: sighting.author,
		kind: "observation",
		ts: now,
		refs: [],
		payload: {
			summary: sighting.excerpt,
			source: sighting.source,
			...(sighting.target !== undefined ? { target: sighting.target } : {}),
			...(sighting.runID !== undefined ? { runID: sighting.runID } : {}),
			...(sighting.exerciseId !== undefined ? { exerciseId: sighting.exerciseId } : {}),
		},
	};
	const flag: BlackboardRecord = {
		id: allocId(),
		tree: sighting.tree,
		lineage: sighting.lineage,
		author: sighting.author,
		kind: "flag",
		ts: now,
		refs: [observation.id],
		payload: {
			status: "candidate",
			source: sighting.source,
			command: sighting.command ?? "",
			candidateFlag: sighting.candidate,
			observation: sighting.excerpt,
			...(sighting.target !== undefined ? { target: sighting.target } : {}),
			...(sighting.runID !== undefined ? { runID: sighting.runID } : {}),
			...(sighting.exerciseId !== undefined ? { exerciseId: sighting.exerciseId } : {}),
		},
	};
	return [observation, flag];
}

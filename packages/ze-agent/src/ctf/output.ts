/**
 * output.ts — validation and normalization of untrusted turn output (§14.12,
 * §17, §4.1).
 *
 * The `submit_turn_result` tool's TypeBox schema IS the turn contract
 * (§14.12): one call per turn carrying `action` plus the record collections.
 * Everything an agent submits is untrusted data: `normalizeTurnOutput`
 * validates field by field, builds well-formed §4.2 records (orchestrator-
 * allocated IDs, orchestrator-computed fingerprints — never the agent's),
 * and rejects malformed entries WITHOUT dropping valid ones.
 *
 * Action payload requirements (a turn that misses its own contract is a
 * whole-turn parse failure, §14.14):
 *  - "executed":   nothing mandatory (observations/claims may be empty)
 *  - "decomposed": at least one valid idea
 *  - "exhausted":  a valid four-field exhaustion payload (§5.1)
 *  - "flag":       a valid solutionProof payload (§6)
 *
 * merge.ts re-validates everything against the tree (lineage, forward-only,
 * dedup) — this module's job is shape, not protocol.
 */

import { type Static, Type, Value } from "./pi.ts";
import { normalizeIdeaKey } from "./tree/fingerprint.ts";
import { parseRecordId, recordId } from "./tree/ids.ts";
import { SHARED_FACT_PAYLOAD_FIELDS } from "./tree/shared-facts.ts";
import type { BlackboardRecord, Tree } from "./tree/types.ts";

// ---------------------------------------------------------------------------
// The §14.12 turn contract (submit_turn_result parameters)
// ---------------------------------------------------------------------------

export const TurnActionSchema = Type.Union([
	Type.Literal("executed"),
	Type.Literal("decomposed"),
	Type.Literal("exhausted"),
	Type.Literal("flag"),
]);

export const ObservationInputSchema = Type.Object({
	summary: Type.String(),
	source: Type.Union([Type.Literal("local"), Type.Literal("remote"), Type.Literal("artifact"), Type.Literal("tool")]),
	target: Type.Optional(Type.String()),
});

/**
 * Fact evidence entry (loose on input, strict on storage): either a record ID
 * already on this tree ("t4/r5" style, visible in the projection), or an
 * inline {quote} carrying a verbatim tool-output excerpt — the engine files
 * each quote as an observation record on the author's tree and cites that
 * fresh record, so stored facts always reference real records.
 */
export const EvidenceRefSchema = Type.Union([
	Type.String({ description: "Record ID already on this tree, e.g. t4/r5 (see the projection)" }),
	Type.Object({
		quote: Type.String({ description: "Verbatim excerpt of the raw tool output that proves the fact" }),
		target: Type.Optional(Type.String({ description: "Optional host:port/URL the quote came from" })),
	}),
]);

export const ClaimInputSchema = Type.Object({
	statement: Type.String(),
	status: Type.Union([
		Type.Literal("proposed"),
		Type.Literal("supported"),
		Type.Literal("verified"),
		Type.Literal("refuted"),
	]),
	evidence: Type.Optional(Type.Array(Type.String())),
	assumptions: Type.Optional(Type.Array(Type.String())),
});

export const IdeaInputSchema = Type.Object({
	title: Type.String(),
	prompt: Type.String(),
	parentStep: Type.String(),
	evidence: Type.Optional(Type.Array(Type.String({ description: "Record IDs supporting a synthesized next step" }))),
	// F26 soft context (optional, never in the fingerprint): the host/host:port
	// this idea works — the engine claims it in the target ledger at spawn.
	target: Type.Optional(Type.String({ description: "Host or host:port this step works (target ledger claim)" })),
	port: Type.Optional(Type.String()),
	purpose: Type.Optional(
		Type.Union([Type.Literal("recon"), Type.Literal("exploit"), Type.Literal("reexplore"), Type.Literal("lateral")]),
	),
});

export const ExhaustionInputSchema = Type.Object({
	blockedAt: Type.String(),
	progress: Type.String(),
	missing: Type.String(),
	tried: Type.Array(Type.Object({ idea: Type.String(), result: Type.String() })),
});

export const SolutionProofInputSchema = Type.Object({
	source: Type.Union([Type.Literal("remote"), Type.Literal("local")]),
	target: Type.Optional(Type.String()),
	command: Type.String(),
	candidateFlag: Type.String(),
	observation: Type.String(),
	// F13 multi-slot mode: the flag1..flagN slot this candidate claims.
	// Optional — a missing slot is not a rejection; the engine/operator
	// assigns it on confirmation.
	slot: Type.Optional(Type.String()),
	// F14 soft context (optional, never gate-checked): where/how the flag
	// was earned — feeds the operator queue and the claimed-surface digest.
	port: Type.Optional(Type.String()),
	service: Type.Optional(Type.String()),
	vuln: Type.Optional(Type.String()),
});

export const SubmitTurnResultSchema = Type.Object({
	action: TurnActionSchema,
	observations: Type.Optional(Type.Array(ObservationInputSchema)),
	claims: Type.Optional(Type.Array(ClaimInputSchema)),
	ideas: Type.Optional(Type.Array(IdeaInputSchema)),
	exhaustion: Type.Optional(ExhaustionInputSchema),
	solutionProof: Type.Optional(SolutionProofInputSchema),
	facts: Type.Optional(
		Type.Array(
			Type.Object(
				{
					factType: Type.String(),
					subject: Type.String(),
					evidence: Type.Array(EvidenceRefSchema),
					asset: Type.Optional(Type.String()),
					address: Type.Optional(Type.String()),
					assetType: Type.Optional(Type.String()),
					port: Type.Optional(Type.Number()),
					protocol: Type.Optional(Type.String()),
					service: Type.Optional(Type.String()),
					version: Type.Optional(Type.String()),
					title: Type.Optional(Type.String()),
					category: Type.Optional(Type.String()),
					status: Type.Optional(Type.String()),
					severity: Type.Optional(Type.String()),
					level: Type.Optional(Type.String()),
					method: Type.Optional(Type.String()),
					from: Type.Optional(Type.String()),
					to: Type.Optional(Type.String()),
					relation: Type.Optional(Type.String()),
					principal: Type.Optional(Type.String()),
					secretType: Type.Optional(Type.String()),
					secretRef: Type.Optional(Type.String()),
					credentialStatus: Type.Optional(Type.String()),
					sessionType: Type.Optional(Type.String()),
					endpoint: Type.Optional(Type.String()),
					credentialId: Type.Optional(Type.String()),
					sessionStatus: Type.Optional(Type.String()),
					// F27 persisted access (factType "access"): how to re-enter.
					accessKind: Type.Optional(Type.String()),
					usage: Type.Optional(Type.String()),
					scriptPath: Type.Optional(Type.String()),
					reentryProven: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		),
	),
});

export type TurnAction = Static<typeof TurnActionSchema>;
export type SubmitTurnResultInput = Static<typeof SubmitTurnResultSchema>;

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

export interface RejectedEntry {
	readonly collection: "observations" | "claims" | "ideas" | "exhaustion" | "solutionProof" | "facts";
	readonly index: number;
	readonly reason: string;
}

export interface NormalizeContext {
	/** The tree the records will be merged into (for ID allocation). */
	readonly tree: Tree;
	/** The authoring agent. */
	readonly author: string;
	/** The author's full lineage (root first, self last). */
	readonly lineage: readonly string[];
	/** Base timestamp; records get now, now+1, ... in collection order. */
	readonly now: number;
}

export type NormalizedTurn =
	| {
			readonly ok: true;
			readonly action: TurnAction;
			readonly records: readonly BlackboardRecord[];
			readonly rejected: readonly RejectedEntry[];
	  }
	| {
			readonly ok: false;
			readonly reason: string;
			readonly rejected: readonly RejectedEntry[];
			readonly action?: TurnAction;
			readonly records: readonly BlackboardRecord[];
	  };

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** F26: the idea-purpose vocabulary (unknown values are dropped, not rejected). */
const IDEA_PURPOSES = new Set(["recon", "exploit", "reexplore", "lateral"]);

function stringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** Next record sequence for a tree (records are t<treeSeq>/r<n>, n from 1). */
function nextRecordSeq(tree: Tree): number {
	let max = 0;
	for (const id of Object.keys(tree.records)) {
		const seq = parseRecordId(id)?.recordSeq;
		if (seq !== undefined && seq > max) max = seq;
	}
	return max + 1;
}

/**
 * Validate raw `submit_turn_result` details and build the record collections.
 * Never throws — untrusted input yields `ok: false` or per-entry rejections.
 */
export function normalizeTurnOutput(raw: unknown, ctx: NormalizeContext): NormalizedTurn {
	const rejected: RejectedEntry[] = [];
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, reason: "turn output is not an object", rejected, records: [] };
	}
	const input = raw as Record<string, unknown>;
	const action = input.action;
	if (action !== "executed" && action !== "decomposed" && action !== "exhausted" && action !== "flag") {
		return { ok: false, reason: `unknown action ${JSON.stringify(action)}`, rejected, records: [] };
	}

	// record IDs share the tree's t<seq> prefix (§10); the seed idea always parses.
	const parsedTreeSeq = parseRecordId(ctx.tree.seedIdea)?.treeSeq;
	if (parsedTreeSeq === undefined) {
		return {
			ok: false,
			reason: `cannot derive tree sequence from seed idea id "${ctx.tree.seedIdea}"`,
			rejected,
			action,
			records: [],
		};
	}
	const treeSeq: number = parsedTreeSeq;
	let nextSeq = nextRecordSeq(ctx.tree);
	let nextTs = ctx.now;
	const records: BlackboardRecord[] = [];

	function makeRecord(
		kind: BlackboardRecord["kind"],
		payload: Record<string, unknown>,
		refs: readonly string[] = [],
	): BlackboardRecord {
		return {
			id: recordId(treeSeq, nextSeq++),
			tree: ctx.tree.root,
			lineage: ctx.lineage,
			author: ctx.author,
			kind,
			ts: nextTs++,
			refs,
			payload,
		};
	}

	// -- observations ----------------------------------------------------------
	if (input.observations !== undefined) {
		if (!Array.isArray(input.observations)) {
			rejected.push({ collection: "observations", index: -1, reason: "observations is not an array" });
		} else {
			input.observations.forEach((entry, index) => {
				const obs = entry as Record<string, unknown>;
				if (typeof entry !== "object" || entry === null || !nonEmpty(obs.summary)) {
					rejected.push({ collection: "observations", index, reason: "observation missing summary" });
					return;
				}
				if (!["local", "remote", "artifact", "tool"].includes(obs.source as string)) {
					rejected.push({ collection: "observations", index, reason: `bad source ${JSON.stringify(obs.source)}` });
					return;
				}
				const payload: Record<string, unknown> = { summary: obs.summary, source: obs.source };
				if (nonEmpty(obs.target)) payload.target = obs.target;
				records.push(makeRecord("observation", payload));
			});
		}
	}

	// -- claims ----------------------------------------------------------------
	if (input.claims !== undefined) {
		if (!Array.isArray(input.claims)) {
			rejected.push({ collection: "claims", index: -1, reason: "claims is not an array" });
		} else {
			input.claims.forEach((entry, index) => {
				const claim = entry as Record<string, unknown>;
				if (typeof entry !== "object" || entry === null || !nonEmpty(claim.statement)) {
					rejected.push({ collection: "claims", index, reason: "claim missing statement" });
					return;
				}
				if (!["proposed", "supported", "verified", "refuted"].includes(claim.status as string)) {
					rejected.push({ collection: "claims", index, reason: `bad status ${JSON.stringify(claim.status)}` });
					return;
				}
				if (claim.evidence !== undefined && !stringArray(claim.evidence)) {
					rejected.push({ collection: "claims", index, reason: "evidence must be a string array" });
					return;
				}
				if (claim.assumptions !== undefined && !stringArray(claim.assumptions)) {
					rejected.push({ collection: "claims", index, reason: "assumptions must be a string array" });
					return;
				}
				const payload: Record<string, unknown> = { statement: claim.statement, status: claim.status };
				if (claim.assumptions) payload.assumptions = claim.assumptions;
				records.push(makeRecord("claim", payload, (claim.evidence as string[] | undefined) ?? []));
			});
		}
	}

	// -- ideas (fingerprint is computed HERE, never trusted from the agent) ----
	const validIdeaCount = { count: 0 };
	if (input.ideas !== undefined) {
		if (!Array.isArray(input.ideas)) {
			rejected.push({ collection: "ideas", index: -1, reason: "ideas is not an array" });
		} else {
			input.ideas.forEach((entry, index) => {
				const idea = entry as Record<string, unknown>;
				if (
					typeof entry !== "object" ||
					entry === null ||
					!nonEmpty(idea.title) ||
					!nonEmpty(idea.prompt) ||
					!nonEmpty(idea.parentStep)
				) {
					rejected.push({
						collection: "ideas",
						index,
						reason: "idea needs non-empty title, prompt and parentStep",
					});
					return;
				}
				if (idea.evidence !== undefined && !stringArray(idea.evidence)) {
					rejected.push({ collection: "ideas", index, reason: "idea evidence must be a string array" });
					return;
				}
				validIdeaCount.count++;
				// F26 soft context: trimmed passthrough, never in the
				// fingerprint; an unknown purpose is dropped, not rejected.
				const soft: Record<string, string> = {};
				if (nonEmpty(idea.target)) soft.target = (idea.target as string).trim();
				if (nonEmpty(idea.port)) soft.port = (idea.port as string).trim();
				if (typeof idea.purpose === "string" && IDEA_PURPOSES.has(idea.purpose)) soft.purpose = idea.purpose;
				records.push(
					makeRecord(
						"idea",
						{
							title: idea.title,
							prompt: idea.prompt,
							parentStep: idea.parentStep,
							fingerprint: normalizeIdeaKey(idea.title + idea.prompt),
							status: "alive",
							...soft,
						},
						(idea.evidence as string[] | undefined) ?? [],
					),
				);
			});
		}
	}

	// -- exhaustion (§5.1: all four fields mandatory) --------------------------
	let exhaustionValid = false;
	if (input.exhaustion !== undefined) {
		const ex = input.exhaustion as Record<string, unknown>;
		const fieldsOk =
			typeof input.exhaustion === "object" &&
			input.exhaustion !== null &&
			nonEmpty(ex.blockedAt) &&
			nonEmpty(ex.progress) &&
			nonEmpty(ex.missing);
		const triedOk =
			Array.isArray(ex?.tried) &&
			(ex.tried as unknown[]).every(
				(t) =>
					typeof t === "object" &&
					t !== null &&
					nonEmpty((t as Record<string, unknown>).idea) &&
					typeof (t as Record<string, unknown>).result === "string",
			);
		if (!fieldsOk || !triedOk) {
			rejected.push({ collection: "exhaustion", index: 0, reason: "exhaustion missing mandatory fields (§5.1)" });
		} else {
			exhaustionValid = true;
			records.push(
				makeRecord("exhaustion", {
					blockedAt: ex.blockedAt,
					progress: ex.progress,
					missing: ex.missing,
					tried: (ex.tried as { idea: string; result: string }[]).map((t) => ({ idea: t.idea, result: t.result })),
				}),
			);
		}
	}

	// -- globally shareable structured facts ----------------------------------
	if (input.facts !== undefined) {
		if (!Array.isArray(input.facts)) {
			rejected.push({ collection: "facts", index: -1, reason: "facts is not an array" });
		} else {
			input.facts.forEach((entry, index) => {
				if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
					rejected.push({ collection: "facts", index, reason: "fact is not an object" });
					return;
				}
				const fact = entry as Record<string, unknown>;
				if (!Array.isArray(fact.evidence) || fact.evidence.length === 0) {
					rejected.push({
						collection: "facts",
						index,
						reason: "fact requires evidence (record IDs or {quote} entries)",
					});
					return;
				}
				// F27: surface the access-fact contract BEFORE the evidence loop
				// files quote observations — a rejected fact must not leave orphan
				// records behind. The agent gets the rejection text and can
				// correct in the same turn.
				if (fact.factType === "access" && (!nonEmpty(fact.usage) || !nonEmpty(fact.accessKind))) {
					rejected.push({
						collection: "facts",
						index,
						reason:
							'access fact requires usage (exact re-entry command/URL/script) and accessKind ("ssh-key"/"webshell"/"creds"/"exploit-rerun"/"other") — set reentryProven: true only after you actually re-entered',
					});
					return;
				}
				// Loose on input: resolve each entry to a record ID. Strings pass
				// through (merge.ts checks they exist on the tree); {quote} entries
				// are filed as observation records right here — the fact then cites
				// the fresh record, so stored evidence is always a real record.
				const refs: string[] = [];
				let badEvidence: string | undefined;
				for (const item of fact.evidence) {
					if (typeof item === "string") {
						if (!nonEmpty(item)) {
							badEvidence = "evidence record IDs must be non-empty strings";
							break;
						}
						refs.push(item);
						continue;
					}
					if (typeof item === "object" && item !== null && !Array.isArray(item)) {
						const quote = (item as Record<string, unknown>).quote;
						const quoteTarget = (item as Record<string, unknown>).target;
						if (!nonEmpty(quote)) {
							badEvidence = 'quote evidence needs a non-empty "quote" string (verbatim tool output)';
							break;
						}
						const payload: Record<string, unknown> = { summary: quote, source: "tool" };
						if (nonEmpty(quoteTarget)) payload.target = quoteTarget;
						const observation = makeRecord("observation", payload);
						records.push(observation);
						refs.push(observation.id);
						continue;
					}
					badEvidence = "evidence entries must be record IDs (strings) or {quote} objects";
					break;
				}
				if (badEvidence !== undefined) {
					rejected.push({ collection: "facts", index, reason: badEvidence });
					return;
				}
				const allowed = new Set<string>(["evidence", ...SHARED_FACT_PAYLOAD_FIELDS]);
				const unsupported = Object.keys(fact).filter((key) => !allowed.has(key));
				if (unsupported.length > 0) {
					rejected.push({
						collection: "facts",
						index,
						reason: `fact contains unsupported fields: ${unsupported.sort().join(", ")}`,
					});
					return;
				}
				const payload: Record<string, unknown> = {};
				for (const key of SHARED_FACT_PAYLOAD_FIELDS) {
					if (fact[key] !== undefined) payload[key] = fact[key];
				}
				records.push(makeRecord("fact", payload, refs));
			});
		}
	}

	// -- solutionProof (§6) ----------------------------------------------------
	let proofValid = false;
	if (input.solutionProof !== undefined) {
		const proof = input.solutionProof as Record<string, unknown>;
		const okShape =
			typeof input.solutionProof === "object" &&
			input.solutionProof !== null &&
			(proof.source === "remote" || proof.source === "local") &&
			(proof.source !== "remote" || nonEmpty(proof.target)) &&
			nonEmpty(proof.command) &&
			nonEmpty(proof.candidateFlag) &&
			nonEmpty(proof.observation);
		if (!okShape) {
			rejected.push({ collection: "solutionProof", index: 0, reason: "solutionProof missing proof fields (§6)" });
		} else {
			proofValid = true;
			// The flag record references a matching local or remote observation.
			const observation = makeRecord("observation", {
				summary: proof.observation,
				source: proof.source,
				...(nonEmpty(proof.target) ? { target: proof.target } : {}),
			});
			records.push(observation);
			records.push(
				makeRecord(
					"flag",
					{
						status: "candidate",
						source: proof.source,
						...(nonEmpty(proof.target) ? { target: proof.target } : {}),
						command: proof.command,
						candidateFlag: proof.candidateFlag,
						observation: proof.observation,
						// F13: a declared slot passes through (no shape gate) — the
						// engine validates it against the flag1..flagN slots.
						...(nonEmpty(proof.slot) ? { slot: proof.slot } : {}),
						// F14: soft context passes through the same way.
						...(nonEmpty(proof.port) ? { port: proof.port } : {}),
						...(nonEmpty(proof.service) ? { service: proof.service } : {}),
						...(nonEmpty(proof.vuln) ? { vuln: proof.vuln } : {}),
					},
					[observation.id],
				),
			);
		}
	}

	// -- action payload requirements -------------------------------------------
	if (action === "decomposed" && validIdeaCount.count === 0) {
		return { ok: false, reason: 'action "decomposed" without a single valid idea', rejected, action, records };
	}
	if (action === "exhausted" && !exhaustionValid) {
		return {
			ok: false,
			reason: 'action "exhausted" without a valid four-field exhaustion payload (§5.1)',
			rejected,
			action,
			records,
		};
	}
	if (action === "flag" && !proofValid) {
		return {
			ok: false,
			reason: 'action "flag" without a valid solutionProof payload (§6)',
			rejected,
			action,
			records,
		};
	}
	return { ok: true, action, records, rejected };
}

/** TypeBox-level check of the raw tool details (defense in depth; the
 * normalizer above is the real gate). */
export function isSchemaValid(raw: unknown): boolean {
	return Value.Check(SubmitTurnResultSchema, raw);
}

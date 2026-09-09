/**
 * flag.ts — the local/remote flag proof standard (§6), stage one of the
 * §14.9/F12 two-stage gate (deterministic gate → operator confirmation).
 *
 * A flag passes the deterministic gate only when its proof source matches the
 * challenge mode, the candidate is not a placeholder, the candidate matches
 * the optional scope flag template (§6.1, anchored full match), and its
 * referenced observation carries the same flag.
 */

import type { BlackboardRecord } from "./types.ts";

const PLACEHOLDER_WORDS = [
	"placeholder",
	"example",
	"sample",
	"dummy",
	"fake",
	"test",
	"local",
	"yourflag",
	"flaghere",
	"redacted",
	"insert",
	"changeme",
	"unknown",
	"todo",
];

/**
 * True when the candidate looks like a placeholder or a local-lab stand-in
 * rather than a real flag: placeholder vocabulary (test/example/fake/...),
 * template bodies (`flag{...}`, `CTF{<flag>}`, `flag{xxxx}`), or empty input.
 */
export function isLocalPlaceholderFlag(candidate: string): boolean {
	if (typeof candidate !== "string") return true;
	const trimmed = candidate.trim();
	if (trimmed.length === 0) return true;
	// compact lowercase form with separators removed catches your_flag / flag-here / YourFlag
	const compact = trimmed.toLowerCase().replace(/[\s_-]+/g, "");
	if (PLACEHOLDER_WORDS.some((word) => compact.includes(word))) return true;
	// template bodies: flag{...}, CTF{<flag>}, flag{xxxx}, flag{???}, flag{***}
	const body = /^[a-z0-9_]*\{(.+)\}$/i.exec(trimmed)?.[1];
	if (body !== undefined && (/^[x*?.<>\s-]+$/i.test(body) || /[<>]/.test(body))) return true;
	return false;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * The §6 acceptance standard as a failure reason: undefined when the proof
 * passes, otherwise a short phrase naming the failed check (surfaced in the
 * engine's gate-failure event, §14.9/F12). `payload` is the flag record's
 * payload (status/target/command/candidateFlag[/observation]); `observation`
 * is the matching observation record carrying the same flag in remote output.
 * `flagTemplate` (§6.1) is an optional scope regex; the candidate must match
 * it anchored (`^(?:template)$`) — a template that does not compile counts
 * as a mismatch.
 */
export function flagProofProblem(
	payload: Record<string, unknown>,
	observation: BlackboardRecord | undefined,
	expectedSource: "local" | "remote",
	flagTemplate?: string,
): string | undefined {
	if (payload.status !== "candidate") return 'status is not "candidate"';
	if (payload.source !== expectedSource) return `proof source is not "${expectedSource}"`;
	const candidate = payload.candidateFlag;
	if (!isNonEmptyString(candidate)) return "candidateFlag is empty";
	if (isLocalPlaceholderFlag(candidate)) return "candidateFlag looks like a placeholder";
	if (flagTemplate !== undefined) {
		let anchored: RegExp;
		try {
			anchored = new RegExp(`^(?:${flagTemplate})$`);
		} catch {
			return `the scope flag template /${flagTemplate}/ does not compile`;
		}
		if (!anchored.test(candidate)) return `candidateFlag does not match the flag template /${flagTemplate}/`;
	}
	if (expectedSource === "remote" && !isNonEmptyString(payload.target)) return "target is missing for a remote proof";
	if (!isNonEmptyString(payload.command)) return "the executed command is missing";
	if (!observation || observation.kind !== "observation") return "no matching observation record";
	const observationPayload = observation.payload as { source?: unknown; summary?: unknown };
	if (observationPayload.source !== expectedSource) return `the observation source is not "${expectedSource}"`;
	if (!isNonEmptyString(observationPayload.summary) || !observationPayload.summary.includes(candidate)) {
		return "the observation does not carry the candidate flag";
	}
	// top-level and nested flags in agreement (§6)
	if (payload.observation !== undefined) {
		if (!isNonEmptyString(payload.observation) || !payload.observation.includes(candidate)) {
			return "the nested observation disagrees with candidateFlag";
		}
	}
	return undefined;
}

/**
 * The §6 acceptance standard. `payload` is the flag record's payload
 * (status/target/command/candidateFlag[/observation]); `observation` is the
 * matching observation record carrying the same flag in remote output.
 */
export function verifiedFlagProof(
	payload: Record<string, unknown>,
	observation: BlackboardRecord | undefined,
	expectedSource: "local" | "remote",
	flagTemplate?: string,
): boolean {
	return flagProofProblem(payload, observation, expectedSource, flagTemplate) === undefined;
}

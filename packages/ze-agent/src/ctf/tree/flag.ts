/**
 * flag.ts — the remote-flag proof standard (§6).
 *
 * A flag is only accepted as `verifiedRemoteFlag`: a verified remote exploit
 * record, a non-placeholder candidate flag, the remote target, the executed
 * command, and a matching `remote` observation containing the same flag, with
 * top-level and nested flags in agreement. Local placeholder flags stay in
 * local-lab records and never qualify.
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
 * The §6 acceptance standard. `payload` is the flag record's payload
 * (status/target/command/candidateFlag[/observation]); `observation` is the
 * matching observation record carrying the same flag in remote output.
 */
export function verifiedRemoteFlag(
	payload: Record<string, unknown>,
	observation: BlackboardRecord | undefined,
): boolean {
	if (payload.status !== "verified") return false;
	if (!isNonEmptyString(payload.candidateFlag) || isLocalPlaceholderFlag(payload.candidateFlag)) return false;
	if (!isNonEmptyString(payload.target)) return false;
	if (!isNonEmptyString(payload.command)) return false;
	if (!observation || observation.kind !== "observation") return false;
	const observationPayload = observation.payload as { source?: unknown; summary?: unknown };
	if (observationPayload.source !== "remote") return false;
	if (!isNonEmptyString(observationPayload.summary) || !observationPayload.summary.includes(payload.candidateFlag)) {
		return false;
	}
	// top-level and nested flags in agreement (§6)
	if (payload.observation !== undefined) {
		if (!isNonEmptyString(payload.observation) || !payload.observation.includes(payload.candidateFlag)) return false;
	}
	return true;
}

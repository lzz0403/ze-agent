/**
 * paths.ts — run-directory confinement (§14.24, §17).
 *
 * Every artifact the orchestrator writes lives under `<worktree>/.ctf/<runID>/`.
 * `safeArtifactPath` validates that a candidate path resolves INSIDE the run
 * directory and returns the normalized absolute path; anything escaping
 * (`../..`, absolute paths elsewhere, drive changes) is rejected.
 */

import { resolve, sep } from "node:path";

/**
 * Resolve `candidate` against `runDir` and require confinement.
 * Throws on escape; returns the absolute, normalized path on success.
 * Comparison is case-insensitive on Windows (NTFS).
 */
export function safeArtifactPath(runDir: string, candidate: string): string {
	if (candidate.includes("\0")) throw new Error(`safeArtifactPath: NUL byte in path "${candidate}"`);
	const root = resolve(runDir);
	const resolved = resolve(root, candidate);
	const windows = process.platform === "win32";
	const rootCmp = windows ? root.toLowerCase() : root;
	const resolvedCmp = windows ? resolved.toLowerCase() : resolved;
	if (resolvedCmp !== rootCmp && !resolvedCmp.startsWith(rootCmp + sep)) {
		throw new Error(`safeArtifactPath: "${candidate}" escapes the run directory "${root}"`);
	}
	return resolved;
}

/**
 * fingerprint.ts — idea fingerprinting (§10, §13.2).
 *
 * `normalizeIdeaKey(title + prompt)` produces the per-tree dedup key for idea
 * records. Equivalence classes that must collide: case, spacing, and
 * punctuation variants of the same idea; materially different ideas must not.
 * Scope is per tree — the same fingerprint may exist on different trees (§14.20).
 */

/**
 * NFKC → lowercase → punctuation to spaces → collapse whitespace → trim.
 * Replacing punctuation with spaces (not deleting) keeps word boundaries:
 * "error-based injection" and "error based injection" collide, while
 * "errorbased" stays distinct.
 */
export function normalizeIdeaKey(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\p{P}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

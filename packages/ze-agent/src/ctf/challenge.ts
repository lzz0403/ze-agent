export const CHALLENGE_CATEGORIES = ["web", "pwn", "re", "crypto", "misc", "pentest"] as const;

export type ChallengeCategory = (typeof CHALLENGE_CATEGORIES)[number];

export function isChallengeCategory(value: string): value is ChallengeCategory {
	return CHALLENGE_CATEGORIES.some((category) => category === value);
}

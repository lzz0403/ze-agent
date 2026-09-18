import type { ChallengeCategory } from "../challenge.ts";

export interface PlatformCategoryHints {
	readonly flagCount?: number;
}

const PENETRATION_CHAIN =
	/(?:pentest|渗透|多阶段|multi[-_ ]?stage|内网|横向|lateral|pivot|foothold|initial[-_ ]?access)/i;

/**
 * The platform has no category field, so classify from the stable code and
 * description. A platform challenge declaring more than one flag is treated
 * as a penetration campaign by default, even when its entry technology is web.
 */
export function mapPlatformCategory(name: string, hints: PlatformCategoryHints = {}): ChallengeCategory {
	const normalized = name.trim().toLowerCase();
	if ((hints.flagCount ?? 0) > 1 || PENETRATION_CHAIN.test(normalized)) return "pentest";
	if (normalized.includes("web")) return "web";
	if (normalized.includes("pwn") || normalized.includes("binary")) return "pwn";
	if (normalized.includes("reverse") || normalized === "re" || normalized.includes("逆向")) return "re";
	if (normalized.includes("crypto") || normalized.includes("密码")) return "crypto";
	return "misc";
}

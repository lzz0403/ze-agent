import type { ChallengeCategory } from "../challenge.ts";

export function mapPlatformCategory(name: string): ChallengeCategory {
	const normalized = name.trim().toLowerCase();
	if (normalized.includes("web")) return "web";
	if (normalized.includes("pwn") || normalized.includes("binary")) return "pwn";
	if (normalized.includes("reverse") || normalized === "re" || normalized.includes("逆向")) return "re";
	if (normalized.includes("crypto") || normalized.includes("密码")) return "crypto";
	if (normalized.includes("pentest") || normalized.includes("渗透")) return "pentest";
	return "misc";
}

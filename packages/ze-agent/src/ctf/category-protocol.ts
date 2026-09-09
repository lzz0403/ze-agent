import type { ChallengeCategory } from "./challenge.ts";
import type { ConfirmedScope } from "./intake.ts";

export interface CategoryProtocol {
	readonly category: ChallengeCategory;
	readonly proofSource: "local" | "remote";
	readonly doctrine: readonly string[];
	readonly recommendedSkills: readonly string[];
}

const DOCTRINE: Record<ChallengeCategory, readonly string[]> = {
	web: [
		"Map routes, parameters, identities, and trust boundaries before exploitation.",
		"Preserve request/response proof for every finding.",
	],
	pwn: [
		"Fingerprint architecture and mitigations before exploit construction.",
		"Separate crash control, instruction control, and flag retrieval evidence.",
	],
	re: [
		"Establish file format, architecture, and observable behavior first.",
		"Keep static-analysis claims tied to disassembly or executable traces.",
	],
	crypto: [
		"State the primitive, oracle, and attacker capability explicitly.",
		"Validate algebraic assumptions with reproducible local checks.",
	],
	misc: [
		"Identify the actual artifact/protocol class before choosing tools.",
		"Prefer reversible transformations and preserve source artifacts.",
	],
	pentest: [
		"Maintain asset, service, access, credential, session, and route state as the campaign evolves.",
		"Treat foothold, privilege escalation, and lateral movement as separate proof stages.",
	],
};

const SKILLS: Record<ChallengeCategory, readonly string[]> = {
	web: ["web-enumeration", "web-exploitation"],
	pwn: ["binary-exploitation"],
	re: ["reverse-engineering"],
	crypto: ["cryptanalysis"],
	misc: ["forensics"],
	pentest: ["network-enumeration", "web-enumeration", "privilege-escalation", "lateral-movement"],
};

export function categoryProtocol(scope: ConfirmedScope): CategoryProtocol {
	const inherentlyRemote = scope.category === "web" || scope.category === "pwn" || scope.category === "pentest";
	return {
		category: scope.category,
		proofSource: inherentlyRemote && scope.target !== undefined ? "remote" : "local",
		doctrine: DOCTRINE[scope.category],
		recommendedSkills: SKILLS[scope.category],
	};
}

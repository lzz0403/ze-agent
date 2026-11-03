import { categoryProtocol } from "./category-protocol.ts";
import type { ConfirmedScope } from "./intake.ts";
import type { Skill } from "./pi.ts";

const MISC_SPECIALISTS: readonly { name: string; pattern: RegExp }[] = [
	{
		name: "ctf-ai-ml",
		pattern: /\b(?:ai|ml|llm|machine learning|neural network|prompt injection|lora)\b|机器学习|神经网络|提示注入/i,
	},
	{ name: "ctf-malware", pattern: /\b(?:malware|ransomware|trojan|virus|c2|yara)\b|恶意软件|木马|病毒/i },
	{ name: "ctf-osint", pattern: /\b(?:osint|geolocation|social media|wayback|whois)\b|开源情报|地理定位|社交媒体/i },
	{
		name: "ctf-forensics",
		pattern:
			/\b(?:forensics?|pcap|memory dump|disk image|steganography|volatility|wireshark)\b|取证|流量包|内存镜像|隐写/i,
	},
];

const CORE_SKILLS = new Set([
	"ctf-web",
	"ctf-pwn",
	"ctf-reverse",
	"ctf-crypto",
	"ctf-misc",
	"web-pentest",
	"ctf-writeup",
	"ctf-sandbox",
	...MISC_SPECIALISTS.map(({ name }) => name),
]);
const COMMON_WORDS = new Set([
	"and",
	"attack",
	"challenge",
	"ctf",
	"for",
	"from",
	"into",
	"solve",
	"skill",
	"target",
	"the",
	"this",
	"use",
	"using",
	"web",
	"with",
]);

function keywords(text: string): Set<string> {
	return new Set(
		(text.toLowerCase().match(/[a-z][a-z0-9]+/g) ?? []).filter((word) => word.length >= 3 && !COMMON_WORDS.has(word)),
	);
}

/** Select a small, relevant starting playbook from the confirmed challenge shape. */
export function selectInitialSkills(scope: ConfirmedScope, available: readonly Skill[]): Skill[] {
	const byName = new Map(available.map((skill) => [skill.name, skill]));
	const challengeWords = keywords(scope.description);
	const specific = available
		.filter((skill) => !CORE_SKILLS.has(skill.name))
		.map((skill) => {
			const nameHits = [...keywords(skill.name)].filter((word) => challengeWords.has(word)).length;
			const descriptionHits = [...keywords(skill.description)].filter((word) => challengeWords.has(word)).length;
			return { skill, score: nameHits * 3 + descriptionHits, matched: nameHits > 0 || descriptionHits >= 2 };
		})
		.filter((entry) => entry.matched)
		.sort((left, right) => right.score - left.score)[0]?.skill;
	const preferred =
		scope.category === "misc"
			? MISC_SPECIALISTS.filter(({ pattern }) => pattern.test(scope.description)).map(({ name }) => name)
			: [];
	const specialistMatches = preferred.flatMap((name) => {
		const skill = byName.get(name);
		return skill === undefined ? [] : [skill];
	});
	const categoryMatches = categoryProtocol(scope).recommendedSkills.flatMap((name) => {
		const skill = byName.get(name);
		return skill === undefined ? [] : [skill];
	});
	return [
		...(specific === undefined ? [] : [specific]),
		...(specialistMatches.length > 0 ? specialistMatches : categoryMatches),
	].slice(0, 2);
}

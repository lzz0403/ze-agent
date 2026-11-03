import { describe, expect, it } from "vitest";
import type { ChallengeCategory } from "../../src/ctf/challenge.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import type { Skill } from "../../src/ctf/pi.ts";
import { mainAgentSystemPrompt, primarySolverSystemPrompt, treeAgentSystemPrompt } from "../../src/ctf/prompts.ts";
import { selectInitialSkills } from "../../src/ctf/skill-routing.ts";

function scope(category: ChallengeCategory, description: string): ConfirmedScope {
	return { category, description, allowed: [], constraints: [] };
}

function skill(name: string): Skill {
	return {
		name,
		description: `${name} playbook`,
		content: `${name} instructions`,
		filePath: `/skills/${name}/SKILL.md`,
	};
}

describe("initial skill routing", () => {
	it.each([
		["web", "ctf-web"],
		["pwn", "ctf-pwn"],
		["re", "ctf-reverse"],
		["crypto", "ctf-crypto"],
		["pentest", "web-pentest"],
	] as const)("selects %s's relevant skill", (category, expected) => {
		const available = [skill("hatch-pet"), skill(expected), skill("ctf-writeup")];
		expect(
			selectInitialSkills(scope(category, "Solve this challenge"), available).map((entry) => entry.name),
		).toEqual([expected]);
	});

	it("uses the actual misc artifact type before the generic playbook", () => {
		const available = [skill("ctf-misc"), skill("ctf-forensics"), skill("ctf-ai-ml")];
		expect(selectInitialSkills(scope("misc", "Analyze this PCAP traffic capture"), available)).toEqual([
			available[1],
		]);
		expect(selectInitialSkills(scope("misc", "Solve this encoding puzzle"), available)).toEqual([available[0]]);
	});

	it("starts without loading a skill when none matches", () => {
		expect(selectInitialSkills(scope("pwn", "Exploit the binary"), [skill("hatch-pet")])).toEqual([]);
		expect(
			primarySolverSystemPrompt({
				agentID: "t1/a0",
				lineage: ["t1/a0"],
				scope: scope("pwn", "Exploit the binary"),
				skills: [skill("hatch-pet")],
			}),
		).toContain("Begin solving directly");
	});

	it("selects a specifically relevant user skill alongside the category skill", () => {
		const specialized = {
			...skill("web-sqli"),
			description: "SQL injection techniques for login flows",
		};
		const general = skill("ctf-web");
		expect(
			selectInitialSkills(scope("web", "Find the SQL injection in the login flow"), [
				skill("hatch-pet"),
				general,
				specialized,
			]),
		).toEqual([specialized, general]);
	});

	it("preloads only selected instructions into solver prompts", () => {
		const selected = skill("ctf-web");
		const context = {
			agentID: "t1/a0",
			lineage: ["t1/a0"],
			scope: scope("web", "Inspect the web service"),
			skills: [selected, skill("hatch-pet")],
			preloadedSkills: [selected],
		};
		for (const prompt of [treeAgentSystemPrompt(context), primarySolverSystemPrompt(context)]) {
			expect(prompt).toContain('<skill name="ctf-web"');
			expect(prompt).toContain("ctf-web instructions");
			expect(prompt).not.toContain('<skill name="hatch-pet"');
		}
		const main = mainAgentSystemPrompt(context.scope, context.skills, undefined, false, false, [selected]);
		expect(main).toContain('<skill name="ctf-web"');
		expect(main).not.toContain('<skill name="hatch-pet"');
	});
});

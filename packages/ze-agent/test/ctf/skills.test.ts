/**
 * skills.test.ts — user skill library discovery tests (§13.7, §16/F2).
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverUserSkills, getUserSkillsDir } from "../../src/ctf/skills.ts";

let skillsDir: string;

beforeEach(async () => {
	skillsDir = await mkdtemp(join(tmpdir(), "ze-f2-skills-"));
});

afterEach(async () => {
	await rm(skillsDir, { recursive: true, force: true });
});

async function dropSkill(dir: string, frontmatter: string, body = "skill body\n"): Promise<void> {
	await mkdir(join(skillsDir, dir), { recursive: true });
	await writeFile(join(skillsDir, dir, "SKILL.md"), `---\n${frontmatter}\n---\n${body}`, "utf8");
}

describe("discoverUserSkills (§13.7)", () => {
	it("discovers a skill dropped into the library directory", async () => {
		await dropSkill("web-sqli", "name: web-sqli\ndescription: SQL injection tradecraft");
		const { skills, diagnostics } = await discoverUserSkills(skillsDir);

		expect(diagnostics).toEqual([]);
		expect(skills).toHaveLength(1);
		expect(skills[0].name).toBe("web-sqli");
		expect(skills[0].description).toBe("SQL injection tradecraft");
		expect(skills[0].content).toContain("skill body");
		expect(skills[0].filePath).toContain("web-sqli");
	});

	it("discovers multiple skills across directories", async () => {
		await dropSkill("web-sqli", "name: web-sqli\ndescription: sqli");
		await dropSkill("ad-kerberoast", "name: ad-kerberoast\ndescription: roast");
		const { skills } = await discoverUserSkills(skillsDir);
		expect(skills.map((s) => s.name).sort()).toEqual(["ad-kerberoast", "web-sqli"]);
	});

	it("a missing library directory is not an error (the library is optional)", async () => {
		const { skills, diagnostics } = await discoverUserSkills(join(skillsDir, "does-not-exist"));
		expect(skills).toEqual([]);
		expect(diagnostics).toEqual([]);
	});

	it("surfaces diagnostics for malformed skills without failing discovery", async () => {
		await dropSkill("web-sqli", "name: different-name\ndescription: name must match the directory");
		await dropSkill("no-description", "name: no-description");
		const { skills, diagnostics } = await discoverUserSkills(skillsDir);

		const messages = diagnostics.map((d) => d.message);
		expect(messages.some((m) => m.includes("does not match parent directory"))).toBe(true);
		expect(messages.some((m) => m.includes("description is required"))).toBe(true);
		// the name-mismatched skill still loads (it has a description); the
		// description-less one does not
		expect(skills.map((s) => s.name)).toEqual(["different-name"]);
		expect(diagnostics.every((d) => d.source === "user")).toBe(true);
	});
});

describe("getUserSkillsDir", () => {
	it("points at ~/.ze-agent/skills/", () => {
		expect(getUserSkillsDir().replace(/\\/g, "/")).toMatch(/\.ze-agent\/skills$/);
	});
});

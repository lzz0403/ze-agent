/**
 * skills.test.ts — two-layer skill library discovery tests (§13.7, §16/F2).
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverSkills, getBundledSkillsDir, getUserSkillsDir, syncBundledSkills } from "../../src/ctf/skills.ts";
import { EMBEDDED_SKILLS } from "../../src/ctf/skills-embedded.ts";

let skillsDir: string;
let bundledDir: string;

beforeEach(async () => {
	skillsDir = await mkdtemp(join(tmpdir(), "ze-f2-skills-"));
	bundledDir = await mkdtemp(join(tmpdir(), "ze-f2-bundled-"));
});

afterEach(async () => {
	await rm(skillsDir, { recursive: true, force: true });
	await rm(bundledDir, { recursive: true, force: true });
});

async function dropSkill(dir: string, frontmatter: string, body = "skill body\n"): Promise<void> {
	await mkdir(join(skillsDir, dir), { recursive: true });
	await writeFile(join(skillsDir, dir, "SKILL.md"), `---\n${frontmatter}\n---\n${body}`, "utf8");
}

const BUNDLED_NAMES = [
	"ban-evasion",
	"binary-exploitation",
	"bruteforce-discipline",
	"cryptanalysis",
	"ctf-web",
	"forensics",
	"lateral-movement",
	"network-enumeration",
	"platform-dasctf",
	"privilege-escalation",
	"re-unicorn-emulation",
	"reverse-engineering",
	"web-enumeration",
	"web-exploitation",
];

describe("discoverSkills (§13.7)", () => {
	it("creates a missing bundled-cache root recursively", async () => {
		const missing = join(bundledDir, "missing-parent", "skills-bundled");
		await syncBundledSkills(missing);
		expect(await readFile(join(missing, "ctf-web", "SKILL.md"), "utf8")).toBe(EMBEDDED_SKILLS["ctf-web/SKILL.md"]);
	});

	it("discovers a skill dropped into the user library directory", async () => {
		await dropSkill("web-sqli", "name: web-sqli\ndescription: SQL injection tradecraft");
		const { skills, diagnostics } = await discoverSkills(skillsDir, bundledDir);

		expect(diagnostics).toEqual([]);
		const skill = skills.find((s) => s.name === "web-sqli");
		expect(skill?.description).toBe("SQL injection tradecraft");
		expect(skill?.content).toContain("skill body");
		expect(skill?.filePath).toContain("web-sqli");
	});

	it("discovers multiple skills across directories", async () => {
		await dropSkill("web-sqli", "name: web-sqli\ndescription: sqli");
		await dropSkill("ad-kerberoast", "name: ad-kerberoast\ndescription: roast");
		const { skills } = await discoverSkills(skillsDir, bundledDir);
		const names = skills.map((s) => s.name);
		expect(names).toContain("web-sqli");
		expect(names).toContain("ad-kerberoast");
	});

	it("a missing user directory is not an error — the bundled base still loads", async () => {
		const { skills, diagnostics } = await discoverSkills(join(skillsDir, "does-not-exist"), bundledDir);
		expect(skills.map((s) => s.name).sort()).toEqual(BUNDLED_NAMES);
		expect(diagnostics).toEqual([]);
	});

	it("a same-named user skill overrides the bundled one", async () => {
		await dropSkill("ctf-web", "name: ctf-web\ndescription: user override version");
		const { skills, diagnostics } = await discoverSkills(skillsDir, bundledDir);

		expect(diagnostics).toEqual([]);
		expect(skills.map((s) => s.name).sort()).toEqual(BUNDLED_NAMES);
		expect(skills.find((s) => s.name === "ctf-web")?.description).toBe("user override version");
	});

	it("fully rewrites the bundled cache on every discovery (tampering is reverted)", async () => {
		await discoverSkills(skillsDir, bundledDir);
		const target = join(bundledDir, "ctf-web", "SKILL.md");
		await writeFile(target, "tampered", "utf8");

		await discoverSkills(skillsDir, bundledDir);
		expect(await readFile(target, "utf8")).toBe(EMBEDDED_SKILLS["ctf-web/SKILL.md"]);
	});

	it("surfaces diagnostics for malformed skills without failing discovery", async () => {
		await dropSkill("web-sqli", "name: different-name\ndescription: name must match the directory");
		await dropSkill("no-description", "name: no-description");
		const { skills, diagnostics } = await discoverSkills(skillsDir, bundledDir);

		const messages = diagnostics.map((d) => d.message);
		expect(messages.some((m) => m.includes("does not match parent directory"))).toBe(true);
		expect(messages.some((m) => m.includes("description is required"))).toBe(true);
		// the name-mismatched skill still loads (it has a description); the
		// description-less one does not
		expect(skills.map((s) => s.name)).toContain("different-name");
		expect(diagnostics.every((d) => d.source === "user")).toBe(true);
	});
});

describe("getUserSkillsDir", () => {
	it("points at ~/.ze-agent/skills/", () => {
		expect(getUserSkillsDir().replace(/\\/g, "/")).toMatch(/\.ze-agent\/skills$/);
	});
});

describe("getBundledSkillsDir", () => {
	it("points at ~/.ze-agent/skills-bundled/ (cache, next to the user library)", () => {
		expect(getBundledSkillsDir().replace(/\\/g, "/")).toMatch(/\.ze-agent\/skills-bundled$/);
	});
});

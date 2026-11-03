import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunnerToolContext } from "../../src/ctf/agent-runner.ts";
import { createLoadSkillTool } from "../../src/ctf/agent-runner.ts";

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("load_skill attachments", () => {
	it("reads a referenced file while rejecting paths outside the skill directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "ze-skill-attachment-"));
		roots.push(root);
		const skillDir = join(root, "ctf-web");
		await mkdir(skillDir);
		await writeFile(join(skillDir, "SKILL.md"), "main skill", "utf8");
		await writeFile(join(skillDir, "sql-injection.md"), "SQL attachment", "utf8");
		await writeFile(join(root, "outside.md"), "outside", "utf8");
		const context = {
			skills: [
				{
					name: "ctf-web",
					description: "Web playbook",
					content: "main skill",
					filePath: join(skillDir, "SKILL.md"),
				},
			],
		} as unknown as RunnerToolContext;
		const tool = createLoadSkillTool();
		const result = await tool.execute(
			"call-1",
			{ name: "ctf-web", path: "sql-injection.md" },
			undefined,
			undefined,
			context,
		);
		expect(JSON.stringify(result.content)).toContain("SQL attachment");
		await expect(
			tool.execute("call-2", { name: "ctf-web", path: "../outside.md" }, undefined, undefined, context),
		).rejects.toThrow("escapes");
	});
});

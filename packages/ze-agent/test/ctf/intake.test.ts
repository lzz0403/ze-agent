/**
 * intake.test.ts — collect → confirm → run state machine tests (§16/F2).
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	deriveTargetFromDescription,
	generateRunID,
	type IntakeIo,
	type IntakeOptions,
	parseScopeFile,
	runIntake,
} from "../../src/ctf/intake.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";

let worktree: string;
let skillsDir: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f2-intake-"));
	skillsDir = await mkdtemp(join(tmpdir(), "ze-f2-skills-"));
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true });
	await rm(skillsDir, { recursive: true, force: true });
});

/** Scripted answers; captures printed output for assertions. */
function scriptedIo(answers: string[]): IntakeIo & { output: string } {
	const queue = [...answers];
	const state = {
		output: "",
		async ask(question: string): Promise<string> {
			state.output += `\n? ${question}`;
			const answer = queue.shift();
			if (answer === undefined) throw new Error(`script ran out of answers at: ${question}`);
			state.output += ` ${answer}`;
			return answer;
		},
		print(text: string): void {
			state.output += `\n${text}`;
		},
	};
	return state;
}

function baseOptions(overrides: Partial<IntakeOptions> = {}): IntakeOptions {
	return {
		worktree,
		category: "web",
		description: "Test the authorized challenge",
		skillsDir,
		includeUserConfig: false,
		now: () => new Date(2026, 7, 2, 10, 12, 12),
		random: () => "abcd",
		...overrides,
	};
}

describe("runIntake state machine (§16/F2)", () => {
	it("collect → confirm(yes) → run creates <worktree>/.ctf/<runID>/forest.json", async () => {
		const io = scriptedIo(["", "", "yes"]);
		const result = await runIntake(io, baseOptions({ target: "https://target.htb" }));

		expect(result.outcome).toBe("run");
		expect(result.run!.runID).toBe("run-20260802-101212-abcd");
		expect(result.scope).toEqual({
			category: "web",
			description: "Test the authorized challenge",
			target: "https://target.htb",
			allowed: [],
			constraints: [],
		});

		// exit criterion: confirming a scope creates the zero-tree forest on disk
		const forestPath = join(worktree, ".ctf", "run-20260802-101212-abcd", "forest.json");
		const forest = JSON.parse(await readFile(forestPath, "utf8"));
		expect(forest).toMatchObject({ runID: "run-20260802-101212-abcd", trees: [] });
		expect(forest.budgets.maxTrees).toBe(DEFAULT_BUDGETS.maxTrees);
	});

	it("CLI budget flags land in the run's forest.json", async () => {
		const io = scriptedIo(["", "", "y"]);
		const result = await runIntake(io, baseOptions({ target: "https://target.htb", budgetFlags: ["maxTrees=2"] }));
		expect(result.budgets!.maxTrees).toBe(2);
		const forest = JSON.parse(await readFile(join(result.run!.runDir, "forest.json"), "utf8"));
		expect(forest.budgets.maxTrees).toBe(2);
	});

	it("--flag-template lands on the confirmed scope and the confirm render (§6.1)", async () => {
		const io = scriptedIo(["", "", "yes"]);
		const result = await runIntake(
			io,
			baseOptions({ target: "https://target.htb", flagTemplate: "flag\\{[0-9a-f]{32}\\}" }),
		);
		expect(result.scope?.flagTemplate).toBe("flag\\{[0-9a-f]{32}\\}");
		expect(io.output).toContain("flag format: flag\\{[0-9a-f]{32}\\}");

		// the scope file is the fallback when the CLI flag is absent
		const scopeFile = join(worktree, "templated-scope.json");
		await writeFile(scopeFile, JSON.stringify({ flagTemplate: "HTB\\{.+\\}" }), "utf8");
		const io2 = scriptedIo(["", "", "yes"]);
		const result2 = await runIntake(
			io2,
			baseOptions({ target: "https://target.htb", scopeFile, random: () => "ef01" }),
		);
		expect(result2.scope?.flagTemplate).toBe("HTB\\{.+\\}");
	});

	it("confirm(no) loops back to collect; a re-entered scope runs", async () => {
		const io = scriptedIo([
			"",
			"",
			"no",
			"web",
			"Re-entered challenge description",
			"https://other.htb",
			"extra.htb, 10.10.10.0/24",
			"no ddos",
			"yes",
		]);
		const result = await runIntake(io, baseOptions({ target: "https://target.htb" }));

		expect(io.output).toContain("back to collect");
		expect(result.outcome).toBe("run");
		expect(result.scope).toEqual({
			category: "web",
			description: "Re-entered challenge description",
			target: "https://other.htb",
			allowed: ["extra.htb", "10.10.10.0/24"],
			constraints: ["no ddos"],
		});
	});

	it("confirm without an explicit yes aborts and creates nothing", async () => {
		const io = scriptedIo(["", "", ""]);
		const result = await runIntake(io, baseOptions({ target: "https://target.htb" }));
		expect(result.outcome).toBe("aborted");
		expect(result.reason).toBe("scope not confirmed");
		await expect(
			readFile(join(worktree, ".ctf", "run-20260802-101212-abcd", "forest.json"), "utf8"),
		).rejects.toThrow();
	});

	it("quit at the target prompt aborts before any question of scope", async () => {
		const io = scriptedIo(["q"]);
		const result = await runIntake(io, baseOptions());
		expect(result.outcome).toBe("aborted");
		expect(result.reason).toContain("target");
	});

	it("an empty target leaves the scope description-driven (no network gate)", async () => {
		const io = scriptedIo(["", "", "yes"]);
		const result = await runIntake(io, baseOptions());
		expect(result.outcome).toBe("run");
		expect(result.scope!.target).toBeUndefined();
		expect(result.scope!.category).toBe("web");
		expect(io.output).toContain("unrestricted");
	});

	it("treats a blank CLI description as missing and trims supplied values", async () => {
		const io = scriptedIo(["Analyze the local binary", "", "", "yes"]);
		const result = await runIntake(io, baseOptions({ description: "   ", target: "  " }));
		expect(result.scope).toMatchObject({ description: "Analyze the local binary" });
		expect(result.scope).not.toHaveProperty("target");
	});

	it("does not authorize scope-file hosts when the target is empty", async () => {
		const scopeFile = join(worktree, "local-scope.json");
		await writeFile(scopeFile, JSON.stringify({ scope: ["example.com"] }), "utf8");
		const io = scriptedIo(["", "", "yes"]);
		const result = await runIntake(io, baseOptions({ scopeFile }));
		expect(result.scope!.allowed).toEqual([]);
		expect(io.output).toContain("network access remains disabled");
	});

	it("--scope-file pre-seeds target, scope entries and constraints (no re-ask when given)", async () => {
		const scopeFile = join(worktree, "scope.json");
		await writeFile(
			scopeFile,
			JSON.stringify({
				target: "https://file.htb",
				scope: ["file.htb", "10.0.0.0/8"],
				constraints: ["no brute force on /login"],
			}),
			"utf8",
		);
		// both merge questions are skipped — only the confirm remains
		const io = scriptedIo(["yes"]);
		const result = await runIntake(io, baseOptions({ scopeFile }));

		expect(result.outcome).toBe("run");
		expect(result.scope).toEqual({
			category: "web",
			description: "Test the authorized challenge",
			target: "https://file.htb",
			allowed: ["file.htb", "10.0.0.0/8"],
			constraints: ["no brute force on /login"],
		});
		expect(io.output).toContain("scope file entries: file.htb, 10.0.0.0/8");
		expect(io.output).not.toContain("? Additional in-scope");
		expect(io.output).not.toContain("? Rules of engagement");
		// --target beats the file
		const io2 = scriptedIo(["yes"]);
		const result2 = await runIntake(io2, baseOptions({ scopeFile, target: "https://cli.htb", random: () => "ef01" }));
		expect(result2.scope!.target).toBe("https://cli.htb");
	});

	it("an unreadable or invalid scope file warns and falls back to asking", async () => {
		const io = scriptedIo(["https://target.htb", "", "", "yes"]);
		const result = await runIntake(io, baseOptions({ scopeFile: join(worktree, "missing.json") }));
		expect(io.output).toContain("scope file ignored");
		expect(result.outcome).toBe("run");

		const badFile = join(worktree, "bad.json");
		await writeFile(badFile, JSON.stringify({ scope: "not-an-array" }), "utf8");
		const io2 = scriptedIo(["https://target.htb", "", "", "yes"]);
		const result2 = await runIntake(io2, baseOptions({ scopeFile: badFile, random: () => "ef01" }));
		expect(io2.output).toContain("scope file ignored");
		expect(result2.outcome).toBe("run");
	});

	it("invalid budget flags abort with the config problems", async () => {
		const io = scriptedIo(["", ""]);
		const result = await runIntake(io, baseOptions({ target: "https://target.htb", budgetFlags: ["nope=1"] }));
		expect(result.outcome).toBe("aborted");
		expect(result.reason).toContain("unknown budget");
	});

	it("discovers the user's skill library during the run phase (§13.7)", async () => {
		const { mkdir } = await import("node:fs/promises");
		await mkdir(join(skillsDir, "web-sqli"), { recursive: true });
		await writeFile(
			join(skillsDir, "web-sqli", "SKILL.md"),
			"---\nname: web-sqli\ndescription: SQL injection tradecraft\n---\nbody\n",
			"utf8",
		);
		// a malformed skill is surfaced as a warning, not silently dropped
		await mkdir(join(skillsDir, "broken"), { recursive: true });
		await writeFile(join(skillsDir, "broken", "SKILL.md"), "---\nname: broken\n---\nbody\n", "utf8");

		const io = scriptedIo(["", "", "yes"]);
		const result = await runIntake(io, baseOptions({ target: "https://target.htb" }));
		expect(result.outcome).toBe("run");
		const names = result.skills!.map((s) => s.name);
		expect(names).toContain("web-sqli");
		// the bundled base library is always present (§13.7)
		expect(names).toContain("ctf-web");
		expect(io.output).toContain("skill warning");
		expect(io.output).toContain("description is required");
	});
});

describe("scope file parser", () => {
	it("accepts the documented shape and trims entries", () => {
		const parsed = parseScopeFile(JSON.stringify({ target: " https://t.htb ", scope: [" a ", "b"] }), "t");
		expect(parsed.problems).toEqual([]);
		expect(parsed.scope).toEqual({ target: "https://t.htb", scope: ["a", "b"] });
	});

	it("reports every problem and yields no scope", () => {
		expect(parseScopeFile("{ nope", "f").problems[0]).toContain("invalid JSON");
		expect(parseScopeFile("[1]", "f").problems[0]).toContain("top level");
		const parsed = parseScopeFile(JSON.stringify({ target: 5, scope: ["ok", 3] }), "f");
		expect(parsed.scope).toBeUndefined();
		expect(parsed.problems).toHaveLength(2);
	});

	it("accepts a compiling flagTemplate and rejects a broken one (§6.1)", () => {
		const ok = parseScopeFile(JSON.stringify({ flagTemplate: "flag\\{[0-9a-f]{32}\\}" }), "f");
		expect(ok.problems).toEqual([]);
		expect(ok.scope?.flagTemplate).toBe("flag\\{[0-9a-f]{32}\\}");

		const bad = parseScopeFile(JSON.stringify({ flagTemplate: "(" }), "f");
		expect(bad.scope).toBeUndefined();
		expect(bad.problems[0]).toContain('"flagTemplate" does not compile as a regex');

		const empty = parseScopeFile(JSON.stringify({ flagTemplate: "  " }), "f");
		expect(empty.scope).toBeUndefined();
		expect(empty.problems[0]).toContain('"flagTemplate" must be a non-empty regex string');
	});

	it("accepts the pentest category and a 0-32 integer flagCount (F13/F25: 0 = auto)", () => {
		const ok = parseScopeFile(JSON.stringify({ category: "pentest", flagCount: 3 }), "f");
		expect(ok.problems).toEqual([]);
		expect(ok.scope?.category).toBe("pentest");
		expect(ok.scope?.flagCount).toBe(3);

		const auto = parseScopeFile(JSON.stringify({ flagCount: 0 }), "f");
		expect(auto.problems).toEqual([]);
		expect(auto.scope?.flagCount).toBe(0);

		for (const bad of [-1, 33, 1.5, "3", true]) {
			const parsed = parseScopeFile(JSON.stringify({ flagCount: bad }), "f");
			expect(parsed.scope).toBeUndefined();
			expect(parsed.problems[0]).toContain('"flagCount" must be an integer between 0 and 32');
		}
	});

	it("CLI --flag-count beats the scope file; the confirmed scope carries it (F13)", async () => {
		const scopeFile = join(worktree, "scope.json");
		await writeFile(
			scopeFile,
			JSON.stringify({ description: "from file", target: "https://t.htb", flagCount: 4 }),
			"utf8",
		);

		const io = scriptedIo(["", "", "yes"]);
		const result = await runIntake(io, baseOptions({ scopeFile, flagCount: 2 }));
		expect(result.outcome).toBe("run");
		expect(result.scope?.flagCount).toBe(2);

		const io2 = scriptedIo(["", "", "yes"]);
		const result2 = await runIntake(io2, baseOptions({ scopeFile, random: () => "ef01" }));
		expect(result2.scope?.flagCount).toBe(4);
		// the confirm summary shows the slot count
		expect(io2.output).toContain("flag slots:  4");
	});
});

describe("generateRunID", () => {
	it("is filesystem-safe and sortable", () => {
		const id = generateRunID(new Date(2026, 0, 2, 3, 4, 5), () => "zz99");
		expect(id).toBe("run-20260102-030405-zz99");
		expect(id).toMatch(/^[a-z0-9-]+$/);
	});
});

describe("deriveTargetFromDescription (F21)", () => {
	it("takes the first absolute URL, stripped of trailing punctuation", () => {
		expect(deriveTargetFromDescription("Attack http://challenge.imxbt.cn:31482/ and win.")).toBe(
			"http://challenge.imxbt.cn:31482/",
		);
		expect(deriveTargetFromDescription("目标是 https://ctf.example.com:8443/login。")).toBe(
			"https://ctf.example.com:8443/login",
		);
	});

	it("falls back to the first host:port or IPv4:port pair", () => {
		expect(deriveTargetFromDescription("service at ctf.lab:31337, binary attached")).toBe("ctf.lab:31337");
		expect(deriveTargetFromDescription("nc 10.10.11.42:1337 to start")).toBe("10.10.11.42:1337");
	});

	it("returns undefined when the description names no target", () => {
		expect(deriveTargetFromDescription("Reverse the attached ./chall binary")).toBeUndefined();
		expect(deriveTargetFromDescription("")).toBeUndefined();
	});

	it("ignores a bare scheme with no host", () => {
		expect(deriveTargetFromDescription("see http://。 then host ctf.lab:9000")).toBe("ctf.lab:9000");
	});
});

import { describe, expect, it } from "vitest";
import { createTurnToolQuantum, selectAutoRoutedSkills } from "../../src/ctf/agent-runner.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import type { Skill } from "../../src/ctf/pi.ts";

const PENTEST_SCOPE: ConfirmedScope = {
	category: "pentest",
	description: "Authorized lab campaign",
	target: "10.10.10.0/24",
	allowed: ["10.10.10.0/24"],
	constraints: [],
};

const SKILLS: Skill[] = ["network-enumeration", "web-enumeration", "privilege-escalation", "lateral-movement"].map(
	(name) => ({
		name,
		description: `${name} guidance`,
		content: `instructions for ${name}`,
		filePath: `/skills/${name}`,
	}),
);

describe("tree-agent execution quantum", () => {
	it("allows bounded execution calls and then forces a checkpoint", () => {
		const quantum = createTurnToolQuantum(2);
		expect(quantum.guard({ toolName: "bash" })).toBeUndefined();
		expect(quantum.guard({ toolName: "read" })).toBeUndefined();
		expect(quantum.used()).toBe(2);
		expect(quantum.guard({ toolName: "bash" })?.reason).toContain("quantum exhausted");
		expect(quantum.used()).toBe(2);
	});

	it("does not charge protocol, skill, or operator coordination calls", () => {
		const quantum = createTurnToolQuantum(1);
		for (const toolName of ["submit_turn_result", "load_skill", "request_operator"]) {
			expect(quantum.guard({ toolName })).toBeUndefined();
		}
		expect(quantum.used()).toBe(0);
		expect(quantum.guard({ toolName: "run_via_session" })).toBeUndefined();
		expect(quantum.guard({ toolName: "session_health" })).toMatchObject({ block: true });
	});

	it("resets for the next scheduler slice", () => {
		const quantum = createTurnToolQuantum(1);
		quantum.guard({ toolName: "bash" });
		expect(quantum.guard({ toolName: "write" })).toMatchObject({ block: true });
		quantum.reset();
		expect(quantum.guard({ toolName: "write" })).toBeUndefined();
	});
});

describe("deterministic skill preloading", () => {
	it("loads a bounded category batch and advances to unseen skills next turn", () => {
		const first = selectAutoRoutedSkills(PENTEST_SCOPE, "enumerate the exposed services", SKILLS, new Set());
		expect(first.map((skill) => skill.name)).toEqual(["network-enumeration", "web-enumeration"]);
		const second = selectAutoRoutedSkills(
			PENTEST_SCOPE,
			"sudo findings suggest privesc and an internal pivot",
			SKILLS,
			new Set(first.map((skill) => skill.name)),
		);
		expect(second.map((skill) => skill.name)).toEqual(["privilege-escalation", "lateral-movement"]);
	});
});

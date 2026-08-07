/**
 * prompts.test.ts — the three-layer prompt system (§13.5).
 */

import { describe, expect, it } from "vitest";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import {
	renderProjection,
	renderRefillTurn,
	renderRevivalResumeTurn,
	renderTaskTurn,
	renderWakeTurn,
	treeAgentSystemPrompt,
} from "../../src/ctf/prompts.ts";
import { projectionFor } from "../../src/ctf/tree/projection.ts";
import { makeExhaustion, makeTree } from "./tree/helpers.ts";

const SCOPE: ConfirmedScope = {
	category: "web",
	description: "Inspect the login application for a flag",
	target: "https://target.htb",
	allowed: ["10.10.10.0/24"],
	constraints: ["no brute force on /login"],
};

describe("treeAgentSystemPrompt (§13.5 layer 1)", () => {
	it("interpolates agentID, lineage, scope and the skill index", () => {
		const prompt = treeAgentSystemPrompt({
			agentID: "t1/a2",
			lineage: ["t1/a0", "t1/a2"],
			scope: SCOPE,
			skills: [{ name: "web-sqli", description: "SQL injection tradecraft" }],
		});
		expect(prompt).toContain("You are agent t1/a2");
		expect(prompt).toContain("t1/a0 -> t1/a2");
		expect(prompt).toContain("https://target.htb");
		expect(prompt).toContain("challenge direction: web");
		expect(prompt).toContain("Inspect the login application for a flag");
		expect(prompt).toContain("10.10.10.0/24");
		expect(prompt).toContain("no brute force on /login");
		expect(prompt).toContain("- web-sqli: SQL injection tradecraft");
		expect(prompt).toContain("load_skill(name)");
	});

	it("carries the protocol, doctrine and the anti-pattern list", () => {
		const prompt = treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: SCOPE, skills: [] });
		expect(prompt).toContain("FORWARD-ONLY");
		expect(prompt).toContain("submit_turn_result");
		expect(prompt).toContain("blockedAt / progress / missing / tried");
		expect(prompt).toContain("## Forbidden (anti-patterns)");
		expect(prompt).toContain("Plan-only turns");
		expect(prompt).toContain("Out-of-scope targets");
		expect(prompt).toContain("(no skills in the library)");
	});

	it("pushes decompose-early and forbids exhausted+idea self-contradiction (F-autopsy guidance)", () => {
		const prompt = treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: SCOPE, skills: [] });
		expect(prompt).toContain("Decompose EARLY");
		expect(prompt).toContain("Never file exhaustion in the same turn you propose ideas");
		expect(prompt).toContain("Solo-grinding");
	});
});

describe("turn templates (§13.5 layer 2)", () => {
	it("renderTaskTurn renders the projection, the step and budgets", () => {
		const tree = makeTree();
		const agent = tree.agents["t1/a1"];
		const projection = projectionFor(tree, "t1/a1");
		const text = renderTaskTurn({
			agent,
			stepTitle: "error-based injection",
			stepPrompt: "probe with quotes",
			projection,
			depthLeft: 4,
			ideasPerTurn: 3,
		});
		expect(text).toContain("## Blackboard projection");
		expect(text).toContain("### Your lineage");
		expect(text).toContain('"error-based injection"');
		expect(text).toContain("probe with quotes");
		expect(text).toContain("depth left 4");
		expect(text).toContain("submit_turn_result");
	});

	it("renderRefillTurn asks the §5.2 question with the children's missing fields", () => {
		const tree = makeTree();
		const agent = tree.agents["t1/a0"];
		const exhaustion = makeExhaustion("t1/r9", "t1/a1", ["t1/a0", "t1/a1"]);
		const projection = {
			...projectionFor(tree, "t1/a0"),
			childExhaustions: [exhaustion],
		};
		const text = renderRefillTurn(
			{
				agent,
				stepTitle: "Probe the login parameter surface",
				stepPrompt: "probe",
				projection,
				depthLeft: 5,
				ideasPerTurn: 3,
			},
			1,
		);
		expect(text).toContain("Refill question");
		expect(text).toContain("All follow-up ideas of your step are dead");
		expect(text).toContain("missing=a transport-level evasion");
		expect(text).toContain("at most ONE idea");
		expect(text).toContain("Refill questions left for this idea after this one: 1");
	});

	it("every turn template carries the verbatim parentStep and self-healing contract (F10)", () => {
		const tree = makeTree();
		const agent = tree.agents["t1/a0"];
		const ctx = {
			agent,
			stepTitle: 'Probe "quoted" step',
			stepPrompt: "probe",
			projection: projectionFor(tree, "t1/a0"),
			depthLeft: 5,
			ideasPerTurn: 3,
		};
		for (const text of [
			renderTaskTurn(ctx),
			renderRefillTurn(ctx, 1),
			renderWakeTurn(ctx, "stalled"),
			renderRevivalResumeTurn(ctx, "user evidence"),
		]) {
			expect(text).toContain('copy this step string VERBATIM into parentStep: "Probe \\"quoted\\" step"');
			expect(text).toContain("maximum 3 submissions");
			expect(text).toContain("submit partial results early");
		}
	});
});

describe("renderProjection", () => {
	it("marks dead ideas with their reasons (do-not-retread list)", () => {
		const tree = makeTree();
		const deadSeed = {
			...tree.records["t1/r1"],
			payload: {
				...(tree.records["t1/r1"].payload as object),
				status: "dead",
				death: { reason: "all children exhausted", evidence: ["t1/r2"], at: 2000 },
			},
		};
		const projection = {
			lineage: [deadSeed],
			observations: [],
			claims: [],
			deadIdeas: [deadSeed],
			childExhaustions: [],
		};
		const text = renderProjection(projection as never);
		expect(text).toContain("DEAD — all children exhausted");
		expect(text).toContain("### Dead ideas (do NOT re-tread)");
	});
});

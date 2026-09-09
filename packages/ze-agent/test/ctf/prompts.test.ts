/**
 * prompts.test.ts — the three-layer prompt system (§13.5).
 */

import { describe, expect, it } from "vitest";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import {
	mainAgentSystemPrompt,
	renderPatrolTurn,
	renderProjection,
	renderRefillTurn,
	renderRevivalResumeTurn,
	renderSeedRouteTurn,
	renderSeedScoutTurn,
	renderTaskTurn,
	renderWakeTurn,
	treeAgentSystemPrompt,
	verifySystemPrompt,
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
		expect(prompt).toContain('"target-unreachable"');
		expect(prompt).toContain('"uniform-error"');
		expect(prompt).toContain('"global-waf"');
		expect(prompt).toContain('status "confirmed"');
		expect(prompt).toContain("every live tree independently attests");
	});

	it("pushes decompose-early and forbids exhausted+idea self-contradiction (F-autopsy guidance)", () => {
		const prompt = treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: SCOPE, skills: [] });
		expect(prompt).toContain("Decompose EARLY");
		expect(prompt).toContain("Never file exhaustion in the same turn you propose ideas");
		expect(prompt).toContain("Solo-grinding");
	});

	it("routes only non-secret questions through request_operator", () => {
		const prompt = treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: SCOPE, skills: [] });
		expect(prompt).toContain("Missing non-secret input only a human can provide");
		expect(prompt).toContain("Never ask this channel for credentials");
		expect(prompt).not.toContain("(a wordlist, a credential, a judgement call)");
	});
});

describe("verifySystemPrompt proof-source policy", () => {
	it("uses the category protocol for analysis categories even when a target is present", () => {
		const prompt = verifySystemPrompt({
			category: "re",
			description: "analyze the supplied binary",
			target: "artifact.bin",
			allowed: [],
			constraints: [],
		});
		expect(prompt).toContain('verdict "local-verified"');
		expect(prompt).toContain('source "local"');
		expect(prompt).not.toContain('verdict "remote-verified"');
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

	it("renderRefillTurn asks for evidence-scored synthesis with the children's missing fields", () => {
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
		expect(text).toContain("Evidence-scored synthesis");
		expect(text).toContain("All follow-up ideas of your step are dead");
		expect(text).toContain("missing=a transport-level evasion");
		expect(text).toContain("exactly ONE forward-only idea");
		expect(text).toContain("Synthesis attempts left for this idea after this one: 1");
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

	it("renders semantic attempts and evidence-backed negative coverage", () => {
		const tree = makeTree();
		const projection = {
			...projectionFor(tree, "t1/a0"),
			targetAttempts: [
				{
					fingerprint: "target/service/technique",
					target: "10.0.0.2",
					port: "80",
					service: "http",
					technique: "directory-enumeration",
					claimedBy: "t2/a0",
					outcome: "negative" as const,
					summary: "bounded common-route probe completed",
					negative: { conclusion: "no matching routes", evidence: ["t2/r7"] },
					startedAt: 1000,
					updatedAt: 2000,
				},
			],
		};
		const text = renderProjection(projection);
		expect(text).toContain("Forest-wide attempt ledger");
		expect(text).toContain("10.0.0.2:80 service=http technique=directory-enumeration");
		expect(text).toContain("NEGATIVE: no matching routes");
	});
});

describe("main-agent seed prompts (§13.10.5 Scout → Router)", () => {
	const SCOUT_BUDGETS = {
		maxTrees: 6,
		mainReconTimeoutSec: 180,
		mainReconMaxToolCalls: 12,
		mainReconCommandTimeoutSec: 90,
	};

	it("renderSeedScoutTurn carries the challenge context, the recon philosophy and the hard bounds", () => {
		const text = renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS);
		expect(text).toContain("Scout the challenge");
		expect(text).toContain("https://target.htb"); // scope block
		expect(text).toContain("Inspect the login application for a flag");
		expect(text).toContain("10.10.10.0/24");
		expect(text).toContain("no brute force on /login");
		expect(text).toContain("bounded reconnaissance pass, not a solve");
		expect(text).toContain("180 seconds"); // total Scout wall clock
		expect(text).toContain("12 tool executions"); // tool-call cap
		expect(text).toContain("90 seconds"); // per-command cap
		expect(text).toContain("payload wording are one seed"); // diversity contract
		expect(text).toContain("top 6 unique seeds"); // truncation contract
		expect(text).toContain("leftovers");
		expect(text).toContain("exactly one submit_seeds call");
	});

	it("renderSeedScoutTurn interpolates the user direction and never carries the strict preamble", () => {
		const text = renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS, { direction: "look at the JWT cookie" });
		expect(text).toContain("User direction");
		expect(text).toContain("look at the JWT cookie");
		expect(text).not.toContain("previous answer produced no valid seeds");
	});

	it("renderSeedRouteTurn forbids probing and keeps the diversity/truncation contract", () => {
		const text = renderSeedRouteTurn(SCOPE, { maxTrees: 6 });
		expect(text).toContain("Reconnaissance is over");
		expect(text).toContain("only tool now is submit_seeds");
		expect(text).toContain("no further probing is possible");
		expect(text).toContain("payload wording are one seed");
		expect(text).toContain("top 6 unique seeds");
		expect(text).toContain("leftovers");
		expect(text).toContain("exactly one submit_seeds call");
	});

	it("renderSeedRouteTurn strict variant re-asks without restoring tools; direction is carried", () => {
		const text = renderSeedRouteTurn(SCOPE, { maxTrees: 6 }, { strict: true, direction: "d" });
		expect(text).toContain("previous answer produced no valid seeds");
		expect(text).toContain("exactly one submit_seeds call and nothing else");
		expect(text).toContain("User direction");
	});
});

describe("F14 pentest playbook + claimed attack surface", () => {
	const PENTEST_SCOPE: ConfirmedScope = {
		category: "pentest",
		description: "Pentest the lab network",
		target: "10.0.0.0/24",
		allowed: ["10.0.0.0/24"],
		constraints: [],
		flagCount: 3,
	};
	const SCOUT_BUDGETS = {
		maxTrees: 6,
		mainReconTimeoutSec: 180,
		mainReconMaxToolCalls: 12,
		mainReconCommandTimeoutSec: 90,
	};

	it("tree agents get the full pentest playbook; other directions do not", () => {
		const prompt = treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: PENTEST_SCOPE, skills: [] });
		expect(prompt).toContain("## Pentest playbook (multi-flag campaign)");
		expect(prompt).toContain("claimed attack surface section of your turn prompt");
		expect(prompt).toContain("target/port/service/vuln");
		expect(prompt).toContain("milestone, not the end");
		expect(prompt).toContain("whoami");
		expect(prompt).toContain("privilege-escalation child idea");
		expect(prompt).toContain("hunt the root flag");
		expect(prompt).toContain("move sideways");
		expect(prompt).toContain("Lateral conquest stays inside your tree");

		const web = treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: SCOPE, skills: [] });
		expect(web).not.toContain("## Pentest playbook");
	});

	it("the pentest Scout turn carries the per-port seeding doctrine; other directions do not", () => {
		const text = renderSeedScoutTurn(PENTEST_SCOPE, SCOUT_BUDGETS);
		expect(text).toContain("## Pentest seeding doctrine");
		expect(text).toContain("nmap -sV");
		expect(text).toContain("explicit target and port");
		expect(text).toContain("Order priorities by exploitability");
		expect(text).toContain("6 concrete service/hypothesis seeds");
		expect(text).toContain("distinct hypotheses may share a port");

		const web = renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS);
		expect(web).not.toContain("Pentest seeding doctrine");
	});

	it("the Scout turn renders the claimed attack surface only when there is one", () => {
		const claimed = ['claimed: 10.0.0.1:80 http sqli — flag "flag{a}" by t1/a0'];
		const withClaimed = renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS, { claimed });
		expect(withClaimed).toContain(
			"## Claimed attack surface (already earned or awaiting the operator — do not seed these again)",
		);
		expect(withClaimed).toContain(`- ${claimed[0]}`);

		// empty early-run forests drop the section entirely (no token waste)
		expect(renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS)).not.toContain("Claimed attack surface");
		expect(renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS, { claimed: [] })).not.toContain("Claimed attack surface");
	});

	it("task/wake turns render the claimed attack surface; an empty list drops the section", () => {
		const tree = makeTree();
		const agent = tree.agents["t1/a0"];
		const ctx = {
			agent,
			stepTitle: "probe the ssh banner",
			stepPrompt: "probe",
			projection: projectionFor(tree, "t1/a0"),
			depthLeft: 5,
			ideasPerTurn: 3,
			claimed: ['claimed: 10.0.0.1:22 ssh weak-creds — pending "flag{x}" by t2/a0'],
		};
		for (const text of [renderTaskTurn(ctx), renderWakeTurn(ctx, "stalled")]) {
			expect(text).toContain(
				"## Claimed attack surface (already earned or awaiting the operator — do NOT re-tread)",
			);
			expect(text).toContain('- claimed: 10.0.0.1:22 ssh weak-creds — pending "flag{x}" by t2/a0');
		}
		const bare = {
			agent,
			stepTitle: "probe",
			stepPrompt: "probe",
			projection: ctx.projection,
			depthLeft: 5,
			ideasPerTurn: 3,
		};
		expect(renderTaskTurn(bare)).not.toContain("Claimed attack surface");
		expect(renderTaskTurn({ ...bare, claimed: [] })).not.toContain("Claimed attack surface");
	});
});

describe("F17 forest hygiene + scratch directories", () => {
	const SCOUT_BUDGETS = {
		maxTrees: 6,
		mainReconTimeoutSec: 180,
		mainReconMaxToolCalls: 12,
		mainReconCommandTimeoutSec: 90,
	};

	it("the Scout turn and the main-agent system prompt carry the seed-exclusivity doctrine", () => {
		const scout = renderSeedScoutTurn(SCOPE, SCOUT_BUDGETS);
		expect(scout).toContain("## Seed exclusivity (forest hygiene)");
		expect(scout).toContain("MUTUALLY EXCLUSIVE boundary is target + service + technique + scope");
		expect(scout).toContain("distinct hypothesis or scope");
		expect(scout).toContain("same host:port is allowed");
		expect(scout).toContain("target?, port?");
		expect(scout).toContain(
			"connectivity first, then service enumeration, then exploitation, then post-exploitation",
		);

		const system = mainAgentSystemPrompt(SCOPE, []);
		expect(system).toContain("true mutually exclusive boundary is target + service + technique + scope");
		expect(system).toContain("Seeds may share one host:port");
		expect(system).toContain("no prerequisites come first");
	});

	it("the patrol decision prompt distinguishes claimed flags from target-card coordination", () => {
		const text = renderPatrolTurn("## Forest digest\n…");
		expect(text).toContain("claimed attack surface");
		expect(text).toContain("shared host:port alone is only a coordination hint");
		expect(text).toContain("target + service + technique + scope");
	});

	it("tree/Scout/verify system prompts carry their scratch directory when given one", () => {
		const tree = treeAgentSystemPrompt({
			agentID: "t1/a0",
			lineage: ["t1/a0"],
			scope: SCOPE,
			skills: [],
			workDir: "/wt/.ctf/run-1/work/t1-a0",
		});
		expect(tree).toContain(
			"- Your scratch directory is /wt/.ctf/run-1/work/t1-a0 — put ALL scripts, binaries, logs and temp files there (mkdir -p first); never write into the workspace root; proof artifacts still go through save_artifact.",
		);
		// no workDir given → the line drops out (older prompts stay byte-identical)
		expect(treeAgentSystemPrompt({ agentID: "t1/a0", lineage: ["t1/a0"], scope: SCOPE, skills: [] })).not.toContain(
			"scratch directory",
		);

		const scout = mainAgentSystemPrompt(SCOPE, [], "/wt/.ctf/run-1/work/scout");
		expect(scout).toContain("- Your scratch directory is /wt/.ctf/run-1/work/scout");
		expect(mainAgentSystemPrompt(SCOPE, [])).not.toContain("scratch directory");

		const verify = verifySystemPrompt(SCOPE, "/wt/.ctf/run-1/work/verify");
		expect(verify).toContain("Your scratch directory is /wt/.ctf/run-1/work/verify");
		expect(verifySystemPrompt(SCOPE)).not.toContain("scratch directory");
	});
});

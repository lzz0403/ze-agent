/**
 * agent-runner.test.ts — turn contract, respawn loop, policy hooks, load_skill,
 * tool-result spill (§13.6, §14.4, §14.12–14.15, §18).
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AgentRunner,
	commandTargetViolation,
	createPolicyHook,
	createSaveArtifactTool,
	createToolResultSpillHook,
	extractHosts,
	hostAllowed,
	scopeMatchers,
	scopeViolation,
	targetViolation,
} from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { OperatorRequestService } from "../../src/ctf/operator-requests.ts";
import { NodeExecutionEnv, type ToolResultEvent } from "../../src/ctf/pi.ts";
import type { TreeAgent } from "../../src/ctf/tree/types.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import {
	createScriptedModels,
	fauxAssistantMessage,
	fauxToolCall,
	lastPromptText,
	prose,
	providerError,
	submit,
} from "./fakes.ts";

const SCOPE: ConfirmedScope = {
	category: "web",
	description: "Probe the authorized web target",
	target: "https://target.htb",
	allowed: ["10.10.10.0/24", "extra.htb"],
	constraints: [],
};

let worktree: string;
let store: BlackboardStore;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-f3-runner-"));
	store = await BlackboardStore.createRun(worktree, "run-f3");
});

afterEach(async () => {
	await rm(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeAgent(id = "t1/a0"): TreeAgent {
	return {
		id,
		tree: "t1/a0",
		lineage: [id],
		ideaRecord: "t1/r1",
		children: [],
		refills: 0,
		respawns: 0,
		consecutiveFailures: 0,
		state: "waiting",
		lastTurnAt: 0,
	};
}

function makeRunner(scripts: Parameters<typeof createScriptedModels>[0], skills = [] as never[]) {
	const { models, model, calls } = createScriptedModels(scripts);
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope: SCOPE,
		skills,
		models,
		model,
		budgets: DEFAULT_BUDGETS,
		systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
	});
	return { runner, calls };
}

describe("runTurn — the §14.12 turn contract", () => {
	it("captures bounded, hashed tool evidence outside model-authored observations", async () => {
		const { runner } = makeRunner({
			"t1/a0": [
				() =>
					fauxAssistantMessage(fauxToolCall("bash", { command: "printf tool-proof" }, { id: "bash-1" }), {
						stopReason: "toolUse",
					}),
				submit({ action: "executed" }),
			],
		});
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "collect evidence");
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.toolEvidence).toHaveLength(1);
		expect(outcome.toolEvidence[0]).toMatchObject({
			tool: "bash",
			input: '{"command":"printf tool-proof"}',
			outputPreview: "tool-proof",
			isError: false,
		});
		expect(outcome.toolEvidence[0].outputSha256).toMatch(/^[0-9a-f]{64}$/);
	});

	it("redacts common credential carriers from tool evidence", async () => {
		const canaries = [
			"url-canary",
			"query-canary",
			"header-canary",
			"cookie-canary",
			"basic-canary",
			"long-basic-canary",
		];
		const command =
			"printf '%s\\n' " +
			"'https://alice:url-canary@target.htb/?access_token=query-canary' " +
			"'curl -u bob:basic-canary' " +
			"'curl --user=\"carol:long-basic-canary\"' " +
			"'Authorization: Bearer header-canary' " +
			"'Cookie: sid=cookie-canary'";
		const { runner } = makeRunner({
			"t1/a0": [
				() => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
				submit({ action: "executed" }),
			],
		});
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "collect redacted evidence");
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.toolEvidence).toHaveLength(1);
		const durableEvidence = JSON.stringify(outcome.toolEvidence[0]);
		for (const canary of canaries) expect(durableEvidence).not.toContain(canary);
		expect(durableEvidence).toContain("[REDACTED]");
	});

	it("does not capture operator answers as tool evidence", async () => {
		let operator!: OperatorRequestService;
		operator = new OperatorRequestService({
			questionTimeoutMs: 0,
			notify: (request) => operator.answer(request.id, { text: "operator-answer-canary" }),
		});
		const { models, model } = createScriptedModels({
			"t1/a0": [
				() =>
					fauxAssistantMessage(
						fauxToolCall("request_operator", { question: "which local tool path should I use?" }),
						{ stopReason: "toolUse" },
					),
				submit({ action: "executed" }),
			],
		});
		const runner = new AgentRunner({
			worktree,
			runDir: store.run.runDir,
			scope: SCOPE,
			skills: [],
			models,
			model,
			budgets: DEFAULT_BUDGETS,
			operator,
			systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
		});
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "ask the operator");
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.toolEvidence).toEqual([]);
	});

	it("captures submit_turn_result details via the hook and ends the turn", async () => {
		const { runner } = makeRunner({
			"t1/a0": [submit({ action: "executed", observations: [{ summary: "port 80 open", source: "remote" }] })],
		});
		const handle = await runner.handleFor(makeAgent());
		const outcome = await runner.runTurn(handle, "do the thing");
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.details.action).toBe("executed");
		expect(outcome.details.observations).toHaveLength(1);
	});

	it("nudges once after a missing submit and accepts the healed result (§14.31)", async () => {
		const { runner, calls } = makeRunner({
			"t1/a0": [prose(), submit({ action: "executed", observations: [] })],
		});
		const handle = await runner.handleFor(makeAgent());
		const outcome = await runner.runTurn(handle, "do the thing");
		expect(outcome.type).toBe("records");
		expect(calls.get("t1/a0")?.[1]).toBeDefined();
	});

	it("declares a parse failure after the nudge also ends empty (§14.31)", async () => {
		const { runner } = makeRunner({ "t1/a0": [prose(), prose()] });
		const handle = await runner.handleFor(makeAgent());
		const outcome = await runner.runTurn(handle, "do the thing");
		expect(outcome.type).toBe("parseFailure");
	});

	it("returns rejection feedback and accepts a corrected resubmission (§14.30)", async () => {
		const { runner, calls } = makeRunner({
			"t1/a0": [
				submit({ action: "decomposed", ideas: [{ title: "bad", prompt: "x", parentStep: "wrong" }] }),
				submit({ action: "decomposed", ideas: [{ title: "good", prompt: "x", parentStep: "right" }] }),
			],
		});
		const handle = await runner.handleFor(makeAgent());
		const outcome = await runner.runTurn(handle, "do the thing", undefined, (details) => ({
			rejections:
				(details as { ideas?: { parentStep?: string }[] }).ideas?.[0]?.parentStep === "right"
					? []
					: ['ideas[0]: parentStep must be "right"'],
		}));
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.rejections).toEqual([]);
		expect(outcome.details.ideas?.[0]?.title).toBe("good");
		expect(calls.get("t1/a0")).toHaveLength(2);
	});

	it("terminates on the third rejected submit and captures the last payload (§14.30)", async () => {
		const { runner, calls } = makeRunner({
			"t1/a0": [
				submit({ action: "executed", observations: [{ summary: "one", source: "tool" }] }),
				submit({ action: "executed", observations: [{ summary: "two", source: "tool" }] }),
				submit({ action: "executed", observations: [{ summary: "three", source: "tool" }] }),
			],
		});
		const handle = await runner.handleFor(makeAgent());
		const outcome = await runner.runTurn(handle, "do the thing", undefined, () => ({ rejections: ["still bad"] }));
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.details.observations?.[0]?.summary).toBe("three");
		expect(outcome.rejections).toEqual(["still bad"]);
		expect(calls.get("t1/a0")).toHaveLength(3);
	});

	it("a provider error is an infrastructure failure (§5.5)", async () => {
		const { runner } = makeRunner({ "t1/a0": [providerError("upstream 500")] });
		const handle = await runner.handleFor(makeAgent());
		const outcome = await runner.runTurn(handle, "do the thing");
		expect(outcome).toMatchObject({ type: "infraFailure", reason: "upstream 500" });
	});

	it("turn timeout cancels a pending operator request promptly", async () => {
		const operator = new OperatorRequestService({ questionTimeoutMs: 30 * 60 * 1000 });
		const { models, model } = createScriptedModels({
			"t1/a0": [
				() =>
					fauxAssistantMessage(
						fauxToolCall("request_operator", { question: "which local tool path should I use?" }),
						{ stopReason: "toolUse" },
					),
			],
		});
		const runner = new AgentRunner({
			worktree,
			runDir: store.run.runDir,
			scope: SCOPE,
			skills: [],
			models,
			model,
			budgets: DEFAULT_BUDGETS,
			operator,
			systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
		});
		const started = Date.now();
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "ask if needed", 30);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(outcome).toMatchObject({ type: "infraFailure" });
		expect(operator.list()).toHaveLength(0);
		await runner.shutdownAll();
	});
});

describe("runAgentTurn — the §14.32 salvage loop", () => {
	it("continues on the same harness after an infrastructure failure", async () => {
		const { runner, calls } = makeRunner({
			"t1/a0": [
				providerError("timeout"),
				submit({ action: "executed", observations: [{ summary: "ok", source: "tool" }] }),
			],
		});
		const agent = makeAgent();
		const handle = await runner.handleFor(agent);
		let compactAttempts = 0;
		handle.harness.compact = async () => {
			compactAttempts++;
			throw new Error("Nothing to compact");
		};
		const { outcome, respawns } = await runner.runAgentTurn(agent, "do the thing");
		expect(outcome.type).toBe("records");
		expect(respawns).toBe(1);
		expect(compactAttempts).toBe(1);
		expect(calls.get("t1/a0")).toHaveLength(2);
		expect(lastPromptText(calls.get("t1/a0")![1])).toContain("most valuable half of the remaining scope");
		expect(lastPromptText(calls.get("t1/a0")![1])).toContain("submit partial results early");
	});

	it("gives up after maxAgentRespawns and reports the last failure", async () => {
		const { runner } = makeRunner({
			"t1/a0": [providerError("one"), providerError("two"), providerError("three")],
		});
		const { outcome, respawns } = await runner.runAgentTurn(makeAgent(), "do the thing");
		expect(outcome.type).toBe("infraFailure");
		expect(respawns).toBe(DEFAULT_BUDGETS.maxAgentRespawns);
	});
});

describe("policy hooks (§13.6, §14.4)", () => {
	const hook = createPolicyHook(SCOPE);
	const call = (toolName: string, input: Record<string, unknown>) => hook({ toolName, input });

	it("denies .ctf/ access for bash and file tools", () => {
		expect(call("bash", { command: "cat .ctf/run-1/forest.json" })).toMatchObject({ block: true });
		expect(call("bash", { command: "ls /work/x/.ctf/" })).toMatchObject({ block: true });
		expect(call("read", { path: ".ctf/run-1/trees/t1/a0/blackboard.json" })).toMatchObject({ block: true });
		expect(call("write", { path: "out/.ctf-hidden" })).toBeUndefined(); // not a .ctf/ segment
		expect(call("read", { path: "notes/readme.md" })).toBeUndefined();
	});

	it("applies the same command policy to managed-session execution", () => {
		expect(call("run_via_session", { command: "nmap 8.8.8.8", target: "10.10.10.5" })).toMatchObject({
			block: true,
		});
		expect(call("run_via_session", { command: "rm -rf /", target: "10.10.10.5" })).toMatchObject({
			block: true,
		});
		expect(call("run_via_session", { command: "whoami", target: "10.10.10.5" })).toBeUndefined();
	});

	it("blocks out-of-scope commands and allows in-scope ones", () => {
		expect(call("bash", { command: "curl -s http://evil.com/x" })).toMatchObject({ block: true });
		expect(call("bash", { command: "curl -s https://target.htb/login" })).toBeUndefined();
		expect(call("bash", { command: "nmap -sV 10.10.10.55" })).toBeUndefined(); // inside CIDR
		expect(call("bash", { command: "nmap -sV 10.10.11.55" })).toMatchObject({ block: true });
		expect(call("bash", { command: "ffuf -u https://sub.extra.htb/FUZZ -w wl.txt" })).toBeUndefined(); // subdomain
		expect(call("bash", { command: "echo hello world" })).toBeUndefined(); // local command
	});

	it("blocks the dangerous-command denylist", () => {
		expect(call("bash", { command: "rm -rf / --no-preserve-root" })).toMatchObject({ block: true });
		expect(call("bash", { command: ":(){ :|:& };:" })).toMatchObject({ block: true });
	});
});

describe("tool-result spill (context economy)", () => {
	// 1801 chars — over the 1500 threshold.
	const bigOutput = `${"x".repeat(900)}\n${"y".repeat(900)}`;
	const textEvent = (toolName: string, text: string, isError = false): ToolResultEvent => ({
		type: "tool_result",
		toolCallId: "c1",
		toolName,
		input: {},
		content: [{ type: "text", text }],
		details: undefined,
		isError,
	});
	const makeHook = (containerized = false) =>
		createToolResultSpillHook(new NodeExecutionEnv({ cwd: worktree }), worktree, "t3/a6", containerized);

	it("leaves at-threshold results untouched", async () => {
		const hook = makeHook();
		expect(await hook(textEvent("bash", "short output"))).toBeUndefined();
		expect(await hook(textEvent("bash", "z".repeat(1500)))).toBeUndefined();
	});

	it("spills big results to out/ and patches content down to an excerpt", async () => {
		const hook = makeHook(true);
		const patch = await hook(textEvent("bash", bigOutput));
		const text = (patch?.content?.[0] as { text: string }).text;
		expect(text.length).toBeLessThan(1000);
		expect(text.startsWith("x".repeat(500))).toBe(true); // head preserved
		expect(text.endsWith("y".repeat(200))).toBe(true); // tail preserved
		expect(text).toContain("chars omitted");
		expect(text).toContain("/workspace/out/t3-a6-0001-bash.log"); // containerized path form
		expect(patch?.details).toBeUndefined(); // loop keeps the original details
		const { readFile } = await import("node:fs/promises");
		expect(await readFile(join(worktree, "out", "t3-a6-0001-bash.log"), "utf8")).toBe(bigOutput);
	});

	it("keeps a longer tail for errors and leaves isError unset", async () => {
		const hook = makeHook();
		const errOutput = `${"n".repeat(2000)}\nError: boom at the very end`;
		const patch = await hook(textEvent("bash", errOutput, true));
		const text = (patch?.content?.[0] as { text: string }).text;
		expect(text).toContain("Error: boom at the very end");
		expect(patch?.isError).toBeUndefined(); // loop keeps the original flag
	});

	it("never spills protocol, skill, or operator results or non-text content", async () => {
		const hook = makeHook();
		expect(await hook(textEvent("submit_turn_result", bigOutput))).toBeUndefined();
		expect(await hook(textEvent("load_skill", bigOutput))).toBeUndefined();
		expect(await hook(textEvent("request_operator", bigOutput))).toBeUndefined();
		const imageEvent: ToolResultEvent = {
			...textEvent("read", ""),
			content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
		};
		expect(await hook(imageEvent)).toBeUndefined();
	});

	it("keeps the full output when the spill write fails", async () => {
		const { writeFile } = await import("node:fs/promises");
		const blocker = join(worktree, "blocker"); // a file where out/ would need a dir
		await writeFile(blocker, "file, not a dir");
		const hook = createToolResultSpillHook(new NodeExecutionEnv({ cwd: worktree }), blocker, "t1/a0", false);
		expect(await hook(textEvent("bash", bigOutput))).toBeUndefined();
	});
});

describe("scope parsing", () => {
	it("does not gate networking when no target is configured (description-driven scope)", () => {
		const local: ConfirmedScope = {
			category: "re",
			description: "Reverse the local chall binary",
			allowed: ["example.com"],
			constraints: [],
		};
		expect(scopeViolation("file ./chall", local)).toBeUndefined();
		expect(scopeViolation("strings ./chall", local)).toBeUndefined();
		// §17 gates only DEFINED scopes: with no explicit target the agent
		// derives it from the challenge description, so network stays open.
		expect(scopeViolation("curl https://example.com", local)).toBeUndefined();
		expect(createPolicyHook(local)({ toolName: "bash", input: { command: "nmap 127.0.0.1" } })).toBeUndefined();
	});

	it("extracts URL hosts, IPv4 literals, and bare domains for network tools", () => {
		expect(extractHosts("curl -s https://user:pw@target.htb:8080/x")).toContain("target.htb");
		expect(extractHosts("nmap -sV 10.0.0.1 10.0.0.2")).toEqual(["10.0.0.1", "10.0.0.2"]);
		expect(extractHosts("ffuf -u https://target.htb/FUZZ -w wordlist.txt")).toEqual(["target.htb"]);
		expect(extractHosts("hydra -l admin -P pass.txt ssh://victim.htb")).toContain("victim.htb");
		expect(extractHosts("sudo nmap allowed.htb evil.htb")).toEqual(["allowed.htb", "evil.htb"]);
		expect(extractHosts("cat wordlist.txt")).toEqual([]); // not a network tool
		expect(extractHosts("grep -r foo .")).toEqual([]);
	});

	it("binds managed network commands to their declared destination", () => {
		expect(commandTargetViolation("whoami", "allowed.htb")).toBeUndefined();
		expect(commandTargetViolation("sudo nmap allowed.htb", "allowed.htb")).toBeUndefined();
		expect(commandTargetViolation("sudo nmap internalhost", "allowed.htb")).toContain("declared target");
		expect(commandTargetViolation("nmap allowed.htb internalhost", "allowed.htb")).toContain("outside");
		expect(commandTargetViolation("nmap 10.10.10.55", "10.10.10.0/24")).toBeUndefined();
		expect(commandTargetViolation("nmap 10.10.11.55", "10.10.10.0/24")).toContain("outside");
		expect(commandTargetViolation("nmap evil.htb # allowed.htb", "allowed.htb")).toContain("outside");
		expect(commandTargetViolation("bash -c 'curl https://evil.htb'", "allowed.htb")).toContain(
			"nested shell evaluation",
		);
	});

	it("matches hosts against exact/subdomain/CIDR scope", () => {
		const matchers = scopeMatchers(SCOPE);
		expect(hostAllowed("target.htb", matchers)).toBe(true);
		expect(hostAllowed("www.target.htb", matchers)).toBe(true);
		expect(hostAllowed("10.10.10.1", matchers)).toBe(true);
		expect(hostAllowed("10.10.11.1", matchers)).toBe(false);
		expect(hostAllowed("other.htb", matchers)).toBe(false);
		expect(scopeViolation("curl https://target.htb", SCOPE)).toBeUndefined();
		expect(scopeViolation("curl https://other.htb", SCOPE)).toContain("out-of-scope");
		expect(targetViolation("target.htb", SCOPE)).toBeUndefined();
		expect(targetViolation("10.10.10.5:22", SCOPE)).toBeUndefined();
		expect(targetViolation("other", SCOPE)).toContain("out-of-scope");
		expect(targetViolation("10.10.10.0/24", SCOPE)).toBeUndefined();
		expect(targetViolation("10.10.10.0/25", SCOPE)).toContain("out-of-scope");
	});
});

describe("save_artifact (§13.6)", () => {
	it("writes into the run directory categories and rejects escapes (§14.24)", async () => {
		const tool = createSaveArtifactTool();
		const ctx = {
			env: null,
			agentID: "t1/a0",
			lineage: ["t1/a0"],
			runDir: store.run.runDir,
			scope: SCOPE,
			skills: [],
		} as never;
		const result = await tool.execute(
			"c1",
			{ category: "exploit", relpath: "poc.py", content: "print(1)" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.details.path).toContain("exploit");
		const { readFile } = await import("node:fs/promises");
		expect(await readFile(join(store.run.runDir, "exploit", "poc.py"), "utf8")).toBe("print(1)");
		await expect(
			tool.execute(
				"c2",
				{ category: "exploit", relpath: "../../escape.py", content: "x" },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("escapes");
	});
});

describe("load_skill (§13.7)", () => {
	it("returns the requested user skill body and leaves other skills unloaded", async () => {
		const skills = [
			{
				name: "web-sqli",
				description: "sqli",
				content: "SQLI BODY CHECKLIST",
				filePath: "/skills/web-sqli/SKILL.md",
			},
			{ name: "ad-kerb", description: "kerb", content: "KERB BODY", filePath: "/skills/ad-kerb/SKILL.md" },
		] as never[];
		const { runner } = makeRunner(
			{
				"t1/a0": [
					() =>
						fauxAssistantMessage(fauxToolCall("load_skill", { name: "web-sqli" }, { id: "call-1" }), {
							stopReason: "toolUse",
						}),
					(ctx) => {
						const sawBody = JSON.stringify(ctx.messages).includes("SQLI BODY CHECKLIST");
						const sawOther = JSON.stringify(ctx.messages).includes("KERB BODY");
						return submit({
							action: "executed",
							observations: [{ summary: `skill-ok=${sawBody} other=${sawOther}`, source: "tool" }],
						})(ctx);
					},
				],
			},
			skills,
		);
		const { outcome } = await runner.runAgentTurn(makeAgent(), "load your sqli skill");
		expect(outcome.type).toBe("records");
		if (outcome.type !== "records") return;
		expect(outcome.details.observations?.[0]?.summary).toBe("skill-ok=true other=false");
	});
});

/**
 * agent-runner.test.ts — turn contract, respawn loop, policy hooks, load_skill
 * (§13.6, §14.4, §14.12–14.15, §18).
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AgentHandle,
	AgentRunner,
	createPolicyHook,
	createSaveArtifactTool,
	extractHosts,
	hostAllowed,
	scopeMatchers,
	scopeViolation,
} from "../../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import type { BlackboardRecord, TreeAgent } from "../../src/ctf/tree/types.ts";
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

function makeRunner(
	scripts: Parameters<typeof createScriptedModels>[0],
	skills = [] as never[],
	scope: ConfirmedScope = SCOPE,
) {
	const { models, model, calls } = createScriptedModels(scripts);
	const runner = new AgentRunner({
		worktree,
		runDir: store.run.runDir,
		scope,
		skills,
		models,
		model,
		budgets: DEFAULT_BUDGETS,
		systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
	});
	return { runner, calls };
}

describe("runTurn — the §14.12 turn contract", () => {
	it("executes tools in the explicitly selected workspace", async () => {
		const selected = join(worktree, "selected-workspace");
		await mkdir(selected);
		await writeFile(join(selected, "selected-marker.txt"), "marker");
		const { models, model } = createScriptedModels({
			"t1/a0": [
				() =>
					fauxAssistantMessage(
						fauxToolCall(
							"bash",
							{ command: "test -f ../../../../selected-marker.txt && pwd" },
							{ id: "bash-selected" },
						),
						{ stopReason: "toolUse" },
					),
				submit({ action: "executed" }),
			],
		});
		const runner = new AgentRunner({
			worktree,
			runDir: store.run.runDir,
			execWorktree: selected,
			scope: SCOPE,
			skills: [],
			models,
			model,
			budgets: DEFAULT_BUDGETS,
			systemPromptFor: (agent) => `You are agent ${agent.id} in a CTF solving tree.`,
		});
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "inspect selected folder");
		expect(outcome.type).toBe("records");
		expect(outcome.toolEvidence[0]?.outputPreview).toMatch(/t1树[/\\]a0/);
	});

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

	it("preserves tool evidence when the provider fails after a successful command", async () => {
		const { runner } = makeRunner({
			"t1/a0": [
				() =>
					fauxAssistantMessage(fauxToolCall("bash", { command: "printf 'flag{recovered}'" }, { id: "bash-1" }), {
						stopReason: "toolUse",
					}),
				providerError("provider disconnected"),
			],
		});
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "collect then fail");
		expect(outcome).toMatchObject({ type: "infraFailure", reason: "provider disconnected" });
		expect(outcome.toolEvidence).toHaveLength(1);
		expect(outcome.toolEvidence[0]?.outputPreview).toContain("flag{recovered}");
	});

	it("ends immediately when a valid flag is accepted despite unrelated record rejections", async () => {
		const { runner, calls } = makeRunner({
			"t1/a0": [
				submit({ action: "executed", flags: [{ candidateFlag: "flag{valid}" }] }),
				submit({ action: "executed", observations: [{ summary: "should not run", source: "tool" }] }),
			],
		});
		const outcome = await runner.runTurn(await runner.handleFor(makeAgent()), "submit", undefined, () => ({
			rejections: ["facts[0]: malformed"],
			accept: true,
		}));
		expect(outcome.type).toBe("records");
		expect(calls.get("t1/a0")).toHaveLength(1);
	});

	it("clears the armed deadline before shutting down a harness", async () => {
		vi.useFakeTimers();
		try {
			const { runner } = makeRunner({ "t1/a0": [prose()] });
			const agent = makeAgent();
			const handle = await runner.handleFor(agent);
			let finishPrompt: ((message: { stopReason: "aborted" }) => void) | undefined;
			handle.harness.prompt = vi.fn(
				() =>
					new Promise((resolve) => {
						finishPrompt = resolve;
					}),
			) as never;
			const abort = vi.fn(async () => ({ clearedSteer: [], clearedFollowUp: [] }));
			handle.harness.abort = abort;
			handle.harness.requestShutdown = vi.fn();

			const outcome = runner.runTurn(handle, "wait", 100);
			runner.shutdown(agent.id);
			await vi.advanceTimersByTimeAsync(100);
			expect(abort).not.toHaveBeenCalled();
			finishPrompt?.({ stopReason: "aborted" });
			await expect(outcome).resolves.toMatchObject({ type: "infraFailure", reason: "turn aborted" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("consumes abort rejection when timeout races a completed shutdown", async () => {
		vi.useFakeTimers();
		try {
			const { runner } = makeRunner({});
			let finishPrompt: ((message: { stopReason: "aborted" }) => void) | undefined;
			const handle: AgentHandle = {
				agentID: "t1/a0",
				harness: {
					prompt: () =>
						new Promise((resolve) => {
							finishPrompt = resolve;
						}),
					abort: async () => {
						throw Object.assign(new Error("AgentHarness has been shut down"), { code: "invalid_state" });
					},
					subscribe: () => () => {},
				} as never,
				sessionFile: "unused",
				submitCount: 0,
				rejections: [],
				toolEvidence: [],
			};
			const outcome = runner.runTurn(handle, "wait", 100);
			await vi.advanceTimersByTimeAsync(100);
			finishPrompt?.({ stopReason: "aborted" });
			await expect(outcome).resolves.toMatchObject({
				type: "infraFailure",
				reason: "turn timeout after 100ms (§14.15)",
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("runAgentTurn — the §14.32 salvage loop", () => {
	it("retries a transient infrastructure failure on the same harness", async () => {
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
		expect(respawns).toBe(0);
		expect(compactAttempts).toBe(0);
		expect(calls.get("t1/a0")).toHaveLength(2);
		expect(lastPromptText(calls.get("t1/a0")![1])).toContain("Continue from the interrupted model request");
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

	it("allows shared source reads while keeping agent scripts private", () => {
		const workspaceDir = join(worktree, "challenge");
		const runRoot = join(workspaceDir, "agent-runs", "run-f3");
		const ownDir = join(runRoot, "t1树", "a0");
		const privateHook = createPolicyHook(SCOPE, () => [], { workspaceDir, ownDir });
		const check = (toolName: string, path: string) => privateHook({ toolName, input: { path } });
		expect(check("read", join(workspaceDir, "src", "app.py"))).toBeUndefined();
		expect(check("read", join(ownDir, "probe.py"))).toBeUndefined();
		expect(check("write", "probe.py")).toBeUndefined();
		expect(check("read", join(runRoot, "t2树", "a0", "probe.py"))).toMatchObject({ block: true });
		expect(check("read", join(runRoot, "t1树", "a1", "probe.py"))).toMatchObject({ block: true });
		expect(check("write", join(workspaceDir, "src", "app.py"))).toMatchObject({ block: true });
		const proofDir = join(worktree, ".ctf", "run-f3");
		const verifyHook = createPolicyHook(SCOPE, () => [], { workspaceDir, ownDir, proofDir });
		expect(verifyHook({ toolName: "read", input: { path: join(proofDir, "exploit", "proof.sh") } })).toBeUndefined();
		expect(verifyHook({ toolName: "read", input: { path: join(proofDir, "forest.json") } })).toMatchObject({
			block: true,
		});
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
		expect(extractHosts("cat wordlist.txt")).toEqual([]); // not a network tool
		expect(extractHosts("grep -r foo .")).toEqual([]);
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
	});

	it("enforces exact host and port pairs for ordinary platform CTF targets", () => {
		const ordinary: ConfirmedScope = {
			category: "web",
			description: "two platform endpoints",
			target: "http://10.1.2.3:8080",
			allowed: ["10.1.2.3:8080", "10.1.2.4:9000"],
			constraints: [],
		};
		expect(scopeViolation("curl http://10.1.2.3:8080/", ordinary)).toBeUndefined();
		expect(scopeViolation("curl http://10.1.2.4:9000/", ordinary)).toBeUndefined();
		expect(scopeViolation("python exploit.py 10.1.2.3 8080", ordinary)).toBeUndefined();
		expect(scopeViolation("curl http://10.1.2.3:8081/", ordinary)).toContain("out-of-scope endpoint");
		expect(scopeViolation("nmap 10.1.2.3", ordinary)).toContain("out-of-scope endpoint");
	});

	it("allows all ports only on exact pentest entry hosts and blocks sibling challenge hosts", () => {
		const pentest: ConfirmedScope = {
			category: "pentest",
			description: "pivot from exact entries",
			target: "10.1.2.3",
			allowed: ["10.1.2.3", "10.1.2.4"],
			denied: ["10.1.2.99"],
			constraints: [],
		};
		expect(scopeViolation("nmap -p 1-65535 10.1.2.3", pentest)).toBeUndefined();
		expect(scopeViolation("curl http://10.1.2.4:49152/", pentest)).toBeUndefined();
		expect(scopeViolation("nmap 10.1.2.5", pentest)).toContain("out-of-scope endpoint");
		expect(scopeViolation("curl http://10.1.2.99:80/", pentest)).toContain("another platform challenge");
	});

	it("promotes an internal host only from an evidence-backed route through an authorized asset", () => {
		const pentest: ConfirmedScope = {
			category: "pentest",
			description: "pivot",
			target: "10.1.2.3",
			allowed: ["10.1.2.3"],
			constraints: [],
		};
		const { runner } = makeRunner({}, [], pentest);
		const base = {
			tree: "t1/a0",
			lineage: ["t1/a0"],
			author: "t1/a0",
			kind: "fact" as const,
			ts: 1,
			refs: ["t1/r1"],
		};
		const records: BlackboardRecord[] = [
			{
				...base,
				id: "t1/r2",
				payload: { factType: "asset", subject: "asset:entry", address: "10.1.2.3", assetType: "host" },
			},
			{
				...base,
				id: "t1/r3",
				payload: { factType: "asset", subject: "asset:internal", address: "172.16.9.8", assetType: "host" },
			},
			{
				...base,
				id: "t1/r4",
				payload: {
					factType: "route",
					subject: "route:entry-internal",
					from: "asset:entry",
					to: "asset:internal",
					relation: "reachable",
				},
			},
		];
		const added = runner.authorizeDiscoveredScope(records);
		expect(added).toEqual(["172.16.9.8"]);
		expect(scopeViolation("nmap 172.16.9.8", pentest, added)).toBeUndefined();
		expect(scopeViolation("nmap 172.16.9.9", pentest, added)).toContain("out-of-scope endpoint");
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

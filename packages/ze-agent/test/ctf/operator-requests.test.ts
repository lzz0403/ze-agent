/**
 * operator-requests.test.ts — F29: the dangerous-command gate (classify,
 * approve/deny memory, timeout default-deny) and the request_operator tool.
 */

import { describe, expect, it } from "vitest";
import { createAuthGateHook, createPolicyHook, createRequestOperatorTool } from "../../src/ctf/agent-runner.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { classifyDangerous, extractCommandTarget, OperatorRequestService } from "../../src/ctf/operator-requests.ts";

const SCOPE: ConfirmedScope = {
	category: "pentest",
	description: "Probe the authorized target",
	target: "https://target.htb",
	allowed: ["10.10.10.0/24"],
	constraints: [],
};

describe("danger classification", () => {
	it("matches the gated tool classes and ignores normal commands", () => {
		expect(classifyDangerous("hydra -l root -P rockyou.txt ssh://10.10.10.5")?.classId).toBe("cred-bruteforce");
		expect(classifyDangerous("ffuf -u https://target.htb/FUZZ -w wl.txt")?.classId).toBe("content-bruteforce");
		expect(classifyDangerous("sqlmap -u https://target.htb/?id=1")?.classId).toBe("sqli-auto");
		expect(classifyDangerous("hping3 --flood 10.10.10.5")?.classId).toBe("flooding");
		expect(classifyDangerous("masscan 10.10.10.0/24 -p- --rate 10000")?.classId).toBe("fast-scan");
		expect(classifyDangerous("nmap -sV 10.10.10.5")).toBeUndefined();
		expect(classifyDangerous("hashcat -m 0 hashes.txt rockyou.txt")).toBeUndefined(); // offline cracking is local
		expect(classifyDangerous("curl -s https://target.htb/hydra-notes")).toBeUndefined(); // word inside a path
	});

	it("recognizes path-qualified executables and Python script launchers", () => {
		expect(classifyDangerous("/usr/local/bin/hydra -l root ssh://10.10.10.5")?.classId).toBe("cred-bruteforce");
		expect(classifyDangerous("./tools/ffuf -u https://target.htb/FUZZ -w wl.txt")?.classId).toBe(
			"content-bruteforce",
		);
		expect(classifyDangerous("python3 /opt/sqlmap/sqlmap.py -u https://target.htb/?id=1")?.classId).toBe("sqli-auto");
		expect(classifyDangerous("/usr/bin/python -m sqlmap -u https://target.htb/?id=1")?.classId).toBe("sqli-auto");
		expect(classifyDangerous("C:\\tools\\masscan.exe 10.10.10.0/24")?.classId).toBe("fast-scan");
		expect(classifyDangerous("echo ./notes/sqlmap.py")).toBeUndefined();
	});

	it("extracts the target host for the memory key", () => {
		expect(extractCommandTarget("hydra ssh://10.10.10.5 -l root")).toBe("10.10.10.5");
		expect(extractCommandTarget("ffuf -u https://Target.HTB/FUZZ")).toBe("target.htb");
		expect(extractCommandTarget("echo hello")).toBe("unknown");
	});
});

describe("OperatorRequestService", () => {
	it("a target-scope grant pre-answers later same-class commands", async () => {
		const seen: string[] = [];
		const svc = new OperatorRequestService({ notify: (req) => seen.push(req.id), authTimeoutMs: 0 });
		const first = svc.requestAuth("t1/a0", "hydra ssh://10.10.10.5");
		expect(svc.list()).toHaveLength(1);
		svc.answer("q1", { approved: true, scope: "target" });
		expect((await first).approved).toBe(true);
		// second command, same class+target: no new request, answered from memory
		const second = await svc.requestAuth("t1/a0", "hydra -l admin ssh://10.10.10.5");
		expect(second.approved).toBe(true);
		expect(seen).toHaveLength(1);
	});

	it("a denial is remembered and auto-denies without re-asking", async () => {
		const svc = new OperatorRequestService({ authTimeoutMs: 0 });
		const first = svc.requestAuth("t1/a0", "ffuf -u https://target.htb/FUZZ -w wl.txt");
		svc.answer("q1", { approved: false, note: "no fuzzing this host" });
		const firstAnswer = await first;
		expect(firstAnswer.approved).toBe(false);
		expect(firstAnswer.note).toBe("no fuzzing this host");

		const second = await svc.requestAuth("t1/a0", "gobuster dir -u https://target.htb -w wl.txt");
		expect(second.approved).toBe(false);
		expect(second.note).toMatch(/already denied/);
		expect(svc.list()).toHaveLength(0); // never re-asked
		// a different class against the same target still asks
		const third = svc.requestAuth("t1/a0", "hydra ssh://target.htb");
		expect(svc.list()).toHaveLength(1);
		svc.abortAll();
		expect((await third).approved).toBe(false);
	});

	it("never caches an authorization decision when the target is unknown", async () => {
		const seen: string[] = [];
		const svc = new OperatorRequestService({ notify: (req) => seen.push(req.id), authTimeoutMs: 0 });
		const first = svc.requestAuth("t1/a0", "masscan --rate 1000");
		svc.answer("q1", { approved: true, scope: "target" });
		expect(await first).toMatchObject({ approved: true, scope: "once" });

		const second = svc.requestAuth("t1/a0", "/usr/bin/masscan --rate 500");
		expect(svc.list()).toHaveLength(1);
		expect(seen).toEqual(["q1", "q2"]);
		svc.abortAll();
		expect((await second).approved).toBe(false);
	});

	it("default-denies on timeout and resolves questions with text", async () => {
		const svc = new OperatorRequestService({ authTimeoutMs: 20, questionTimeoutMs: 20 });
		const denied = await svc.requestAuth("t1/a0", "masscan 10.10.10.0/24");
		expect(denied.approved).toBe(false);
		expect(denied.note).toMatch(/timeout/);

		const question = svc.askQuestion("t2/a1", "do you have a bigger wordlist?");
		expect(svc.list()[0]).toMatchObject({ kind: "question", agentID: "t2/a1" });
		svc.answer(svc.list()[0]!.id, { text: "use /opt/rockyou.txt" });
		expect(await question).toBe("use /opt/rockyou.txt");
		expect(svc.answer("q99", { text: "x" }).ok).toBe(false);
	});

	it("cancels a pending question on abort instead of waiting for the operator deadline", async () => {
		const svc = new OperatorRequestService({ questionTimeoutMs: 30 * 60 * 1000 });
		const ctl = new AbortController();
		const question = svc.askQuestion("t2/a1", "which tool path is installed?", ctl.signal);
		expect(svc.list()).toHaveLength(1);
		ctl.abort();
		expect(await question).toContain("aborted");
		expect(svc.list()).toHaveLength(0);
	});

	it("cancels only one agent's pending authorization when its turn ends", async () => {
		const svc = new OperatorRequestService({ authTimeoutMs: 0 });
		const first = svc.requestAuth("t1/a0", "hydra ssh://10.10.10.5");
		const second = svc.requestAuth("t2/a0", "masscan 10.10.10.0/24");
		svc.abortAgent("t1/a0", "turn deadline reached");
		expect((await first).note).toContain("turn deadline reached");
		expect(svc.list()).toHaveLength(1);
		svc.abortAll();
		expect((await second).approved).toBe(false);
	});
});

describe("auth gate hook", () => {
	const policy = createPolicyHook(SCOPE);
	const bash = (command: string) => ({ toolName: "bash", input: { command } });

	it("hard blocks still win instantly; plain commands pass through", async () => {
		const gate = createAuthGateHook(policy, undefined, "t1/a0");
		expect(await gate(bash("cat .ctf/x/forest.json"))).toMatchObject({ block: true });
		expect(await gate(bash("nmap -sV 10.10.10.5"))).toBeUndefined();
		expect(await gate({ toolName: "read", input: { path: "notes.md" } })).toBeUndefined();
	});

	it("without an operator channel the gate auto-denies dangerous commands", async () => {
		const gate = createAuthGateHook(policy, undefined, "t1/a0");
		const blocked = await gate(bash("hydra ssh://10.10.10.5"));
		expect(blocked).toMatchObject({ block: true });
		expect(blocked?.reason).toMatch(/operator authorization/);
		const managed = await gate({
			toolName: "run_via_session",
			input: { handle: "session:1", target: "10.10.10.5", command: "hydra ssh://10.10.10.5" },
		});
		expect(managed?.reason).toMatch(/operator authorization/);
	});

	it("approved commands execute; denied ones block with the operator's note", async () => {
		const svc = new OperatorRequestService({ authTimeoutMs: 0 });
		const gate = createAuthGateHook(policy, svc, "t1/a0");
		const pending = gate(bash("hydra ssh://10.10.10.5"));
		svc.answer("q1", { approved: true, scope: "once" });
		expect(await pending).toBeUndefined();

		const denied = gate(bash("sqlmap -u https://target.htb/?id=1"));
		// wait for the request to register, then deny it
		await new Promise((resolve) => setTimeout(resolve, 0));
		svc.answer("q2", { approved: false, note: "manual review first" });
		const blocked = await denied;
		expect(blocked).toMatchObject({ block: true });
		expect(blocked?.reason).toMatch(/manual review first/);
	});
});

describe("request_operator tool", () => {
	it("returns the operator's answer as the tool result", async () => {
		const svc = new OperatorRequestService({ questionTimeoutMs: 0 });
		const tool = createRequestOperatorTool();
		const pending = tool.execute(
			"call-1",
			{ question: "which wordlist path should I use?", context: "tried the bundled small list" },
			undefined as never,
			undefined as never,
			{ operator: svc, agentID: "t3/a2" } as never,
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const req = svc.list()[0]!;
		expect(req.summary).toContain("which wordlist path should I use?");
		expect(req.summary).toContain("tried the bundled small list");
		svc.answer(req.id, { text: "/opt/wordlists/lab-small.txt" });
		const result = await pending;
		const content = result.content[0];
		expect(content?.type).toBe("text");
		if (content?.type !== "text") throw new Error("expected text tool result");
		expect(content.text).toContain("/opt/wordlists/lab-small.txt");
	});

	it("rejects credential requests before they enter the durable agent session", async () => {
		const svc = new OperatorRequestService({ questionTimeoutMs: 0 });
		const tool = createRequestOperatorTool();
		await expect(
			tool.execute(
				"call-secret",
				{ question: "send me the SSH password", context: "need credentials for root" },
				undefined as never,
				undefined as never,
				{ operator: svc, agentID: "t3/a2" } as never,
			),
		).rejects.toThrow(/secret material is forbidden/);
		expect(svc.list()).toHaveLength(0);
	});

	it.each([
		"send the login details",
		"provide the SSH key",
		"what is the bearer token?",
		"请把登录口令发给我",
		"请提供账号密码",
		"目标的访问令牌是什么？",
	])("rejects English and Chinese secret-request variants: %s", async (question) => {
		const svc = new OperatorRequestService({ questionTimeoutMs: 0 });
		const tool = createRequestOperatorTool();
		await expect(
			tool.execute(
				"call-secret-variant",
				{ question },
				undefined as never,
				undefined as never,
				{ operator: svc, agentID: "t3/a2" } as never,
			),
		).rejects.toThrow(/secret material is forbidden/);
		expect(svc.list()).toHaveLength(0);
	});

	it("throws without an operator channel", async () => {
		const tool = createRequestOperatorTool();
		await expect(
			tool.execute(
				"call-1",
				{ question: "x" },
				undefined as never,
				undefined as never,
				{
					agentID: "t3/a2",
				} as never,
			),
		).rejects.toThrow(/no operator channel/);
	});
});

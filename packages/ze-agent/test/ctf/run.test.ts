/**
 * run.test.ts — the engine's interactive input layer (§14.19): the revive
 * command is intercepted before prompt dispatch, validated, and applied
 * through the engine's revival entry; unknown/alive records come back with
 * an explanation; quit aborts through the root AbortController.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createLiveModelsFromEnv,
	exactEndpointFetch,
	InteractiveConsole,
	openCodeGoHeaders,
	parseFlagCommand,
	parseKillCommand,
	parseReviveCommand,
	type ReviveTarget,
} from "../../src/ctf/run.ts";
import type { FlagSlot, PendingFlag, RejectedFlag } from "../../src/ctf/tree/types.ts";

describe("parseReviveCommand (§14.19)", () => {
	it("parses `revive <recordID> <reason>` with a multi-word reason", () => {
		expect(parseReviveCommand("revive t2/r7 a WAF bypass exists")).toEqual({
			recordID: "t2/r7",
			reason: "a WAF bypass exists",
		});
		expect(parseReviveCommand("  Revive   t1/r3   new intel  ")).toEqual({ recordID: "t1/r3", reason: "new intel" });
	});

	it("rejects malformed revive lines", () => {
		expect(parseReviveCommand("revive")).toBe("invalid");
		expect(parseReviveCommand("revive t2/r7")).toBe("invalid");
		expect(parseReviveCommand("revive   ")).toBe("invalid");
	});

	it("ignores non-revive lines", () => {
		expect(parseReviveCommand("reviver t2/r7 x")).toBeUndefined();
		expect(parseReviveCommand("hello")).toBeUndefined();
		expect(parseReviveCommand("")).toBeUndefined();
	});
});

describe("parseKillCommand (F15)", () => {
	it("parses `kill <agentID>`", () => {
		expect(parseKillCommand("kill t2/a0")).toBe("t2/a0");
		expect(parseKillCommand("  Kill   t1/a3  ")).toBe("t1/a3");
	});

	it("rejects malformed kill lines", () => {
		expect(parseKillCommand("kill")).toBe("invalid");
		expect(parseKillCommand("kill   ")).toBe("invalid");
		expect(parseKillCommand("kill t1/a0 extra")).toBe("invalid");
	});

	it("ignores non-kill lines", () => {
		expect(parseKillCommand("killer t1/a0")).toBeUndefined();
		expect(parseKillCommand("hello")).toBeUndefined();
		expect(parseKillCommand("")).toBeUndefined();
	});
});

function makeConsole(
	lines: string[],
	reviveResult: { ok: boolean; error?: string } = { ok: true },
	queueOptions: { flagCount?: number; slots?: FlagSlot[]; trees?: string[] } = {},
	killResult: { ok: boolean; killed?: string[]; error?: string } = { ok: true },
) {
	const queue = [...lines];
	const prints: string[] = [];
	const reviveCalls: [string, string][] = [];
	const flagCalls: [string, string, string?][] = [];
	const killCalls: string[] = [];
	const wakeCalls: string[] = [];
	const steerCalls: [string, string?][] = [];
	let pending: PendingFlag[] = [];
	const rejected: RejectedFlag[] = [];
	const queueFlagCount = queueOptions.flagCount ?? 1;
	const queueSlots = queueOptions.slots ?? [];
	const queueTrees = queueOptions.trees ?? [];
	const engine: ReviveTarget = {
		revive: async (recordID, reason) => {
			reviveCalls.push([recordID, reason]);
			return reviveResult;
		},
		killAgent: async (agentID) => {
			killCalls.push(agentID);
			return killResult.ok ? { ...killResult, killed: killResult.killed ?? [agentID] } : killResult;
		},
		wake: async (agentID) => {
			wakeCalls.push(agentID);
			return { ok: true };
		},
		steer: async (text, tree) => {
			steerCalls.push(tree === undefined ? [text] : [text, tree]);
			return { ok: true, directionId: `direction-${steerCalls.length}` };
		},
		confirmFlag: async (recordId, slot) => {
			flagCalls.push(slot === undefined ? ["accept", recordId] : ["accept", recordId, slot]);
			const found = pending.some((entry) => entry.recordId === recordId);
			if (found) pending = pending.filter((entry) => entry.recordId !== recordId);
			return found ? { ok: true } : { ok: false, error: `no pending flag candidate for record "${recordId}"` };
		},
		rejectFlag: async (recordId, reason) => {
			flagCalls.push(["reject", recordId, reason]);
			const entry = pending.find((candidate) => candidate.recordId === recordId);
			if (entry === undefined) return { ok: false, error: `no pending flag candidate for record "${recordId}"` };
			pending = pending.filter((candidate) => candidate.recordId !== recordId);
			rejected.push({ recordId, candidateFlag: entry.candidateFlag, reason, at: 1 });
			return { ok: true };
		},
		flagQueue: () => ({ pending, rejected, flagCount: queueFlagCount, slots: queueSlots, trees: queueTrees }),
	};
	const ctl = new AbortController();
	const console_ = new InteractiveConsole(
		async () => queue.shift(),
		engine,
		ctl,
		(text) => prints.push(text),
	);
	return {
		console_,
		prints,
		reviveCalls,
		flagCalls,
		killCalls,
		wakeCalls,
		steerCalls,
		ctl,
		seedPending: (entry: PendingFlag) => pending.push(entry),
	};
}

describe("InteractiveConsole (§14.19 input layer)", () => {
	it("intercepts revive before prompt dispatch and applies it through the engine", async () => {
		const { console_, prints, reviveCalls } = makeConsole(["revive t2/r7 WAF bypass exists"]);
		await console_.run();
		expect(reviveCalls).toEqual([["t2/r7", "WAF bypass exists"]]);
		expect(prints.some((p) => p.includes("revived t2/r7"))).toBe(true);
	});

	it("rejects with an explanation when the engine refuses the record", async () => {
		const { console_, prints } = makeConsole(["revive t2/r7 whatever"], { ok: false, error: '"t2/r7" is alive' });
		await console_.run();
		expect(prints.some((p) => p.includes("revival rejected") && p.includes("is alive"))).toBe(true);
	});

	it("a malformed revive line prints usage and never reaches the engine", async () => {
		const { console_, prints, reviveCalls } = makeConsole(["revive t2/r7"]);
		await console_.run();
		expect(reviveCalls).toHaveLength(0);
		expect(prints.some((p) => p.includes("usage: revive"))).toBe(true);
	});

	it("routes free text and explicit tree-targeted input to steering", async () => {
		const { console_, prints, reviveCalls, steerCalls } = makeConsole([
			"please try the backup virtual host",
			"steer t1/a0 prioritize the alternate port",
		]);
		await console_.run();
		expect(reviveCalls).toHaveLength(0);
		expect(steerCalls).toEqual([["please try the backup virtual host"], ["prioritize the alternate port", "t1/a0"]]);
		expect(prints.filter((p) => p.includes("steering applied"))).toHaveLength(2);
	});

	it("quit aborts the run through the root AbortController", async () => {
		const { console_, ctl } = makeConsole(["quit"]);
		await console_.run();
		expect(ctl.signal.aborted).toBe(true);
	});

	it("intercepts kill before prompt dispatch and forwards it to the engine (F15)", async () => {
		const { console_, prints, killCalls } = makeConsole(["kill t2/a0"], { ok: true }, {}, { ok: true });
		await console_.run();
		expect(killCalls).toEqual(["t2/a0"]);
		expect(prints.some((p) => p.includes("shut down t2/a0"))).toBe(true);
	});

	it("kill prints the descendant count and the rejection reason", async () => {
		const cascade = makeConsole(["kill t1/a0"], { ok: true }, {}, { ok: true, killed: ["t1/a0", "t1/a1", "t1/a2"] });
		await cascade.console_.run();
		expect(cascade.prints.some((p) => p.includes("shut down t1/a0 (+2 descendants)"))).toBe(true);

		const rejected = makeConsole(["kill t1/a0"], { ok: true }, {}, { ok: false, error: "t1/a0 is already dead" });
		await rejected.console_.run();
		expect(rejected.prints.some((p) => p.includes("shutdown rejected") && p.includes("already dead"))).toBe(true);
	});

	it("a malformed kill line prints usage and never reaches the engine", async () => {
		const { console_, prints, killCalls } = makeConsole(["kill"]);
		await console_.run();
		expect(killCalls).toHaveLength(0);
		expect(prints.some((p) => p.includes("usage: kill"))).toBe(true);
	});

	it("operator commands run while a pending question waits for the next non-command line", async () => {
		const { console_, reviveCalls } = makeConsole(["revive t2/r7 new evidence", "actual answer"]);
		const answer = console_.ask("describe a starting point:");
		await console_.run();
		expect(await answer).toBe("actual answer");
		expect(reviveCalls).toEqual([["t2/r7", "new evidence"]]);
	});

	it("rejects bare steer and wake instead of persisting them as directions", async () => {
		const { console_, prints, steerCalls, wakeCalls } = makeConsole(["steer", "wake"]);
		await console_.run();
		expect(steerCalls).toHaveLength(0);
		expect(wakeCalls).toHaveLength(0);
		expect(prints.some((line) => line.includes("usage: steer"))).toBe(true);
		expect(prints.some((line) => line.includes("usage: wake"))).toBe(true);
	});

	it("returns on EOF and on abort while waiting for a line", async () => {
		const { console_ } = makeConsole([]);
		await console_.run(); // EOF immediately

		const ctl = new AbortController();
		const hanging = new InteractiveConsole(
			() => new Promise<string | undefined>(() => undefined), // never resolves
			{
				revive: async () => ({ ok: true }),
				steer: async () => ({ ok: true }),
				killAgent: async () => ({ ok: true, killed: [] }),
				confirmFlag: async () => ({ ok: true }),
				rejectFlag: async () => ({ ok: true }),
				flagQueue: () => ({ pending: [], rejected: [], flagCount: 1, slots: [], trees: [] }),
			},
			ctl,
			() => undefined,
		);
		const runDone = hanging.run();
		ctl.abort();
		await runDone; // must resolve despite the never-resolving nextLine
	});
});

describe("parseFlagCommand (§14.9/F12)", () => {
	it("parses the list, accept, and reject forms", () => {
		expect(parseFlagCommand("flag")).toEqual({ action: "list" });
		expect(parseFlagCommand("  FLAG   ")).toEqual({ action: "list" });
		expect(parseFlagCommand("flag accept t1/r5")).toEqual({ action: "accept", recordId: "t1/r5" });
		expect(parseFlagCommand("flag accept t1/r5 flag2")).toEqual({
			action: "accept",
			recordId: "t1/r5",
			slot: "flag2",
		});
		expect(parseFlagCommand("flag reject t1/r5")).toEqual({
			action: "reject",
			recordId: "t1/r5",
			reason: "no reason given",
		});
		expect(parseFlagCommand("flag reject t1/r5 looks fabricated")).toEqual({
			action: "reject",
			recordId: "t1/r5",
			reason: "looks fabricated",
		});
	});

	it("rejects malformed flag lines and ignores non-flag lines", () => {
		expect(parseFlagCommand("flag accept")).toBe("invalid");
		expect(parseFlagCommand("flag blah t1/r5")).toBe("invalid");
		expect(parseFlagCommand("flagger accept t1/r5")).toBeUndefined();
		expect(parseFlagCommand("hello")).toBeUndefined();
	});
});

describe("InteractiveConsole flag commands (§14.9/F12)", () => {
	it("`flag` lists the operator queue", async () => {
		const { console_, prints, seedPending } = makeConsole(["flag"]);
		seedPending({ recordId: "t1/r5", tree: "t1/a0", candidateFlag: "flag{abc}", command: "cat /flag", at: 1 });
		await console_.run();
		const output = prints.join("\n");
		expect(output).toContain("t1/r5");
		expect(output).toContain("flag{abc}");
		expect(output).toContain("cat /flag");
	});

	it("`flag accept` confirms through the engine; unknown records explain themselves", async () => {
		const { console_, prints, flagCalls, seedPending } = makeConsole(["flag accept t1/r5", "flag accept t1/r9"]);
		seedPending({ recordId: "t1/r5", tree: "t1/a0", candidateFlag: "flag{abc}", command: "cat /flag", at: 1 });
		await console_.run();
		expect(flagCalls).toEqual([
			["accept", "t1/r5"],
			["accept", "t1/r9"],
		]);
		expect(prints.some((p) => p.includes("flag confirmed"))).toBe(true);
		expect(prints.some((p) => p.includes("flag accept rejected") && p.includes("t1/r9"))).toBe(true);
	});

	it("`flag accept <recordID> <slot>` forwards the slot to the engine (F13)", async () => {
		const { console_, prints, flagCalls, seedPending } = makeConsole(["flag accept t1/r5 flag2"]);
		seedPending({ recordId: "t1/r5", tree: "t1/a0", candidateFlag: "flag{abc}", command: "cat /flag", at: 1 });
		await console_.run();
		expect(flagCalls).toEqual([["accept", "t1/r5", "flag2"]]);
		expect(prints.some((p) => p.includes("flag confirmed"))).toBe(true);
	});

	it("`flag` renders per-tree slot occupancy above the pending queue (F13/F14)", async () => {
		const { console_, prints, seedPending } = makeConsole(
			["flag"],
			{ ok: true },
			{
				flagCount: 2,
				trees: ["t1/a0", "t2/a0"],
				slots: [
					{
						slot: "flag1",
						flag: "flag{abc}",
						tree: "t1/a0",
						recordId: "t1/r3",
						target: "https://target.htb",
						port: "8080",
						service: "http",
						vuln: "sqli",
						at: 1,
					},
				],
			},
		);
		seedPending({
			recordId: "t2/r5",
			tree: "t2/a0",
			candidateFlag: "flag{def}",
			command: "./solve",
			slot: "flag2",
			target: "10.0.0.2",
			port: "22",
			service: "ssh",
			at: 2,
		});
		await console_.run();
		const output = prints.join("\n");
		expect(output).toContain("flag slots by tree (the run ends when every tree's slots are confirmed):");
		// the filled tree leads with its confirmed slot, soft context in parens
		expect(output).toContain("t1/a0: flag1: confirmed — flag{abc} (https://target.htb:8080 http sqli); flag2: open");
		// a tree with nothing confirmed still shows its open slots
		expect(output).toContain("t2/a0: flag1: open; flag2: open");
		// pending candidates carry their soft context too
		expect(output).toContain('t2/r5 [t2/a0] (slot flag2) "flag{def}" (10.0.0.2:22 ssh) — proof command: ./solve');
	});

	it("`flag reject` forwards the default and the explicit reason", async () => {
		const { console_, prints, flagCalls, seedPending } = makeConsole([
			"flag reject t1/r5",
			"flag reject t1/r6 made up",
		]);
		seedPending({ recordId: "t1/r5", tree: "t1/a0", candidateFlag: "flag{abc}", command: "cat /flag", at: 1 });
		seedPending({ recordId: "t1/r6", tree: "t1/a0", candidateFlag: "flag{def}", command: "./solve", at: 2 });
		await console_.run();
		expect(flagCalls).toEqual([
			["reject", "t1/r5", "no reason given"],
			["reject", "t1/r6", "made up"],
		]);
		expect(prints.filter((p) => p.includes("candidate rejected"))).toHaveLength(2);
	});

	it("a malformed flag line prints usage and never reaches the engine", async () => {
		const { console_, prints, flagCalls } = makeConsole(["flag accept"]);
		await console_.run();
		expect(flagCalls).toHaveLength(0);
		expect(prints.some((p) => p.includes("usage: flag"))).toBe(true);
	});
});

describe("createLiveModelsFromEnv (§14.18 model API precedence)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("ze-agentdev.json token/baseUrl win over env and defaults", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", undefined);
		vi.stubEnv("SPIKE_KIMI_TOKEN", undefined);
		vi.stubEnv("ZE_KIMI_CREDENTIALS", "C:/nonexistent/creds.json");
		vi.stubEnv("SPIKE_KIMI_CREDENTIALS", undefined);
		const live = createLiveModelsFromEnv({}, { token: "cfg-token", baseUrl: "https://cfg.example.com" });
		expect(live?.mainModel.baseUrl).toBe("https://cfg.example.com");
	});

	it("exact endpoint fetch ignores the SDK-appended protocol path", async () => {
		const transport = vi.fn(async () => new Response("ok"));
		const endpoint = "https://gateway.example.test/proxy/exact-endpoint";
		await exactEndpointFetch(endpoint, transport)("https://ignored.example/v1/chat/completions", {
			method: "POST",
			body: "{}",
		});
		expect(transport).toHaveBeenCalledWith(endpoint, { method: "POST", body: "{}" });
	});

	it("env baseUrl beats the built-in default when config has none", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", "env-token");
		vi.stubEnv("ZE_BASE_URL", "https://env.example.com");
		const live = createLiveModelsFromEnv({});
		expect(live?.mainModel.baseUrl).toBe("https://env.example.com");
	});

	it("config credentials path is used for the token file", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", undefined);
		vi.stubEnv("SPIKE_KIMI_TOKEN", undefined);
		vi.stubEnv("ZE_KIMI_CREDENTIALS", "C:/nonexistent/env-creds.json");
		vi.stubEnv("SPIKE_KIMI_CREDENTIALS", undefined);
		// a credentials path that does not exist either → no token → undefined
		expect(createLiveModelsFromEnv({}, { credentials: "C:/nonexistent/cfg-creds.json" })).toBeUndefined();
	});

	it("defaults to the anthropic-messages protocol when api and ZE_API are unset", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", "tok");
		vi.stubEnv("ZE_API", undefined);
		const live = createLiveModelsFromEnv({});
		expect(live?.mainModel.api).toBe("anthropic-messages");
		expect(live?.mainModel.provider).toBe("kimi");
	});

	it('api: "openai" wires the openai-completions protocol and provider shape', () => {
		const live = createLiveModelsFromEnv(
			{},
			{ token: "tok", baseUrl: "https://openrouter.example.com/v1", api: "openai" },
		);
		expect(live?.mainModel.api).toBe("openai-completions");
		expect(live?.mainModel.provider).toBe("openai-compatible");
		expect(live?.treeModel.api).toBe("openai-completions");
		expect(live?.verifyModel.api).toBe("openai-completions");
		// the endpoint's own bare model ids pass through under either protocol
		expect(createLiveModelsFromEnv({ default: "deepseek-chat" }, { token: "tok", api: "openai" })?.mainModel.id).toBe(
			"deepseek-chat",
		);
	});

	it("ZE_API=openai is the env fallback; the config api field wins over it", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", "tok");
		vi.stubEnv("ZE_API", "openai");
		expect(createLiveModelsFromEnv({})?.mainModel.api).toBe("openai-completions");
		expect(createLiveModelsFromEnv({}, { api: "anthropic" })?.mainModel.api).toBe("anthropic-messages");
	});

	it("an unrecognized ZE_API falls back to anthropic", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", "tok");
		vi.stubEnv("ZE_API", "gemini");
		expect(createLiveModelsFromEnv({})?.mainModel.api).toBe("anthropic-messages");
	});

	it("opencode-go uses its model catalog to select each model's wire API", () => {
		const deepseek = createLiveModelsFromEnv(
			{ default: "deepseek-v4.1-flash" },
			{
				token: "go-token",
				api: "opencode-go",
				baseUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
				baseUrlMode: "exact",
			},
		);
		expect(deepseek?.mainModel).toMatchObject({
			id: "deepseek-v4.1-flash",
			provider: "opencode-go",
			api: "openai-completions",
			baseUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
		});

		const luna = createLiveModelsFromEnv(
			{ default: "opencode-go/gpt-5.6-luna" },
			{ token: "go-token", api: "opencode-go" },
		);
		expect(luna?.mainModel.api).toBe("openai-responses");
		expect(luna?.mainModel.provider).toBe("opencode-go");
		expect(luna?.mainModel.baseUrl).toBe("https://opencode.ai/zen/go/v1");
		const proxied = createLiveModelsFromEnv(
			{ default: "deepseek-v4.1-flash" },
			{
				token: "go-token",
				api: "opencode-go",
				baseUrl: "https://match.example/llm-gateway/proxy/e/code",
				baseUrlMode: "base",
			},
		);
		expect(proxied?.mainModel.baseUrl).toBe("https://match.example/llm-gateway/proxy/e/code");
	});

	it("opencode-go replaces static identity headers with the current agent session", () => {
		const headers = openCodeGoHeaders(
			{ "X-Custom": "kept", "User-Agent": "old", "X-OpenCode-Session": "stale" },
			"agent-session-42",
			"fallback-session",
		);
		expect(headers["X-Custom"]).toBe("kept");
		expect(headers["user-agent"]).toMatch(/^ze-agent\//);
		expect(headers["x-opencode-session"]).toBe("agent-session-42");
		expect(Object.keys(headers).filter((name) => name.toLowerCase() === "x-opencode-session")).toHaveLength(1);
		expect(openCodeGoHeaders(undefined, undefined, "fallback-session")["x-opencode-session"]).toBe(
			"fallback-session",
		);
	});

	it("opencode-go accepts the standard OPENCODE_API_KEY environment variable", () => {
		vi.stubEnv("OPENCODE_API_KEY", "go-env-token");
		const live = createLiveModelsFromEnv({ default: "deepseek-v4.1-flash" }, { api: "opencode-go" });
		expect(live?.mainModel.provider).toBe("opencode-go");
	});
});

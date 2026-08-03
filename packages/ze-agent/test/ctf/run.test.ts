/**
 * run.test.ts — the engine's interactive input layer (§14.19): the revive
 * command is intercepted before prompt dispatch, validated, and applied
 * through the engine's revival entry; unknown/alive records come back with
 * an explanation; quit aborts through the root AbortController.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createLiveModelsFromEnv,
	InteractiveConsole,
	parseReviveCommand,
	type ReviveTarget,
} from "../../src/ctf/run.ts";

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

describe("InteractiveConsole (§14.19 input layer)", () => {
	function makeConsole(lines: string[], reviveResult: { ok: boolean; error?: string } = { ok: true }) {
		const queue = [...lines];
		const prints: string[] = [];
		const reviveCalls: [string, string][] = [];
		const engine: ReviveTarget = {
			revive: async (recordID, reason) => {
				reviveCalls.push([recordID, reason]);
				return reviveResult;
			},
		};
		const ctl = new AbortController();
		const console_ = new InteractiveConsole(
			async () => queue.shift(),
			engine,
			ctl,
			(text) => prints.push(text),
		);
		return { console_, prints, reviveCalls, ctl };
	}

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

	it("unrecognized input gets a hint; tree agents take no direct prompts", async () => {
		const { console_, prints, reviveCalls } = makeConsole(["please tell agent t1/a0 to try harder"]);
		await console_.run();
		expect(reviveCalls).toHaveLength(0);
		expect(prints.some((p) => p.includes("revive <recordID> <reason>"))).toBe(true);
	});

	it("quit aborts the run through the root AbortController", async () => {
		const { console_, ctl } = makeConsole(["quit"]);
		await console_.run();
		expect(ctl.signal.aborted).toBe(true);
	});

	it("a pending §14.17 question consumes the next line, even one shaped like a command", async () => {
		const { console_, reviveCalls } = makeConsole(["revive t2/r7 not-a-command-the-answer"]);
		const answer = console_.ask("describe a starting point:");
		await console_.run();
		expect(await answer).toBe("revive t2/r7 not-a-command-the-answer");
		expect(reviveCalls).toHaveLength(0);
	});

	it("returns on EOF and on abort while waiting for a line", async () => {
		const { console_ } = makeConsole([]);
		await console_.run(); // EOF immediately

		const ctl = new AbortController();
		const hanging = new InteractiveConsole(
			() => new Promise<string | undefined>(() => undefined), // never resolves
			{ revive: async () => ({ ok: true }) },
			ctl,
			() => undefined,
		);
		const runDone = hanging.run();
		ctl.abort();
		await runDone; // must resolve despite the never-resolving nextLine
	});
});

describe("createLiveModelsFromEnv (§14.18 model API precedence)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("ze-agent.json token/baseUrl win over env and defaults", () => {
		vi.stubEnv("ZE_KIMI_TOKEN", undefined);
		vi.stubEnv("SPIKE_KIMI_TOKEN", undefined);
		vi.stubEnv("ZE_KIMI_CREDENTIALS", "C:/nonexistent/creds.json");
		vi.stubEnv("SPIKE_KIMI_CREDENTIALS", undefined);
		const live = createLiveModelsFromEnv({}, { token: "cfg-token", baseUrl: "https://cfg.example.com" });
		expect(live?.mainModel.baseUrl).toBe("https://cfg.example.com");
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
});

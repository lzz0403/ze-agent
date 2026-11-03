/**
 * config.test.ts — budget resolution tests (§9, §16/F2).
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_FILE_NAME, VERSION } from "../../src/config.ts";
import {
	ConfigError,
	ensureUserConfig,
	getUserConfigPath,
	parseBudgetFlag,
	parseBudgetOverrides,
	parseZeAgentConfig,
	resolveBudgets,
} from "../../src/ctf/config.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";

let cwd: string;

beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "ze-f2-config-"));
});

afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});

async function writeConfig(text: string, name = "ze-agentdev.json"): Promise<string> {
	const path = join(cwd, name);
	await writeFile(path, text, "utf8");
	return path;
}

describe("resolveBudgets precedence (§9: CLI > ze-agentdev.json > defaults)", () => {
	it("uses the dev config filename and display version", () => {
		expect(CONFIG_FILE_NAME).toBe("ze-agentdev.json");
		expect(VERSION).toBe("dev0.2.1");
		expect(getUserConfigPath().replace(/\\/g, "/")).toMatch(/\.ze-agent\/ze-agentdev\.json$/);
	});

	it("returns the §9 defaults when nothing overrides them", async () => {
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false });
		expect(resolved.budgets).toEqual(DEFAULT_BUDGETS);
		expect(resolved.file).toBeUndefined();
	});

	it("ze-agentdev.json budgets override the defaults, partially", async () => {
		await writeConfig(JSON.stringify({ budgets: { maxTrees: 8, patrolIntervalSec: 30 } }));
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false });
		expect(resolved.budgets.maxTrees).toBe(8);
		expect(resolved.budgets.patrolIntervalSec).toBe(30);
		expect(resolved.budgets.maxDepth).toBe(DEFAULT_BUDGETS.maxDepth);
	});

	it("does not discover the retired ze-agent.json filename", async () => {
		await writeConfig(JSON.stringify({ budgets: { maxTrees: 99 } }), "ze-agent.json");
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false });
		expect(resolved.file).toBeUndefined();
		expect(resolved.budgets).toEqual(DEFAULT_BUDGETS);
	});

	it("CLI --budget flags override the file", async () => {
		await writeConfig(JSON.stringify({ budgets: { maxTrees: 8 } }));
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false, cliBudgets: ["maxTrees=2"] });
		expect(resolved.budgets.maxTrees).toBe(2);
	});

	it("--config path wins over cwd discovery", async () => {
		await writeConfig(JSON.stringify({ budgets: { maxTrees: 8 } }));
		const explicit = await writeConfig(JSON.stringify({ budgets: { maxTrees: 6 } }), "other.json");
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false, configPath: explicit });
		expect(resolved.budgets.maxTrees).toBe(6);
		expect(resolved.filePath).toBe(explicit);
	});

	it("a missing --config file is a hard error", async () => {
		await expect(
			resolveBudgets({ cwd, includeUserConfig: false, configPath: join(cwd, "nope.json") }),
		).rejects.toThrow(ConfigError);
	});
});

describe("validation", () => {
	it("keeps web search configuration independent of the model API", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({
				api: "openai",
				webSearch: {
					enabled: true,
					token: "search-token",
					baseUrl: "https://api.deepseek.com/",
				},
			}),
			"test",
		);
		expect(parsed.webSearch).toEqual({ enabled: true, token: "search-token", baseUrl: "https://api.deepseek.com" });
		expect(() => parseZeAgentConfig(JSON.stringify({ webSearch: { enabled: true } }), "test")).toThrow(ConfigError);
	});
	it("accepts explicit operating modes and rejects unknown modes", () => {
		expect(parseZeAgentConfig(JSON.stringify({ mode: "normal" }), "test").mode).toBe("normal");
		expect(parseZeAgentConfig(JSON.stringify({ mode: "platform" }), "test").mode).toBe("platform");
		expect(() => parseZeAgentConfig(JSON.stringify({ mode: "hybrid" }), "test")).toThrow(ConfigError);
	});

	it("infers platform mode for TSec Benchmark configs", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({ platform: { baseUrl: "https://benchmark.example", benchmarkToken: "secret" } }),
			"test",
		);
		expect(parsed.mode).toBe("platform");
	});

	it("selects Slab Match and leaves its model gateway disabled by default", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({
				platform: { provider: "slab-match", baseUrl: "https://match.example", accessKey: "agent-key" },
			}),
			"test",
		);
		expect(parsed.mode).toBe("platform");
		expect(parsed.platform).toMatchObject({ provider: "slab-match", accessKey: "agent-key" });
		expect(parsed.platform?.useGateway).toBeUndefined();
		expect(parsed.platformModel).toBeUndefined();
	});

	it("accepts only the three platform flag submission formats", () => {
		for (const flagSubmissionFormat of ["content", "wrapped", "both"] as const) {
			const parsed = parseZeAgentConfig(
				JSON.stringify({
					platform: {
						provider: "slab-match",
						baseUrl: "https://match.example",
						accessKey: "agent-key",
						flagSubmissionFormat,
					},
				}),
				"test",
			);
			expect(parsed.platform?.flagSubmissionFormat).toBe(flagSubmissionFormat);
		}
		expect(() =>
			parseZeAgentConfig(
				JSON.stringify({
					platform: {
						provider: "slab-match",
						baseUrl: "https://match.example",
						accessKey: "agent-key",
						flagSubmissionFormat: "auto",
					},
				}),
				"test",
			),
		).toThrow(/platform.flagSubmissionFormat/);
	});

	it("requires a gateway URL only when Slab Match gateway routing is enabled", () => {
		expect(() =>
			parseZeAgentConfig(
				JSON.stringify({
					platform: {
						provider: "slab-match",
						baseUrl: "https://match.example",
						accessKey: "agent-key",
						useGateway: true,
					},
				}),
				"test",
			),
		).toThrow(/platform.gatewayUrl/);
		expect(
			parseZeAgentConfig(
				JSON.stringify({
					platform: {
						provider: "slab-match",
						baseUrl: "https://match.example",
						accessKey: "agent-key",
						useGateway: true,
						gatewayUrl: "https://match.example/llm-gateway/proxy/e/code",
					},
				}),
				"test",
			).platform?.gatewayUrl,
		).toBe("https://match.example/llm-gateway/proxy/e/code");
	});

	it("rejects every removed platform integration key", () => {
		for (const removed of [
			{ adapter: "compare" },
			{ skill: "platform-old" },
			{ serverHost: "https://old.example" },
			{ accessKey: "old-secret" },
		]) {
			expect(() =>
				parseZeAgentConfig(
					JSON.stringify({
						platform: { baseUrl: "https://benchmark.example", benchmarkToken: "secret", ...removed },
					}),
					"test",
				),
			).toThrow(/TSec Benchmark API/);
		}
	});

	it("accepts an optional dedicated platform gateway", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({
				platform: {
					baseUrl: "https://benchmark.example",
					benchmarkToken: "secret",
					pollIntervalSec: 30,
					autoStartEnvironments: true,
				},
				platformModel: {
					model: "k3-256k",
					baseUrl: "https://gateway.example/exact",
					baseUrlMode: "exact",
					api: "anthropic",
					token: "model-secret",
				},
			}),
			"test",
		);
		expect(parsed.platform?.baseUrl).toBe("https://benchmark.example");
		expect(parsed.platformModel?.model).toBe("k3-256k");
	});

	it("uses the default model when platformModel is omitted", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({ platform: { baseUrl: "https://benchmark.example", benchmarkToken: "secret" } }),
			"test",
		);
		expect(parsed.platform).toBeDefined();
		expect(parsed.platformModel).toBeUndefined();
	});

	it("accepts the dedicated OpenCode Go adapter without a manually configured endpoint", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({
				model: "deepseek-v4.1-flash",
				api: "opencode-go",
				token: "go-secret",
				platformModel: {
					model: "gpt-5.6-luna",
					api: "opencode-go",
					token: "platform-go-secret",
				},
			}),
			"test",
		);
		expect(parsed.api).toBe("opencode-go");
		expect(parsed.platformModel).toEqual({
			model: "gpt-5.6-luna",
			api: "opencode-go",
			token: "platform-go-secret",
		});
	});

	it("accepts and validates the coordinator concurrency limit", () => {
		const parsed = parseZeAgentConfig(
			JSON.stringify({
				platform: {
					baseUrl: "https://benchmark.example",
					benchmarkToken: "secret",
					maxConcurrentExercises: 3,
				},
			}),
			"test",
		);
		expect(parsed.platform?.maxConcurrentExercises).toBe(3);
		expect(() =>
			parseZeAgentConfig(
				JSON.stringify({
					platform: {
						baseUrl: "https://benchmark.example",
						benchmarkToken: "secret",
						maxConcurrentExercises: 4,
					},
				}),
				"test",
			),
		).toThrow(ConfigError);
	});

	it("accepts user-selected platform models and base URL mode", () => {
		expect(
			parseZeAgentConfig(
				JSON.stringify({
					platformModel: {
						model: "provider/custom-model",
						baseUrl: "https://gateway.example",
						baseUrlMode: "base",
						api: "anthropic",
						token: "secret",
					},
				}),
				"test",
			),
		).toMatchObject({ platformModel: { model: "provider/custom-model", baseUrlMode: "base" } });
	});
	it("rejects invalid CLI entries with the §9 key list", () => {
		expect(parseBudgetFlag("maxTrees=4")).toEqual({ key: "maxTrees", value: 4 });
		expect(parseBudgetFlag("nope=1").problem).toContain("unknown budget");
		expect(parseBudgetFlag("maxTrees").problem).toContain("key=value");
		expect(parseBudgetFlag("maxTrees=abc").problem).toContain("positive integer");
		expect(parseBudgetFlag("maxTrees=0").problem).toContain("positive integer");
		expect(parseBudgetFlag("maxTrees=-2").problem).toContain("positive integer");
		expect(parseBudgetFlag("maxTrees=1.5").problem).toContain("positive integer");
	});

	it("CLI problems abort resolution and are all reported", async () => {
		const error = await resolveBudgets({ cwd, includeUserConfig: false, cliBudgets: ["nope=1", "maxTrees=0"] }).catch(
			(e) => e,
		);
		expect(error).toBeInstanceOf(ConfigError);
		expect(error.problems).toHaveLength(2);
		expect(error.message).toContain("nope");
		expect(error.message).toContain("maxTrees");
	});

	it("rejects bad file documents", async () => {
		await writeConfig("{ not json");
		await expect(resolveBudgets({ cwd, includeUserConfig: false })).rejects.toThrow("invalid JSON");

		await writeConfig("[1,2]");
		await expect(resolveBudgets({ cwd, includeUserConfig: false })).rejects.toThrow("top level");

		await writeConfig(JSON.stringify({ budgets: ["maxTrees"] }));
		await expect(resolveBudgets({ cwd, includeUserConfig: false })).rejects.toThrow("budgets");

		await writeConfig(JSON.stringify({ budgets: { wat: 1 } }));
		await expect(resolveBudgets({ cwd, includeUserConfig: false })).rejects.toThrow('unknown budget "wat"');

		await writeConfig(JSON.stringify({ budgets: { maxTrees: 0 } }));
		await expect(resolveBudgets({ cwd, includeUserConfig: false })).rejects.toThrow("positive integer");
	});

	it("parses the §14.18 per-role model overrides and validates their shape", () => {
		const config = parseZeAgentConfig(
			JSON.stringify({ mainModel: "openai/gpt-5", treeModel: "anthropic/claude" }),
			"t",
		);
		expect(config.mainModel).toBe("openai/gpt-5");
		expect(config.treeModel).toBe("anthropic/claude");
		expect(() => parseZeAgentConfig(JSON.stringify({ mainModel: 42 }), "t")).toThrow(ConfigError);
	});

	it("propagates per-role model overrides through resolved config", async () => {
		await writeConfig(JSON.stringify({ mainModel: "kimi/main", treeModel: "kimi/tree", verifyModel: "kimi/verify" }));
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false });
		expect(resolved.mainModel).toBe("kimi/main");
		expect(resolved.treeModel).toBe("kimi/tree");
		expect(resolved.verifyModel).toBe("kimi/verify");
	});

	it("parses webPort and validates runtime budget overrides", async () => {
		await writeConfig(JSON.stringify({ webPort: 8088 }));
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false });
		expect(resolved.webPort).toBe(8088);
		expect(parseBudgetOverrides({ maxTrees: 7 })).toEqual({ budgets: { maxTrees: 7 }, problems: [] });
		expect(parseBudgetOverrides({ maxTrees: 0, nope: 1 }).problems).toHaveLength(2);
		expect(() => parseZeAgentConfig(JSON.stringify({ webPort: 70_000 }), "t")).toThrow(ConfigError);
	});

	it("parses the model API fields and validates their shape (§14.18)", () => {
		const config = parseZeAgentConfig(
			JSON.stringify({
				model: "k3",
				baseUrl: "https://api.kimi.com/coding",
				baseUrlMode: "exact",
				api: "openai",
				token: "tok-abc",
				credentials: "C:/creds/kimi.json",
			}),
			"t",
		);
		expect(config.model).toBe("k3");
		expect(config.baseUrl).toBe("https://api.kimi.com/coding");
		expect(config.baseUrlMode).toBe("exact");
		expect(config.api).toBe("openai");
		expect(config.token).toBe("tok-abc");
		expect(config.credentials).toBe("C:/creds/kimi.json");
		expect(parseZeAgentConfig(JSON.stringify({ api: "anthropic" }), "t").api).toBe("anthropic");
		expect(parseZeAgentConfig(JSON.stringify({ api: "opencode-go" }), "t").api).toBe("opencode-go");
		expect(() => parseZeAgentConfig(JSON.stringify({ model: "" }), "t")).toThrow(ConfigError);
		expect(() => parseZeAgentConfig(JSON.stringify({ baseUrl: "ftp://x" }), "t")).toThrow(ConfigError);
		expect(() => parseZeAgentConfig(JSON.stringify({ api: "gemini" }), "t")).toThrow(ConfigError);
		expect(() => parseZeAgentConfig(JSON.stringify({ baseUrlMode: "exact" }), "t")).toThrow(ConfigError);
		expect(() => parseZeAgentConfig(JSON.stringify({ baseUrl: "https://x", baseUrlMode: "raw" }), "t")).toThrow(
			ConfigError,
		);
		expect(() => parseZeAgentConfig(JSON.stringify({ api: 42 }), "t")).toThrow(ConfigError);
		expect(() => parseZeAgentConfig(JSON.stringify({ token: 42 }), "t")).toThrow(ConfigError);
		expect(() => parseZeAgentConfig(JSON.stringify({ credentials: "  " }), "t")).toThrow(ConfigError);
	});

	it("propagates the model API fields through resolved config", async () => {
		await writeConfig(
			JSON.stringify({
				model: "k3-turbo",
				baseUrl: "https://api.example.com",
				baseUrlMode: "exact",
				api: "openai",
				token: "tok",
				credentials: "c.json",
			}),
		);
		const resolved = await resolveBudgets({ cwd, includeUserConfig: false });
		expect(resolved.model).toBe("k3-turbo");
		expect(resolved.baseUrl).toBe("https://api.example.com");
		expect(resolved.baseUrlMode).toBe("exact");
		expect(resolved.api).toBe("openai");
		expect(resolved.token).toBe("tok");
		expect(resolved.credentials).toBe("c.json");
	});

	it("the shipped ze-agentdev.example.json parses clean", async () => {
		const { readFile } = await import("node:fs/promises");
		const text = await readFile(new URL("../../ze-agentdev.example.json", import.meta.url), "utf8");
		const config = parseZeAgentConfig(text, "ze-agentdev.example.json");
		expect(config.model).toBe("k3");
		expect(config.maxConcurrentRuns).toBe(2);
		expect(config.budgets?.maxTrees).toBe(6);
	});
});

describe("ensureUserConfig (first-boot self-check)", () => {
	const userConfig = () => join(cwd, "user", "ze-agentdev.json");

	it("seeds the user-level config when none exists anywhere", async () => {
		const result = await ensureUserConfig({ cwd, userConfigPath: userConfig() });
		expect(result.created).toBe(true);
		expect(result.path).toBe(userConfig());
		const { readFile } = await import("node:fs/promises");
		const config = parseZeAgentConfig(await readFile(userConfig(), "utf8"), userConfig());
		expect(config.model).toBe("k3");
		expect(config.maxConcurrentRuns).toBe(2);
		expect(config.token).toBeUndefined(); // seeded files never carry credentials
		expect(config.credentials).toBeUndefined();
	});

	it("clobbers nothing: an existing cwd file wins, no user file is created", async () => {
		await writeConfig(JSON.stringify({ model: "custom" }));
		const result = await ensureUserConfig({ cwd, userConfigPath: userConfig() });
		expect(result.created).toBe(false);
		const { access } = await import("node:fs/promises");
		await expect(access(userConfig())).rejects.toThrow();
	});

	it("clobbers nothing: an existing user file is left untouched", async () => {
		const { mkdir, readFile } = await import("node:fs/promises");
		await mkdir(join(cwd, "user"), { recursive: true });
		await writeFile(userConfig(), JSON.stringify({ model: "mine" }), "utf8");
		const result = await ensureUserConfig({ cwd, userConfigPath: userConfig() });
		expect(result.created).toBe(false);
		expect(JSON.parse(await readFile(userConfig(), "utf8"))).toEqual({ model: "mine" });
	});

	it("never generates when --config is given explicitly", async () => {
		const result = await ensureUserConfig({
			cwd,
			configPath: join(cwd, "elsewhere.json"),
			userConfigPath: userConfig(),
		});
		expect(result.created).toBe(false);
	});
});

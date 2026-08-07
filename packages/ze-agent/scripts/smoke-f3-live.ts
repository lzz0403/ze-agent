/**
 * smoke-f3-live.ts — F3 live smoke: the real engine stack (intake-created run
 * directory, AgentRunner, Engine) driving ONE seed to quiescence against a
 * real model endpoint. Mirrors the P0.1 spike's model wiring (same Kimi
 * coding endpoint + credential store).
 *
 * The seed is deliberately local and deterministic: run one echo command and
 * report it — one "executed" turn, no children, quiescence. This validates
 * the full F3 chain with a real LLM: harness construction, system/turn
 * prompts, submit_turn_result capture, normalization, merge, persistence.
 *
 * Run: npx tsx packages/ze-agent/scripts/smoke-f3-live.ts  (from repo root)
 * Overrides: SPIKE_BASE_URL / SPIKE_MODEL / SPIKE_KIMI_TOKEN / SPIKE_KIMI_CREDENTIALS
 */

import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRunner } from "../src/ctf/agent-runner.ts";
import { BlackboardStore } from "../src/ctf/blackboard.ts";
import { Engine } from "../src/ctf/engine.ts";
import type { ConfirmedScope } from "../src/ctf/intake.ts";
import {
	anthropicMessagesApi,
	createModels,
	createProvider,
	type Model,
} from "../src/ctf/pi.ts";
import { DEFAULT_BUDGETS } from "../src/ctf/tree/types.ts";

function loadAccessToken(): string {
	if (process.env.SPIKE_KIMI_TOKEN) return process.env.SPIKE_KIMI_TOKEN;
	const credPath =
		process.env.SPIKE_KIMI_CREDENTIALS ?? join(homedir(), ".kimi-code", "credentials", "kimi-code.json");
	const cred = JSON.parse(readFileSync(credPath, "utf8")) as { access_token?: string; expires_at?: number };
	if (!cred.access_token) throw new Error(`no access_token in ${credPath}`);
	if (cred.expires_at && cred.expires_at * 1000 < Date.now()) throw new Error("access token expired");
	return cred.access_token;
}

const BASE_URL = process.env.SPIKE_BASE_URL ?? "https://api.kimi.com/coding";
const MODEL_ID = process.env.SPIKE_MODEL ?? "k3";

function makeModels(): { models: ReturnType<typeof createModels>; model: Model<"anthropic-messages"> } {
	const token = loadAccessToken();
	const model: Model<"anthropic-messages"> = {
		id: MODEL_ID,
		name: `${MODEL_ID} (F3 live smoke)`,
		api: "anthropic-messages",
		provider: "kimi",
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 8_192,
	};
	const models = createModels();
	models.setProvider(
		createProvider({
			id: "kimi",
			name: "Kimi coding endpoint (F3 smoke)",
			baseUrl: BASE_URL,
			auth: {
				apiKey: {
					name: "kimi access token",
					resolve: async () => ({ auth: { headers: { Authorization: `Bearer ${token}` } }, source: "smoke" }),
				},
			},
			models: [model],
			api: anthropicMessagesApi(),
		}),
	);
	return { models, model };
}

async function main(): Promise<void> {
	const nonce = `f3-smoke-${Math.random().toString(36).slice(2, 10)}`;
	const worktree = await mkdtemp(join(tmpdir(), "ze-f3-live-"));
	const scope: ConfirmedScope = {
		category: "web",
		description: "Verify the live tree-agent execution path",
		target: "https://example.com",
		allowed: [],
		constraints: [],
	};
	const budgets = { ...DEFAULT_BUDGETS, agentTurnTimeoutSec: 180, maxAgentRespawns: 1 };

	const store = await BlackboardStore.createRun(worktree, "run-live-smoke", budgets);
	const { models, model } = makeModels();
	const runner = new AgentRunner({ worktree, runDir: store.run.runDir, scope, skills: [], models, model, budgets });
	const engine = await Engine.open({ store, runner, budgets, scope });

	console.log(`live smoke: nonce=${nonce} worktree=${worktree} model=${MODEL_ID} via ${BASE_URL}`);
	await engine.plantSeed({
		title: "Echo probe",
		prompt: `Run exactly this command with the bash tool: echo ${nonce}\nThen submit_turn_result with action "executed" and one observation whose summary contains "${nonce}". Do not decompose.`,
	});

	const result = await Promise.race([
		engine.runUntilQuiescent(),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("smoke deadline exceeded")), 240_000)),
	]);

	const tree = engine.state.trees["t1/a0"];
	const records = Object.values(tree.records);
	const observations = records.filter((record) => record.kind === "observation");
	const nonceSeen = observations.some((record) => JSON.stringify(record.payload).includes(nonce));
	const agentState = tree.agents["t1/a0"]?.state;

	console.log(`quiescent: ${JSON.stringify(result)}`);
	console.log(`agent state: ${agentState}; records: ${records.length} (${observations.length} observations)`);
	console.log(`nonce observed on blackboard: ${nonceSeen}`);

	const pass = agentState === "waiting" && nonceSeen && !result.flag;
	await engine.shutdown();
	console.log(pass ? "LIVE SMOKE PASS" : "LIVE SMOKE FAIL");
	process.exit(pass ? 0 : 1);
}

await main();

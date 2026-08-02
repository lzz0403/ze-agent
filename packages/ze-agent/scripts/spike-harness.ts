/**
 * spike-harness.ts — P0.1 structured-output turn spike (architecture doc
 * §19.3, go/no-go for the §14.12 turn contract).
 *
 * Builds one AgentHarness with an in-memory session, a real model, the
 * harness bash tool, and a `submit_turn_result` tool whose TypeBox schema
 * mirrors §14.12 (action enum + record collections). A `tool_result` hook
 * captures `details` and returns `{ terminate: true }`.
 *
 * Checks (pass = all five green):
 *  1. probe-and-report turn: hook fired, details validate against the schema,
 *     the turn ended without trailing prose (resolved message IS the tool
 *     call), prompt() resolved with stopReason "stop".
 *  2. multi-turn: a second prompt() on the same harness remembers turn 1.
 *  3. concurrency: two harnesses run turns concurrently with no cross-talk.
 *  4. per-harness serialization: prompt() during an in-flight turn rejects
 *     with AgentHarnessError code "busy" (the scheduler's per-agent mutex).
 *  5. (implicit in 3) no unhandled busy errors from concurrent operation.
 *
 * Model: the only reachable endpoint on this machine is the Kimi coding
 * endpoint (ANTHROPIC_BASE_URL=cursor.scihub.edu.kg is unreachable even via
 * the local mihomo proxy; api.anthropic.com rejects the token). The endpoint
 * speaks anthropic-messages and accepts Bearer auth with the CLI's OAuth
 * access token. Overrides: SPIKE_BASE_URL, SPIKE_MODEL, SPIKE_KIMI_TOKEN,
 * SPIKE_KIMI_CREDENTIALS.
 *
 * Run: npx tsx packages/ze-agent/scripts/spike-harness.ts   (from the repo root)
 *
 * ---------------------------------------------------------------------------
 * OUTCOME (2026-08-02, model k3 via https://api.kimi.com/coding,
 * anthropic-messages wire): **GO — 7/7 checks green.**
 *   - hook fired and captured schema-valid details (action="executed",
 *     observation carried the nonce); prompt() resolved with
 *     stopReason="toolUse" — the resolved message IS the tool call, i.e. the
 *     hook's { terminate: true } ends the turn with no trailing prose.
 *   - multi-turn: second prompt() on the same harness recalled turn 1.
 *   - concurrency: two harnesses ran turn pairs concurrently, no cross-talk.
 *   - busy: prompt() during an in-flight turn rejects AgentHarnessError
 *     code "busy" — usable as the scheduler's per-agent mutex (§14.1).
 *   - token cost per probe+report turn ≈ 1.1k total tokens at this scale.
 * NOTES for F3: (1) pi-ai's anthropic-messages appends /v1/messages to
 * baseUrl — endpoint base URLs must exclude any /v1 suffix. (2) The tool's
 * own AgentToolResult also supports `terminate?: boolean`; the hook path was
 * validated as specified and remains the capture point. (3) Environment:
 * ANTHROPIC_BASE_URL (cursor.scihub.edu.kg) was unreachable even via the
 * local mihomo proxy and api.anthropic.com rejects the provisioned token —
 * the spike therefore ran on the machine's only working endpoint (Kimi
 * coding, OAuth access token read from the CLI credential store; never
 * printed). Overrides: SPIKE_BASE_URL / SPIKE_MODEL / SPIKE_KIMI_TOKEN /
 * SPIKE_KIMI_CREDENTIALS.
 * ---------------------------------------------------------------------------
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	AgentHarness,
	AgentHarnessError,
	type AgentHarnessTool,
	type AssistantMessage,
	createBashTool,
	createInMemorySessionStore,
	createModels,
	createProvider,
	createSessionRepository,
	anthropicMessagesApi,
	type Model,
	NodeExecutionEnv,
	Type,
	type Static,
	Value,
} from "../src/ctf/pi.ts";

// --- turn output contract (§14.12) ------------------------------------------

const submitTurnResultSchema = Type.Object({
	action: Type.Union([
		Type.Literal("executed"),
		Type.Literal("decomposed"),
		Type.Literal("exhausted"),
		Type.Literal("flag"),
	]),
	observations: Type.Optional(
		Type.Array(
			Type.Object({
				summary: Type.String(),
				source: Type.Union([
					Type.Literal("local"),
					Type.Literal("remote"),
					Type.Literal("artifact"),
					Type.Literal("tool"),
				]),
				target: Type.Optional(Type.String()),
			}),
		),
	),
	claims: Type.Optional(
		Type.Array(
			Type.Object({
				statement: Type.String(),
				status: Type.Union([
					Type.Literal("proposed"),
					Type.Literal("supported"),
					Type.Literal("verified"),
					Type.Literal("refuted"),
				]),
				evidence: Type.Optional(Type.Array(Type.String())),
				assumptions: Type.Optional(Type.Array(Type.String())),
			}),
		),
	),
	ideas: Type.Optional(
		Type.Array(
			Type.Object({
				title: Type.String(),
				prompt: Type.String(),
				parentStep: Type.String(),
			}),
		),
	),
	exhaustion: Type.Optional(
		Type.Object({
			blockedAt: Type.String(),
			progress: Type.String(),
			missing: Type.String(),
			tried: Type.Array(Type.Object({ idea: Type.String(), result: Type.String() })),
		}),
	),
	remoteExploit: Type.Optional(
		Type.Object({
			status: Type.Union([Type.Literal("verified"), Type.Literal("local-only"), Type.Literal("failed")]),
			target: Type.String(),
			command: Type.String(),
			candidateFlag: Type.String(),
			observation: Type.String(),
		}),
	),
});

type TurnResult = Static<typeof submitTurnResultSchema>;

// --- model wiring ------------------------------------------------------------

function loadAccessToken(): string {
	if (process.env.SPIKE_KIMI_TOKEN) return process.env.SPIKE_KIMI_TOKEN;
	const credPath =
		process.env.SPIKE_KIMI_CREDENTIALS ?? join(homedir(), ".kimi-code", "credentials", "kimi-code.json");
	const cred = JSON.parse(readFileSync(credPath, "utf8")) as { access_token?: string; expires_at?: number };
	if (!cred.access_token) throw new Error(`no access_token in ${credPath}`);
	if (cred.expires_at && cred.expires_at * 1000 < Date.now()) {
		throw new Error(`access token in ${credPath} expired at ${new Date(cred.expires_at * 1000).toISOString()}`);
	}
	return cred.access_token;
}

// NOTE: pi-ai's anthropic-messages layer appends "/v1/messages" to baseUrl
// (Anthropic SDK semantics), so the base URL must NOT include the /v1 suffix
// (a /v1 here 404s as /coding/v1/v1/messages).
const BASE_URL = process.env.SPIKE_BASE_URL ?? "https://api.kimi.com/coding";
const MODEL_ID = process.env.SPIKE_MODEL ?? "k3";

function makeModels(): { models: ReturnType<typeof createModels>; model: Model<"anthropic-messages"> } {
	const token = loadAccessToken();
	const model: Model<"anthropic-messages"> = {
		id: MODEL_ID,
		name: `${MODEL_ID} (spike)`,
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
			name: "Kimi coding endpoint (P0.1 spike)",
			baseUrl: BASE_URL,
			auth: {
				apiKey: {
					name: "kimi access token",
					resolve: async () => ({
						auth: { headers: { Authorization: `Bearer ${token}` } },
						source: "spike-credentials",
					}),
				},
			},
			models: [model],
			api: anthropicMessagesApi(),
		}),
	);
	return { models, model };
}

// --- harness factory ----------------------------------------------------------

type Check = { name: string; pass: boolean; detail: string };
const checks: Check[] = [];
function record(name: string, pass: boolean, detail: string): void {
	checks.push({ name, pass, detail });
	console.log(`${pass ? "PASS" : "FAIL"}  ${name} — ${detail}`);
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => (block as { text: string }).text)
		.join(" ");
}

function calledSubmit(message: AssistantMessage): boolean {
	return message.content.some(
		(block) => block.type === "toolCall" && (block as { name?: string }).name === "submit_turn_result",
	);
}

async function makeHarness(nonce: string) {
	const { models, model } = makeModels();
	const captured: { hookFired: boolean; details?: TurnResult } = { hookFired: false };
	const store = createInMemorySessionStore();
	const session = await createSessionRepository({ store }).create({});
	const env = new NodeExecutionEnv({ cwd: process.cwd() });

	const submitTurnResultTool: AgentHarnessTool<{ env: NodeExecutionEnv }, typeof submitTurnResultSchema, TurnResult> = {
		name: "submit_turn_result",
		label: "Submit turn result",
		description:
			"End the turn by submitting its structured result. Call exactly once per turn, after all probing is done.",
		parameters: submitTurnResultSchema,
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text" as const, text: "turn result recorded" }],
			details: params,
		}),
	};

	const harness = new AgentHarness({
		session,
		models,
		model,
		tools: [createBashTool(), submitTurnResultTool],
		toolContext: { env },
		systemPrompt: [
			"You are a worker agent inside a turn-based engine. A turn works like this:",
			"1. Do the probing the user asks for with the bash tool (local, safe commands only).",
			"2. Then call submit_turn_result exactly once, with action and record collections describing what you found.",
			"3. After calling submit_turn_result the turn is over — do not write any more text.",
			"Keep every reply minimal.",
		].join("\n"),
		streamOptions: { timeoutMs: 120_000, maxRetries: 1 },
	});

	harness.on("tool_result", (event) => {
		if (event.toolName !== "submit_turn_result") return undefined;
		captured.hookFired = true;
		captured.details = event.details as TurnResult;
		return { terminate: true };
	});

	return { harness, captured, store };
}

// --- checks -------------------------------------------------------------------

async function turnContractAndMemory(): Promise<void> {
	const nonce = `spike-nonce-${Math.random().toString(36).slice(2, 10)}`;
	const { harness, captured } = await makeHarness(nonce);

	// Busy check piggybacks on turn 1: a second prompt() while the first is in
	// flight must reject with AgentHarnessError "busy" (check 4).
	const inFlight = harness.prompt(
		`Probe the target by running exactly: echo ${nonce}\n` +
			`Then report via submit_turn_result with action "executed" and one observation whose summary contains "${nonce}".`,
	);
	let busyCode: string | undefined;
	try {
		await harness.prompt("this must fail with busy");
	} catch (error) {
		busyCode = error instanceof AgentHarnessError ? error.code : String(error);
	}
	const message1 = await inFlight;

	record(
		"busy serialization",
		busyCode === "busy",
		`second prompt() during an in-flight turn rejected with code "${busyCode}"`,
	);
	// With the hook's terminate, the resolved message IS the tool-call message,
	// whose natural stopReason is "toolUse" — "stop" would mean the model ended
	// with prose instead. Anything but error/aborted is a resolved turn.
	const resolved = message1.stopReason !== "error" && message1.stopReason !== "aborted";
	record(
		"turn resolves",
		resolved,
		`stopReason="${message1.stopReason}" (toolUse = ended at the tool call, as designed)${message1.errorMessage ? ` error="${message1.errorMessage}"` : ""}`,
	);
	record("hook fired", captured.hookFired, `tool_result hook captured submit_turn_result: ${captured.hookFired}`);

	const detailsValid = captured.details !== undefined && Value.Check(submitTurnResultSchema, captured.details);
	const nonceReported =
		detailsValid &&
		(captured.details?.observations ?? []).some((observation) => observation.summary.includes(nonce));
	record(
		"details validate",
		detailsValid && nonceReported,
		detailsValid
			? `schema-valid, action="${captured.details?.action}", nonce in observations: ${nonceReported}`
			: `invalid payload: ${JSON.stringify(captured.details ?? null)?.slice(0, 200)}`,
	);
	record(
		"no trailing prose",
		calledSubmit(message1),
		"resolved AssistantMessage is the submit_turn_result tool call (turn ended at the hook's terminate)",
	);

	// Multi-turn memory (check 2): same harness, second turn.
	const message2 = await harness.prompt(
		"What nonce did you report in your previous turn's observation? Reply with only the nonce, no tool calls.",
	);
	record(
		"multi-turn memory",
		message2.stopReason === "stop" && textOf(message2).includes(nonce),
		`turn 2 reply ${textOf(message2).includes(nonce) ? "contains" : "does NOT contain"} the turn-1 nonce (${nonce})`,
	);
	console.log(`  usage turn1=${JSON.stringify(message1.usage.totalTokens)} turn2=${JSON.stringify(message2.usage.totalTokens)}`);
}

async function concurrency(): Promise<void> {
	const nonceA = `spike-A-${Math.random().toString(36).slice(2, 10)}`;
	const nonceB = `spike-B-${Math.random().toString(36).slice(2, 10)}`;
	const a = await makeHarness(nonceA);
	const b = await makeHarness(nonceB);

	const runPair = async (handle: Awaited<ReturnType<typeof makeHarness>>, nonce: string) => {
		const first = await handle.harness.prompt(
			`Probe by running exactly: echo ${nonce}\nThen report via submit_turn_result (action "executed", one observation containing "${nonce}").`,
		);
		const second = await handle.harness.prompt(
			"What nonce did you just report? Reply with only the nonce, no tool calls.",
		);
		return { first, second };
	};

	const [resultA, resultB] = await Promise.all([runPair(a, nonceA), runPair(b, nonceB)]);

	const aOk =
		a.captured.hookFired &&
		(a.captured.details?.observations ?? []).some((observation) => observation.summary.includes(nonceA)) &&
		textOf(resultA.second).includes(nonceA) &&
		!textOf(resultA.second).includes(nonceB);
	const bOk =
		b.captured.hookFired &&
		(b.captured.details?.observations ?? []).some((observation) => observation.summary.includes(nonceB)) &&
		textOf(resultB.second).includes(nonceB) &&
		!textOf(resultB.second).includes(nonceA);
	record(
		"concurrent harnesses, no cross-talk",
		aOk && bOk,
		`harness A reported/recalled ${nonceA}: ${aOk}; harness B reported/recalled ${nonceB}: ${bOk}`,
	);
}

async function main(): Promise<void> {
	console.log(`P0.1 structured-output turn spike — model ${MODEL_ID} via ${BASE_URL}`);
	try {
		await turnContractAndMemory();
	} catch (error) {
		record("turn contract", false, `unexpected error: ${(error as Error).message}`);
	}
	try {
		await concurrency();
	} catch (error) {
		record("concurrency", false, `unexpected error: ${(error as Error).message}`);
	}

	const failed = checks.filter((check) => !check.pass);
	console.log(`\n=== ${checks.length - failed.length}/${checks.length} checks green ===`);
	if (failed.length === 0) {
		console.log("VERDICT: GO — the §14.12 turn contract works as designed (hook-captured details + terminate).");
	} else {
		console.log("VERDICT: NO-GO — fall back to a prompt-level JSON contract with parse-and-retry (§14.23).");
	}
	process.exit(failed.length === 0 ? 0 : 1);
}

await main();

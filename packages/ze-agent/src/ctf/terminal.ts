import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPolicyHook, type RunnerToolContext } from "./agent-runner.ts";
import { categoryProtocol } from "./category-protocol.ts";
import type { WebSearchSettings } from "./config.ts";
import { createIsolatedBashTool, executionWorkDir } from "./container-boundary.ts";
import type { ConfirmedScope } from "./intake.ts";
import { modelRetryDelayMs, promptWithModelWatchdog, retryableModelError, waitForModelRetry } from "./model-health.ts";
import {
	AgentHarness,
	type AgentHarnessStreamOptions,
	type AgentHarnessTool,
	type Api,
	createBashTool,
	createJsonlSessionStore,
	createReadTool,
	createSessionRepository,
	type ExecutionEnv,
	type Model,
	type Models,
	NodeExecutionEnv,
	type Skill,
	Type,
} from "./pi.ts";
import { verifySystemPrompt, writeupSystemPrompt } from "./prompts.ts";
import { WorkerExecutionEnv } from "./tool-worker/env.ts";
import type { ToolWorkerManager } from "./tool-worker/manager.ts";
import { agentWorkspaceDir, sharedSourceDir, stageProofArtifacts } from "./tool-worker/workspace.ts";
import { verifiedFlagProof } from "./tree/flag.ts";
import type { BlackboardRecord, Budgets, Forest, IdeaPayload, Tree } from "./tree/types.ts";
import { createWebSearchTools } from "./web-search.ts";

export type TerminalVerdict = "remote-verified" | "local-verified" | "unresolved";

export interface VerificationResult {
	readonly verdict: TerminalVerdict;
	readonly acceptedFlag?: string;
	readonly reason: string;
	readonly evidence: readonly string[];
	/**
	 * F13 multi-slot mode: per-slot verdicts parsed from the verify agent's
	 * structured result when present — informational only, never required;
	 * the verdict main flow does not depend on them.
	 */
	readonly slotResults?: readonly { slot: string; verdict: string; reason: string }[];
}

export interface TerminalResult {
	readonly verification: VerificationResult;
	readonly writeupPath: string;
	readonly markdown: string;
}

const SubmitVerificationSchema = Type.Object({
	verdict: Type.Optional(
		Type.Union([Type.Literal("remote-verified"), Type.Literal("local-verified"), Type.Literal("unresolved")]),
	),
	acceptedFlag: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String()),
	evidence: Type.Optional(Type.Array(Type.String())),
	// F13 multi-slot mode: one entry per confirmed slot (informational).
	slotResults: Type.Optional(
		Type.Array(Type.Object({ slot: Type.String(), verdict: Type.String(), reason: Type.String() })),
	),
});

const SubmitWriteupSchema = Type.Object({ markdown: Type.Optional(Type.String()) });

function createCaptureTool(
	name: "submit_verification" | "submit_writeup",
): AgentHarnessTool<RunnerToolContext, typeof SubmitVerificationSchema | typeof SubmitWriteupSchema, unknown> {
	return {
		name,
		label: name === "submit_verification" ? "Submit verification" : "Submit writeup",
		description:
			name === "submit_verification"
				? "End the verification turn with verdict, acceptedFlag, reason, and evidence."
				: "End the writeup turn with the complete Markdown report.",
		parameters: name === "submit_verification" ? SubmitVerificationSchema : SubmitWriteupSchema,
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text" as const, text: `${name} recorded` }],
			details: params,
		}),
	};
}

function candidateRecord(
	forest: Forest,
	expectedSource: "local" | "remote",
	flagTemplate?: string,
): { record: BlackboardRecord; observation: BlackboardRecord } | undefined {
	// F12: several gate-passing candidates may coexist now (the forest no
	// longer halts on the first). The operator-CONFIRMED flag (forest.flag)
	// is the record to verify; without it, fall back to the first gate-passer.
	let firstGatePassing: { record: BlackboardRecord; observation: BlackboardRecord } | undefined;
	for (const tree of Object.values(forest.trees)) {
		for (const record of Object.values(tree.records)) {
			if (record.kind !== "flag") continue;
			const observation = tree.records[record.refs[0] ?? ""];
			if (observation === undefined || !verifiedFlagProof(record.payload, observation, expectedSource, flagTemplate))
				continue;
			const candidate = { record, observation };
			if (forest.flag !== undefined && String(record.payload.candidateFlag) === forest.flag) return candidate;
			firstGatePassing ??= candidate;
		}
	}
	return firstGatePassing;
}

export function normalizeVerification(
	raw: unknown,
	candidate: string | undefined,
	expectedVerdict: "local-verified" | "remote-verified",
	requiredSlots: readonly string[] = [],
): VerificationResult | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const value = raw as Record<string, unknown>;
	const verdict = value.verdict;
	const reason = typeof value.reason === "string" ? value.reason.trim() : "";
	const evidence = Array.isArray(value.evidence)
		? value.evidence.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
		: [];
	// F13: optional per-slot verdicts — parsed when well-formed, omitted otherwise.
	const slotResults = parseSlotResults(value.slotResults);
	if (verdict !== expectedVerdict && verdict !== "unresolved") return undefined;
	if (reason === "") return undefined;
	if (verdict === expectedVerdict) {
		if (requiredSlots.length > 0) {
			if (slotResults === undefined) return undefined;
			const bySlot = new Map(slotResults.map((entry) => [entry.slot, entry]));
			if (bySlot.size !== slotResults.length) return undefined;
			if (!requiredSlots.every((slot) => bySlot.get(slot)?.verdict === expectedVerdict)) return undefined;
			return { verdict: expectedVerdict, reason, evidence, slotResults };
		}
		const acceptedFlag = typeof value.acceptedFlag === "string" ? value.acceptedFlag.trim() : "";
		if (candidate === undefined || acceptedFlag !== candidate) return undefined;
		return {
			verdict: expectedVerdict,
			acceptedFlag,
			reason,
			evidence,
			...(slotResults !== undefined ? { slotResults } : {}),
		};
	}
	return { verdict: "unresolved", reason, evidence, ...(slotResults !== undefined ? { slotResults } : {}) };
}

/** F13: well-formed per-slot verdict entries only; anything else is dropped. */
function parseSlotResults(raw: unknown): readonly { slot: string; verdict: string; reason: string }[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const entries = raw.flatMap((entry) => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
		const value = entry as Record<string, unknown>;
		if (typeof value.slot !== "string" || value.slot.trim() === "") return [];
		if (typeof value.verdict !== "string" || value.verdict.trim() === "") return [];
		if (typeof value.reason !== "string") return [];
		return [{ slot: value.slot.trim(), verdict: value.verdict.trim(), reason: value.reason }];
	});
	return entries.length > 0 ? entries : undefined;
}

export function resolveVerification(
	raw: unknown | undefined,
	forest: Forest,
	scope: ConfirmedScope,
): VerificationResult {
	const authoritative = platformVerification(forest, scope);
	if (authoritative !== undefined) return authoritative;
	const expectedSource = categoryProtocol(scope).proofSource;
	const expectedVerdict = expectedSource === "local" ? "local-verified" : "remote-verified";
	const candidate = candidateRecord(forest, expectedSource, scope.flagTemplate);
	const candidateFlag = candidate === undefined ? undefined : String(candidate.record.payload.candidateFlag);
	const requiredSlots =
		scope.flagCount === 0 || (scope.flagCount ?? 1) > 1
			? (forest.flagSlots ?? []).map((entry) => `${entry.tree}:${entry.slot}`)
			: [];
	if (raw !== undefined) {
		const normalized = normalizeVerification(raw, candidateFlag, expectedVerdict, requiredSlots);
		if (normalized !== undefined) return normalized;
		return {
			verdict: "unresolved",
			reason: "The verify session returned an invalid structured result; the candidate was not accepted.",
			evidence: candidate === undefined ? [] : [candidate.record.id, candidate.observation.id],
		};
	}
	return {
		verdict: "unresolved",
		reason:
			candidateFlag === undefined
				? `No blackboard flag record satisfied the ${expectedSource} proof standard.`
				: "The deterministic flag gate accepted a candidate, but the independent verify session failed; fail-closed leaves it unresolved.",
		evidence: candidate === undefined ? [] : [candidate.record.id, candidate.observation.id],
	};
}

export function resolveWriteup(raw: unknown | undefined, fallback: string): string {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fallback;
	const markdown = (raw as Record<string, unknown>).markdown;
	return typeof markdown === "string" && markdown.trim() !== "" ? markdown.trim() : fallback;
}

function platformVerification(forest: Forest, scope: ConfirmedScope): VerificationResult | undefined {
	const completion = forest.platformCompletion;
	if (completion === undefined) return undefined;
	const expectedSource = categoryProtocol(scope).proofSource;
	const evidence = [
		...(completion.recordId === undefined ? [] : [completion.recordId]),
		...(forest.flagSlots ?? []).map((slot) => slot.recordId),
	];
	return {
		verdict: expectedSource === "local" ? "local-verified" : "remote-verified",
		...(forest.flag === undefined ? {} : { acceptedFlag: forest.flag }),
		reason:
			`Platform ${completion.exerciseId} authoritatively accepted ` +
			`${completion.correctFlagCount}/${completion.totalFlagCount} flags; the target was stopped before reporting.`,
		evidence: [...new Set(evidence)],
	};
}

function ideaTitle(tree: Tree, ideaID: string): string {
	const record = tree.records[ideaID];
	if (record?.kind !== "idea") return ideaID;
	return (record.payload as unknown as IdeaPayload).title;
}

export function deterministicWriteup(forest: Forest, scope: ConfirmedScope, verification: VerificationResult): string {
	const expectedSource = categoryProtocol(scope).proofSource;
	const winning = candidateRecord(forest, expectedSource, scope.flagTemplate);
	const lines = [
		"# CTF Run Report",
		"",
		"## Verdict",
		"",
		`**${verification.verdict}** — ${verification.reason}`,
		...(verification.acceptedFlag === undefined ? [] : ["", `Flag: \`${verification.acceptedFlag}\``]),
		"",
		"## Challenge",
		"",
		`- Direction: ${scope.category}`,
		`- Description: ${scope.description}`,
		`- Target: ${scope.target === undefined ? "unspecified (description-driven)" : `\`${scope.target}\``}`,
		`- Additional scope: ${scope.allowed.length === 0 ? "none" : scope.allowed.map((entry) => `\`${entry}\``).join(", ")}`,
		`- Constraints: ${scope.constraints.length === 0 ? "none" : scope.constraints.join("; ")}`,
	];
	if (forest.platformCompletion !== undefined) {
		lines.push(
			"",
			"## Platform Completion",
			"",
			`- Exercise: \`${forest.platformCompletion.exerciseId}\``,
			`- Accepted flags: ${forest.platformCompletion.correctFlagCount}/${forest.platformCompletion.totalFlagCount}`,
			"- Lifecycle: the platform target was confirmed stopped before this offline report was generated.",
		);
	}
	if (winning !== undefined) {
		lines.push(
			"",
			"## Winning Lineage",
			"",
			`- Lineage: ${winning.record.lineage.join(" → ")}`,
			`- Proof source: ${String(winning.record.payload.source)}`,
			...(winning.record.payload.target === undefined
				? []
				: [`- Target: \`${String(winning.record.payload.target)}\``]),
			`- Command: \`${String(winning.record.payload.command)}\``,
			`- Observation (${winning.observation.id}): ${String(winning.observation.payload.summary)}`,
		);
	}

	// F13 multi-slot mode: every operator-confirmed slot with its tree label.
	const flagSlots = forest.flagSlots ?? [];
	if (flagSlots.length > 0) {
		lines.push("", "## Flag Slots", "", "| Slot | Flag | Tree | Record |", "| --- | --- | --- | --- |");
		for (const entry of flagSlots) {
			lines.push(`| ${entry.slot} | \`${entry.flag}\` | ${entry.tree} | ${entry.recordId} |`);
		}
	}

	for (const tree of Object.values(forest.trees)) {
		lines.push("", `## Tree ${tree.root}`, "", `- Status: ${tree.dead ? "dead" : "alive"}`);
		const blocked = Object.values(tree.agents).filter((agent) => agent.state === "failed");
		const ownedIdeas = new Set(Object.values(tree.agents).map((agent) => agent.ideaRecord));
		const refused = Object.values(tree.records).filter((record) => {
			if (record.kind !== "idea" || ownedIdeas.has(record.id)) return false;
			return (record.payload as unknown as IdeaPayload).status === "alive";
		});
		const dead = Object.values(tree.records).filter((record) => {
			if (record.kind !== "idea") return false;
			return (record.payload as unknown as IdeaPayload).status === "dead";
		});
		const revivals = Object.values(tree.records).filter(
			(record) => record.kind === "idea" && (record.payload as unknown as IdeaPayload).revival !== undefined,
		);
		lines.push("", "### Explored Chains", "");
		for (const agent of Object.values(tree.agents)) {
			lines.push(`- ${agent.lineage.join(" → ")}: ${ideaTitle(tree, agent.ideaRecord)} (${agent.state})`);
		}
		lines.push("", "### Dead Ideas", "");
		if (dead.length === 0) lines.push("- None.");
		for (const record of dead) {
			const idea = record.payload as unknown as IdeaPayload;
			lines.push(`- ${record.id} ${idea.title}: ${idea.death?.reason ?? "no reason recorded"}`);
		}
		lines.push("", "### Blocked Agents", "");
		if (blocked.length === 0) lines.push("- None.");
		for (const agent of blocked) lines.push(`- ${agent.id}: ${ideaTitle(tree, agent.ideaRecord)}`);
		lines.push("", "### Refused / Untried Ideas", "");
		if (refused.length === 0) lines.push("- None.");
		for (const record of refused) lines.push(`- ${record.id}: ${ideaTitle(tree, record.id)}`);
		lines.push("", "### User Revivals", "");
		if (revivals.length === 0) lines.push("- None.");
		for (const record of revivals) {
			const idea = record.payload as unknown as IdeaPayload;
			lines.push(`- ${record.id}: ${idea.revival?.reason ?? "no reason recorded"}`);
		}
	}

	lines.push("", "## Artifacts", "", "- `forest.json`", "- `trees/*/blackboard.json`", "- `trees/*/sessions/*.jsonl`");
	return `${lines.join("\n")}\n`;
}

interface TerminalDeps {
	readonly worktree: string;
	readonly runDir: string;
	readonly execWorktree?: string;
	readonly scope: ConfirmedScope;
	readonly skills: readonly Skill[];
	readonly models: Models;
	readonly model: Model<Api>;
	readonly budgets: Budgets;
	readonly webSearch?: WebSearchSettings;
	/** Tool-worker layer; docker workers replace the per-command container boundary. */
	readonly workers?: ToolWorkerManager;
	readonly onModelStatus?: (message: string) => void;
	readonly signal?: AbortSignal;
}

/** F13: the confirmed slots with their proof commands for verify to reproduce. */
function slotProofs(
	forest: Forest,
): { slot: string; candidateFlag: string; command: string; recordId: string; tree: string }[] {
	return (forest.flagSlots ?? []).map((entry) => {
		const record = forest.trees[entry.tree]?.records[entry.recordId];
		return {
			slot: `${entry.tree}:${entry.slot}`,
			candidateFlag: entry.flag,
			command: String(record?.payload.command ?? ""),
			recordId: entry.recordId,
			tree: entry.tree,
		};
	});
}

async function terminalTurn(
	deps: TerminalDeps,
	role: "verify" | "writeup",
	promptText: string,
): Promise<unknown | undefined> {
	const workspaceDir = deps.execWorktree ?? deps.worktree;
	const workDir = agentWorkspaceDir(workspaceDir, deps.runDir, role);
	await mkdir(workDir, { recursive: true });
	const host = new NodeExecutionEnv({ cwd: workDir });
	const sourceDir = deps.workers === undefined ? undefined : await sharedSourceDir(deps.runDir, workspaceDir);
	if (role === "verify" && sourceDir !== undefined) await stageProofArtifacts(deps.runDir, sourceDir);
	const worker = await deps.workers?.forWorkdir(workDir, deps.runDir, sourceDir);
	const viaWorker = worker?.kind === "docker" ? worker : undefined;
	const env: ExecutionEnv = viaWorker === undefined ? host : new WorkerExecutionEnv(host, viaWorker);
	const sessionsRoot = join(deps.runDir, "terminal", role, "sessions");
	const store = createJsonlSessionStore({ fs: host, sessionsRoot });
	const session = await createSessionRepository({ store }).create({
		id: role,
		cwd: workDir,
		metadata: { agentID: role, terminal: true },
	});
	const toolName = role === "verify" ? "submit_verification" : "submit_writeup";
	const tools: AgentHarnessTool<RunnerToolContext>[] = [createCaptureTool(toolName)];
	tools.push(...createWebSearchTools<RunnerToolContext>(deps.webSearch));
	// F12: verify re-RUNS the proof command — bash joins read, gated by the
	// same §13.6 scope policy hook every tree agent's bash passes through.
	if (role === "verify")
		tools.unshift(
			viaWorker === undefined ? createIsolatedBashTool(deps.scope, workspaceDir, workDir) : createBashTool(),
			createReadTool(),
		);
	const toolContext: RunnerToolContext = {
		env,
		agentID: role,
		lineage: [role],
		runDir: deps.runDir,
		scope: deps.scope,
		skills: deps.skills,
	};
	const streamOptions: AgentHarnessStreamOptions = {
		timeoutMs: Math.min(deps.budgets.agentTurnTimeoutSec * 1000, role === "writeup" ? 60_000 : 90_000),
		maxRetries: 0,
	};
	let captured: unknown;
	let deadlineReached = false;
	const deadlineMs = role === "writeup" ? 120_000 : 300_000;
	const harness = new AgentHarness({
		session,
		models: deps.models,
		model: deps.model,
		tools,
		toolContext,
		systemPrompt:
			role === "verify"
				? verifySystemPrompt(
						deps.scope,
						viaWorker === undefined ? executionWorkDir(deps.scope, workDir) : workDir,
						viaWorker !== undefined,
					)
				: writeupSystemPrompt(),
		streamOptions,
		activeToolNames: [
			...(role === "verify" ? ["read", "bash"] : []),
			...(deps.webSearch?.enabled ? ["web_search", "web_fetch"] : []),
			toolName,
		],
	});
	// verify's bash passes the identical scope gate as every tree agent (§13.6)
	if (role === "verify")
		harness.on(
			"tool_call",
			createPolicyHook(deps.scope, () => [], { workspaceDir, ownDir: workDir, proofDir: deps.runDir }),
		);
	harness.on("tool_result", (event) => {
		if (event.toolName !== toolName) return undefined;
		captured = event.details;
		return { terminate: true };
	});
	const deadline = setTimeout(() => {
		deadlineReached = true;
		void harness.abort().catch(() => {});
	}, deadlineMs);
	try {
		for (let retry = 0; retry <= 1; retry++) {
			if (deps.signal?.aborted) break;
			let idleTimedOut = false;
			let reason: string | undefined;
			try {
				const message = await promptWithModelWatchdog(
					harness,
					retry === 0
						? promptText
						: "The model request failed. Continue the terminal task using the supplied evidence and submit the result.",
					() => {
						idleTimedOut = true;
					},
					role === "writeup" ? 60_000 : 90_000,
				);
				if (captured !== undefined) return captured;
				reason = idleTimedOut
					? "model stream idle"
					: message.stopReason === "error"
						? message.errorMessage
						: undefined;
			} catch (error) {
				reason = idleTimedOut ? "model stream idle" : error instanceof Error ? error.message : String(error);
			}
			if (deadlineReached) reason = `${role} terminal deadline exceeded after ${deadlineMs}ms`;
			if (reason === undefined) break;
			if (retry === 1 || deadlineReached || !retryableModelError(reason) || deps.signal?.aborted) {
				deps.onModelStatus?.(`${role} model failed: ${reason}; using deterministic fallback`);
				break;
			}
			const delayMs = modelRetryDelayMs(retry + 1);
			deps.onModelStatus?.(`${role} model failed: ${reason}; retrying in ${delayMs / 1000}s`);
			if (!(await waitForModelRetry(delayMs, deps.signal))) break;
		}
		return undefined;
	} finally {
		clearTimeout(deadline);
		harness.requestShutdown();
	}
}

export async function runTerminalPhase(deps: TerminalDeps & { readonly forest: Forest }): Promise<TerminalResult> {
	const expectedSource = categoryProtocol(deps.scope).proofSource;
	const candidate = candidateRecord(deps.forest, expectedSource, deps.scope.flagTemplate);
	// F13 multi-slot mode: verify reproduces every confirmed slot's proof.
	// F25 auto (flagCount 0) behaves the same — every confirmed slot is replayed.
	const proofs = deps.scope.flagCount === 0 || (deps.scope.flagCount ?? 1) > 1 ? slotProofs(deps.forest) : [];
	const verifyInput =
		proofs.length > 0
			? `Independently reproduce EVERY confirmed flag slot below: re-run each proof command yourself and require each candidateFlag verbatim in its fresh output; report one slotResults entry per slot.\n${JSON.stringify(proofs, null, 2)}`
			: candidate === undefined
				? `No record passed the deterministic ${expectedSource}-flag gate. Return unresolved with a concrete reason.`
				: `Re-check this candidate and its referenced observation by re-running the proof command yourself:\n${JSON.stringify(candidate, null, 2)}`;
	const authoritative = platformVerification(deps.forest, deps.scope);
	const rawVerification =
		authoritative === undefined && (candidate !== undefined || proofs.length > 0) && !deps.signal?.aborted
			? await terminalTurn(deps, "verify", verifyInput)
			: undefined;
	const verification = authoritative ?? resolveVerification(rawVerification, deps.forest, deps.scope);
	const fallback = deterministicWriteup(deps.forest, deps.scope, verification);
	const rawWriteup = deps.signal?.aborted
		? undefined
		: await terminalTurn(
				deps,
				"writeup",
				`Verification:\n${JSON.stringify(verification, null, 2)}\n\nForest:\n${JSON.stringify(deps.forest, null, 2)}`,
			);
	const markdown = resolveWriteup(rawWriteup, fallback);
	const writeupPath = join(deps.runDir, "writeup.md");
	await mkdir(deps.runDir, { recursive: true });
	await writeFile(writeupPath, markdown.endsWith("\n") ? markdown : `${markdown}\n`, "utf8");
	return { verification, writeupPath, markdown };
}

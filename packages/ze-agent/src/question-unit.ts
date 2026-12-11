import { randomUUID } from "node:crypto";
import type { AgentHarnessTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { QuestionEventBus } from "./events.ts";
import type {
	AgentRuntime,
	FlagRecord,
	QuestionMetadata,
	QuestionState,
	QuestionToolContext,
	SubagentRecord,
} from "./types.ts";
import type { QuestionWorkspace } from "./workspace.ts";

const DelegateTaskSchema = Type.Object({
	task: Type.String({ minLength: 1, description: "A focused task for one subagent" }),
});

const SubmitFlagSchema = Type.Object({
	value: Type.String({ minLength: 1, description: "Exact flag value" }),
	evidence: Type.String({ minLength: 1, description: "Reproducible command, file, or observation proving the flag" }),
});

const CompleteQuestionSchema = Type.Object({
	summary: Type.String({ minLength: 1, description: "Concise solution summary" }),
});

const ReportResultSchema = Type.Object({
	summary: Type.String({ minLength: 1, description: "Findings, commands, file paths, and recommended next step" }),
});

function expertPrompt(question: QuestionMetadata): string {
	return [
		"You are the attack expert and sole coordinator for one authorized CTF question.",
		`Question: ${question.title} (${question.id}).`,
		`Shared workspace root: ${question.workspace}`,
		"You and every subagent use this exact directory. Inspect existing files before acting and keep useful scripts, evidence, and artifacts in it.",
		"Decompose only when parallel or specialized work helps. Use delegate_task with a focused objective and integrate the returned findings.",
		"Use submit_flag only with reproducible evidence. Use complete_question when the solution is complete.",
		"Stay within the supplied question target and authorization scope.",
	].join("\n");
}

function subagentPrompt(question: QuestionMetadata, agentId: string): string {
	return [
		"You are a focused subagent working for the attack expert on an authorized CTF question.",
		`Question: ${question.title} (${question.id}).`,
		`Agent: ${agentId}.`,
		`Shared workspace root: ${question.workspace}`,
		"Use this exact shared root. Read work already present, avoid overwriting unrelated work, and save reusable output under scripts, evidence, or artifacts.",
		"Complete the assigned task, then call report_result with concrete findings and paths.",
		"Stay within the supplied question target and authorization scope.",
	].join("\n");
}

export class QuestionUnit {
	readonly metadata: QuestionMetadata;
	readonly workspace: QuestionWorkspace;
	readonly events: QuestionEventBus;
	private readonly runtime: AgentRuntime;
	private state: QuestionState;
	private stateTail = Promise.resolve();
	private expertRun: Promise<void> | undefined;
	private readonly ignoredRuntimeEvents = new Set(["message_update", "tool_execution_update", "queue_update"]);

	constructor(options: {
		metadata: QuestionMetadata;
		state: QuestionState;
		workspace: QuestionWorkspace;
		events: QuestionEventBus;
		runtime: AgentRuntime;
	}) {
		this.metadata = options.metadata;
		this.state = options.state;
		this.workspace = options.workspace;
		this.events = options.events;
		this.runtime = options.runtime;
	}

	getState(): QuestionState {
		return this.state;
	}

	private mutate(type: string, update: (state: QuestionState) => QuestionState, data?: Record<string, unknown>) {
		const operation = this.stateTail.then(async () => {
			const updated = update(this.state);
			const next: QuestionState = {
				...updated,
				revision: this.state.revision + 1,
				updatedAt: new Date().toISOString(),
			};
			await this.workspace.writeState(next);
			this.state = next;
			this.events.publish(this.metadata.id, type, data);
			return next;
		});
		this.stateTail = operation.then(
			() => undefined,
			() => undefined,
		);
		return operation;
	}

	private publishRuntimeEvent(
		agentId: string,
		event: { type: string; data?: Readonly<Record<string, unknown>> },
	): void {
		if (this.ignoredRuntimeEvents.has(event.type)) return;
		this.events.publish(this.metadata.id, `runtime.${event.type}`, event.data, agentId);
	}

	private expertTools(): AgentHarnessTool<QuestionToolContext>[] {
		const delegateTool: AgentHarnessTool<QuestionToolContext, typeof DelegateTaskSchema, { summary: string }> = {
			name: "delegate_task",
			label: "Delegate task",
			description: "Run a focused subagent in the same question workspace and return its findings.",
			parameters: DelegateTaskSchema,
			execute: async (_toolCallId, params) => {
				const result = await this.runSubagent(params.task);
				return { content: [{ type: "text", text: result }], details: { summary: result } };
			},
		};
		const submitFlagTool: AgentHarnessTool<QuestionToolContext, typeof SubmitFlagSchema> = {
			name: "submit_flag",
			label: "Submit flag",
			description: "Record a flag after obtaining reproducible evidence.",
			parameters: SubmitFlagSchema,
			execute: async (_toolCallId, params) => {
				await this.recordFlag(params.value, params.evidence, "expert");
				return { content: [{ type: "text", text: "flag recorded and verified" }], details: params };
			},
		};
		const completeTool: AgentHarnessTool<QuestionToolContext, typeof CompleteQuestionSchema> = {
			name: "complete_question",
			label: "Complete question",
			description: "Mark the question complete after the solution and evidence are saved.",
			parameters: CompleteQuestionSchema,
			execute: async (_toolCallId, params) => {
				await this.mutate("question.completed", (state) => ({
					...state,
					status: "completed",
					expertSummary: params.summary,
				}));
				return { content: [{ type: "text", text: "question marked complete" }], details: params };
			},
		};
		return [delegateTool, submitFlagTool, completeTool];
	}

	async start(message?: string): Promise<void> {
		if (this.expertRun !== undefined) throw new Error(`question ${this.metadata.id} is already running`);
		if (this.state.status === "completed") throw new Error(`question ${this.metadata.id} is already completed`);
		const operation = this.runExpert(message);
		this.expertRun = operation;
		try {
			await operation;
		} finally {
			if (this.expertRun === operation) this.expertRun = undefined;
		}
	}

	private async runExpert(message?: string): Promise<void> {
		await this.mutate("question.started", (state) => ({ ...state, status: "running", error: undefined }));
		const task =
			message ??
			`Solve this question.\n\nDescription:\n${this.metadata.description}${this.metadata.target ? `\n\nTarget: ${this.metadata.target}` : ""}`;
		try {
			const result = await this.runtime.run({
				question: this.metadata,
				agentId: "expert",
				role: "expert",
				...(this.state.expertSessionId === undefined ? {} : { sessionId: this.state.expertSessionId }),
				task,
				systemPrompt: expertPrompt(this.metadata),
				tools: this.expertTools(),
				onSession: async (sessionId) => {
					await this.mutate("expert.session", (state) => ({ ...state, expertSessionId: sessionId }));
				},
				onEvent: (event) => {
					this.publishRuntimeEvent("expert", event);
				},
			});
			await this.mutate("expert.finished_turn", (state) => ({
				...state,
				expertSessionId: result.sessionId,
				expertSummary: result.text || state.expertSummary,
				status: state.status === "running" ? "waiting" : state.status,
			}));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.mutate("expert.failed", (state) => ({ ...state, status: "failed", error: message }), {
				error: message,
			});
			throw error;
		}
	}

	steer(message: string): Promise<void> {
		if (message.trim() === "") throw new Error("steering message is required");
		return this.start(message);
	}

	private async runSubagent(task: string): Promise<string> {
		const id = `sub-${randomUUID().slice(0, 8)}`;
		const startedAt = new Date().toISOString();
		const initial: SubagentRecord = { id, task, status: "running", startedAt };
		await this.mutate(
			"subagent.started",
			(state) => ({
				...state,
				subagents: { ...state.subagents, [id]: initial },
			}),
			{ task, agentId: id },
		);
		let reported: string | undefined;
		const reportTool: AgentHarnessTool<QuestionToolContext, typeof ReportResultSchema> = {
			name: "report_result",
			label: "Report result",
			description: "Return concrete findings to the attack expert.",
			parameters: ReportResultSchema,
			execute: async (_toolCallId, params) => {
				reported = params.summary;
				return { content: [{ type: "text", text: "result delivered to attack expert" }], details: params };
			},
		};
		try {
			const result = await this.runtime.run({
				question: this.metadata,
				agentId: id,
				role: "subagent",
				task,
				systemPrompt: subagentPrompt(this.metadata, id),
				tools: [reportTool],
				onSession: async (sessionId) => {
					await this.mutate("subagent.session", (state) => ({
						...state,
						subagents: {
							...state.subagents,
							[id]: { ...state.subagents[id]!, sessionId },
						},
					}));
				},
				onEvent: (event) => {
					this.publishRuntimeEvent(id, event);
				},
			});
			const summary = (reported ?? result.text) || "Subagent completed without a textual report.";
			await this.mutate(
				"subagent.completed",
				(state) => ({
					...state,
					subagents: {
						...state.subagents,
						[id]: {
							...state.subagents[id]!,
							status: "completed",
							sessionId: result.sessionId,
							finishedAt: new Date().toISOString(),
							summary,
						},
					},
				}),
				{ agentId: id },
			);
			return summary;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.mutate(
				"subagent.failed",
				(state) => ({
					...state,
					subagents: {
						...state.subagents,
						[id]: {
							...state.subagents[id]!,
							status: "failed",
							finishedAt: new Date().toISOString(),
							error: message,
						},
					},
				}),
				{ agentId: id, error: message },
			);
			throw error;
		}
	}

	async recordFlag(value: string, evidence: string, submittedBy: string): Promise<void> {
		const normalized = value.trim();
		if (normalized === "") throw new Error("flag value is empty");
		if (evidence.trim() === "") throw new Error("flag evidence is empty");
		if (this.state.flags.some((flag) => flag.value === normalized)) return;
		const flag: FlagRecord = {
			value: normalized,
			evidence: evidence.trim(),
			submittedBy,
			createdAt: new Date().toISOString(),
			status: "verified",
		};
		await this.mutate("flag.verified", (state) => ({ ...state, flags: [...state.flags, flag] }), {
			submittedBy,
		});
	}

	async markFlagSubmitted(value: string, accepted: boolean, message?: string): Promise<void> {
		await this.mutate(accepted ? "flag.submitted" : "flag.rejected", (state) => ({
			...state,
			flags: state.flags.map((flag) =>
				flag.value === value
					? { ...flag, status: accepted ? "submitted" : "rejected", platformMessage: message }
					: flag,
			),
		}));
	}

	async stop(): Promise<void> {
		if (this.state.expertSessionId !== undefined) await this.runtime.stop?.(this.state.expertSessionId);
		for (const subagent of Object.values(this.state.subagents)) {
			if (subagent.status === "running" && subagent.sessionId !== undefined)
				await this.runtime.stop?.(subagent.sessionId);
		}
		await this.mutate("question.stopped", (state) => ({ ...state, status: "stopped" }));
	}
}

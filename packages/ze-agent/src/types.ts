export type QuestionStatus = "created" | "running" | "waiting" | "completed" | "failed" | "stopped";
export type AgentStatus = "pending" | "running" | "completed" | "failed" | "stopped";

export interface QuestionDefinition {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	readonly category?: string;
	readonly target?: string;
	readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface QuestionMetadata extends QuestionDefinition {
	readonly workspace: string;
	readonly createdAt: string;
}

export interface SubagentRecord {
	readonly id: string;
	readonly task: string;
	readonly status: AgentStatus;
	readonly startedAt: string;
	readonly sessionId?: string;
	readonly finishedAt?: string;
	readonly summary?: string;
	readonly error?: string;
}

export interface FlagRecord {
	readonly value: string;
	readonly evidence: string;
	readonly submittedBy: string;
	readonly createdAt: string;
	readonly status: "verified" | "submitted" | "rejected";
	readonly platformMessage?: string;
}

export interface QuestionState {
	readonly id: string;
	readonly status: QuestionStatus;
	readonly revision: number;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly expertSessionId?: string;
	readonly expertSummary?: string;
	readonly subagents: Readonly<Record<string, SubagentRecord>>;
	readonly flags: readonly FlagRecord[];
	readonly error?: string;
}

export interface QuestionEvent {
	readonly seq: number;
	readonly timestamp: string;
	readonly questionId: string;
	readonly type: string;
	readonly agentId?: string;
	readonly data?: Readonly<Record<string, unknown>>;
}

export interface RuntimeEvent {
	readonly type: string;
	readonly data?: Readonly<Record<string, unknown>>;
}

export interface AgentRuntimeRequest {
	readonly question: QuestionMetadata;
	readonly agentId: string;
	readonly role: "expert" | "subagent";
	readonly sessionId?: string;
	readonly task: string;
	readonly systemPrompt: string;
	readonly tools: readonly AgentHarnessTool<QuestionToolContext>[];
	readonly onSession?: (sessionId: string) => void | Promise<void>;
	readonly onEvent?: (event: RuntimeEvent) => void | Promise<void>;
}

export interface AgentRuntimeResult {
	readonly sessionId: string;
	readonly text: string;
}

export interface AgentRuntime {
	run(request: AgentRuntimeRequest): Promise<AgentRuntimeResult>;
	stop?(sessionId: string): Promise<void>;
}

export interface ContestQuestion extends QuestionDefinition {
	readonly remoteId: string;
}

export interface ContestPlatform {
	listQuestions(): Promise<readonly ContestQuestion[]>;
	submitFlag(remoteId: string, flag: string): Promise<{ accepted: boolean; message?: string }>;
}

import type { AgentHarnessTool, ExecutionEnv } from "@earendil-works/pi-agent-core";

export interface QuestionToolContext {
	readonly env: ExecutionEnv;
}

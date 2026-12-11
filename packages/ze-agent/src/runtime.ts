import { join } from "node:path";
import {
	AgentHarness,
	type AgentHarnessTool,
	createBashTool,
	createEditTool,
	createJsonlSessionStore,
	createReadTool,
	createSessionRepository,
	createWriteTool,
	type JsonlSessionStoreFileSystem,
} from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { type Api, createModels, createProvider, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type {
	AgentRuntime,
	AgentRuntimeRequest,
	AgentRuntimeResult,
	QuestionToolContext,
	RuntimeEvent,
} from "./types.ts";

export interface DeepSeekRuntimeOptions {
	readonly apiKey: string;
	readonly baseUrl?: string;
	readonly model?: string;
	readonly requestTimeoutMs?: number;
}

function assistantText(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function normalizeEvent(event: object): RuntimeEvent {
	const candidate = event as { type?: unknown; toolName?: unknown; error?: unknown };
	const data: Record<string, unknown> = {};
	if (typeof candidate.toolName === "string") data.toolName = candidate.toolName;
	if (candidate.error instanceof Error) data.error = candidate.error.message;
	return {
		type: typeof candidate.type === "string" ? candidate.type : "runtime_event",
		...(Object.keys(data).length === 0 ? {} : { data }),
	};
}

export class DeepSeekAgentRuntime implements AgentRuntime {
	private readonly models: Models;
	private readonly model: Model<Api>;
	private readonly requestTimeoutMs: number;
	private readonly active = new Map<string, AgentHarness<QuestionToolContext>>();

	constructor(options: DeepSeekRuntimeOptions) {
		if (options.apiKey.trim() === "") throw new Error("DeepSeek API key is required");
		const baseUrl = options.baseUrl ?? "https://api.deepseek.com";
		const modelId = options.model ?? "deepseek-flash";
		this.requestTimeoutMs = options.requestTimeoutMs ?? 300_000;
		this.model = {
			id: modelId,
			name: `${modelId} (DeepSeek)`,
			api: "openai-completions",
			provider: "deepseek",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		};
		const models = createModels();
		models.setProvider(
			createProvider({
				id: "deepseek",
				name: "DeepSeek",
				baseUrl,
				auth: {
					apiKey: {
						name: "DeepSeek API key",
						resolve: async () => ({ auth: { apiKey: options.apiKey }, source: "DEEPSEEK_API_KEY" }),
					},
				},
				models: [this.model],
				api: { "openai-completions": openAICompletionsApi() },
			}),
		);
		this.models = models;
	}

	async run(request: AgentRuntimeRequest): Promise<AgentRuntimeResult> {
		const environment = new NodeExecutionEnv({ cwd: request.question.workspace });
		const store = createJsonlSessionStore({
			fs: environment as unknown as JsonlSessionStoreFileSystem,
			sessionsRoot: join(request.question.workspace, ".agent", "sessions"),
		});
		const repository = createSessionRepository({ store });
		const metadata = request.sessionId
			? (await repository.list({ cwd: request.question.workspace })).find((entry) => entry.id === request.sessionId)
			: undefined;
		if (request.sessionId !== undefined && metadata === undefined) {
			await store[Symbol.asyncDispose]();
			await environment.cleanup();
			throw new Error(`session not found: ${request.sessionId}`);
		}
		const session = metadata
			? await repository.open(metadata)
			: await repository.create({
					cwd: request.question.workspace,
					metadata: { questionId: request.question.id, agentId: request.agentId, role: request.role },
				});
		const sessionMetadata = await session.getMetadata();
		const context: QuestionToolContext = { env: environment };
		const tools: AgentHarnessTool<QuestionToolContext>[] = [
			createBashTool<QuestionToolContext>(),
			createReadTool<QuestionToolContext>(),
			createWriteTool<QuestionToolContext>(),
			createEditTool<QuestionToolContext>(),
			...request.tools,
		];
		const harness = new AgentHarness<QuestionToolContext>({
			session,
			models: this.models,
			model: this.model,
			tools,
			toolContext: context,
			systemPrompt: request.systemPrompt,
			streamOptions: { timeoutMs: this.requestTimeoutMs, maxRetries: 2 },
			thinkingLevel: "off",
		});
		const unsubscribe = harness.subscribe(async (event) => request.onEvent?.(normalizeEvent(event)));
		this.active.set(sessionMetadata.id, harness);
		try {
			await request.onSession?.(sessionMetadata.id);
			const response = await harness.prompt(request.task);
			if (response.errorMessage) throw new Error(response.errorMessage);
			return { sessionId: sessionMetadata.id, text: assistantText(response.content) };
		} finally {
			unsubscribe();
			this.active.delete(sessionMetadata.id);
			harness.requestShutdown();
			await harness.waitForShutdown();
			await store[Symbol.asyncDispose]();
			await environment.cleanup();
		}
	}

	async stop(sessionId: string): Promise<void> {
		const harness = this.active.get(sessionId);
		if (harness === undefined) return;
		await harness.abort();
	}
}

export function createDeepSeekRuntimeFromEnv(env: NodeJS.ProcessEnv = process.env): DeepSeekAgentRuntime {
	const apiKey = env.DEEPSEEK_API_KEY;
	if (apiKey === undefined || apiKey.trim() === "") throw new Error("DEEPSEEK_API_KEY is not configured");
	return new DeepSeekAgentRuntime({
		apiKey,
		...(env.DEEPSEEK_BASE_URL === undefined ? {} : { baseUrl: env.DEEPSEEK_BASE_URL }),
		...(env.DEEPSEEK_MODEL === undefined ? {} : { model: env.DEEPSEEK_MODEL }),
	});
}

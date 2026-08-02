/**
 * fakes.ts — scripted per-agent models for engine tests (offline, §19.2).
 *
 * The engine builds one harness per agent sharing a single `model`. This
 * router maps model calls to per-agent scripts by reading the agent ID out
 * of the system prompt (treeAgentSystemPrompt line 1: "You are agent
 * t<i>/a<j> ..."; the runner's test override keeps the same pattern).
 * Scripts are queues of steps; each step is a factory receiving the call
 * context (so it can assert on the prompt/messages it was given).
 */

import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	type Models,
} from "../../src/ctf/pi.ts";

export interface ScriptContext {
	readonly systemPrompt?: string;
	readonly messages: readonly unknown[];
	readonly tools?: readonly { name: string }[];
}

export type ScriptStep = (ctx: ScriptContext) => AssistantMessage;

export interface ScriptedModels {
	readonly models: Models;
	readonly model: Model<any>;
	/** model calls received per agent ID, in order */
	readonly calls: Map<string, ScriptContext[]>;
	/** steps never consumed (script over-specified) */
	readonly leftovers: Map<string, number>;
}

const AGENT_ID_PATTERN = /agent (t\d+\/a\d+)/;
const MAIN_AGENT_PATTERN = /the main agent/;

/** The last user message's text (the turn prompt) from a model call context. */
export function lastPromptText(ctx: ScriptContext): string {
	const last = ctx.messages[ctx.messages.length - 1] as { content?: unknown } | undefined;
	const content = last?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				typeof part === "object" && part !== null ? String((part as { text?: unknown }).text ?? "") : "",
			)
			.join("\n");
	}
	return "";
}

export function createScriptedModels(scripts: Record<string, ScriptStep[]>): ScriptedModels {
	const queues = new Map(Object.entries(scripts).map(([id, steps]) => [id, [...steps]]));
	const calls = new Map<string, ScriptContext[]>();
	const leftovers = new Map<string, number>();

	function route(_model: unknown, context: ScriptContext) {
		const systemPrompt = context.systemPrompt ?? "";
		const agentID =
			AGENT_ID_PATTERN.exec(systemPrompt)?.[1] ?? (MAIN_AGENT_PATTERN.test(systemPrompt) ? "main" : "unknown");
		const list = calls.get(agentID) ?? [];
		list.push(context);
		calls.set(agentID, list);
		const queue = queues.get(agentID) ?? [];
		const step = queue.shift();
		leftovers.set(agentID, queue.length);

		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message = step
				? step(context)
				: fauxAssistantMessage("", { stopReason: "error", errorMessage: `no scripted step left for ${agentID}` });
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "error", reason: message.stopReason, error: message });
			} else {
				const reason = message.stopReason as "stop" | "length" | "toolUse";
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason, message });
			}
		});
		return stream;
	}

	const model: Model<any> = {
		id: "scripted",
		name: "scripted test model",
		api: "scripted",
		provider: "scripted",
		baseUrl: "http://localhost",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 8_192,
	};
	const models = createModels();
	models.setProvider(
		createProvider({
			id: "scripted",
			name: "scripted test provider",
			baseUrl: "http://localhost",
			auth: { apiKey: { name: "scripted", resolve: async () => ({ auth: {} }) } },
			models: [model],
			api: { stream: route, streamSimple: route },
		}),
	);
	return { models, model, calls, leftovers };
}

/** Convenience: a step that ends the turn via a structured-output tool call. */
export function submit(details: Record<string, unknown>, toolName = "submit_turn_result"): ScriptStep {
	return () =>
		fauxAssistantMessage(fauxToolCall(toolName, details, { id: `call-${Math.random()}` }), {
			stopReason: "toolUse",
		});
}

/** Convenience: a prose-only step (never calls submit → parse failure). */
export function prose(text = "thinking out loud, no tool call"): ScriptStep {
	return () => fauxAssistantMessage(text);
}

/** Convenience: a provider-level error step. */
export function providerError(message = "boom"): ScriptStep {
	return () => fauxAssistantMessage("", { stopReason: "error", errorMessage: message });
}

export { fauxAssistantMessage, fauxToolCall } from "../../src/ctf/pi.ts";

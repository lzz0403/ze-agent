/** Bound silent model streams independently of the full agent/tool turn. */
import type { AgentHarnessEvent, AssistantMessage } from "./pi.ts";

interface PromptHarness {
	prompt(text: string): Promise<AssistantMessage>;
	abort(): Promise<unknown>;
	subscribe(listener: (event: AgentHarnessEvent) => void): () => void;
}

export const MODEL_IDLE_TIMEOUT_MS = 90_000;
export const TRANSIENT_MODEL_RETRIES = 5;

export function retryableModelError(reason: string): boolean {
	return /(?:^|\D)(?:408|409|429|500|502|503|504)(?:\D|$)|service_unavailable|overload|too busy|rate.limit|fetch failed|network|connection reset|socket hang up|timed?\s*out|stream idle/i.test(
		reason,
	);
}

export function modelRetryDelayMs(attempt: number): number {
	return Math.min(2_000 * 2 ** (attempt - 1), 30_000);
}

export async function waitForModelRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return false;
	return new Promise<boolean>((resolve) => {
		const done = (ready: boolean) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(ready);
		};
		const onAbort = () => done(false);
		const timer = setTimeout(() => done(true), delayMs);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
	});
}

/** Abort only while the provider is silent; long-running tools do not trip this watchdog. */
export async function promptWithModelWatchdog(
	harness: PromptHarness,
	prompt: string,
	onIdle: () => void,
	idleMs = MODEL_IDLE_TIMEOUT_MS,
): Promise<AssistantMessage> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clear = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
	const arm = () => {
		clear();
		timer = setTimeout(() => {
			timer = undefined;
			onIdle();
			void harness.abort().catch(() => {});
		}, idleMs);
	};
	const unsubscribe = harness.subscribe((event) => {
		if (
			event.type === "before_provider_request" ||
			event.type === "after_provider_response" ||
			event.type === "message_update"
		)
			arm();
		else if (event.type === "tool_execution_start" || event.type === "turn_end") clear();
	});
	try {
		return await harness.prompt(prompt);
	} finally {
		clear();
		unsubscribe();
	}
}

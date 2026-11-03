import { describe, expect, it, vi } from "vitest";
import {
	modelRetryDelayMs,
	promptWithModelWatchdog,
	retryableModelError,
	waitForModelRetry,
} from "../../src/ctf/model-health.ts";
import type { AgentHarnessEvent, AssistantMessage } from "../../src/ctf/pi.ts";
import { translateStreamEvent } from "../../src/ctf/web/live.ts";

describe("model request recovery", () => {
	it("retries transient provider failures but not authentication errors", () => {
		expect(retryableModelError('503: {"message":"Service is too busy"}')).toBe(true);
		expect(retryableModelError("model stream idle for 90000ms")).toBe(true);
		expect(retryableModelError("429 rate limit")).toBe(true);
		expect(retryableModelError("401 invalid API key")).toBe(false);
		expect(modelRetryDelayMs(1)).toBe(2_000);
		expect(modelRetryDelayMs(5)).toBe(30_000);
	});

	it("aborts a silent model stream but does not time out a running tool", async () => {
		vi.useFakeTimers();
		try {
			let listener: ((event: AgentHarnessEvent) => void) | undefined;
			let resolvePrompt: ((message: AssistantMessage) => void) | undefined;
			const abort = vi.fn(async () => {
				resolvePrompt?.({ stopReason: "aborted" } as AssistantMessage);
			});
			const harness = {
				prompt: () =>
					new Promise<AssistantMessage>((resolve) => {
						resolvePrompt = resolve;
					}),
				abort,
				subscribe: (next: (event: AgentHarnessEvent) => void) => {
					listener = next;
					return () => {
						listener = undefined;
					};
				},
			};
			const onIdle = vi.fn();
			const result = promptWithModelWatchdog(harness, "solve", onIdle, 30);
			listener?.({ type: "before_provider_request" } as AgentHarnessEvent);
			await vi.advanceTimersByTimeAsync(20);
			listener?.({ type: "message_update" } as AgentHarnessEvent);
			await vi.advanceTimersByTimeAsync(20);
			expect(abort).not.toHaveBeenCalled();
			listener?.({ type: "tool_execution_start" } as AgentHarnessEvent);
			await vi.advanceTimersByTimeAsync(100);
			expect(abort).not.toHaveBeenCalled();
			listener?.({ type: "before_provider_request" } as AgentHarnessEvent);
			await vi.advanceTimersByTimeAsync(30);
			expect(onIdle).toHaveBeenCalledOnce();
			expect(abort).toHaveBeenCalledOnce();
			expect((await result).stopReason).toBe("aborted");
		} finally {
			vi.useRealTimers();
		}
	});

	it("interrupts retry backoff when the run is stopped", async () => {
		const ctl = new AbortController();
		const waiting = waitForModelRetry(30_000, ctl.signal);
		ctl.abort();
		expect(await waiting).toBe(false);
	});

	it("keeps the provider error on the live done frame", () => {
		const frame = translateStreamEvent({
			type: "turn_end",
			message: { stopReason: "error", errorMessage: "503: Service is too busy" },
		} as AgentHarnessEvent);
		expect(frame).toMatchObject({ type: "done", stopReason: "error", errorMessage: "503: Service is too busy" });
	});
});

/**
 * infra.test.ts — the F28 worker-outage detection helpers (src/ctf/tree/infra.ts).
 */

import { describe, expect, it } from "vitest";
import { citesWorkerInfra, turnHasWorkerInfraError } from "../../src/ctf/tree/infra.ts";

describe("turnHasWorkerInfraError", () => {
	const bashDeath = {
		tool: "bash",
		isError: true,
		outputPreview: "tool-worker request failed: fetch failed",
	};

	it("detects a bash result killed by the worker transport", () => {
		expect(turnHasWorkerInfraError([bashDeath])).toBe(true);
		expect(
			turnHasWorkerInfraError([
				{ tool: "bash", isError: true, outputPreview: "tool-worker stream failed: terminated" },
			]),
		).toBe(true);
	});

	it("ignores command-level failures, non-bash tools, and successes", () => {
		expect(
			turnHasWorkerInfraError([{ tool: "bash", isError: true, outputPreview: "Command exited with code 52" }]),
		).toBe(false);
		expect(turnHasWorkerInfraError([{ ...bashDeath, tool: "save_artifact" }])).toBe(false);
		expect(turnHasWorkerInfraError([{ ...bashDeath, isError: false }])).toBe(false);
		expect(turnHasWorkerInfraError([])).toBe(false);
	});
});

describe("citesWorkerInfra", () => {
	it("matches an exhaustion payload that blames the worker outage", () => {
		const payload = JSON.stringify({
			blockedAt: "oracle pivot",
			missing: "A functioning bash tool-worker — every command returns 'tool-worker request failed: fetch failed'.",
		});
		expect(citesWorkerInfra(payload)).toBe(true);
	});

	it("does not match ordinary target-side exhaustion", () => {
		const payload = JSON.stringify({ blockedAt: "login form", missing: "a bypass for the captcha" });
		expect(citesWorkerInfra(payload)).toBe(false);
	});
});

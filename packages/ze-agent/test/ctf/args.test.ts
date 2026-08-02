import { describe, expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";

describe("web control-plane flags (§13.8: opt-in listener)", () => {
	it("is off by default — no flags, no listener", () => {
		const args = parseArgs([]);
		expect(args.web).toBe(false);
		expect(args.webIntake).toBe(false);
	});

	it("--web starts the control plane without browser intake", () => {
		const args = parseArgs(["--web"]);
		expect(args.web).toBe(true);
		expect(args.webIntake).toBe(false);
	});

	it("--web-intake implies the control plane", () => {
		const args = parseArgs(["--web-intake"]);
		expect(args.web).toBe(true);
		expect(args.webIntake).toBe(true);
	});

	it("--web-host implies the control plane and keeps the host", () => {
		const args = parseArgs(["--web-host", "0.0.0.0", "--web-token", "x".repeat(16)]);
		expect(args.web).toBe(true);
		expect(args.webHost).toBe("0.0.0.0");
		expect(args.webToken).toBe("x".repeat(16));
	});
});

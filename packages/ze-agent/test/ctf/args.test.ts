import { describe, expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";

describe("web control-plane flags (§13.8: opt-in listener)", () => {
	it("parses challenge direction, description, and an optional target", () => {
		const local = parseArgs(["--category", "re", "--description", "Reverse ./chall"]);
		expect(local).toMatchObject({ category: "re", description: "Reverse ./chall" });
		expect(local.target).toBeUndefined();

		const remote = parseArgs([
			"--category",
			"pwn",
			"--description",
			"Exploit the service",
			"--target",
			"tcp://target:31337",
		]);
		expect(remote).toMatchObject({ category: "pwn", target: "tcp://target:31337" });
	});

	it("rejects an unknown challenge direction", () => {
		expect(parseArgs(["--category", "forensics"]).diagnostics[0]?.message).toContain("web, pwn, re, crypto, misc");
	});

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

describe("--flag-template (§6.1)", () => {
	it("parses a compiling regex", () => {
		const args = parseArgs(["--category", "re", "--description", "x", "--flag-template", "flag\\{[0-9a-f]{32}\\}"]);
		expect(args.flagTemplate).toBe("flag\\{[0-9a-f]{32}\\}");
		expect(args.diagnostics).toEqual([]);
	});

	it("rejects a non-compiling regex with a diagnostic", () => {
		const args = parseArgs(["--flag-template", "("]);
		expect(args.flagTemplate).toBeUndefined();
		expect(args.diagnostics[0]?.message).toContain("--flag-template does not compile as a regex");
	});

	it("requires a value", () => {
		const args = parseArgs(["--flag-template"]);
		expect(args.diagnostics[0]?.message).toContain("--flag-template requires a value");
	});
});

describe("--flag-count (F13/F25)", () => {
	it("parses a 0-32 integer (0 = auto)", () => {
		const args = parseArgs(["--flag-count", "3"]);
		expect(args.flagCount).toBe(3);
		expect(args.diagnostics).toEqual([]);
		const auto = parseArgs(["--flag-count", "0"]);
		expect(auto.flagCount).toBe(0);
		expect(auto.diagnostics).toEqual([]);
	});

	it("rejects out-of-range and non-integer values with a diagnostic", () => {
		for (const bad of ["0.5", "33", "1.5", "three"]) {
			const args = parseArgs(["--flag-count", bad]);
			expect(args.flagCount).toBeUndefined();
			expect(args.diagnostics[0]?.message).toContain("--flag-count must be an integer between 0 and 32");
		}
	});
});

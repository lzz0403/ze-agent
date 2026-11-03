import { describe, expect, it } from "vitest";
import type { PlatformSettings } from "../../../src/ctf/config.ts";
import { effectiveFlagSubmissionFormat, formatFlagCandidates } from "../../../src/ctf/platform/flag-format.ts";

const slab: PlatformSettings = { provider: "slab-match", baseUrl: "https://match.example", accessKey: "key" };
const tsec: PlatformSettings = { provider: "tsec", baseUrl: "https://benchmark.example", benchmarkToken: "key" };

describe("platform flag formatting", () => {
	it("defaults Slab Match to content and TSec to the original wrapped form", () => {
		expect(effectiveFlagSubmissionFormat(slab)).toBe("content");
		expect(formatFlagCandidates("DASCTF{answer}", slab)).toEqual([{ value: "answer", format: "content" }]);
		expect(effectiveFlagSubmissionFormat(tsec)).toBe("wrapped");
		expect(formatFlagCandidates("flag{answer}", tsec)).toEqual([{ value: "flag{answer}", format: "wrapped" }]);
	});

	it("tries both formats in provider order and wraps bare Slab Match input", () => {
		expect(formatFlagCandidates("DASCTF{answer}", { ...slab, flagSubmissionFormat: "both" })).toEqual([
			{ value: "answer", format: "content" },
			{ value: "DASCTF{answer}", format: "wrapped" },
		]);
		expect(formatFlagCandidates("answer", { ...slab, flagSubmissionFormat: "wrapped" })).toEqual([
			{ value: "DASCTF{answer}", format: "wrapped" },
		]);
		expect(formatFlagCandidates("answer", { ...slab, flagSubmissionFormat: "both" })).toEqual([
			{ value: "answer", format: "content" },
			{ value: "DASCTF{answer}", format: "wrapped" },
		]);
		expect(formatFlagCandidates("flag{answer}", { ...tsec, flagSubmissionFormat: "both" })).toEqual([
			{ value: "flag{answer}", format: "wrapped" },
			{ value: "answer", format: "content" },
		]);
	});
});

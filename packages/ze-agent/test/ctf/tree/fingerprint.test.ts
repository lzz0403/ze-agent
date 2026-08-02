import { describe, expect, it } from "vitest";
import { normalizeIdeaKey } from "../../../src/ctf/tree/fingerprint.ts";

describe("normalizeIdeaKey", () => {
	it("collides case variants", () => {
		expect(normalizeIdeaKey("Error-Based Injection")).toBe(normalizeIdeaKey("error-based injection"));
		expect(normalizeIdeaKey("ERROR-BASED INJECTION")).toBe(normalizeIdeaKey("error-based injection"));
	});

	it("collides spacing variants", () => {
		expect(normalizeIdeaKey("error  based   injection")).toBe(normalizeIdeaKey("error based injection"));
		expect(normalizeIdeaKey("  error based injection  ")).toBe(normalizeIdeaKey("error based injection"));
	});

	it("collides punctuation variants", () => {
		expect(normalizeIdeaKey("error-based injection")).toBe(normalizeIdeaKey("error based injection"));
		expect(normalizeIdeaKey("error-based: injection!")).toBe(normalizeIdeaKey("error based injection"));
		expect(normalizeIdeaKey("(second-order) injection")).toBe(normalizeIdeaKey("second order injection"));
	});

	it("normalizes unicode (NFKC) so fullwidth forms collide with ASCII", () => {
		expect(normalizeIdeaKey("ｅｒｒｏｒ　ｂａｓｅｄ")).toBe(normalizeIdeaKey("error based"));
	});

	it("keeps materially different titles distinct", () => {
		expect(normalizeIdeaKey("error-based injection")).not.toBe(normalizeIdeaKey("time-based injection"));
		expect(normalizeIdeaKey("second-order injection")).not.toBe(normalizeIdeaKey("first-order injection"));
	});

	it("is deterministic and idempotent", () => {
		const key = normalizeIdeaKey("  Error-Based: SQLi (blind) ");
		expect(normalizeIdeaKey(key)).toBe(key);
	});
});

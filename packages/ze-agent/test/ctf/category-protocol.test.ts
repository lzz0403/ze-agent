import { describe, expect, it } from "vitest";
import { categoryProtocol } from "../../src/ctf/category-protocol.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";

const scope = (category: ConfirmedScope["category"], target?: string): ConfirmedScope => ({
	category,
	description: "challenge",
	...(target !== undefined ? { target } : {}),
	allowed: [],
	constraints: [],
});

describe("category-specific protocols", () => {
	it("requires remote proof for targeted offensive categories", () => {
		for (const category of ["web", "pwn", "pentest"] as const) {
			expect(categoryProtocol(scope(category, "target.htb")).proofSource).toBe("remote");
		}
	});

	it("keeps analysis-first categories local and publishes category doctrine", () => {
		for (const category of ["re", "crypto", "misc"] as const) {
			const protocol = categoryProtocol(scope(category, "artifact.bin"));
			expect(protocol.proofSource).toBe("local");
			expect(protocol.doctrine.length).toBeGreaterThan(0);
			expect(protocol.recommendedSkills.length).toBeGreaterThan(0);
		}
	});
});

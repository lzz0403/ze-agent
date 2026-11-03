import { describe, expect, it } from "vitest";
import {
	deterministicWriteup,
	normalizeVerification,
	resolveVerification,
	resolveWriteup,
	type VerificationResult,
} from "../../src/ctf/terminal.ts";
import { DEFAULT_BUDGETS, type Forest } from "../../src/ctf/tree/types.ts";

const REMOTE_SCOPE = {
	category: "web" as const,
	description: "Probe the remote lab",
	target: "lab.local",
	allowed: [],
	constraints: ["no brute force"],
};

const LOCAL_SCOPE = {
	category: "re" as const,
	description: "Reverse the local chall binary",
	allowed: [],
	constraints: [],
};

describe("terminal unresolved report (§8/F5)", () => {
	it("lists blocked agents, refused ideas, dead reasons, and revivals", () => {
		const forest: Forest = {
			runID: "run-test",
			budgets: DEFAULT_BUDGETS,
			trees: {
				"t1/a0": {
					root: "t1/a0",
					seedIdea: "t1/r1",
					dead: false,
					agents: {
						"t1/a0": {
							id: "t1/a0",
							tree: "t1/a0",
							lineage: ["t1/a0"],
							ideaRecord: "t1/r1",
							children: [],
							refills: 0,
							respawns: 2,
							consecutiveFailures: 3,
							state: "failed",
							lastTurnAt: 1,
						},
					},
					records: {
						"t1/r1": {
							id: "t1/r1",
							tree: "t1/a0",
							lineage: ["t1/a0"],
							author: "main",
							kind: "idea",
							ts: 1,
							refs: [],
							payload: {
								title: "seed",
								prompt: "seed",
								fingerprint: "seed",
								parentStep: "",
								status: "alive",
								revival: { by: "user", reason: "new clue", at: 2 },
							},
						},
						"t1/r2": {
							id: "t1/r2",
							tree: "t1/a0",
							lineage: ["t1/a0"],
							author: "t1/a0",
							kind: "idea",
							ts: 2,
							refs: [],
							payload: {
								title: "budget-refused",
								prompt: "x",
								fingerprint: "x",
								parentStep: "seed",
								status: "alive",
							},
						},
						"t1/r3": {
							id: "t1/r3",
							tree: "t1/a0",
							lineage: ["t1/a0"],
							author: "t1/a0",
							kind: "idea",
							ts: 3,
							refs: [],
							payload: {
								title: "dead-end",
								prompt: "x",
								fingerprint: "dead",
								parentStep: "seed",
								status: "dead",
								death: { reason: "blocked", evidence: [], at: 3 },
							},
						},
					},
				},
			},
		};
		const verification: VerificationResult = {
			verdict: "unresolved",
			reason: "no verified flag",
			evidence: [],
		};
		const report = deterministicWriteup(forest, REMOTE_SCOPE, verification);
		expect(report).toContain("budget-refused");
		expect(report).toContain("dead-end: blocked");
		expect(report).toContain("t1/a0: seed");
		expect(report).toContain("new clue");
	});
});

function verifiedForest(): Forest {
	return {
		runID: "run-verified",
		budgets: DEFAULT_BUDGETS,
		flag: "CTF{remote-proof}",
		trees: {
			"t1/a0": {
				root: "t1/a0",
				seedIdea: "t1/r1",
				dead: false,
				agents: {},
				records: {
					"t1/r1": {
						id: "t1/r1",
						tree: "t1/a0",
						lineage: ["t1/a0"],
						author: "main",
						kind: "idea",
						ts: 1,
						refs: [],
						payload: { title: "seed", prompt: "seed", fingerprint: "seed", parentStep: "", status: "alive" },
					},
					"t1/r2": {
						id: "t1/r2",
						tree: "t1/a0",
						lineage: ["t1/a0"],
						author: "t1/a0",
						kind: "observation",
						ts: 2,
						refs: [],
						payload: { source: "remote", summary: "response contained CTF{remote-proof}" },
					},
					"t1/r3": {
						id: "t1/r3",
						tree: "t1/a0",
						lineage: ["t1/a0"],
						author: "t1/a0",
						kind: "flag",
						ts: 3,
						refs: ["t1/r2"],
						payload: {
							status: "candidate",
							source: "remote",
							target: "http://lab.local/flag",
							command: "curl http://lab.local/flag",
							candidateFlag: "CTF{remote-proof}",
							observation: "response contained CTF{remote-proof}",
						},
					},
				},
			},
		},
	};
}

describe("terminal safety fallbacks", () => {
	it("uses platform acceptance as the offline verdict after the target is stopped", () => {
		const forest: Forest = {
			...verifiedForest(),
			platformCompletion: {
				exerciseId: "web_b03",
				acceptedAt: 10,
				correctFlagCount: 1,
				totalFlagCount: 1,
				recordId: "t1/r3",
			},
		};
		const verification = resolveVerification(undefined, forest, REMOTE_SCOPE);
		expect(verification).toEqual({
			verdict: "remote-verified",
			acceptedFlag: "CTF{remote-proof}",
			reason: "Platform web_b03 authoritatively accepted 1/1 flags; the target was stopped before reporting.",
			evidence: ["t1/r3"],
		});
		const report = deterministicWriteup(forest, REMOTE_SCOPE, verification);
		expect(report).toContain("## Platform Completion");
		expect(report).toContain("confirmed stopped before this offline report");
	});

	it("fails closed when the verify session fails", () => {
		expect(resolveVerification(undefined, verifiedForest(), REMOTE_SCOPE)).toMatchObject({
			verdict: "unresolved",
			evidence: ["t1/r3", "t1/r2"],
		});
	});

	it("rejects a verify result whose accepted flag does not match", () => {
		const result = resolveVerification(
			{ verdict: "remote-verified", acceptedFlag: "CTF{wrong}", reason: "looks good", evidence: [] },
			verifiedForest(),
			REMOTE_SCOPE,
		);
		expect(result.verdict).toBe("unresolved");
		expect(result).not.toHaveProperty("acceptedFlag");
	});

	it("accepts a local proof for a targetless challenge", () => {
		const forest = verifiedForest();
		const tree = forest.trees["t1/a0"];
		const localForest: Forest = {
			...forest,
			trees: {
				"t1/a0": {
					...tree,
					records: {
						...tree.records,
						"t1/r2": {
							...tree.records["t1/r2"],
							payload: { source: "local", summary: "solver printed CTF{remote-proof}" },
						},
						"t1/r3": {
							...tree.records["t1/r3"],
							payload: {
								status: "candidate",
								source: "local",
								command: "python solve.py",
								candidateFlag: "CTF{remote-proof}",
								observation: "solver printed CTF{remote-proof}",
							},
						},
					},
				},
			},
		};
		expect(resolveVerification(undefined, localForest, LOCAL_SCOPE)).toMatchObject({ verdict: "unresolved" });
	});

	it("verifies the operator-confirmed candidate when several records pass the gate (F12)", () => {
		const forest = verifiedForest(); // t1/r3 passes the gate with CTF{remote-proof}
		const tree = forest.trees["t1/a0"];
		// a second gate-passing pair, inserted AFTER the first, carries the
		// operator-confirmed flag — verification must target it, not the first
		const withTwo: Forest = {
			...forest,
			flag: "CTF{operator-confirmed}",
			trees: {
				"t1/a0": {
					...tree,
					records: {
						...tree.records,
						"t1/r4": {
							...tree.records["t1/r2"],
							id: "t1/r4",
							payload: { source: "remote", summary: "response contained CTF{operator-confirmed}" },
						},
						"t1/r5": {
							...tree.records["t1/r3"],
							id: "t1/r5",
							refs: ["t1/r4"],
							payload: {
								status: "candidate",
								source: "remote",
								target: "http://lab.local/flag",
								command: "curl http://lab.local/real-flag",
								candidateFlag: "CTF{operator-confirmed}",
								observation: "response contained CTF{operator-confirmed}",
							},
						},
					},
				},
			},
		};
		expect(resolveVerification(undefined, withTwo, REMOTE_SCOPE)).toMatchObject({
			verdict: "unresolved",
			evidence: ["t1/r5", "t1/r4"],
		});
	});

	it("uses the deterministic report when the writeup session returns garbage", () => {
		expect(resolveWriteup({ markdown: 42 }, "# fallback")).toBe("# fallback");
		expect(resolveWriteup(undefined, "# fallback")).toBe("# fallback");
	});

	it("accepts a non-empty structured writeup", () => {
		expect(resolveWriteup({ markdown: "  # model report  " }, "# fallback")).toBe("# model report");
	});
});

describe("multi-slot flags (F13)", () => {
	it("deterministicWriteup renders the confirmed flag slots table", () => {
		const forest: Forest = {
			...verifiedForest(),
			flagSlots: [
				{ slot: "flag1", flag: "flag{one}", tree: "t1/a0", recordId: "t1/r3", at: 4 },
				{ slot: "flag2", flag: "flag{two}", tree: "t1/a0", recordId: "t1/r5", at: 5 },
			],
		};
		const verification: VerificationResult = {
			verdict: "remote-verified",
			acceptedFlag: "flag{one}",
			reason: "reproduced",
			evidence: [],
			slotResults: [
				{ slot: "flag1", verdict: "remote-verified", reason: "reproduced" },
				{ slot: "flag2", verdict: "remote-verified", reason: "reproduced" },
			],
		};
		const report = deterministicWriteup(forest, { ...REMOTE_SCOPE, flagCount: 2 }, verification);
		expect(report).toContain("## Flag Slots");
		expect(report).toContain("| Slot | Flag | Tree | Record |");
		expect(report).toContain("| flag1 | `flag{one}` | t1/a0 | t1/r3 |");
		expect(report).toContain("| flag2 | `flag{two}` | t1/a0 | t1/r5 |");
	});

	it("single-slot writeups carry no flag slots table", () => {
		const report = deterministicWriteup(verifiedForest(), REMOTE_SCOPE, {
			verdict: "remote-verified",
			acceptedFlag: "CTF{remote-proof}",
			reason: "reproduced",
			evidence: [],
		});
		expect(report).not.toContain("## Flag Slots");
	});

	it("normalizeVerification parses well-formed slotResults and omits them otherwise", () => {
		const withSlots = normalizeVerification(
			{
				verdict: "remote-verified",
				acceptedFlag: "CTF{remote-proof}",
				reason: "re-ran the proof",
				slotResults: [
					{ slot: "flag1", verdict: "remote-verified", reason: "reproduced" },
					{ slot: "flag2", verdict: "unresolved", reason: "connection refused" },
				],
			},
			"CTF{remote-proof}",
			"remote-verified",
		);
		expect(withSlots?.slotResults).toEqual([
			{ slot: "flag1", verdict: "remote-verified", reason: "reproduced" },
			{ slot: "flag2", verdict: "unresolved", reason: "connection refused" },
		]);

		// absent or malformed slotResults are simply omitted — the main verdict flow is untouched
		const plain = normalizeVerification(
			{ verdict: "remote-verified", acceptedFlag: "CTF{remote-proof}", reason: "re-ran the proof" },
			"CTF{remote-proof}",
			"remote-verified",
		);
		expect(plain).not.toHaveProperty("slotResults");

		const malformed = normalizeVerification(
			{ verdict: "unresolved", reason: "cannot reproduce", slotResults: [{ slot: 1 }, "nope"] },
			"CTF{remote-proof}",
			"remote-verified",
		);
		expect(malformed?.verdict).toBe("unresolved");
		expect(malformed).not.toHaveProperty("slotResults");
	});

	it("requires every confirmed slot to verify in multi-slot mode", () => {
		const raw = {
			verdict: "remote-verified",
			reason: "checked all slots",
			slotResults: [
				{ slot: "t1/a0:flag1", verdict: "remote-verified", reason: "reproduced" },
				{ slot: "t1/a0:flag2", verdict: "unresolved", reason: "failed" },
			],
		};
		expect(normalizeVerification(raw, undefined, "remote-verified", ["t1/a0:flag1", "t1/a0:flag2"])).toBeUndefined();
		expect(
			normalizeVerification(
				{
					...raw,
					slotResults: [
						{ slot: "t1/a0:flag1", verdict: "remote-verified", reason: "reproduced" },
						{ slot: "t1/a0:flag2", verdict: "remote-verified", reason: "reproduced" },
					],
				},
				undefined,
				"remote-verified",
				["t1/a0:flag1", "t1/a0:flag2"],
			),
		).toMatchObject({ verdict: "remote-verified" });
	});
});

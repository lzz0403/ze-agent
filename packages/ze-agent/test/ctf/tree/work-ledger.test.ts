import { describe, expect, it } from "vitest";
import {
	advanceTargetPhase,
	claimTarget,
	completeTargetAttempt,
	findEquivalentTargetAttempt,
	findTarget,
	hostOf,
	isTargetAttemptCovered,
	markTargetState,
	normalizeTargetRef,
	registerTargetAliases,
	releaseAgentClaims,
	releaseTargetClaim,
	targetAttemptFingerprint,
	tryClaimTarget,
	tryStartTargetAttempt,
} from "../../../src/ctf/tree/targets.ts";
import { DEFAULT_BUDGETS, type Forest } from "../../../src/ctf/tree/types.ts";

const baseForest = (): Forest => ({ runID: "run", trees: {}, budgets: DEFAULT_BUDGETS });

describe("target/service work ledger", () => {
	it("normalizes URLs and joins hostname/IP aliases across services", () => {
		expect(normalizeTargetRef({ target: "https://APP.HtB./login" })).toEqual({
			target: "app.htb",
			port: "443",
			service: "https",
		});

		let forest = claimTarget(
			baseForest(),
			{ target: "10.00.0.5", port: "0443", service: "SSL/HTTP" },
			{ claimedBy: "t1/a0", leaseDurationMs: 10 },
			0,
		);
		forest = claimTarget(forest, { target: "10.0.0.5", port: "22", service: "SSH" }, { claimedBy: "t2/a0" }, 20);
		forest = registerTargetAliases(forest, "app.htb", ["10.0.0.5"], 30);

		expect(findTarget(forest.targets ?? [], "https://app.htb/login")).toMatchObject({
			port: "443",
			service: "https",
		});
		expect(findTarget(forest.targets ?? [], "APP.HTB.", "22")).toMatchObject({ port: "22", service: "ssh" });
		expect((forest.targets ?? []).map(hostOf)).toEqual(["app.htb", "app.htb"]);
	});

	it("uses compare-and-set leases and protects terminal states", () => {
		let result = tryClaimTarget(
			baseForest(),
			{ target: "box.htb", port: "80" },
			{ claimedBy: "t1/a0", leaseDurationMs: 100 },
			1_000,
		);
		expect(result).toMatchObject({ acquired: true, reason: "acquired" });

		const held = tryClaimTarget(result.forest, { target: "BOX.HTB.", port: "080" }, { claimedBy: "t2/a0" }, 1_050);
		expect(held).toMatchObject({ acquired: false, reason: "held-by-other" });
		expect(held.forest).toBe(result.forest);

		result = tryClaimTarget(result.forest, { target: "box.htb", port: "80" }, { claimedBy: "t2/a0" }, 1_100);
		expect(result).toMatchObject({ acquired: true, reason: "acquired" });
		let forest = advanceTargetPhase(result.forest, { target: "box.htb", port: "80" }, "exhausted", 1_200);
		expect(tryClaimTarget(forest, { target: "box.htb", port: "80" }, { claimedBy: "t3/a0" }, 1_300)).toMatchObject({
			acquired: false,
			reason: "terminal-state",
		});
		forest = tryClaimTarget(
			forest,
			{ target: "box.htb", port: "80" },
			{ claimedBy: "t3/a0", purpose: "reexplore" },
			1_400,
		).forest;
		expect(findTarget(forest.targets ?? [], "box.htb", "80")).toMatchObject({
			state: "claimed",
			phase: "discovery",
			claimedBy: "t3/a0",
		});
	});

	it("advances penetration phases monotonically", () => {
		let forest = claimTarget(baseForest(), { target: "10.0.0.8", port: "22" }, { claimedBy: "t1/a0" }, 100);
		expect(findTarget(forest.targets ?? [], "10.0.0.8", "22")?.phase).toBe("discovery");
		forest = advanceTargetPhase(forest, { target: "10.0.0.8", port: "22" }, "local-enum", 200);
		const advanced = forest;
		forest = advanceTargetPhase(forest, { target: "10.0.0.8", port: "22" }, "service-enum", 300);
		expect(forest).toBe(advanced);
		expect(findTarget(forest.targets ?? [], "10.0.0.8", "22")?.phase).toBe("local-enum");
		forest = advanceTargetPhase(forest, { target: "10.0.0.8", port: "22" }, "credential", 400);
		expect(findTarget(forest.targets ?? [], "10.0.0.8", "22")?.phase).toBe("credential");
	});
});

describe("semantic attempt and negative coverage", () => {
	const sqlInjection = {
		target: "10.0.0.5",
		aliases: ["app.htb"],
		port: "80",
		service: "WWW",
		technique: " SQL Injection ",
		scope: "POST /Login",
		parameters: { parameter: " username ", mode: "boolean" },
	} as const;

	it("allows distinct techniques and scopes to share one target card and service port", () => {
		const first = tryStartTargetAttempt(baseForest(), sqlInjection, { claimedBy: "t1/a0" }, 100);
		const second = tryStartTargetAttempt(
			first.forest,
			{
				target: "10.0.0.5",
				port: "80",
				service: "http",
				technique: "content discovery",
				scope: "GET /admin",
			},
			{ claimedBy: "t2/a0" },
			110,
		);

		expect(second).toMatchObject({ acquired: true, reason: "acquired" });
		expect(second.forest.targetAttempts).toHaveLength(2);
		expect(findTarget(second.forest.targets ?? [], "10.0.0.5", "80")?.claimedBy).toBe("t1/a0");
	});

	it("keeps a covered ingress terminal while allowing distinct post-access work", () => {
		let forest = claimTarget(baseForest(), { target: "10.0.0.5", port: "22" }, { claimedBy: "t1/a0" }, 100);
		forest = markTargetState(forest, "10.0.0.5", "22", "covered", 110);
		const started = tryStartTargetAttempt(
			forest,
			{
				target: "10.0.0.5",
				port: "22",
				technique: "local-enumeration",
				scope: "enumerate sudo and suid from the established session",
			},
			{ claimedBy: "t1/a0" },
			120,
		);

		expect(started).toMatchObject({ acquired: true, reason: "acquired" });
		expect(findTarget(started.forest.targets ?? [], "10.0.0.5", "22")?.state).toBe("covered");
	});

	it("deduplicates equivalent work and honors expiring negative evidence", () => {
		const started = tryStartTargetAttempt(baseForest(), sqlInjection, { claimedBy: "t1/a0" }, 100);
		expect(started).toMatchObject({ acquired: true, reason: "acquired" });
		const fingerprint = started.attempt?.fingerprint;
		expect(fingerprint).toBe(targetAttemptFingerprint(sqlInjection));
		if (fingerprint === undefined) throw new Error("attempt was not created");

		let forest = completeTargetAttempt(
			started.forest,
			fingerprint,
			"t1/a0",
			{
				outcome: "negative",
				negative: { conclusion: "boolean responses match baseline", evidence: ["t1/a0/r7"], expiresAt: 500 },
			},
			200,
		);
		forest = releaseTargetClaim(forest, { target: "app.htb", port: "80" }, "t1/a0", 210);
		const equivalent = {
			...sqlInjection,
			target: "APP.HTB.",
			aliases: ["10.0.0.5"],
			service: "http",
			technique: "sql   injection",
			scope: "POST /Login",
			parameters: { mode: "boolean", parameter: "username" },
		};
		expect(findEquivalentTargetAttempt(forest, equivalent)?.fingerprint).toBe(fingerprint);
		expect(isTargetAttemptCovered(forest, equivalent, 300)).toBe(true);
		expect(tryStartTargetAttempt(forest, equivalent, { claimedBy: "t2/a0" }, 300)).toMatchObject({
			acquired: false,
			reason: "covered-negative",
		});
		const caseSensitiveRoute = { ...equivalent, scope: "post /login" };
		expect(findEquivalentTargetAttempt(forest, caseSensitiveRoute)).toBeUndefined();
		expect(tryStartTargetAttempt(forest, caseSensitiveRoute, { claimedBy: "t3/a0" }, 300)).toMatchObject({
			acquired: true,
			reason: "acquired",
		});

		const expired = tryStartTargetAttempt(forest, equivalent, { claimedBy: "t2/a0" }, 500);
		expect(expired).toMatchObject({ acquired: true, reason: "acquired" });
		expect(expired.forest.targetAttempts).toHaveLength(1);
	});

	it("requires evidence for negative coverage", () => {
		const started = tryStartTargetAttempt(baseForest(), sqlInjection, { claimedBy: "t1/a0" }, 100);
		expect(() =>
			completeTargetAttempt(
				started.forest,
				started.attempt?.fingerprint ?? "missing",
				"t1/a0",
				{ outcome: "negative", negative: { conclusion: "", evidence: [] } },
				200,
			),
		).toThrow(/conclusion and at least one evidence/);
	});

	it("releases service and attempt claims together when an agent stops", () => {
		const started = tryStartTargetAttempt(baseForest(), sqlInjection, { claimedBy: "t1/a0" }, 100);
		const forest = releaseAgentClaims(started.forest, "t1/a0", 200, "turn timed out");
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")).toMatchObject({ state: "open" });
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")?.claimedBy).toBeUndefined();
		expect(forest.targetAttempts?.[0]).toMatchObject({ outcome: "inconclusive", summary: "turn timed out" });
		expect(forest.targetAttempts?.[0]?.leaseExpiresAt).toBeUndefined();
		expect(isTargetAttemptCovered(forest, sqlInjection, 201)).toBe(false);
	});
});

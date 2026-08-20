/**
 * output.test.ts — untrusted turn-output normalization (§14.12, §18).
 */

import { describe, expect, it } from "vitest";
import { isSchemaValid, type NormalizeContext, normalizeTurnOutput } from "../../src/ctf/output.ts";
import { normalizeIdeaKey } from "../../src/ctf/tree/fingerprint.ts";
import { makeTree } from "./tree/helpers.ts";

function ctx(overrides: Partial<NormalizeContext> = {}): NormalizeContext {
	return { tree: makeTree(), author: "t1/a1", lineage: ["t1/a0", "t1/a1"], now: 5000, ...overrides };
}

describe("normalizeTurnOutput (§14.12, §17)", () => {
	it("normalizes structured facts with explicit evidence references", () => {
		const result = normalizeTurnOutput(
			{
				action: "executed",
				facts: [
					{
						factType: "service",
						subject: "service:target:443",
						asset: "asset:target",
						service: "https",
						port: 443,
						protocol: "tcp",
						evidence: ["t1/r1"],
					},
				],
			},
			ctx(),
		);
		expect(result.records).toContainEqual(
			expect.objectContaining({
				kind: "fact",
				refs: ["t1/r1"],
				payload: expect.objectContaining({ subject: "service:target:443" }),
			}),
		);
	});

	it("rejects structured facts that attempt to smuggle free-form fields", () => {
		const raw = {
			action: "executed",
			facts: [
				{
					factType: "asset",
					subject: "asset:target",
					address: "10.0.0.5",
					assetType: "host",
					evidence: ["t1/r1"],
					reasoning: "hidden chain of thought",
				},
			],
		};
		const result = normalizeTurnOutput(raw, ctx());
		expect(result.records).toHaveLength(0);
		expect(result.rejected[0]?.reason).toContain("reasoning");
		expect(isSchemaValid(raw)).toBe(false);
	});

	it("files {quote} fact evidence as observation records and cites them (loose on input)", () => {
		const raw = {
			action: "executed",
			facts: [
				{
					factType: "finding",
					subject: "challenge:31482",
					asset: "asset:challenge",
					title: "uniform 500 on every route",
					category: "uniform-error",
					status: "confirmed",
					evidence: ["t1/r1", { quote: "HTTP/1.1 500 Internal Server Error", target: "http://challenge:31482/" }],
				},
			],
		};
		const result = normalizeTurnOutput(raw, ctx());
		expect(result.ok).toBe(true);
		expect(isSchemaValid(raw)).toBe(true);
		const observation = result.records.find((record) => record.kind === "observation");
		expect(observation).toMatchObject({
			author: "t1/a1",
			payload: { summary: "HTTP/1.1 500 Internal Server Error", source: "tool", target: "http://challenge:31482/" },
		});
		const factRecord = result.records.find((record) => record.kind === "fact");
		expect(factRecord?.refs).toEqual(["t1/r1", observation?.id]);
		// the filed observation sits right before the fact citing it
		expect(result.records.indexOf(observation!)).toBeLessThan(result.records.indexOf(factRecord!));
	});

	it("rejects quote evidence without a verbatim excerpt", () => {
		const result = normalizeTurnOutput(
			{
				action: "executed",
				facts: [{ factType: "finding", subject: "s", evidence: [{ quote: "  " }] }],
			},
			ctx(),
		);
		expect(result.records).toHaveLength(0);
		expect(result.rejected[0]?.reason).toContain("quote");
		expect(
			isSchemaValid({ action: "executed", facts: [{ factType: "finding", subject: "s", evidence: [42] }] }),
		).toBe(false);
	});
	it("rejects malformed entries without dropping valid ones", () => {
		const result = normalizeTurnOutput(
			{
				action: "executed",
				observations: [
					{ summary: "port 80 open", source: "remote", target: "https://target.htb" },
					{ summary: "", source: "remote" }, // empty summary → rejected
					{ summary: "bad source", source: "mars" }, // bad enum → rejected
				],
				claims: [
					{ statement: "Apache 2.4", status: "supported", evidence: ["t1/r1"] },
					{ status: "proposed" }, // missing statement → rejected
				],
			},
			ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.records).toHaveLength(2);
		expect(result.rejected).toHaveLength(3);
		expect(result.records[0].kind).toBe("observation");
		expect(result.records[1].kind).toBe("claim");
		expect(result.records[1].refs).toEqual(["t1/r1"]);
		// IDs allocate after the tree's existing records (t1/r1..r3)
		expect(result.records.map((r) => r.id)).toEqual(["t1/r4", "t1/r5"]);
	});

	it("rejects whole-turn contract violations (§14.14 parse failure)", () => {
		expect(normalizeTurnOutput("not an object", ctx()).ok).toBe(false);
		expect(normalizeTurnOutput({ action: "danced" }, ctx()).ok).toBe(false);
		expect(normalizeTurnOutput({ action: "decomposed", ideas: [{ title: "x" }] }, ctx()).ok).toBe(false);
		expect(normalizeTurnOutput({ action: "exhausted" }, ctx()).ok).toBe(false);
		expect(normalizeTurnOutput({ action: "exhausted", exhaustion: { blockedAt: "waf" } }, ctx()).ok).toBe(false);
		expect(normalizeTurnOutput({ action: "flag" }, ctx()).ok).toBe(false);
	});

	it("computes idea fingerprints orchestrator-side — the agent never supplies them", () => {
		const result = normalizeTurnOutput(
			{
				action: "decomposed",
				ideas: [
					{
						title: "Error-Based Injection",
						prompt: "probe with '",
						parentStep: "Probe the login parameter surface",
					},
				],
			},
			ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.records).toHaveLength(1);
		const payload = result.records[0].payload as { fingerprint: string; status: string; parentStep: string };
		expect(payload.fingerprint).toBe(normalizeIdeaKey("Error-Based Injection" + "probe with '"));
		expect(payload.status).toBe("alive");
	});

	it("F26: idea soft context (target/port/purpose) passes through trimmed; an unknown purpose is dropped", () => {
		const result = normalizeTurnOutput(
			{
				action: "decomposed",
				ideas: [
					{
						title: "Lateral recon",
						prompt: "enumerate the internal host",
						parentStep: "Probe the login parameter surface",
						target: "  10.0.0.5 ",
						port: " 8080 ",
						purpose: "lateral",
					},
					{
						title: "Service probe",
						prompt: "probe the web service",
						parentStep: "Probe the login parameter surface",
						target: "10.0.0.6",
						purpose: "sideways", // not in the F26 vocabulary → dropped, not rejected
					},
				],
			},
			ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.records).toHaveLength(2);
		expect(result.records[0].payload).toMatchObject({ target: "10.0.0.5", port: "8080", purpose: "lateral" });
		// the fingerprint ignores the soft context (dedup stays on title+prompt)
		expect((result.records[0].payload as { fingerprint: string }).fingerprint).toBe(
			normalizeIdeaKey("Lateral recon" + "enumerate the internal host"),
		);
		expect(result.records[1].payload).toMatchObject({ target: "10.0.0.6" });
		expect((result.records[1].payload as Record<string, unknown>).purpose).toBeUndefined();
	});

	it("F27: an access fact without usage/accessKind is rejected with guidance; a complete one passes", () => {
		const base = {
			factType: "access",
			subject: "10.0.0.5",
			asset: "10.0.0.5",
			level: "root",
			method: "shiro rememberMe RCE",
			evidence: [{ quote: "uid=0(root) gid=0(root)" }],
		};
		const missing = normalizeTurnOutput({ action: "executed", facts: [base] }, ctx());
		expect(missing.ok).toBe(true); // per-entry rejection, not a whole-turn failure
		expect(missing.rejected).toHaveLength(1);
		expect(missing.rejected[0].reason).toContain("usage");
		expect(missing.records).toHaveLength(0);

		const complete = normalizeTurnOutput(
			{
				action: "executed",
				facts: [
					{
						...base,
						accessKind: "ssh-key",
						usage: "ssh -i /workspace/id_root root@10.0.0.5",
						scriptPath: "/workspace/exrop_rootread.py",
						reentryProven: true,
					},
				],
			},
			ctx(),
		);
		expect(complete.ok).toBe(true);
		if (!complete.ok) return;
		expect(complete.rejected).toHaveLength(0);
		// the fact record + the quote-filed observation it cites
		const fact = complete.records.find((record) => record.kind === "fact");
		expect(fact?.payload).toMatchObject({
			factType: "access",
			accessKind: "ssh-key",
			usage: "ssh -i /workspace/id_root root@10.0.0.5",
			scriptPath: "/workspace/exrop_rootread.py",
			reentryProven: true,
		});
	});

	it("a valid exhaustion carries all four §5.1 fields", () => {
		const result = normalizeTurnOutput(
			{
				action: "exhausted",
				exhaustion: {
					blockedAt: "WAF",
					progress: "confirmed reachable",
					missing: "transport evasion",
					tried: [{ idea: "encoding", result: "blocked" }],
				},
			},
			ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.records[0].kind).toBe("exhaustion");
		expect(result.records[0].payload).toMatchObject({ blockedAt: "WAF", missing: "transport evasion" });
	});

	it("flag action builds the flag record plus its matching observation (§6)", () => {
		const result = normalizeTurnOutput(
			{
				action: "flag",
				solutionProof: {
					source: "remote",
					target: "https://target.htb",
					command: "curl https://target.htb/admin",
					candidateFlag: "flag{real}",
					observation: "server answered flag{real}",
				},
			},
			ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const [observation, flag] = result.records;
		expect(observation.kind).toBe("observation");
		expect(observation.payload).toMatchObject({ source: "remote", summary: "server answered flag{real}" });
		expect(flag.kind).toBe("flag");
		expect(flag.refs).toEqual([observation.id]);
		expect(flag.payload).toMatchObject({ status: "candidate", source: "remote", candidateFlag: "flag{real}" });
	});

	it("accepts a local solution proof without a target", () => {
		const result = normalizeTurnOutput(
			{
				action: "flag",
				solutionProof: {
					source: "local",
					command: "./solve.py output.txt",
					candidateFlag: "flag{offline-real}",
					observation: "solver printed flag{offline-real}",
				},
			},
			ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.records[0].payload).toMatchObject({ source: "local" });
		expect(result.records[1].payload).toMatchObject({ source: "local", candidateFlag: "flag{offline-real}" });
		expect(result.records[1].payload).not.toHaveProperty("target");
	});

	it("isSchemaValid agrees with the TypeBox contract", () => {
		expect(isSchemaValid({ action: "executed" })).toBe(true);
		expect(isSchemaValid({ action: "nope" })).toBe(false);
		expect(isSchemaValid({ action: "exhausted", exhaustion: { blockedAt: 1 } })).toBe(false);
	});

	it("passes a declared slot through to the flag record; none declared, none written (F13)", () => {
		const withSlot = normalizeTurnOutput(
			{
				action: "flag",
				solutionProof: {
					source: "remote",
					target: "https://target.htb",
					command: "curl https://target.htb/admin",
					candidateFlag: "flag{real}",
					observation: "server answered flag{real}",
					slot: "flag2",
				},
			},
			ctx(),
		);
		expect(withSlot.ok).toBe(true);
		if (!withSlot.ok) return;
		expect(withSlot.records[1].payload).toMatchObject({ candidateFlag: "flag{real}", slot: "flag2" });

		const withoutSlot = normalizeTurnOutput(
			{
				action: "flag",
				solutionProof: {
					source: "remote",
					target: "https://target.htb",
					command: "curl https://target.htb/admin",
					candidateFlag: "flag{real}",
					observation: "server answered flag{real}",
				},
			},
			ctx(),
		);
		expect(withoutSlot.ok).toBe(true);
		if (!withoutSlot.ok) return;
		expect(withoutSlot.records[1].payload).not.toHaveProperty("slot");
	});
});

import { describe, expect, it } from "vitest";
import { isLocalPlaceholderFlag, verifiedRemoteFlag } from "../../../src/ctf/tree/flag.ts";
import { makeObservation } from "./helpers.ts";

const REAL_FLAG = "flag{a7b3c9d2e1f048aa95c1e77b04d2f981}";

function remoteProof(overrides: Record<string, unknown> = {}) {
	return {
		status: "verified",
		target: "http://ctf.lab:8080/login",
		command: "sqlmap -u 'http://ctf.lab:8080/login?id=1' --dump",
		candidateFlag: REAL_FLAG,
		...overrides,
	};
}

describe("verifiedRemoteFlag (§6)", () => {
	it("accepts a fully evidenced remote flag", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `dump contains ${REAL_FLAG}`);
		expect(verifiedRemoteFlag(remoteProof(), observation)).toBe(true);
	});

	it("accepts nested evidence when it agrees with the top-level flag", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `output: ${REAL_FLAG}`);
		expect(verifiedRemoteFlag(remoteProof({ observation: `... ${REAL_FLAG} ...` }), observation)).toBe(true);
	});

	it("rejects when the nested evidence disagrees", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `output: ${REAL_FLAG}`);
		expect(verifiedRemoteFlag(remoteProof({ observation: "flag{different000}" }), observation)).toBe(false);
	});

	it("rejects non-verified status", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], REAL_FLAG);
		expect(verifiedRemoteFlag(remoteProof({ status: "local-only" }), observation)).toBe(false);
		expect(verifiedRemoteFlag(remoteProof({ status: "failed" }), observation)).toBe(false);
	});

	it("rejects placeholder and empty candidates", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], "flag{test}");
		expect(verifiedRemoteFlag(remoteProof({ candidateFlag: "flag{test}" }), observation)).toBe(false);
		expect(verifiedRemoteFlag(remoteProof({ candidateFlag: "" }), observation)).toBe(false);
	});

	it("rejects missing target or command", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], REAL_FLAG);
		expect(verifiedRemoteFlag(remoteProof({ target: "" }), observation)).toBe(false);
		expect(verifiedRemoteFlag(remoteProof({ command: "" }), observation)).toBe(false);
	});

	it("rejects missing, non-observation, or non-remote evidence", () => {
		expect(verifiedRemoteFlag(remoteProof(), undefined)).toBe(false);
		const local = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], REAL_FLAG, { source: "local" });
		expect(verifiedRemoteFlag(remoteProof(), local)).toBe(false);
	});

	it("rejects an observation that does not contain the same flag", () => {
		const observation = makeObservation(
			"t1/r30",
			"t1/a1",
			["t1/a0", "t1/a1"],
			"dump contains flag{somethingelse999}",
		);
		expect(verifiedRemoteFlag(remoteProof(), observation)).toBe(false);
	});
});

describe("isLocalPlaceholderFlag (§6)", () => {
	it.each([
		"flag{test}",
		"flag{TEST}",
		"CTF{example}",
		"flag{your_flag_here}",
		"flag{placeholder}",
		"flag{dummy}",
		"flag{fake_flag}",
		"flag{local}",
		"flag{...}",
		"flag{xxxx}",
		"flag{???}",
		"flag{<flag>}",
		"sample",
		"",
		"   ",
	])("treats %j as a placeholder", (candidate) => {
		expect(isLocalPlaceholderFlag(candidate)).toBe(true);
	});

	it.each([REAL_FLAG, "picoCTF{r0pp0ng1_7h3_3dg3}", "HTB{4l1cn3_1n_w0nd3rl4nd}", "flag{sql1_un10n_3xtr4ct}"])(
		"keeps %j as a real flag",
		(candidate) => {
			expect(isLocalPlaceholderFlag(candidate)).toBe(false);
		},
	);
});

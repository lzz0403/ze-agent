import { describe, expect, it } from "vitest";
import { isLocalPlaceholderFlag, verifiedFlagProof } from "../../../src/ctf/tree/flag.ts";
import { makeObservation } from "./helpers.ts";

const REAL_FLAG = "flag{a7b3c9d2e1f048aa95c1e77b04d2f981}";

function remoteProof(overrides: Record<string, unknown> = {}) {
	return {
		status: "verified",
		source: "remote",
		target: "http://ctf.lab:8080/login",
		command: "sqlmap -u 'http://ctf.lab:8080/login?id=1' --dump",
		candidateFlag: REAL_FLAG,
		...overrides,
	};
}

describe("verifiedFlagProof (§6)", () => {
	it("accepts a fully evidenced remote flag", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `dump contains ${REAL_FLAG}`);
		expect(verifiedFlagProof(remoteProof(), observation, "remote")).toBe(true);
	});

	it("accepts nested evidence when it agrees with the top-level flag", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `output: ${REAL_FLAG}`);
		expect(verifiedFlagProof(remoteProof({ observation: `... ${REAL_FLAG} ...` }), observation, "remote")).toBe(true);
	});

	it("rejects when the nested evidence disagrees", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `output: ${REAL_FLAG}`);
		expect(verifiedFlagProof(remoteProof({ observation: "flag{different000}" }), observation, "remote")).toBe(false);
	});

	it("rejects non-verified status", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], REAL_FLAG);
		expect(verifiedFlagProof(remoteProof({ status: "local-only" }), observation, "remote")).toBe(false);
		expect(verifiedFlagProof(remoteProof({ status: "failed" }), observation, "remote")).toBe(false);
	});

	it("rejects placeholder and empty candidates", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], "flag{test}");
		expect(verifiedFlagProof(remoteProof({ candidateFlag: "flag{test}" }), observation, "remote")).toBe(false);
		expect(verifiedFlagProof(remoteProof({ candidateFlag: "" }), observation, "remote")).toBe(false);
	});

	it("rejects missing target or command", () => {
		const observation = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], REAL_FLAG);
		expect(verifiedFlagProof(remoteProof({ target: "" }), observation, "remote")).toBe(false);
		expect(verifiedFlagProof(remoteProof({ command: "" }), observation, "remote")).toBe(false);
	});

	it("rejects missing, non-observation, or non-remote evidence", () => {
		expect(verifiedFlagProof(remoteProof(), undefined, "remote")).toBe(false);
		const local = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], REAL_FLAG, { source: "local" });
		expect(verifiedFlagProof(remoteProof(), local, "remote")).toBe(false);
	});

	it("rejects an observation that does not contain the same flag", () => {
		const observation = makeObservation(
			"t1/r30",
			"t1/a1",
			["t1/a0", "t1/a1"],
			"dump contains flag{somethingelse999}",
		);
		expect(verifiedFlagProof(remoteProof(), observation, "remote")).toBe(false);
	});

	it("accepts local proof only for an offline challenge", () => {
		const local = makeObservation("t1/r30", "t1/a1", ["t1/a0", "t1/a1"], `solver: ${REAL_FLAG}`, {
			source: "local",
		});
		const proof = remoteProof({ source: "local", target: undefined, command: "python solve.py" });
		expect(verifiedFlagProof(proof, local, "local")).toBe(true);
		expect(verifiedFlagProof(proof, local, "remote")).toBe(false);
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

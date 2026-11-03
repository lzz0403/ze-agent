import { describe, expect, it } from "vitest";
import { flagProofProblem } from "../../../src/ctf/tree/flag.ts";
import {
	findFlagSightings,
	knownFlagCandidates,
	synthesizeSightingRecords,
} from "../../../src/ctf/tree/flag-sighting.ts";
import { type BlackboardRecord, DEFAULT_BUDGETS, type Forest } from "../../../src/ctf/tree/types.ts";
import { makeObservation, makeTree } from "./helpers.ts";

const FLAG = "LILCTF{4a9c6450-610a-4b2e-b034-17776ae4047f}";

function makeClaim(
	id: string,
	author: string,
	lineage: readonly string[],
	statement: string,
	refs: readonly string[] = [],
): BlackboardRecord {
	return {
		id,
		tree: lineage[0],
		lineage,
		author,
		kind: "claim",
		ts: 1000,
		refs,
		payload: { statement, status: "verified" },
	};
}

function makeToolEvidence(
	id: string,
	author: string,
	lineage: readonly string[],
	input: string,
	outputPreview: string,
): BlackboardRecord {
	return {
		id,
		tree: lineage[0],
		lineage,
		author,
		kind: "tool-evidence",
		ts: 1000,
		refs: [],
		payload: { tool: "bash", input, outputPreview, outputSha256: "x", isError: false },
	};
}

describe("findFlagSightings", () => {
	const lineage = ["t1/a0", "t1/a1"] as const;

	it("spots a flag-shaped string in a claim, marked by the flag talk around it", () => {
		const claim = makeClaim("t1/r9", "t1/a1", lineage, `The flag is ${FLAG} — verified via /api/token.`);
		const sightings = findFlagSightings([claim], { "t1/r9": claim }, {});
		expect(sightings).toHaveLength(1);
		expect(sightings[0]?.candidate).toBe(FLAG);
		expect(sightings[0]?.marked).toBe(true);
		expect(sightings[0]?.excerpt).toContain(FLAG);
	});

	it("leaves shape-only matches bare (no flag talk, neutral prefix)", () => {
		const evidence = makeToolEvidence(
			"t1/r5",
			"t1/a1",
			lineage,
			"curl http://target.htb:8080/",
			"<div>session{a1b2c3d4e5f6}</div>",
		);
		const sightings = findFlagSightings([evidence], { "t1/r5": evidence }, {});
		expect(sightings).toHaveLength(1);
		expect(sightings[0]?.marked).toBe(false);
	});

	it("marks a competition-branded prefix even with no flag talk around it", () => {
		const evidence = makeToolEvidence(
			"t1/r5",
			"t1/a1",
			lineage,
			"curl http://target.htb:8080/",
			`<div>${FLAG}</div>`,
		);
		const sightings = findFlagSightings([evidence], { "t1/r5": evidence }, {});
		expect(sightings[0]?.marked).toBe(true);
	});

	it("never hardcodes a prefix: any WORD{...} shape matches", () => {
		const claim = makeClaim("t1/r9", "t1/a1", lineage, "flag found: SOMEBODY{weird_format-123}");
		const sightings = findFlagSightings([claim], { "t1/r9": claim }, {});
		expect(sightings.map((sighting) => sighting.candidate)).toEqual(["SOMEBODY{weird_format-123}"]);
	});

	it("filters placeholder vocabulary and template bodies", () => {
		const claim = makeClaim(
			"t1/r9",
			"t1/a1",
			lineage,
			"examples: flag{test} flag{xxxx} CTF{<flag>} flag{example123} yourflag{aabbccdd}",
		);
		expect(findFlagSightings([claim], { "t1/r9": claim }, {})).toEqual([]);
	});

	it("prefers the scope flag template over the generic shape, marked by definition", () => {
		const claim = makeClaim("t1/r9", "t1/a1", lineage, `output: ${FLAG} and note{other999}`);
		const sightings = findFlagSightings([claim], { "t1/r9": claim }, { flagTemplate: "LILCTF\\{[0-9a-f-]+\\}" });
		expect(sightings).toHaveLength(1);
		expect(sightings[0]?.candidate).toBe(FLAG);
		expect(sightings[0]?.marked).toBe(true);
	});

	it("uses the extraction pattern instead of a permissive platform validation template", () => {
		const claim = makeClaim("t1/r9", "t1/a1", lineage, `ordinary prose\n${FLAG}\nmore prose`);
		const sightings = findFlagSightings(
			[claim],
			{ "t1/r9": claim },
			{
				flagTemplate: "^[^\\r\\n]{1,4096}$",
				flagDetectionPattern: "LILCTF\\{[0-9a-f-]+\\}",
			},
		);
		expect(sightings.map((sighting) => sighting.candidate)).toEqual([FLAG]);
	});

	it("falls back to the generic shape when the template does not compile", () => {
		const claim = makeClaim("t1/r9", "t1/a1", lineage, `the flag: ${FLAG}`);
		const sightings = findFlagSightings([claim], { "t1/r9": claim }, { flagTemplate: "(unclosed" });
		expect(sightings.map((sighting) => sighting.candidate)).toEqual([FLAG]);
	});

	it("dedups one candidate across records, preferring the tool-evidence carrier", () => {
		const claim = makeClaim("t1/r9", "t1/a1", lineage, `flag: ${FLAG}`);
		const evidence = makeToolEvidence("t1/r5", "t1/a1", lineage, `curl http://ctf.lab/flag`, FLAG);
		const sightings = findFlagSightings([claim, evidence], { "t1/r9": claim, "t1/r5": evidence }, {});
		expect(sightings).toHaveLength(1);
		expect(sightings[0]?.carrierId).toBe("t1/r5");
		expect(sightings[0]?.command).toBe("curl http://ctf.lab/flag");
	});

	it("derives a remote source when the carrier text names the scope target", () => {
		const evidence = makeToolEvidence("t1/r5", "t1/a1", lineage, "curl http://challenge.imxbt.cn:31482/api", FLAG);
		const sightings = findFlagSightings(
			[evidence],
			{ "t1/r5": evidence },
			{ target: "http://challenge.imxbt.cn:31482/" },
		);
		expect(sightings[0]?.source).toBe("remote");
		expect(sightings[0]?.target).toBe("http://challenge.imxbt.cn:31482/");
	});

	it("keeps an observation's declared remote source", () => {
		const observation = makeObservation("t1/r6", "t1/a1", lineage, `response body: ${FLAG}`, { source: "remote" });
		const sightings = findFlagSightings([observation], { "t1/r6": observation }, {});
		expect(sightings[0]?.source).toBe("remote");
	});

	it("derives a claim's source from its first evidence ref", () => {
		const observation = makeObservation("t1/r6", "t1/a1", lineage, "raw dump", { source: "remote" });
		const claim = makeClaim("t1/r9", "t1/a1", lineage, `flag: ${FLAG}`, ["t1/r6"]);
		const all = { "t1/r6": observation, "t1/r9": claim };
		const sightings = findFlagSightings([claim], all, {});
		expect(sightings[0]?.source).toBe("remote");
	});

	it("ignores records the detector does not scan (ideas, notes, flags)", () => {
		const tree = makeTree();
		const sightings = findFlagSightings(Object.values(tree.records), tree.records, {});
		expect(sightings).toEqual([]);
	});
});

describe("knownFlagCandidates", () => {
	it("collects records, queue entries, rejections and slots", () => {
		const tree = makeTree();
		const flagRecord: BlackboardRecord = {
			id: "t1/r9",
			tree: "t1/a0",
			lineage: ["t1/a0", "t1/a1"],
			author: "t1/a1",
			kind: "flag",
			ts: 1000,
			refs: [],
			payload: { status: "candidate", source: "remote", command: "curl x", candidateFlag: FLAG },
		};
		const forest: Forest = {
			runID: "run-test",
			budgets: DEFAULT_BUDGETS,
			trees: { "t1/a0": { ...tree, records: { ...tree.records, "t1/r9": flagRecord } } },
			pendingFlags: [{ recordId: "t1/r9", tree: "t1/a0", candidateFlag: "pending{aaaa1111}", command: "c", at: 1 }],
			rejectedFlags: [{ recordId: "t1/r8", candidateFlag: "rejected{bbbb2222}", reason: "no", at: 1 }],
			flagSlots: [{ slot: "flag1", flag: "slot{cccc3333}", tree: "t1/a0", recordId: "t1/r7", at: 1 }],
		};
		const known = knownFlagCandidates(forest);
		expect(known).toEqual(new Set([FLAG, "pending{aaaa1111}", "rejected{bbbb2222}", "slot{cccc3333}"]));
	});
});

describe("synthesizeSightingRecords", () => {
	it("builds the observation+flag pair the deterministic gate accepts", () => {
		const evidence = makeToolEvidence(
			"t1/r5",
			"t1/a1",
			["t1/a0", "t1/a1"],
			`curl http://challenge.imxbt.cn:31482/api/flag`,
			`{"flag":"${FLAG}"}`,
		);
		const sighting = findFlagSightings(
			[evidence],
			{ "t1/r5": evidence },
			{ target: "http://challenge.imxbt.cn:31482/" },
		)[0];
		expect(sighting).toBeDefined();
		if (sighting === undefined) return;
		let seq = 100;
		const [observation, flag] = synthesizeSightingRecords(sighting, () => `t1/r${++seq}`, 2000);
		expect(observation?.kind).toBe("observation");
		expect(flag?.kind).toBe("flag");
		expect(flag?.refs).toEqual([observation?.id]);
		expect(flagProofProblem(flag?.payload ?? {}, observation, "remote", undefined)).toBeUndefined();
	});

	it("leaves a claim-carried sighting for the gate to bounce (no command)", () => {
		const claim = makeClaim(
			"t1/r9",
			"t1/a1",
			["t1/a0", "t1/a1"],
			`The flag is ${FLAG} — returned by http://ctf.lab:8080/api/token.`,
		);
		const sighting = findFlagSightings([claim], { "t1/r9": claim }, { target: "http://ctf.lab:8080" })[0];
		if (sighting === undefined) throw new Error("sighting missing");
		let seq = 100;
		const [observation, flag] = synthesizeSightingRecords(sighting, () => `t1/r${++seq}`, 2000);
		expect(flagProofProblem(flag?.payload ?? {}, observation, "remote", undefined)).toBe(
			"the executed command is missing",
		);
	});
});

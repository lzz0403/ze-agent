import { describe, expect, it } from "vitest";
import {
	agentId,
	isAgentId,
	isRecordId,
	parseAgentId,
	parseRecordId,
	recordId,
	treeSeqOf,
} from "../../../src/ctf/tree/ids.ts";

describe("hierarchical IDs (§10)", () => {
	it("formats agent and record IDs", () => {
		expect(agentId(1, 0)).toBe("t1/a0");
		expect(agentId(2, 0)).toBe("t2/a0");
		expect(agentId(3, 17)).toBe("t3/a17");
		expect(recordId(2, 7)).toBe("t2/r7");
	});

	it("parses IDs back (round-trip)", () => {
		expect(parseAgentId("t3/a17")).toEqual({ treeSeq: 3, agentSeq: 17 });
		expect(parseRecordId("t2/r7")).toEqual({ treeSeq: 2, recordSeq: 7 });
	});

	it("rejects malformed IDs", () => {
		expect(parseAgentId("t1/r0")).toBeUndefined();
		expect(parseRecordId("t1/a0")).toBeUndefined();
		expect(parseAgentId("agent-1")).toBeUndefined();
		expect(parseAgentId("t1/a")).toBeUndefined();
		expect(parseRecordId("t2/r7/extra")).toBeUndefined();
		expect(isAgentId("t1/a0")).toBe(true);
		expect(isRecordId("t1/a0")).toBe(false);
	});

	it("extracts the tree sequence from either ID kind", () => {
		expect(treeSeqOf("t4/a2")).toBe(4);
		expect(treeSeqOf("t4/r9")).toBe(4);
		expect(treeSeqOf("nope")).toBeUndefined();
	});
});

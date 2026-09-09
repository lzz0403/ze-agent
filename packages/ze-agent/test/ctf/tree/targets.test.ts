/**
 * targets.test.ts — the F26 forest-level target ledger (pure functions).
 */

import { describe, expect, it } from "vitest";
import {
	accessForHost,
	claimTarget,
	coverHostDoors,
	findTarget,
	hostCardLines,
	incrementTargetFlags,
	markTargetState,
	registerTargetAliases,
	targetFromText,
	targetKeyOf,
	targetLedgerLines,
} from "../../../src/ctf/tree/targets.ts";
import { type AccessEntry, DEFAULT_BUDGETS, type Forest } from "../../../src/ctf/tree/types.ts";

const baseForest = (): Forest => ({ runID: "run", trees: {}, budgets: DEFAULT_BUDGETS });

describe("F26 target ledger", () => {
	it("keys normalize the host:port spellings onto one entry", () => {
		expect(targetKeyOf("10.0.0.5:80")).toBe(targetKeyOf("10.0.0.5", "80"));
		expect(targetKeyOf("10.0.0.5:80")).not.toBe(targetKeyOf("10.0.0.5"));
		expect(targetKeyOf("EXAMPLE.htb", "8080")).toBe("example.htb|8080");
	});

	it("targetFromText accepts explicit network targets without treating local files as hosts", () => {
		expect(targetFromText("39.98.117.206:8080 http service")).toEqual({ target: "39.98.117.206", port: "8080" });
		expect(targetFromText("probe 10.0.0.5 across the board")).toEqual({ target: "10.0.0.5" });
		expect(targetFromText("inspect challenge.exe and app.py", "pwn")).toBeUndefined();
		expect(targetFromText("inspect app.py for routes", "web")).toBeUndefined();
		expect(targetFromText("challenge.exe", "pwn")).toBeUndefined();
		expect(targetFromText("app.py", "web")).toBeUndefined();
		expect(targetFromText("target: challenge.exe", "pwn")).toEqual({ target: "challenge.exe" });
		expect(targetFromText("probe portal.example.test", "web")).toEqual({ target: "portal.example.test" });
		expect(targetFromText("inspect app.py, then probe portal.example.test", "web")).toEqual({
			target: "portal.example.test",
		});
		expect(targetFromText("connect to host portal.example.test", "re")).toEqual({ target: "portal.example.test" });
		expect(targetFromText("no address here")).toBeUndefined();
	});

	it("claimTarget creates an entry, protects live leases, and requires explicit re-exploration", () => {
		let forest = baseForest();
		forest = claimTarget(forest, { target: "10.0.0.5", port: "80", service: "http" }, { claimedBy: "t1/a1" }, 100);
		expect(forest.targets).toHaveLength(1);
		expect(forest.targets?.[0]).toMatchObject({
			target: "10.0.0.5",
			port: "80",
			service: "http",
			claimedBy: "t1/a1",
			flagsConfirmed: 0,
			state: "claimed",
		});
		// a lateral claim records its source chain
		forest = claimTarget(forest, { target: "10.0.0.6" }, { claimedBy: "t1/a2", discoveredVia: "t1/r9" }, 200);
		expect(findTarget(forest.targets ?? [], "10.0.0.6")).toMatchObject({
			claimedBy: "t1/a2",
			discoveredVia: "t1/r9",
			state: "claimed",
		});
		// another owner cannot steal a live lease
		forest = claimTarget(forest, { target: "10.0.0.5:80" }, { claimedBy: "t2/a0" }, 300);
		expect(forest.targets).toHaveLength(2);
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")).toMatchObject({ claimedBy: "t1/a1", service: "http" });
		// terminal targets stay closed to ordinary work
		forest = markTargetState(forest, "10.0.0.5", "80", "exhausted", 400);
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")?.state).toBe("exhausted");
		forest = claimTarget(forest, { target: "10.0.0.5", port: "80" }, { claimedBy: "t3/a0" }, 500);
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")?.state).toBe("exhausted");
		forest = claimTarget(
			forest,
			{ target: "10.0.0.5", port: "80" },
			{ claimedBy: "t3/a0", purpose: "reexplore" },
			600,
		);
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")).toMatchObject({
			state: "claimed",
			claimedBy: "t3/a0",
		});
	});

	it("incrementTargetFlags counts only existing entries; markTargetState is a no-op for unknown targets", () => {
		let forest = baseForest();
		// unknown target: the ledger stays untouched (flags on never-claimed ground skip it)
		forest = incrementTargetFlags(forest, "10.9.9.9", undefined, 100);
		expect(forest.targets ?? []).toHaveLength(0);
		forest = claimTarget(forest, { target: "10.0.0.5", port: "80" }, { claimedBy: "t1/a1" }, 100);
		forest = incrementTargetFlags(forest, "10.0.0.5:80", undefined, 200);
		forest = incrementTargetFlags(forest, "10.0.0.5", "80", 300);
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "80")?.flagsConfirmed).toBe(2);
		const before = forest.targets;
		forest = markTargetState(forest, "10.9.9.9", undefined, "exhausted", 400);
		expect(forest.targets).toBe(before); // untouched
	});

	it("drops stale ownership when alias coalescing selects a terminal state", () => {
		let forest = baseForest();
		forest = claimTarget(forest, { target: "app.htb", port: "443" }, { claimedBy: "t1/a0" }, 100);
		forest = markTargetState(forest, "app.htb", "443", "covered", 200);
		forest = claimTarget(forest, { target: "10.0.0.5", port: "443" }, { claimedBy: "t2/a0" }, 300);
		forest = registerTargetAliases(forest, "app.htb", ["10.0.0.5"], 400);

		expect(forest.targets).toHaveLength(1);
		expect(findTarget(forest.targets ?? [], "10.0.0.5", "443")).toMatchObject({
			state: "covered",
		});
		expect(findTarget(forest.targets ?? [], "app.htb", "443")?.claimedBy).toBeUndefined();
		expect(findTarget(forest.targets ?? [], "app.htb", "443")?.leaseExpiresAt).toBeUndefined();
	});

	it("targetLedgerLines renders the compressed one-line-per-target table, recently updated first", () => {
		let forest = baseForest();
		forest = claimTarget(forest, { target: "10.0.0.5", port: "80", service: "http" }, { claimedBy: "t1/a1" }, 100);
		forest = claimTarget(forest, { target: "10.0.0.6" }, { claimedBy: "t1/a2", discoveredVia: "t1/r9" }, 200);
		forest = incrementTargetFlags(forest, "10.0.0.6", undefined, 300);
		const lines = targetLedgerLines(forest.targets ?? []);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe("10.0.0.6 [claimed] phase=discovery flags=1 claimedBy=t1/a2 via=t1/r9");
		expect(lines[1]).toBe("10.0.0.5:80 [claimed] phase=discovery flags=0 claimedBy=t1/a1 service=http");
	});
});

describe("F27 host cards (attack graph)", () => {
	const accessEntry = (over: Partial<AccessEntry> = {}): AccessEntry => ({
		host: "10.0.0.5",
		accessKind: "ssh-key",
		usage: "ssh -i /workspace/id_root root@10.0.0.5",
		reentryProven: false,
		recordId: "t1/a0/r7",
		tree: "t1/a0",
		agentID: "t1/a0",
		at: 100,
		...over,
	});

	it("coverHostDoors covers only the proven ingress door and leaves other services alone", () => {
		let forest = baseForest();
		forest = claimTarget(forest, { target: "10.0.0.5", port: "80" }, { claimedBy: "t1/a1" }, 100);
		forest = claimTarget(forest, { target: "10.0.0.5", port: "22" }, { claimedBy: "t2/a0" }, 100);
		forest = claimTarget(forest, { target: "10.0.0.6" }, { claimedBy: "t3/a0" }, 100);
		const { forest: next, covered } = coverHostDoors(forest, "10.0.0.5", 200, "80");
		expect(covered.map((entry) => entry.port)).toEqual(["80"]);
		expect(findTarget(next.targets ?? [], "10.0.0.5", "80")?.state).toBe("covered");
		expect(findTarget(next.targets ?? [], "10.0.0.5", "22")?.state).toBe("claimed");
		expect(findTarget(next.targets ?? [], "10.0.0.6")?.state).toBe("claimed");
		// covering twice is a no-op
		expect(coverHostDoors(next, "10.0.0.5", 300, "80").covered).toHaveLength(0);
	});

	it("accessForHost filters by host, proven first", () => {
		const access = [
			accessEntry({ recordId: "t1/a0/r7", at: 100 }),
			accessEntry({ recordId: "t2/a0/r3", host: "10.0.0.6" }),
			accessEntry({ recordId: "t1/a0/r9", reentryProven: true, at: 50 }),
		];
		const forHost = accessForHost(access, "10.0.0.5");
		expect(forHost.map((entry) => entry.recordId)).toEqual(["t1/a0/r9", "t1/a0/r7"]); // proven wins over recency
	});

	it("hostCardLines rolls doors+flags+access up per host and marks OWNED", () => {
		let forest = baseForest();
		forest = claimTarget(forest, { target: "10.0.0.5", port: "80" }, { claimedBy: "t1/a1" }, 100);
		forest = claimTarget(forest, { target: "10.0.0.5", port: "22" }, { claimedBy: "t2/a0" }, 100);
		forest = incrementTargetFlags(forest, "10.0.0.5", "80", 150);
		forest = incrementTargetFlags(forest, "10.0.0.5", "22", 160);
		const access = [accessEntry({ reentryProven: true })];
		const { forest: coveredForest } = coverHostDoors(forest, "10.0.0.5", 200, "22");
		const lines = hostCardLines(coveredForest.targets ?? [], access);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("10.0.0.5 [OWNED] flags=2");
		expect(lines[0]).toContain(":80[claimed t1/a1]");
		expect(lines[0]).toContain(":22[covered]");
		expect(lines[0]).toContain('ssh-key t1/a0/r7 (PROVEN) usage="ssh -i /workspace/id_root root@10.0.0.5"');
		// an access-only host (no ledger doors) still gets a card
		const orphan = hostCardLines([], [accessEntry({ host: "172.16.0.9" })]);
		expect(orphan[0]).toContain("172.16.0.9 flags=0 — no ledger doors");
		expect(orphan[0]).toContain("(UNVERIFIED)");
	});
});

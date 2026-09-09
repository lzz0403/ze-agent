import { describe, expect, it } from "vitest";
import type { ChallengeCategory } from "../../src/ctf/challenge.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import {
	buildFastTriagePlan,
	buildTechniqueCoverage,
	canonicalSeedFingerprint,
	renderFastTriagePlan,
	routeSkillNames,
	routeSkills,
	scoreSeedNovelty,
	suggestReframes,
	uncoveredTechniqueFamilies,
} from "../../src/ctf/triage.ts";

function scope(category: ChallengeCategory, description = "authorized challenge"): ConfirmedScope {
	return {
		category,
		description,
		target: category === "pentest" ? "10.10.10.0/24" : "https://target.test",
		allowed: [],
		constraints: [],
	};
}

describe("fast triage planning", () => {
	it("is deterministic, bounded, and returns plans rather than executable commands", () => {
		const first = buildFastTriagePlan(scope("web"), [], { maxProbes: 3 });
		const second = buildFastTriagePlan(scope("web"), [], { maxProbes: 3 });

		expect(first).toEqual(second);
		expect(first.probes).toHaveLength(3);
		expect(first.probes.every((probe) => probe.cost === "tiny" || probe.cost === "small")).toBe(true);
		expect(first.probes.every((probe) => !("command" in probe))).toBe(true);
		expect(first.probes[0]).toMatchObject({
			category: "web",
			family: "web.surface-map",
			target: "https://target.test",
		});
		expect(first.probes[0].commandOrAction.length).toBeGreaterThan(10);
		expect(first.probes[0].expectedSignal.length).toBeGreaterThan(10);
		expect(first.probes[0].safety).toContain("no target mutation");
		expect(renderFastTriagePlan(first)).toContain("Auto-route skills:");
	});

	it("publishes a non-empty bounded plan for every category", () => {
		for (const category of ["web", "pwn", "re", "crypto", "misc", "pentest"] as const) {
			const plan = buildFastTriagePlan(scope(category), [], { maxProbes: 4 });
			expect(plan.category).toBe(category);
			expect(plan.probes.length).toBeGreaterThan(0);
			expect(plan.probes.length).toBeLessThanOrEqual(4);
			expect(plan.coverage.length).toBeGreaterThan(plan.probes.length - 1);
		}
	});

	it("does not plan a family already covered by explicit evidence", () => {
		const plan = buildFastTriagePlan(scope("pwn"), [
			{
				text: "ELF profile and mitigations recorded",
				status: "tested",
				families: ["pwn.binary-profile"],
			},
		]);
		expect(plan.coverage.find((entry) => entry.family === "pwn.binary-profile")?.status).toBe("covered");
		expect(plan.probes.map((probe) => probe.family)).not.toContain("pwn.binary-profile");
	});
});

describe("deterministic skill routing", () => {
	it("routes web identity features to the deep web skill without dropping category defaults", () => {
		const routes = routeSkills(scope("web"), ["JWT kid header accepted by the login endpoint"]);
		expect(routes.map((route) => route.name)).toEqual(["web-enumeration", "web-exploitation", "ctf-web"]);
		expect(routes.find((route) => route.name === "ctf-web")).toMatchObject({ source: "evidence" });
		expect(routeSkillNames(scope("web"), ["JWT token"])).toEqual(routes.map((route) => route.name));
	});

	it("routes evidence across CTF categories", () => {
		expect(routeSkills(scope("pwn"), ["ELF 64-bit, NX enabled, PIE enabled"]).map((route) => route.name)).toContain(
			"binary-exploitation",
		);
		expect(
			routeSkills(scope("re"), ["control flow flattening and opaque predicates; static analysis stuck"]).map(
				(route) => route.name,
			),
		).toContain("re-unicorn-emulation");
		expect(routeSkills(scope("crypto"), ["RSA modulus and nonce reuse"]).map((route) => route.name)).toContain(
			"cryptanalysis",
		);
		expect(routeSkills(scope("misc"), ["PCAP packet capture with DNS streams"]).map((route) => route.name)).toContain(
			"forensics",
		);
	});

	it("routes pentest milestones and operational hazards", () => {
		const names = routeSkills(scope("pentest"), [
			"nmap shows open ports",
			"sudo and SUID findings",
			"SOCKS pivot reaches an internal subnet",
			"hydra received ERROR 1129 host blocked",
		]).map((route) => route.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"network-enumeration",
				"privilege-escalation",
				"lateral-movement",
				"bruteforce-discipline",
				"ban-evasion",
			]),
		);
	});
});

describe("technique coverage and reframing", () => {
	it("distinguishes indicated techniques from explicitly completed work", () => {
		const coverage = buildTechniqueCoverage("web", [
			"A JWT cookie is present",
			{ text: "SQL injection probes matched the baseline", status: "ruled-out", families: ["web.injection"] },
		]);
		expect(coverage.find((entry) => entry.family === "web.auth-access")?.status).toBe("indicated");
		expect(coverage.find((entry) => entry.family === "web.injection")?.status).toBe("covered");
		expect(uncoveredTechniqueFamilies(coverage)).toContain("web.auth-access");
		expect(uncoveredTechniqueFamilies(coverage)).not.toContain("web.injection");
	});

	it("maps attempt and negative-finding records to completed family coverage", () => {
		const coverage = buildTechniqueCoverage("web", [
			{ text: "SQL injection payload family matched baseline", kind: "attempt", families: ["web.injection"] },
			{ text: "No JWT acceptance difference", kind: "negative-finding", families: ["web.auth-access"] },
		]);
		expect(coverage.find((entry) => entry.family === "web.injection")?.status).toBe("covered");
		expect(coverage.find((entry) => entry.family === "web.auth-access")?.status).toBe("covered");
	});

	it("recognizes strong raw tool evidence without an explicit annotation", () => {
		const coverage = buildTechniqueCoverage("pentest", ["PORT STATE SERVICE\n22/tcp open ssh"]);
		expect(coverage.find((entry) => entry.family === "pentest.service-enumeration")?.status).toBe("covered");
	});

	it("suggests only uncovered ancestor-level reframes and honors the bound", () => {
		const coverage = buildTechniqueCoverage("crypto", [
			{ text: "Primitive is RSA", status: "confirmed", families: ["crypto.primitive-model"] },
		]);
		const reframes = suggestReframes("crypto", coverage, [], 2);
		expect(reframes).toHaveLength(2);
		expect(reframes.map((entry) => entry.family)).not.toContain("crypto.primitive-model");
		expect(reframes[0].prompt.length).toBeGreaterThan(20);
	});
});

describe("semantic seed novelty", () => {
	it("canonicalizes common technique synonyms and planning boilerplate", () => {
		expect(canonicalSeedFingerprint("Test SQL injection on the login endpoint")).toBe(
			canonicalSeedFingerprint("Probe the login endpoint for SQLi"),
		);
		expect(canonicalSeedFingerprint("Test SQL injection on login")).not.toBe(
			canonicalSeedFingerprint("Test JWT forgery on login"),
		);
	});

	it("includes an explicit target and port in the canonical seed identity", () => {
		const first = canonicalSeedFingerprint({
			title: "Test SQL injection on the login endpoint",
			prompt: "compare response behavior",
			target: "app-a.htb",
			port: "8443",
		});
		const synonym = canonicalSeedFingerprint({
			title: "Probe the login endpoint for SQLi",
			prompt: "compare response behavior",
			target: "app-a.htb",
			port: "8443",
		});
		const otherTarget = canonicalSeedFingerprint({
			title: "Probe the login endpoint for SQLi",
			prompt: "compare response behavior",
			target: "app-b.htb",
			port: "8443",
		});

		expect(synonym).toBe(first);
		expect(otherTarget).not.toBe(first);
	});

	it("scores an equivalent seed as duplicate and rewards a missing family", () => {
		const coverage = buildTechniqueCoverage("web", [
			{ text: "SQLi checked", status: "tested", families: ["web.injection"] },
		]);
		const existing = [{ title: "Test SQL injection", prompt: "Probe the login endpoint for SQLi" }];
		const duplicate = scoreSeedNovelty("Check SQLi at login endpoint", existing, { category: "web", coverage });
		const novel = scoreSeedNovelty("Inspect JWT authorization and role boundaries", existing, {
			category: "web",
			coverage,
		});

		expect(duplicate).toMatchObject({ duplicate: true, score: 0 });
		expect(novel.duplicate).toBe(false);
		expect(novel.newlyCoveredFamilies).toContain("web.auth-access");
		expect(novel.score).toBeGreaterThan(duplicate.score);
	});
});

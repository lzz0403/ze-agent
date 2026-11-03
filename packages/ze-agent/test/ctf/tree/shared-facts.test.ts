import { describe, expect, it } from "vitest";
import { buildAssetGraph } from "../../../src/ctf/tree/asset-graph.ts";
import { mergeRecords, validateRecord } from "../../../src/ctf/tree/merge.ts";
import { projectionFor } from "../../../src/ctf/tree/projection.ts";
import { promoteSharedFacts } from "../../../src/ctf/tree/shared-facts.ts";
import type { BlackboardRecord, Forest } from "../../../src/ctf/tree/types.ts";
import { DEFAULT_BUDGETS } from "../../../src/ctf/tree/types.ts";
import { makeObservation, makeSecondTree, makeTree } from "./helpers.ts";

function fact(id: string, payload: Record<string, unknown>, refs: readonly string[] = ["t1/r10"]): BlackboardRecord {
	return { id, tree: "t1/a0", lineage: ["t1/a0", "t1/a1"], author: "t1/a1", kind: "fact", ts: 2000, refs, payload };
}

describe("global structured facts and asset graph", () => {
	it("requires evidence-backed, typed facts", () => {
		const tree = {
			...makeTree(),
			records: {
				...makeTree().records,
				"t1/r10": makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "10.0.0.5:80 open"),
			},
		};
		const valid = fact("t1/r11", {
			factType: "asset",
			subject: "asset:10.0.0.5",
			address: "10.0.0.5",
			assetType: "host",
		});
		expect(validateRecord(tree, valid)).toBeUndefined();
		expect(validateRecord(tree, { ...valid, refs: [] })).toContain("evidence");
		expect(
			validateRecord(tree, fact("t1/r12", { factType: "service", subject: "svc:web", service: "http" })),
		).toContain("asset");
		expect(
			validateRecord(
				tree,
				fact("t1/r13", {
					factType: "asset",
					subject: "asset:10.0.0.5",
					address: "10.0.0.5",
					assetType: "host",
					reasoning: "must not cross trees",
				}),
			),
		).toContain("unsupported fields");
		expect(
			validateRecord(
				tree,
				fact("t1/r14", {
					factType: "service",
					subject: "service:target:443",
					asset: "asset:target",
					service: "https",
					version: { reasoning: "must not cross trees" },
				}),
			),
		).toContain('field "version" must be a string');
	});

	it("promotes only merged facts and shares them without tree reasoning", () => {
		const base = makeTree();
		const observation = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "10.0.0.5:80 open");
		const withObservation = mergeRecords(base, [observation]);
		const record = fact("t1/r11", {
			factType: "asset",
			subject: "asset:10.0.0.5",
			address: "10.0.0.5",
			assetType: "host",
		});
		const merged = mergeRecords(withObservation, [record]);
		const forest: Forest = {
			runID: "run",
			trees: { [merged.root]: merged, "t2/a0": makeSecondTree() },
			budgets: DEFAULT_BUDGETS,
		};
		const promoted = promoteSharedFacts(forest, merged, [record, record]);
		expect(promoted.sharedFacts).toHaveLength(1);
		const projection = projectionFor(promoted.trees["t2/a0"], "t2/a1", undefined, promoted);
		expect(projection.sharedFacts?.[0].payload.address).toBe("10.0.0.5");
		expect(projection.observations).toHaveLength(0);
	});

	it("resolves fact evidence against records filed earlier in the same batch", () => {
		const base = makeTree();
		const observation = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "500 on every route");
		const record = fact("t1/r11", {
			factType: "finding",
			subject: "finding:uniform-500",
			asset: "asset:target",
			title: "uniform 500",
			category: "uniform-error",
			status: "confirmed",
		});
		// without the overlay the in-batch citation is rejected…
		expect(validateRecord(base, record)).toContain("not on this tree");
		// …but mergeRecords threads accepted records through, so one batch lands both
		const merged = mergeRecords(base, [observation, record]);
		expect(merged.records["t1/r10"]).toBeDefined();
		expect(merged.records["t1/r11"]).toBeDefined();
		expect(merged.records["t1/r11"].refs).toEqual(["t1/r10"]);
	});

	it("projects assets, services, findings, access, and routes into a graph", () => {
		const facts = [
			{
				key: "a",
				tree: "t1/a0",
				recordId: "t1/r1",
				lineage: ["t1/a0"],
				ts: 1,
				payload: {
					factType: "asset" as const,
					subject: "asset:a",
					address: "10.0.0.5",
					assetType: "host" as const,
				},
			},
			{
				key: "s",
				tree: "t1/a0",
				recordId: "t1/r2",
				lineage: ["t1/a0"],
				ts: 2,
				payload: {
					factType: "service" as const,
					subject: "service:a:80",
					asset: "asset:a",
					service: "http",
					port: 80,
					protocol: "tcp" as const,
				},
			},
			{
				key: "r",
				tree: "t2/a0",
				recordId: "t2/r2",
				lineage: ["t2/a0"],
				ts: 3,
				payload: {
					factType: "route" as const,
					subject: "route:a:b",
					from: "asset:a",
					to: "asset:b",
					relation: "reachable" as const,
				},
			},
		];
		const graph = buildAssetGraph(facts);
		expect(graph.nodes.map((node) => node.id)).toEqual(["asset:a", "service:a:80", "asset:b"]);
		expect(graph.edges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ from: "asset:a", to: "service:a:80", relation: "hosts" }),
				expect.objectContaining({ from: "asset:a", to: "asset:b", relation: "reachable" }),
			]),
		);
	});

	it("promotes credential and session facts into explicit secret-safe entities", () => {
		const base = makeTree();
		const evidence = makeObservation("t1/r10", "t1/a1", ["t1/a0", "t1/a1"], "authenticated SSH session");
		const withEvidence = mergeRecords(base, [evidence]);
		const credential = fact("t1/r11", {
			factType: "credential",
			subject: "credential:alice:ssh",
			asset: "asset:host-a",
			principal: "alice",
			secretType: "key",
			secretRef: "artifacts/loot/alice-id-rsa.enc",
			credentialStatus: "valid",
		});
		const session = fact("t1/r12", {
			factType: "session",
			subject: "session:ssh:host-a:alice",
			asset: "asset:host-a",
			principal: "alice",
			sessionType: "ssh",
			endpoint: "10.0.0.5:22",
			credentialId: "credential:alice:ssh",
			sessionStatus: "active",
		});
		const merged = mergeRecords(withEvidence, [credential, session]);
		const forest: Forest = { runID: "run", trees: { [merged.root]: merged }, budgets: DEFAULT_BUDGETS };
		const promoted = promoteSharedFacts(forest, merged, [credential, session]);

		expect(promoted.credentials).toEqual([
			expect.objectContaining({
				id: "credential:alice:ssh",
				principal: "alice",
				secretRef: "artifacts/loot/alice-id-rsa.enc",
			}),
		]);
		expect(promoted.sessions).toEqual([
			expect.objectContaining({
				id: "session:ssh:host-a:alice",
				credentialId: "credential:alice:ssh",
				status: "active",
			}),
		]);
		const graph = buildAssetGraph(promoted.sharedFacts ?? []);
		expect(graph.nodes.map((node) => node.kind)).toEqual(expect.arrayContaining(["credential", "session"]));
		expect(
			validateRecord(
				withEvidence,
				fact("t1/r13", {
					factType: "credential",
					subject: "credential:bad",
					principal: "alice",
					secretType: "password",
					secretRef: "password=hunter2",
					credentialStatus: "valid",
				}),
			),
		).toContain("raw secret");
	});

	it("promotes verified footholds and derives a host/port/internal-route inventory", () => {
		const base = makeTree();
		const evidence = makeObservation(
			"t1/r10",
			"t1/a1",
			["t1/a0", "t1/a1"],
			"uid=1000 and reconnect succeeded; 10.20.0.0/24 is reachable",
		);
		const withEvidence = mergeRecords(base, [evidence]);
		const records = [
			fact("t1/r11", {
				factType: "asset",
				subject: "asset:entry",
				address: "10.10.0.5",
				assetType: "host",
			}),
			fact("t1/r12", {
				factType: "service",
				subject: "service:entry:ssh",
				asset: "asset:entry",
				service: "ssh",
				port: 22,
				protocol: "tcp",
				version: "OpenSSH",
			}),
			fact("t1/r13", {
				factType: "foothold",
				subject: "foothold:entry:user",
				asset: "asset:entry",
				method: "ssh-key",
				level: "user",
				endpoint: "10.10.0.5:22",
				sessionId: "session:ssh:entry",
				persistence: "reusable",
				footholdStatus: "verified",
			}),
			fact("t1/r14", {
				factType: "route",
				subject: "route:entry:internal",
				from: "asset:entry",
				to: "asset:internal",
				relation: "reachable",
			}),
		];
		const merged = mergeRecords(withEvidence, records);
		const forest: Forest = { runID: "run", trees: { [merged.root]: merged }, budgets: DEFAULT_BUDGETS };
		const promoted = promoteSharedFacts(forest, merged, records);

		expect(promoted.footholds).toEqual([
			expect.objectContaining({
				id: "foothold:entry:user",
				asset: "asset:entry",
				status: "verified",
				persistence: "reusable",
				sessionId: "session:ssh:entry",
			}),
		]);
		const graph = buildAssetGraph(promoted.sharedFacts ?? []);
		expect(graph.nodes).toContainEqual(expect.objectContaining({ id: "foothold:entry:user", kind: "foothold" }));
		expect(graph.inventory).toContainEqual(
			expect.objectContaining({
				id: "asset:entry",
				address: "10.10.0.5",
				services: [expect.objectContaining({ port: 22, service: "ssh" })],
				footholds: [expect.objectContaining({ status: "verified", persistence: "reusable" })],
				reaches: ["asset:internal"],
			}),
		);
		const lost = {
			...fact("t1/r15", {
				factType: "foothold",
				subject: "foothold:entry:user",
				asset: "asset:entry",
				method: "ssh-key",
				sessionId: "session:ssh:entry",
				persistence: "reusable",
				footholdStatus: "lost",
			}),
			ts: 2001,
		};
		const afterLoss = mergeRecords(merged, [lost]);
		const withLostFoothold = promoteSharedFacts({ ...promoted, trees: { [afterLoss.root]: afterLoss } }, afterLoss, [
			lost,
		]);
		expect(withLostFoothold.footholds?.[0]).toMatchObject({
			id: "foothold:entry:user",
			status: "lost",
		});
		expect(buildAssetGraph(withLostFoothold.sharedFacts ?? []).inventory[0]?.footholds[0]?.status).toBe("lost");
		expect(
			validateRecord(
				withEvidence,
				fact("t1/r16", {
					factType: "foothold",
					subject: "foothold:bad",
					asset: "asset:entry",
					method: "shell",
					persistence: "persistent",
					footholdStatus: "verified",
				}),
			),
		).toContain("sessionId or executionRef");
	});
});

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
		expect(graph.nodes.map((node) => node.id)).toEqual(["asset:a", "service:a:80"]);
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
});

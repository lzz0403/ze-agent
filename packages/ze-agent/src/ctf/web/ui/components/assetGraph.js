import { h } from "../lib/dom.js";

const KIND_LABEL = { asset: "资产", service: "服务", finding: "发现", access: "权限" };

export function createAssetGraph() {
	const body = h("div", { class: "asset-graph-body" });
	const el = h("div", { class: "asset-graph" }, body);
	return {
		el,
		setData(graph = { nodes: [], edges: [] }) {
			const outgoing = new Map();
			for (const edge of graph.edges || []) {
				if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
				outgoing.get(edge.from).push(edge);
			}
			const nodes = (graph.nodes || []).map((node) =>
				h("article", { class: `asset-node kind-${node.kind}` },
					h("div", { class: "asset-node-kind" }, KIND_LABEL[node.kind] || node.kind),
					h("strong", { class: "mono" }, node.label || node.id),
					h("div", { class: "muted small mono" }, node.id),
					...(outgoing.get(node.id) || []).map((edge) => h("div", { class: "asset-edge small" }, `${edge.relation} → ${edge.to}`)),
				),
			);
			body.replaceChildren(...(nodes.length ? nodes : [h("div", { class: "empty" }, "尚无可共享的结构化资产事实") ]));
		},
	};
}

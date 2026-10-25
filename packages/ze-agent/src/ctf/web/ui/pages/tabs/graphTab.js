/**
 * graphTab.js — the topology tab: renders the whole forest as an interactive
 * graph (pan/zoom, per-state nodes, click → agent transcript / tree detail).
 * Tree details come from the per-tree API; refreshes ride the workspace's
 * SSE-driven forest refresh.
 */

import { h, patch } from "../../lib/dom.js";
import { api } from "../../lib/api.js";
import { createAssetGraph } from "../../components/assetGraph.js";
import { createForestGraph } from "../../components/graph.js";

export async function mount(el, ctx) {
	const { runID } = ctx;

	const graph = createForestGraph({
		onAgent: (tree, agent) => {
			location.hash = `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}/agents/${encodeURIComponent(agent.id)}`;
		},
		onTree: (tree) => {
			location.hash = `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}`;
		},
	});
	const inspector = h("aside", { class: "graph-inspector" });
	const assetGraph = createAssetGraph({ onNode: (node, data) => {
		const relations = (data.edges || []).filter((edge) => edge.from === node.id || edge.to === node.id);
		patch(inspector,
			h("div", { class: "graph-inspector-head" }, h("strong", {}, "节点详情")),
			h("div", { class: "graph-inspector-title" }, h("span", { class: "graph-inspector-icon" }, "◎"), h("div", {}, h("strong", {}, node.label || node.id), h("span", { class: "mono muted small" }, node.kind))),
			h("h4", {}, "结构化事实"), h("dl", { class: "graph-facts" }, Object.entries(node.data || {}).map(([key, value]) => h("div", {}, h("dt", {}, key), h("dd", { class: "mono" }, typeof value === "object" ? JSON.stringify(value) : String(value))))),
			h("h4", {}, `观察到的关系 (${relations.length})`), relations.length ? relations.map((edge) => h("div", { class: "graph-relation" }, h("span", { class: "mono" }, edge.from), h("span", {}, edge.relation || "关联"), h("span", { class: "mono" }, edge.to))) : h("p", { class: "muted small" }, "暂无关联边。"));
	} });
	const assetPane = h("div", { class: "graph-pane active" }, assetGraph.el);
	const forestPane = h("div", { class: "graph-pane", hidden: true }, graph.el);
	const tabButtons = h("div", { class: "graph-mode-tabs" });
	let mode = "asset";
	function setMode(next) {
		mode = next;
		assetPane.hidden = next !== "asset";
		forestPane.hidden = next !== "forest";
		patch(tabButtons, [["asset", "资产攻击图"], ["forest", "森林拓扑图"]].map(([key, label]) => h("button", { class: mode === key ? "active" : "", type: "button", onclick: () => setMode(key) }, label)));
		if (next === "forest") patch(inspector, h("div", { class: "graph-inspector-head" }, h("strong", {}, "森林拓扑")), h("p", { class: "muted small" }, "点击树标进入树详情；点击代理节点查看会话。拖拽平移，滚轮缩放。"));
		else patch(inspector, h("div", { class: "graph-inspector-head" }, h("strong", {}, "节点详情")), h("p", { class: "muted small" }, "选择资产图节点，查看有来源的结构化事实及关联。"));
	}

	el.append(
			h("div", { class: "graph-workspace" },
			h("section", { class: "graph-primary" }, h("div", { class: "graph-head" }, h("div", {}, h("h2", {}, "运行图谱"), h("p", { class: "muted small" }, "只展示有证据引用的结构化事实；树内自由文本不会共享到资产图。")), tabButtons), assetPane, forestPane), inspector),
	);
	setMode("asset");

	let seq = 0;
	async function renderData() {
		const forest = ctx.forest;
		if (!forest) return;
		assetGraph.setData(forest.assetGraph);
		const generation = ++seq;
		const details = await Promise.all(
			(forest.trees || []).map(async (summary) => {
				try {
					const { tree } = await api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(summary.root)}`);
					return {
						root: tree.root,
						dead: tree.dead,
						archived: tree.archived === true,
						agents: tree.agents,
						records: tree.records,
					};
				} catch {
					return null;
				}
			}),
		);
		if (generation !== seq) return; // a newer refresh landed meanwhile
		graph.setData(details.filter(Boolean));
	}

	await renderData();
	return { onData: renderData };
}

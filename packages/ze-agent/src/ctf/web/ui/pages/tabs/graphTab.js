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
import { sectionTitle } from "../../components/kit.js";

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
	const assetGraph = createAssetGraph();

	el.append(
			h(
				"div",
				{ class: "graph-tab" },
				sectionTitle("资产攻击图", h("span", { class: "muted small" }, "仅展示有证据引用的结构化事实；不共享树内自由文本推理")),
				assetGraph.el,
				sectionTitle("森林拓扑图", h("span", { class: "muted small" }, "拖拽平移 · 滚轮缩放 · 点击节点进入代理会话，点击树标进入树详情")),
			graph.el,
		),
	);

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

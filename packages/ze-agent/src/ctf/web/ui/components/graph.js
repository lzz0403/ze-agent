/**
 * graph.js — the forest topology view: every tree as a tidy layered cluster
 * of agent nodes over SVG, with pan/zoom, per-state coloring, and click-to-
 * drill navigation. Deterministic layout keeps the viewport stable across
 * live refreshes. The pan/zoom canvas itself is shared (graphViewport.js).
 */

import { h, truncate } from "../lib/dom.js";
import { createGraphViewport, svgEl } from "./graphViewport.js";
import { STATUS_LABELS } from "./kit.js";

const NODE_W = 156;
const NODE_H = 48;
const DX = 186;
const DY = 108;
const CLUSTER_GAP = 90;
const LABEL_H = 46;

/** Tidy layout for one tree: leaves take successive columns, parents center over children. */
function layoutTree(rootID, agents) {
	const pos = new Map();
	let nextX = 0;
	let maxDepth = 0;
	(function place(id, depth) {
		const agent = agents[id];
		maxDepth = Math.max(maxDepth, depth);
		const children = (agent?.children ?? []).filter((child) => agents[child]);
		if (children.length === 0) {
			pos.set(id, { x: nextX++, y: depth });
			return pos.get(id).x;
		}
		const xs = children.map((child) => place(child, depth + 1));
		const x = (xs[0] + xs[xs.length - 1]) / 2;
		pos.set(id, { x, y: depth });
		return x;
	})(rootID, 0);
	return { pos, width: Math.max(1, nextX), height: maxDepth + 1 };
}

function agentStateTone(state) {
	return { active: "green", waiting: "amber", failed: "red", dead: "gray" }[state] ?? "gray";
}

/** Badge width estimate: CJK glyphs are ~1.8x the latin advance at this size. */
function badgeWidth(text) {
	let units = 0;
	for (const ch of text) units += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 13 : 7.5;
	return Math.max(120, Math.ceil(units) + 30);
}

/**
 * createForestGraph({ onAgent, onTree }) → { el, setData }
 * setData(trees): [{ root, dead, archived, seedTitle, agents: {id: agent}, records: {id: record} }]
 */
export function createForestGraph({ onAgent, onTree } = {}) {
	const view = createGraphViewport({
		ariaLabel: "森林拓扑图",
		emptyText: "等待主代理种下第一棵树…",
		legend: [
			{ dotClass: "tone-green", label: "运行中" },
			{ dotClass: "tone-amber", label: "等待" },
			{ dotClass: "tone-red", label: "受阻" },
			{ dotClass: "tone-gray", label: "死亡" },
		],
	});
	const viewport = view.viewport;
	let trees = [];

	// --- rendering -------------------------------------------------------------
	function nodeGroup(tree, agent, ideaStatus, x, y) {
		const tone = agentStateTone(agent.state);
		const group = svgEl("g", { class: `graph-node tone-${tone}${agent.id === `${tree.root}/a0` ? " root" : ""}`, transform: `translate(${x},${y})`, tabindex: "0", role: "button" });
		group.append(svgEl("rect", { class: "node-box", width: NODE_W, height: NODE_H, rx: 10 }));
		group.append(svgEl("circle", { class: "node-state", cx: 14, cy: 15, r: 4.5 }));
		if (ideaStatus) {
			group.append(svgEl("circle", { class: `node-idea idea-${ideaStatus}`, cx: NODE_W - 14, cy: 15, r: 4 }));
		}
		const idText = svgEl("text", { class: "node-id", x: 26, y: 20 });
		idText.textContent = agent.id;
		group.append(idText);
		const title = svgEl("text", { class: "node-title", x: 12, y: 38 });
		title.textContent = truncate(tree.records?.[agent.ideaRecord]?.payload?.title || agent.ideaRecord, 22);
		group.append(title);
		const tip = svgEl("title");
		const idea = tree.records?.[agent.ideaRecord]?.payload;
		tip.textContent = `${agent.id} · 代理 ${STATUS_LABELS[agent.state] ?? agent.state}${idea?.status ? ` · 想法 ${STATUS_LABELS[idea.status] ?? idea.status}` : ""}\n${idea?.title ?? ""}\n子代 ${agent.children?.length ?? 0} · 补充 ${agent.refills ?? 0} · 重生 ${agent.respawns ?? 0}`;
		group.append(tip);
		const go = () => onAgent?.(tree, agent);
		group.addEventListener("click", () => go());
		group.addEventListener("keydown", (event) => event.key === "Enter" && go());
		return group;
	}

	function edgePath(x1, y1, x2, y2) {
		const my = (y1 + y2) / 2;
		return `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
	}

	function render() {
		viewport.replaceChildren();
		view.setEmpty(trees.length === 0);
		let offsetX = 0;

		for (const tree of trees) {
			const agents = tree.agents ?? {};
			const agentIDs = Object.keys(agents);
			const children = new Set(agentIDs.flatMap((id) => agents[id].children ?? []));
			const rootAgent = agents[`${tree.root}/a0`] ? `${tree.root}/a0` : agentIDs.find((id) => !children.has(id)) ?? agentIDs[0];
			const { pos, width } = rootAgent ? layoutTree(rootAgent, agents) : { pos: new Map(), width: 1 };
			const cluster = svgEl("g", { class: `graph-cluster${tree.dead ? " dead" : ""}${tree.archived ? " archived" : ""}`, transform: `translate(${offsetX},0)` });

			// tree label
			const status = tree.archived ? "已归档" : tree.dead ? "已死亡" : "存活";
			const caption = `${tree.root} · ${status} · ${Object.keys(tree.agents ?? {}).length} 代理`;
			const label = svgEl("g", { class: "cluster-label", transform: `translate(0,0)`, role: "button", tabindex: "0" });
			label.append(svgEl("rect", { class: `cluster-badge tone-${tree.dead ? "gray" : tree.archived ? "purple" : "green"}`, width: badgeWidth(caption), height: 26, rx: 13 }));
			const labelText = svgEl("text", { class: "cluster-text", x: 13, y: 17.5 });
			labelText.textContent = caption;
			label.append(labelText);
			const goTree = () => onTree?.(tree);
			label.addEventListener("click", goTree);
			label.addEventListener("keydown", (event) => event.key === "Enter" && goTree());
			cluster.append(label);

			// edges first (under nodes)
			for (const [id, p] of pos) {
				const agent = tree.agents[id];
				for (const child of agent?.children ?? []) {
					const c = pos.get(child);
					if (!c) continue;
					cluster.append(
						svgEl("path", {
							class: "graph-edge",
							d: edgePath(p.x * DX + NODE_W / 2, LABEL_H + p.y * DY + NODE_H, c.x * DX + NODE_W / 2, LABEL_H + c.y * DY),
						}),
					);
				}
			}
			// nodes
			for (const [id, p] of pos) {
				const agent = tree.agents[id];
				const idea = tree.records?.[agent.ideaRecord];
				const ideaStatus = idea?.kind === "idea" ? idea.payload?.status : undefined;
				cluster.append(nodeGroup(tree, agent, ideaStatus, p.x * DX, LABEL_H + p.y * DY));
			}

			viewport.append(cluster);
			offsetX += width * DX + CLUSTER_GAP;
		}
		view.applyTransform();
	}

	function setData(nextTrees) {
		const grew = nextTrees?.length !== trees.length;
		trees = nextTrees ?? [];
		render();
		// Keep the forest framed while the user hasn't taken over the viewport;
		// refit on every refresh (the forest grows as the run progresses), and
		// again after paint so first-load layout settles against the real size.
		if (!view.userMoved() && trees.length > 0) {
			requestAnimationFrame(() => view.fit());
			if (grew) requestAnimationFrame(() => requestAnimationFrame(() => view.fit()));
		}
	}

	return { el: view.el, setData, fit: view.fit };
}

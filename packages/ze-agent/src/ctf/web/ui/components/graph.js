/**
 * graph.js — the forest topology view: every tree as a tidy layered cluster
 * of agent nodes over SVG, with pan/zoom, per-state coloring, and click-to-
 * drill navigation. Deterministic layout keeps the viewport stable across
 * live refreshes.
 */

import { h, truncate } from "../lib/dom.js";
import { STATUS_LABELS } from "./kit.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const NODE_W = 156;
const NODE_H = 48;
const DX = 186;
const DY = 108;
const CLUSTER_GAP = 90;
const LABEL_H = 46;

function svgEl(tag, attrs = {}) {
	const el = document.createElementNS(SVG_NS, tag);
	for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
	return el;
}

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

/**
 * createForestGraph({ onAgent, onTree }) → { el, setData }
 * setData(trees): [{ root, dead, archived, seedTitle, agents: {id: agent}, records: {id: record} }]
 */
export function createForestGraph({ onAgent, onTree } = {}) {
	const viewport = svgEl("g", { class: "graph-viewport" });
	const svg = svgEl("svg", { class: "graph-svg", role: "img", "aria-label": "森林拓扑图" });
	svg.append(viewport);

	const transform = { x: 40, y: 24, k: 1 };
	let trees = [];
	let userMoved = false;
	let fittedOnce = false;

	const fit = () => {
		const box = viewport.getBBox?.();
		if (!box || box.width === 0) return;
		const rect = wrap.getBoundingClientRect();
		const k = Math.min(1.6, Math.max(0.25, Math.min((rect.width - 60) / box.width, (rect.height - 60) / box.height)));
		transform.k = k;
		transform.x = (rect.width - box.width * k) / 2 - box.x * k;
		transform.y = (rect.height - box.height * k) / 2 - box.y * k;
		applyTransform();
	};

	const zoom = (factor, cx, cy) => {
		const rect = wrap.getBoundingClientRect();
		const px = (cx ?? rect.width / 2) - rect.left;
		const py = (cy ?? rect.height / 2) - rect.top;
		const k = Math.min(2.5, Math.max(0.2, transform.k * factor));
		transform.x = px - ((px - transform.x) / transform.k) * k;
		transform.y = py - ((py - transform.y) / transform.k) * k;
		transform.k = k;
		applyTransform();
	};

	const toolbar = h(
		"div",
		{ class: "graph-toolbar" },
		h("button", { class: "btn ghost small", type: "button", title: "适应视图", onclick: fit }, "适应"),
		h("button", { class: "btn ghost small", type: "button", title: "放大", onclick: () => zoom(1.25) }, "+"),
		h("button", { class: "btn ghost small", type: "button", title: "缩小", onclick: () => zoom(0.8) }, "−"),
		h(
			"span",
			{ class: "graph-legend" },
			[["green", "运行中"], ["amber", "等待"], ["red", "受阻"], ["gray", "死亡"]].map(([tone, label]) =>
				h("span", { class: "legend-item" }, h("span", { class: `legend-dot tone-${tone}` }), label),
			),
		),
	);

	const emptyNote = h("div", { class: "graph-empty muted" }, "等待主代理种下第一棵树…");
	const wrap = h("div", { class: "graph-wrap" }, svg, toolbar, emptyNote);

	function applyTransform() {
		viewport.setAttribute("transform", `translate(${transform.x},${transform.y}) scale(${transform.k})`);
	}

	// --- pan & zoom ----------------------------------------------------------
	let drag = null;
	svg.addEventListener("pointerdown", (event) => {
		drag = { x: event.clientX, y: event.clientY, tx: transform.x, ty: transform.y, moved: false };
		svg.setPointerCapture(event.pointerId);
	});
	svg.addEventListener("pointermove", (event) => {
		if (!drag) return;
		const dx = event.clientX - drag.x;
		const dy = event.clientY - drag.y;
		if (Math.abs(dx) + Math.abs(dy) > 3) {
			drag.moved = true;
			userMoved = true;
		}
		transform.x = drag.tx + dx;
		transform.y = drag.ty + dy;
		applyTransform();
	});
	svg.addEventListener("pointerup", () => (drag = null));
	svg.addEventListener("pointercancel", () => (drag = null));
	svg.addEventListener(
		"wheel",
		(event) => {
			event.preventDefault();
			userMoved = true;
			zoom(event.deltaY < 0 ? 1.12 : 0.89, event.clientX, event.clientY);
		},
		{ passive: false },
	);

	// --- rendering -------------------------------------------------------------
	function nodeGroup(tree, agent, ideaStatus, x, y) {
		const tone = agentStateTone(agent.state);
		const group = svgEl("g", { class: `graph-node tone-${tone}${agent.id === tree.root ? " root" : ""}`, transform: `translate(${x},${y})`, tabindex: "0", role: "button" });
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
		tip.textContent = `${agent.id} · 代理 ${STATUS_LABELS[agent.state] ?? agent.state}${idea?.status ? ` · 想法 ${STATUS_LABELS[idea.status] ?? idea.status}` : ""}\n${idea?.title ?? ""}\n子代 ${agent.children.length} · 补充 ${agent.refills} · 重生 ${agent.respawns}`;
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
		emptyNote.hidden = trees.length > 0;
		let offsetX = 0;

		for (const tree of trees) {
			const { pos, width, height } = layoutTree(tree.root, tree.agents ?? {});
			const cluster = svgEl("g", { class: `graph-cluster${tree.dead ? " dead" : ""}${tree.archived ? " archived" : ""}`, transform: `translate(${offsetX},0)` });

			// tree label
			const status = tree.archived ? "已归档" : tree.dead ? "已死亡" : "存活";
			const label = svgEl("g", { class: "cluster-label", transform: `translate(0,0)`, role: "button", tabindex: "0" });
			label.append(svgEl("rect", { class: `cluster-badge tone-${tree.dead ? "gray" : tree.archived ? "purple" : "green"}`, width: Math.max(120, String(tree.root).length * 8 + 74), height: 26, rx: 13 }));
			const labelText = svgEl("text", { class: "cluster-text", x: 13, y: 17.5 });
			labelText.textContent = `${tree.root} · ${status} · ${Object.keys(tree.agents ?? {}).length} 代理`;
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
		applyTransform();
	}

	function setData(nextTrees) {
		trees = nextTrees ?? [];
		render();
		// First load: frame the forest. After that the viewport is the user's.
		if (!fittedOnce && trees.length > 0 && !userMoved) {
			fittedOnce = true;
			requestAnimationFrame(() => fit());
		}
	}

	return { el: wrap, setData, fit };
}

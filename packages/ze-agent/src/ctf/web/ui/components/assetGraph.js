/**
 * assetGraph.js — the asset attack graph (§2.9): the forest's shared,
 * evidence-backed facts drawn as a layered graph — assets on the left,
 * then services, findings, and access/credential/session outcomes to the
 * right, edges carrying the relation. Only structured facts are shown;
 * free-form tree reasoning never leaves its tree. Pan/zoom canvas is the
 * shared graphViewport.
 */

import { h, truncate } from "../lib/dom.js";
import { createGraphViewport, svgEl } from "./graphViewport.js";

const KIND_LABEL = {
	asset: "资产",
	service: "服务",
	finding: "发现",
	access: "权限",
	credential: "凭据",
	session: "会话",
	foothold: "立足点",
};

const KIND_TONE = {
	asset: "cyan",
	service: "blue",
	finding: "amber",
	access: "green",
	credential: "purple",
	session: "red",
	foothold: "green",
};

/** Left-to-right kill-chain tiers; unknown kinds fall back to the service tier. */
const KIND_TIER = { asset: 0, service: 1, finding: 2, access: 3, credential: 3, session: 4, foothold: 5 };

const NODE_W = 190;
const NODE_H = 50;
const DX = 260;
const DY = 86;
const TIER_GAP_TOP = 34;

/**
 * createAssetGraph() → { el, setData }
 * setData(graph): { nodes: [{ id, kind, label, data }], edges: [{ from, to, relation }] }
 * Edges whose endpoints have no node (e.g. route facts naming raw hosts) are skipped.
 */
export function createAssetGraph({ onNode } = {}) {
	const view = createGraphViewport({
		ariaLabel: "资产攻击图",
		emptyText: "尚无可共享的结构化事实 — 树代理发布带证据引用的 fact 后在此汇聚成图",
		legend: Object.entries(KIND_LABEL).map(([kind, label]) => ({
			dotClass: `kind-${kind}`,
			label,
		})),
	});
	const viewport = view.viewport;
	view.el.classList.add("asset-graph-viewport");
	const inventoryEl = h("div", { class: "asset-inventory" });
	const root = h("div", { class: "asset-graph-block" }, inventoryEl, view.el);
	let graph = { nodes: [], edges: [] };
	let selectedID = null;

	function renderInventory(entries = []) {
		inventoryEl.replaceChildren();
		inventoryEl.hidden = entries.length === 0;
		if (entries.length === 0) return;
		const body = h("tbody");
		for (const entry of entries) {
			const services = (entry.services ?? []).map((service) =>
				h(
					"span",
					{ class: "asset-inventory-pill" },
					`${service.port ?? "?"}/${service.protocol ?? "?"} ${service.service}${service.version ? ` ${service.version}` : ""}`,
				),
			);
			const footholds = (entry.footholds ?? []).map((foothold) => {
				const reusable =
					foothold.status === "verified" &&
					(foothold.persistence === "reusable" || foothold.persistence === "persistent");
				return h(
					"div",
					{ class: `asset-foothold ${reusable ? "ready" : ""}` },
					h("span", { class: "asset-foothold-state" }, reusable ? "入口已通" : foothold.status),
					h("code", {}, foothold.endpoint ?? foothold.sessionId ?? foothold.executionRef ?? foothold.id),
					h(
						"span",
						{ class: "muted small" },
						`${foothold.method} · ${foothold.persistence}${foothold.sessionId || foothold.executionRef ? ` · ${foothold.sessionId ?? foothold.executionRef}` : ""}`,
					),
				);
			});
			const routes = [
				...(entry.reachableFrom ?? []).map((peer) => `${peer} → 本机`),
				...(entry.reaches ?? []).map((peer) => `本机 → ${peer}`),
			];
			body.append(
				h(
					"tr",
					{},
					h(
						"td",
						{},
						h("code", { class: "asset-address" }, entry.address),
						h("div", { class: "muted small" }, entry.assetType ?? entry.id),
					),
					h("td", { class: "asset-inventory-pills" }, services.length > 0 ? services : h("span", { class: "muted" }, "—")),
					h("td", {}, footholds.length > 0 ? footholds : h("span", { class: "muted" }, "—")),
					h("td", { class: "small" }, routes.length > 0 ? routes.join("\n") : h("span", { class: "muted" }, "—")),
				),
			);
		}
		inventoryEl.append(
			h("div", { class: "asset-inventory-head" }, "主机 / 端口 / 可复用入口"),
			h(
				"div",
				{ class: "asset-inventory-scroll" },
				h(
					"table",
					{ class: "asset-inventory-table" },
					h("thead", {}, h("tr", {}, h("th", {}, "主机"), h("th", {}, "端口 / 服务"), h("th", {}, "立足点"), h("th", {}, "可达关系"))),
					body,
				),
			),
		);
	}

	function layout() {
		const tiers = new Map(); // tier → nodes, sorted by label for determinism
		for (const node of graph.nodes) {
			const tier = KIND_TIER[node.kind] ?? 1;
			if (!tiers.has(tier)) tiers.set(tier, []);
			tiers.get(tier).push(node);
		}
		const pos = new Map();
		for (const [tier, nodes] of tiers) {
			nodes.sort((a, b) => String(a.label ?? a.id).localeCompare(String(b.label ?? b.id)));
			nodes.forEach((node, row) => pos.set(node.id, { x: tier * DX, y: TIER_GAP_TOP + row * DY }));
		}
		return pos;
	}

	function nodeGroup(node, x, y) {
		const tone = KIND_TONE[node.kind] ?? "gray";
		const group = svgEl("g", { class: `asset-gnode tone-${tone}${selectedID === node.id ? " selected" : ""}`, transform: `translate(${x},${y})`, tabindex: 0, role: "button", "aria-label": `${KIND_LABEL[node.kind] ?? node.kind} ${node.label || node.id}` });
		group.addEventListener("click", () => { selectedID = node.id; render(); onNode?.(node, graph); });
		group.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectedID = node.id; render(); onNode?.(node, graph); } });
		group.append(svgEl("rect", { class: "asset-gnode-box", width: NODE_W, height: NODE_H, rx: 10 }));
		group.append(svgEl("rect", { class: "asset-gnode-stripe", width: 4, height: NODE_H - 12, x: 6, y: 6, rx: 2 }));
		const kindText = svgEl("text", { class: "asset-gnode-kind", x: 18, y: 17 });
		kindText.textContent = KIND_LABEL[node.kind] ?? node.kind;
		group.append(kindText);
		const label = svgEl("text", { class: "asset-gnode-label", x: 18, y: 37 });
		label.textContent = truncate(node.label || node.id, 24);
		group.append(label);
		const tip = svgEl("title");
		const detail = Object.entries(node.data ?? {})
			.filter(([key]) => key !== "factType" && key !== "subject")
			.map(([key, value]) => `${key}: ${value}`)
			.join("\n");
		tip.textContent = `${KIND_LABEL[node.kind] ?? node.kind} · ${node.label || node.id}\n${node.id}${detail ? `\n${detail}` : ""}`;
		group.append(tip);
		return group;
	}

	function render() {
		viewport.replaceChildren();
		const nodes = graph.nodes ?? [];
		view.setEmpty(nodes.length === 0);
		const pos = layout();

		// tier captions
		const captions = ["资产", "服务", "发现", "权限 / 凭据", "会话", "可复用立足点"];
		const usedTiers = [...new Set([...pos.values()].map((p) => Math.round(p.x / DX)))].sort((a, b) => a - b);
		for (const tier of usedTiers) {
			const caption = svgEl("text", { class: "asset-tier-caption", x: tier * DX, y: 16 });
			caption.textContent = captions[tier] ?? "";
			viewport.append(caption);
		}

		// edges first (under nodes)
		for (const edge of graph.edges ?? []) {
			const from = pos.get(edge.from);
			const to = pos.get(edge.to);
			if (!from || !to) continue; // route edges can name raw hosts with no node
			const x1 = from.x + NODE_W;
			const y1 = from.y + NODE_H / 2;
			const x2 = to.x;
			const y2 = to.y + NODE_H / 2;
			const mx = (x1 + x2) / 2;
			viewport.append(
				svgEl("path", {
					class: "asset-gedge",
					d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2 - 3} ${y2}`,
					"marker-end": "url(#asset-arrow)",
				}),
			);
			if (edge.relation) {
				const label = svgEl("text", { class: "asset-gedge-label", x: mx, y: (y1 + y2) / 2 - 4, "text-anchor": "middle" });
				label.textContent = edge.relation;
				viewport.append(label);
			}
		}

		for (const node of nodes) {
			const p = pos.get(node.id);
			if (p) viewport.append(nodeGroup(node, p.x, p.y));
		}
		view.applyTransform();
	}

	// arrowhead marker (defined once per component instance)
	const defs = svgEl("defs");
	const marker = svgEl("marker", {
		id: "asset-arrow",
		viewBox: "0 0 10 10",
		refX: 9,
		refY: 5,
		markerWidth: 7,
		markerHeight: 7,
		orient: "auto-start-reverse",
	});
	marker.append(svgEl("path", { class: "asset-gedge-arrow", d: "M 0 0 L 10 5 L 0 10 z" }));
	defs.append(marker);
	view.svg.append(defs);

	return {
		el: root,
		setData(next = { nodes: [], edges: [] }) {
			graph = next;
			if (selectedID && !(graph.nodes ?? []).some((node) => node.id === selectedID)) selectedID = null;
			renderInventory(graph.inventory ?? []);
			render();
			if (!view.userMoved() && (graph.nodes ?? []).length > 0) {
				requestAnimationFrame(() => view.fit());
			}
		},
	};
}

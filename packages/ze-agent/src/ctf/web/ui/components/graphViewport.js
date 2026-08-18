/**
 * graphViewport.js — shared SVG pan/zoom canvas for the topology views:
 * the dotted wrap, a toolbar (fit / zoom / legend dots), an empty-state
 * overlay, and pointer/wheel gesture handling. Both the forest topology
 * (graph.js) and the asset attack graph (assetGraph.js) render into the
 * exposed viewport group; layout and node rendering stay with the caller.
 */

import { h } from "../lib/dom.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export function svgEl(tag, attrs = {}) {
	const el = document.createElementNS(SVG_NS, tag);
	for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
	return el;
}

/**
 * createGraphViewport({ ariaLabel, legend, emptyText }) →
 *   { el, svg, viewport, fit, zoom, userMoved, setEmpty }
 * legend: [{ dotClass, label }] — dotClass carries the color, e.g. "tone-green".
 */
export function createGraphViewport({ ariaLabel, legend = [], emptyText = "" } = {}) {
	const viewport = svgEl("g", { class: "graph-viewport" });
	const svg = svgEl("svg", { class: "graph-svg", role: "img", "aria-label": ariaLabel });
	svg.append(viewport);

	const transform = { x: 40, y: 24, k: 1 };
	let moved = false;

	function applyTransform() {
		viewport.setAttribute("transform", `translate(${transform.x},${transform.y}) scale(${transform.k})`);
	}

	const fit = () => {
		const box = viewport.getBBox?.();
		if (!box || box.width === 0) return;
		const rect = wrap.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) return;
		const k = Math.min(1.6, Math.max(0.25, Math.min((rect.width - 60) / box.width, (rect.height - 60) / box.height)));
		transform.k = k;
		transform.x = (rect.width - box.width * k) / 2 - box.x * k;
		transform.y = (rect.height - box.height * k) / 2 - box.y * k;
		applyTransform();
	};

	const zoom = (factor, cx, cy) => {
		const rect = wrap.getBoundingClientRect();
		const px = (cx ?? rect.left + rect.width / 2) - rect.left;
		const py = (cy ?? rect.top + rect.height / 2) - rect.top;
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
		legend.length > 0
			? h(
					"span",
					{ class: "graph-legend" },
					legend.map(({ dotClass, label }) =>
						h("span", { class: "legend-item" }, h("span", { class: `legend-dot ${dotClass}` }), label),
					),
				)
			: null,
	);

	const emptyNote = h("div", { class: "graph-empty muted" }, emptyText);
	const wrap = h("div", { class: "graph-wrap" }, svg, toolbar, emptyNote);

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
			moved = true;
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
			moved = true;
			zoom(event.deltaY < 0 ? 1.12 : 0.89, event.clientX, event.clientY);
		},
		{ passive: false },
	);

	return {
		el: wrap,
		svg,
		viewport,
		fit,
		zoom,
		applyTransform,
		userMoved: () => moved,
		setEmpty: (empty) => {
			emptyNote.hidden = !empty;
			wrap.classList.toggle("is-empty", empty);
		},
	};
}

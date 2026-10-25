/** Filterable live event timeline with a structured event inspector. */
import { h, patch } from "../../lib/dom.js";
import { formatDateTime } from "../../lib/fmt.js";
import { createEventFeed } from "../../components/eventfeed.js";
import { EVENT_META, eventMeta } from "../../components/kit.js";
import { toast } from "../../components/toast.js";

export async function mount(el, ctx) {
	const { stream, runID } = ctx;
	const inspector = h("aside", { class: "events-inspector" });
	const count = h("span", { class: "muted small mono" });
	const search = h("input", { type: "search", placeholder: "搜索事件类型、内容…", "aria-label": "搜索运行事件" });
	const activeTypes = new Set();
	let selected = null;
	const feed = createEventFeed({ limit: 600, onSelect: (event) => { selected = event; renderInspector(); } });

	function renderInspector() {
		if (!selected) { patch(inspector, h("div", { class: "events-inspector-head" }, h("strong", {}, "事件详情")), h("p", { class: "muted small" }, "选择时间线中的事件查看完整内容。")); return; }
		const meta = eventMeta(selected.type);
		const data = Object.entries(selected).filter(([key]) => !["message", "type", "ts"].includes(key));
		const root = selected.root || selected.payload?.root || selected.treeRoot;
		const agent = selected.agentID || selected.payload?.agentID;
		patch(inspector,
			h("div", { class: "events-inspector-head" }, h("strong", {}, "事件详情")),
			h("div", { class: "events-inspector-title" }, h("span", { class: `event-inspector-glyph tone-${meta.tone}` }, meta.glyph), h("div", {}, h("strong", {}, meta.label), h("span", { class: "mono muted small" }, selected.type))),
			h("dl", { class: "events-facts" }, [["发生时间", formatDateTime(selected.ts)], ["事件类型", selected.type], ["运行 ID", runID], ["树 / 代理", [root, agent].filter(Boolean).join(" / ") || "—"]].map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", { class: "mono" }, value)))),
			h("h4", {}, "事件内容"), h("p", { class: "events-message" }, selected.message || "无描述"),
			data.length ? h("div", {}, h("h4", {}, "结构化数据"), h("pre", { class: "events-json" }, JSON.stringify(Object.fromEntries(data), null, 2))) : null,
			h("div", { class: "events-inspector-actions" }, root ? h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}` }, "查看调查树") : null, h("button", { class: "btn small", type: "button", onclick: async () => { try { await navigator.clipboard.writeText(JSON.stringify(selected, null, 2)); toast("事件数据已复制"); } catch { toast("复制失败", { error: true }); } } }, "复制事件")));
	}

	const chips = Object.entries(EVENT_META).map(([type, meta]) => {
		const chip = h("button", { class: "chip", type: "button", dataset: { type, tone: meta.tone }, onclick: () => { if (activeTypes.has(type)) activeTypes.delete(type); else activeTypes.add(type); chip.classList.toggle("off", activeTypes.size > 0 && !activeTypes.has(type)); feed.setFilter(activeTypes.size ? new Set(activeTypes) : null); feed.reset(stream.buffer); updateCount(); } }, h("span", { class: "event-glyph" }, meta.glyph), meta.label);
		return chip;
	});
	function updateCount() { count.textContent = `${stream.buffer.length} 条事件`; }
	search.addEventListener("input", () => { feed.setQuery(search.value); feed.reset(stream.buffer); });

	el.append(h("div", { class: "events-workspace" },
		h("section", { class: "events-primary" }, h("div", { class: "events-heading" }, h("div", {}, h("h2", {}, "运行事件 / 审计时间线"), h("p", { class: "muted small" }, "按类型和内容筛选，点击事件查看来源与结构化数据。")), count), h("div", { class: "events-toolbar" }, search, h("span", { class: "pill st-active" }, "实时同步")), h("div", { class: "events-filters" }, chips), feed.el), inspector));

	feed.reset(stream.buffer);
	updateCount();
	renderInspector();
	const off = stream.on("*", (event) => { feed.add(event); updateCount(); });
	return { unmount: () => off() };
}

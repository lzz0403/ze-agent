/**
 * eventsTab.js — the full activity timeline: per-type filter chips,
 * type-colored rows, stick-to-bottom. Shares the run's SSE stream/buffer
 * with the console tab (no extra connection).
 */

import { h } from "../../lib/dom.js";
import { createEventFeed } from "../../components/eventfeed.js";
import { EVENT_META } from "../../components/kit.js";
import { sectionTitle } from "../../components/kit.js";

export async function mount(el, ctx) {
	const { stream } = ctx;

	const feed = createEventFeed({ limit: 400 });
	const activeTypes = new Set(); // empty = all

	const chips = Object.entries(EVENT_META).map(([type, meta]) => {
		const chip = h(
			"button",
			{
				class: "chip",
				type: "button",
				dataset: { type, tone: meta.tone },
				onclick: () => {
					if (activeTypes.has(type)) activeTypes.delete(type);
					else activeTypes.add(type);
					chip.classList.toggle("off", activeTypes.size > 0 && !activeTypes.has(type));
					feed.setFilter(activeTypes.size === 0 ? null : new Set(activeTypes));
					feed.reset(stream.buffer);
				},
			},
			h("span", { class: "event-glyph" }, meta.glyph),
			meta.label,
		);
		return chip;
	});

	el.append(
		h(
			"div",
			{ class: "events-tab" },
			sectionTitle("活动时间线", h("span", { class: "muted small" }, "点击类型过滤；再次点击全部恢复")),
			h("div", { class: "chips" }, chips),
			feed.el,
		),
	);

	feed.reset(stream.buffer);
	const off = stream.on("*", (event) => feed.add(event));
	return { unmount: () => off() };
}

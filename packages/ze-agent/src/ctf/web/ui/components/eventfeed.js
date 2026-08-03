/**
 * eventfeed.js — the live event stream component: type-colored rows,
 * stick-to-bottom with a "↓ N new" pill when the user scrolls up.
 */

import { h } from "../lib/dom.js";
import { formatClock } from "../lib/fmt.js";
import { eventMeta } from "./kit.js";

export function eventRow(event) {
	const meta = eventMeta(event.type);
	return h(
		"div",
		{ class: `event tone-${meta.tone}` },
		h("time", { class: "mono" }, formatClock(event.ts)),
		h("span", { class: "event-type", title: event.type }, h("span", { class: "event-glyph" }, meta.glyph), meta.label),
		h("span", { class: "event-msg" }, event.message),
	);
}

/**
 * createEventFeed({compact, filter}) → { el, add, reset, setFilter }
 * - add(event): append respecting the active filter; auto-scroll only when stuck to bottom.
 * - reset(events): full rebuild (buffer replay or filter change) — data region only.
 */
export function createEventFeed({ limit = 300 } = {}) {
	let stuck = true;
	let pendingNew = 0;
	let filter = null; // Set<string> | null
	const items = []; // rendered rows currently in the DOM (parallel to el children)

	const newPill = h(
		"button",
		{ class: "new-pill", type: "button", onclick: () => scrollBottom(true) },
		"",
	);
	const list = h("div", { class: "event-feed-list" });
	const el = h("div", { class: "event-feed" }, list, newPill);

	function scrollBottom(force) {
		if (force || stuck) {
			list.scrollTop = list.scrollHeight;
			pendingNew = 0;
			syncPill();
		}
	}

	function syncPill() {
		newPill.hidden = pendingNew === 0;
		newPill.textContent = `↓ ${pendingNew} 条新事件`;
	}

	list.addEventListener("scroll", () => {
		stuck = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
		if (stuck) {
			pendingNew = 0;
			syncPill();
		}
	});

	function accepts(event) {
		return !filter || filter.has(event.type);
	}

	function trim() {
		while (items.length > limit) {
			items.shift().remove();
		}
	}

	function add(event) {
		if (!accepts(event)) return;
		const row = eventRow(event);
		items.push(row);
		list.append(row);
		trim();
		if (stuck) scrollBottom();
		else {
			pendingNew++;
			syncPill();
		}
	}

	function reset(events) {
		items.length = 0;
		list.replaceChildren();
		for (const event of events) if (accepts(event)) {
			const row = eventRow(event);
			items.push(row);
			list.append(row);
		}
		trim();
		pendingNew = 0;
		syncPill();
		scrollBottom(true);
	}

	function setFilter(types) {
		filter = types;
	}

	return { el, add, reset, setFilter };
}

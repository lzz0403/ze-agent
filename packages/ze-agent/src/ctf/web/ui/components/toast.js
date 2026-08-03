/**
 * toast.js — stacked transient notifications (bottom right).
 */

import { h } from "../lib/dom.js";

let root;

function ensureRoot() {
	if (!root) {
		root = h("div", { id: "toast", "aria-live": "polite" });
		document.body.append(root);
	}
	return root;
}

export function toast(message, { error = false, timeout = 3600 } = {}) {
	const node = h("div", { class: `toast${error ? " error" : ""}`, role: error ? "alert" : "status" }, message);
	ensureRoot().append(node);
	setTimeout(() => {
		node.classList.add("out");
		setTimeout(() => node.remove(), 220);
	}, timeout);
	return node;
}

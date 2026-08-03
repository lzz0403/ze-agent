/**
 * dom.js — minimal DOM construction helpers (no framework, no innerHTML for
 * untrusted data: every dynamic string goes through textContent).
 */

/** h("div", {class: "x", onclick: fn, dataset: {...}, style: {...}}, ...children) */
export function h(tag, props = {}, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props || {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") el.className = value;
		else if (key === "dataset") Object.assign(el.dataset, value);
		else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
		else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
		else if (key === "value") el.value = value;
		else if (key === "checked") el.checked = !!value;
		else if (key === "disabled") el.disabled = !!value;
		else if (key === "html") el.innerHTML = value; // trusted, self-generated markup only
		else el.setAttribute(key, value === true ? "" : String(value));
	}
	append(el, children);
	return el;
}

function append(el, children) {
	for (const child of children) {
		if (child === null || child === undefined || child === false) continue;
		if (Array.isArray(child)) append(el, child);
		else if (child instanceof Node) el.append(child);
		else el.append(document.createTextNode(String(child)));
	}
}

/** Replace the children of `el` with `nodes` (used only for regions without user input). */
export function patch(el, ...nodes) {
	el.replaceChildren();
	append(el, nodes);
	return el;
}

export function clear(el) {
	el.replaceChildren();
	return el;
}

/** Debounce helper. */
export function debounce(fn, ms) {
	let timer;
	return (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), ms);
	};
}

/** Truncate a string for previews. */
export function truncate(value, max = 120) {
	const text = String(value ?? "");
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

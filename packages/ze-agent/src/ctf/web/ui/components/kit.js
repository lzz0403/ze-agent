/**
 * kit.js — shared UI vocabulary: status pills, gauges, dialogs, event meta.
 */

import { h } from "../lib/dom.js";

// ---------------------------------------------------------------------------
// Status vocabulary (shared semantics across runs, trees, agents, ideas)
// ---------------------------------------------------------------------------

export const STATUS_LABELS = {
	active: "运行中",
	waiting: "等待",
	dead: "已死亡",
	failed: "受阻",
	alive: "存活",
	archived: "已归档",
	flag: "已夺旗",
	finished: "已完成",
	aborted: "已中止",
	error: "出错",
	ended: "已结束",
	"no-seeds": "无种子",
	completed: "已完成",
	proposed: "提议",
	supported: "支持",
	verified: "已验证",
	refuted: "已证伪",
};

export function statusPill(value, { label, title } = {}) {
	return h(
		"span",
		{ class: `pill st-${String(value).replace(/[^a-z-]/gi, "")}`, ...(title ? { title } : {}) },
		label ?? STATUS_LABELS[value] ?? String(value),
	);
}

export function pill(text, tone = "neutral", title) {
	return h("span", { class: `pill tone-${tone}`, ...(title ? { title } : {}) }, text);
}

// ---------------------------------------------------------------------------
// Metrics & gauges
// ---------------------------------------------------------------------------

export function metric(label, value, foot) {
	return h(
		"div",
		{ class: "metric" },
		h("div", { class: "metric-label" }, label),
		h("div", { class: "metric-value" }, String(value)),
		foot ? h("div", { class: "metric-foot" }, foot) : null,
	);
}

export function gauge(used, max) {
	const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
	return h(
		"div",
		{ class: "gauge", title: `${used}/${max} (${pct}%)` },
		h("div", { class: "gauge-track" }, h("span", { class: `gauge-fill${pct > 85 ? " hot" : ""}`, style: { width: `${pct}%` } })),
		h("div", { class: "gauge-label" }, `${used}/${max} · ${pct}%`),
	);
}

export function emptyState(title, sub) {
	return h("div", { class: "empty" }, h("div", { class: "empty-title" }, title), sub ? h("div", { class: "empty-sub" }, sub) : null);
}

export function sectionTitle(title, ...extra) {
	return h("div", { class: "section-title" }, h("h3", {}, title), ...extra);
}

export function field(labelText, input, hint) {
	return h(
		"div",
		{ class: "field" },
		h("label", {}, labelText),
		input,
		hint ? h("small", { class: "muted" }, hint) : null,
	);
}

// ---------------------------------------------------------------------------
// Event stream vocabulary
// ---------------------------------------------------------------------------

export const EVENT_META = {
	seeds: { tone: "green", glyph: "✦", label: "seeds" },
	plant: { tone: "green", glyph: "❧", label: "plant" },
	turn: { tone: "blue", glyph: "↻", label: "turn" },
	wake: { tone: "cyan", glyph: "⏾", label: "wake" },
	kill: { tone: "red", glyph: "⊗", label: "kill" },
	patrol: { tone: "purple", glyph: "◎", label: "patrol" },
	revive: { tone: "amber", glyph: "♻", label: "revive" },
	refill: { tone: "amber", glyph: "↺", label: "refill" },
	archive: { tone: "gray", glyph: "▣", label: "archive" },
	flag: { tone: "gold", glyph: "⚑", label: "flag" },
	finish: { tone: "green", glyph: "■", label: "finish" },
	error: { tone: "red", glyph: "✕", label: "error" },
	abort: { tone: "red", glyph: "⊘", label: "abort" },
	run: { tone: "gray", glyph: "▸", label: "run" },
	console: { tone: "dim", glyph: "›", label: "console" },
	ask: { tone: "amber", glyph: "?", label: "ask" },
	intake: { tone: "cyan", glyph: "⇄", label: "intake" },
};

export function eventMeta(type) {
	return EVENT_META[type] ?? { tone: "gray", glyph: "·", label: type };
}

// ---------------------------------------------------------------------------
// Modal dialogs (styled replacements for confirm()/prompt())
// ---------------------------------------------------------------------------

export function modal({ title, body, actions = [] }) {
	return new Promise((resolve) => {
		const close = (value) => {
			overlay.remove();
			document.removeEventListener("keydown", onKey);
			resolve(value);
		};
		const onKey = (event) => {
			if (event.key === "Escape") close(undefined);
		};
		const buttons = actions.map(({ label, kind = "", value, autofocus }) =>
			h("button", { class: `btn ${kind}`, type: "button", onclick: () => close(value), ...(autofocus ? { autofocus } : {}) }, label),
		);
		const overlay = h(
			"div",
			{ class: "modal-overlay", onclick: (event) => event.target === overlay && close(undefined) },
			h("div", { class: "modal", role: "dialog", "aria-modal": "true" }, h("h3", {}, title), body, h("div", { class: "modal-actions" }, buttons)),
		);
		document.addEventListener("keydown", onKey);
		document.body.append(overlay);
		(buttons.find((b) => b.hasAttribute("autofocus")) ?? overlay).focus?.();
	});
}

export async function confirmDialog(title, message) {
	const answer = await modal({
		title,
		body: h("p", { class: "muted" }, message),
		actions: [
			{ label: "取消", value: false },
			{ label: "确认", kind: "danger", value: true, autofocus: true },
		],
	});
	return answer === true;
}

export async function promptDialog(title, { placeholder = "", required = true } = {}) {
	const input = h("input", { type: "text", placeholder, autocomplete: "off" });
	const form = h("form", { class: "form" }, field("原因", input));
	let resolveOut;
	const result = new Promise((resolve) => (resolveOut = resolve));
	const overlay = h(
		"div",
		{ class: "modal-overlay" },
		h(
			"div",
			{ class: "modal", role: "dialog", "aria-modal": "true" },
			h("h3", {}, title),
			form,
			h(
				"div",
				{ class: "modal-actions" },
				h("button", { class: "btn", type: "button", onclick: () => done(undefined) }, "取消"),
				h("button", { class: "btn primary", type: "submit", form: undefined, onclick: () => submit() }, "确认"),
			),
		),
	);
	const done = (value) => {
		overlay.remove();
		resolveOut(value);
	};
	const submit = () => {
		const value = input.value.trim();
		if (required && !value) {
			input.focus();
			input.classList.add("invalid");
			return;
		}
		done(value || undefined);
	};
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		submit();
	});
	overlay.addEventListener("click", (event) => event.target === overlay && done(undefined));
	document.body.append(overlay);
	input.focus();
	return result;
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export function copyButton(text, { title = "复制" } = {}) {
	return h(
		"button",
		{
			class: "btn ghost small",
			type: "button",
			title,
			onclick: async (event) => {
				try {
					await navigator.clipboard.writeText(text);
					event.currentTarget.textContent = "已复制";
					setTimeout(() => (event.currentTarget.textContent = "复制"), 1200);
				} catch {
					event.currentTarget.textContent = "失败";
				}
			},
		},
		"复制",
	);
}

export function problemList(problems) {
	if (!problems?.length) return null;
	return h("div", { class: "problems" }, problems.map((problem) => h("div", { class: "problem" }, problem)));
}

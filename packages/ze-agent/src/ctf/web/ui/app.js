/**
 * app.js — shell, router, and the shared runs/intake poller.
 *
 * Rendering model: each page module exports mount(el, params) → unmount.
 * Pages patch their own dynamic regions on SSE events; the shell never
 * re-renders a page underneath the user (form input is never wiped).
 */

import { h, patch } from "./lib/dom.js";
import { api } from "./lib/api.js";
import { getState, setState, subscribe } from "./lib/store.js";
import { shortRunID } from "./lib/fmt.js";
import { currentTheme, toggleTheme, onThemeChange } from "./lib/theme.js";
import { statusPill } from "./components/kit.js";
import { toast } from "./components/toast.js";

import * as runsPage from "./pages/runs.js";
import * as launchPage from "./pages/launch.js";
import * as settingsPage from "./pages/settings.js";
import * as platformPage from "./pages/platform.js";
import * as intakePage from "./pages/intake.js";
import * as runPage from "./pages/run.js";
import * as treePage from "./pages/tree.js";
import * as agentPage from "./pages/agent.js";
import * as artifactsPage from "./pages/artifacts.js";

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function route() {
	return location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
}

export function navigate(hash) {
	location.hash = hash;
}

const routes = [
	{ pattern: [], page: runsPage },
	{ pattern: ["launch"], page: launchPage },
	{ pattern: ["settings"], page: settingsPage },
	{ pattern: ["platform"], page: platformPage },
	{ pattern: ["intake"], page: intakePage },
	{ pattern: ["runs", ":id"], page: runPage, tab: "auto" },
	{ pattern: ["runs", ":id", "console"], page: runPage, tab: "console" },
	{ pattern: ["runs", ":id", "forest"], page: runPage, tab: "forest" },
	{ pattern: ["runs", ":id", "graph"], page: runPage, tab: "graph" },
	{ pattern: ["runs", ":id", "events"], page: runPage, tab: "events" },
	{ pattern: ["runs", ":id", "artifacts"], page: artifactsPage },
	{ pattern: ["runs", ":id", "artifacts", ":path+"], page: artifactsPage },
	{ pattern: ["runs", ":id", "trees", ":root"], page: treePage },
	{ pattern: ["runs", ":id", "trees", ":root", "agents", ":aid"], page: agentPage },
];

function matchRoute(parts) {
	for (const route of routes) {
		const pattern = route.pattern;
		const hasRest = pattern.some((segment) => segment.endsWith("+"));
		if (hasRest ? parts.length < pattern.length : parts.length !== pattern.length) continue;
		const params = {};
		let matched = true;
		for (let i = 0; i < pattern.length; i++) {
			const segment = pattern[i];
			if (segment.endsWith("+")) {
				params[segment.slice(1, -1)] = parts.slice(i);
				break;
			}
			if (segment.startsWith(":")) params[segment.slice(1)] = parts[i];
			else if (segment !== parts[i]) {
				matched = false;
				break;
			}
		}
		if (matched) return { route, params };
	}
	return { route: routes[0], params: {} };
}

let currentUnmount = null;

async function render() {
	const parts = route();
	const { route: matched, params } = matchRoute(parts);
	updateNav(parts[0] === "runs" ? "" : parts[0] ?? "");
	if (typeof currentUnmount === "function") {
		try {
			currentUnmount();
		} catch {
			// unmount must never break navigation
		}
	}
	currentUnmount = null;
	const view = document.querySelector("#view");
	view.replaceChildren();
	view.scrollTo?.(0, 0);
	try {
		currentUnmount = (await matched.page.mount(view, { ...params, tab: matched.tab })) || null;
	} catch (error) {
		console.error(error);
		view.append(errorView(error));
	}
}

function errorView(error) {
	const retry = h("button", { class: "btn", onclick: render }, "重试");
	return h(
		"div",
		{ class: "page" },
		h("header", { class: "topbar" }, h("div", {}, h("div", { class: "eyebrow" }, "Control plane error"), h("h2", {}, "页面加载失败"))),
		h("div", { class: "empty" }, h("pre", { class: "error-stack" }, String(error?.stack || error)), retry),
	);
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const NAV = [
	{ hash: "#/", key: "", label: "运行" },
	{ hash: "#/launch", key: "launch", label: "启动" },
	{ hash: "#/platform", key: "platform", label: "混合赛题" },
	{ hash: "#/settings", key: "settings", label: "设置" },
	{ hash: "#/intake", key: "intake", label: "接入确认", badge: true },
];

function updateNav(activeKey) {
	document.querySelectorAll(".nav a").forEach((a) => {
		a.classList.toggle("active", a.dataset.key === activeKey);
	});
}

function buildShell() {
	const rail = h("div", { class: "rail" });
	const intakeBadge = h("span", { class: "nav-badge", hidden: true }, "!");
	const connection = h("div", { class: "connection" }, h("span", { class: "dot" }), h("span", { class: "conn-text" }, "静态浏览"));
	const themeBtn = h(
		"button",
		{ class: "btn ghost small theme-toggle", type: "button", title: "切换亮色/暗色主题", onclick: toggleTheme },
		currentTheme() === "dark" ? "☀ 亮色" : "☾ 暗色",
	);
	onThemeChange((theme) => (themeBtn.textContent = theme === "dark" ? "☀ 亮色" : "☾ 暗色"));

	const nav = h(
		"nav",
		{ class: "nav" },
		NAV.map((item) =>
			h("a", { href: item.hash, dataset: { key: item.key } }, h("span", { class: "nav-label" }, item.label), item.badge ? intakeBadge : null),
		),
	);

	const brand = h(
		"a",
		{ class: "brand", href: "#/" },
		h("span", { class: "brand-mark" }, "澤"),
		h("span", { class: "brand-text" }, h("h1", {}, "澤agent"), h("small", {}, "Control Plane")),
	);

	const sidebar = h(
		"aside",
		{ class: "sidebar" },
		brand,
		nav,
		h("div", { class: "rail-title" }, h("span", {}, "最近运行"), h("a", { class: "rail-all", href: "#/" }, "全部 →")),
		rail,
		h("div", { class: "sidebar-foot" }, themeBtn, connection),
	);

	const main = h("main", { class: "main", id: "view" });
	document.querySelector("#app").append(h("div", { class: "shell" }, sidebar, main));

	// Rail rendering from the shared store (poller below keeps it fresh).
	const renderRail = ({ runs }) => {
		const items = runs.slice(0, 8).map((run) => {
			const status = run.active ? "active" : run.flag ? "flag" : "ended";
			return h(
				"a",
				{ class: "rail-item", href: `#/runs/${encodeURIComponent(run.id)}`, title: run.id },
				h("span", { class: `rail-dot st-${status}` }),
				h("span", { class: "rail-id mono" }, shortRunID(run.id)),
				run.flag ? h("span", { class: "rail-flag", title: run.flag }, "⚑") : null,
			);
		});
		patch(rail, items.length ? items : h("div", { class: "rail-empty muted small" }, "暂无运行"));
		const waiting = getState().intake?.waiting;
		intakeBadge.hidden = !waiting;
	};
	subscribe(renderRail);
	renderRail(getState());
}

// ---------------------------------------------------------------------------
// Shared poller: runs + intake (5s), settings (boot + on demand)
// ---------------------------------------------------------------------------

async function pollRuns() {
	try {
		const data = await api("/api/runs");
		setState({ runs: data.runs || [], intake: data.intake || null });
	} catch {
		// transient — the next tick retries; pages show their own errors
	}
}

async function pollSettings() {
	try {
		setState({ settings: await api("/api/settings") });
	} catch {
		// settings page surfaces problems itself
	}
}

function startPollers() {
	pollRuns();
	pollSettings();
	setInterval(pollRuns, 5000);
	setInterval(pollSettings, 30000);
	document.addEventListener("visibilitychange", () => !document.hidden && pollRuns());
}

// Public for pages that mutate state (settings save, launch, abort…).
export async function refreshRuns() {
	await pollRuns();
}

// ---------------------------------------------------------------------------

buildShell();
startPollers();
window.addEventListener("hashchange", render);
render();

// Global surface for unhandled promise rejections (defense in depth).
window.addEventListener("unhandledrejection", (event) => {
	console.error(event.reason);
	toast(event.reason?.message || "操作失败", { error: true });
});

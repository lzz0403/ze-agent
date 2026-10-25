/**
 * app.js — dsh 风格外壳 + 路由器 + 共享轮询。
 *
 * 侧边栏（仿 dsh）：品牌行 + 全宽「＋ 新对话」圆角条 + 按工作区分组的对话
 * 历史列表（悬浮显示删除钮），底部图标条浓缩其它页面入口（运行 / 待办中心 /
 * 平台调度 / 设置 / 主题切换 + 连接状态点）。原「启动」页已并入对话页；
 * 「平台调度」为中心协调器控制台（连接配置仍在设置页）。
 *
 * Rendering model: each page module exports mount(el, params) → unmount.
 * Pages patch their own dynamic regions on SSE events; the shell never
 * re-renders a page underneath the user (form input is never wiped).
 */

import { h, patch } from "./lib/dom.js";
import { api, del, post } from "./lib/api.js";
import { getState, setState, subscribe } from "./lib/store.js";
import { timeAgo } from "./lib/fmt.js";
import { currentTheme, toggleTheme, onThemeChange } from "./lib/theme.js";
import { confirmDialog } from "./components/kit.js";
import { toast } from "./components/toast.js";

import * as runsPage from "./pages/runs.js";
import * as chatPage from "./pages/chat.js";
import * as settingsPage from "./pages/settings.js";
import * as intakePage from "./pages/intake.js";
import * as attentionPage from "./pages/attention.js";
import * as platformPage from "./pages/platform.js";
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
	{ pattern: ["chat"], page: chatPage },
	{ pattern: ["chat", ":id"], page: chatPage },
	{ pattern: ["settings"], page: settingsPage },
	{ pattern: ["attention"], page: attentionPage },
	{ pattern: ["intake"], page: intakePage },
	{ pattern: ["platform"], page: platformPage },
	{ pattern: ["runs", ":id"], page: runPage, tab: "auto" },
	{ pattern: ["runs", ":id", "console"], page: runPage, tab: "console" },
	{ pattern: ["runs", ":id", "live"], page: runPage, tab: "live" },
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
	document.body.classList.add("workbench-mode");
	document.body.dataset.page = parts[0] ?? "runs";
	updateNav(parts[0] === "runs" ? "" : (parts[0] ?? ""));
	renderSessions();
	if (typeof currentUnmount === "function") {
		try {
			currentUnmount();
		} catch {
			// unmount must never break navigation
		}
	}
	currentUnmount = null;
	document.body.classList.add("workbench-mode");
	const view = document.querySelector("#view");
	view.replaceChildren();
	view.scrollTo?.(0, 0);
	if (parts[0] !== "runs") view.append(suiteHeader(parts));
	try {
		currentUnmount = (await matched.page.mount(view, { ...params, tab: matched.tab })) || null;
	} catch (error) {
		console.error(error);
		view.append(errorView(error));
	}
}

function suiteHeader(parts) {
	const labels = { chat: "对话", attention: "待办中心", intake: "接入确认", platform: "平台题目调度", settings: "应用设置" };
	const title = labels[parts[0]] ?? "运行总览";
	const active = getState().runs.filter((run) => run.active).length;
	return h("header", { class: "suite-header" },
		h("a", { class: "suite-wordmark", href: "#/" }, "澤", h("span", {}, "agent")),
		h("span", { class: "suite-separator" }, "›"),
		h("a", { href: "#/" }, "运行"),
		h("span", { class: "suite-separator" }, "/"),
		h("strong", {}, title),
		h("span", { class: "suite-live" }, h("span", { class: "dot" }), h("span", { class: "suite-live-count" }, `${active} 个运行中`)),
		h("span", { class: "suite-header-spacer" }),
		h("a", { class: "suite-header-link", href: "#/" }, "运行总览"),
	);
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
// Shell（dsh 风格侧边栏）
// ---------------------------------------------------------------------------

const ICON = {
	plus: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M8 3.2v9.6M3.2 8h9.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
	folder:
		'<svg viewBox="0 0 16 16" width="15" height="15"><path d="M2 4.2A1.2 1.2 0 013.2 3h2.9l1.4 1.7h5.3A1.2 1.2 0 0114 5.9v5.9a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 11.8z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
	runs: '<svg viewBox="0 0 16 16" width="16" height="16"><rect x="2" y="2" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.25"/><rect x="8.8" y="2" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.25"/><rect x="2" y="8.8" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.25"/><rect x="8.8" y="8.8" width="5.2" height="5.2" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.25"/></svg>',
	intake:
		'<svg viewBox="0 0 16 16" width="16" height="16"><path d="M2.5 9.5l1.5-5.2A1.2 1.2 0 015.2 3.2h5.6a1.2 1.2 0 011.2 1.1l1.5 5.2v2.3a1.2 1.2 0 01-1.2 1.2H3.7a1.2 1.2 0 01-1.2-1.2z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M2.5 9.5h3.4a2.1 2.1 0 004.2 0h3.4" fill="none" stroke="currentColor" stroke-width="1.25"/></svg>',
	settings:
		'<svg viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M8 1.8l.7 1.7a4.6 4.6 0 011.8.8l1.8-.6 1 1.7-1.2 1.4a4.6 4.6 0 010 2.4l1.2 1.4-1 1.7-1.8-.6a4.6 4.6 0 01-1.8.8L8 14.2l-.7-1.7a4.6 4.6 0 01-1.8-.8l-1.8.6-1-1.7 1.2-1.4a4.6 4.6 0 010-2.4L2.7 5.4l1-1.7 1.8.6a4.6 4.6 0 011.8-.8z" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>',
	trophy:
		'<svg viewBox="0 0 16 16" width="16" height="16"><path d="M4.7 2.3h6.6v2.9a3.3 3.3 0 01-6.6 0z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M4.7 3.4H2.9a1.8 1.8 0 001.8 2.5M11.3 3.4h1.8a1.8 1.8 0 01-1.8 2.5M8 8.5v2.1M5.4 13.7h5.2M8 10.6c-1 0-1.7.5-2 1.4h4c-.3-.9-1-1.4-2-1.4z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
};

let sidebarSessions = null;
let attentionBadgeEl = null;

/** 工作区路径的显示名（basename）。 */
function workdirName(workdir) {
	if (!workdir) return "默认工作区";
	const trimmed = workdir.replace(/[/\\]+$/, "");
	return trimmed.split(/[/\\]/).pop() || trimmed;
}

/** 对话历史列表：按工作区分组（dsh WorkspaceBrowser 的克制版）。 */
function renderSessions() {
	if (sidebarSessions === null) return;
	const { chatSessions, intake, attentionCount } = getState();
	const count = attentionCount ?? (intake?.waiting ? 1 : 0);
	if (attentionBadgeEl !== null) {
		attentionBadgeEl.hidden = count === 0;
		attentionBadgeEl.textContent = count > 9 ? "9+" : String(count);
	}
	const parts = route();
	const activeID = parts[0] === "chat" ? (parts[1] ?? null) : null;
	if (chatSessions.length === 0) {
		patch(sidebarSessions, h("div", { class: "side-empty muted small" }, "暂无对话"));
		return;
	}
	const groups = new Map();
	for (const session of chatSessions) {
		const key = session.workdir || "";
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(session);
	}
	patch(
		sidebarSessions,
		[...groups.entries()].map(([workdir, items]) => {
			const hasActive = items.some((session) => session.id === activeID);
			return h(
				"div",
				{ class: "side-group" },
				h(
					"div",
					{ class: "side-ws", title: workdir || "supervisor 当前工作目录" },
					h("span", { class: `side-ws-icon${hasActive ? " here" : ""}`, html: ICON.folder }),
					h("span", { class: "side-ws-name" }, workdirName(workdir)),
				),
				items.map((session) => {
					const delBtn = h("button", { class: "side-session-del", type: "button", title: "删除会话" }, "✕");
					delBtn.addEventListener("click", async (event) => {
						event.preventDefault();
						event.stopPropagation();
						if (!(await confirmDialog("删除会话", `删除「${session.title}」？此操作不可恢复。`))) return;
						try {
							await del(`/api/chat/sessions/${encodeURIComponent(session.id)}`);
						} catch {
							// 删除失败也继续刷新列表，真实状态以后端为准
						}
						if (activeID === session.id) location.hash = "#/chat";
						await refreshChatSessions();
					});
					return h(
						"a",
						{ class: `side-session${session.id === activeID ? " active" : ""}`, href: `#/chat/${encodeURIComponent(session.id)}` },
						h("span", { class: "side-session-title" }, session.title),
						h("span", { class: "side-session-time" }, timeAgo(session.updatedAt)),
						delBtn,
					);
				}),
			);
		}),
	);
}

function iconLink(hash, key, title, icon, extra) {
	return h("a", { class: "side-icon", href: hash, dataset: { key }, title, html: icon }, extra ?? null);
}

function updateNav(activeKey) {
	document.querySelectorAll(".side-icons a").forEach((a) => {
		a.classList.toggle("active", a.dataset.key === activeKey);
	});
	document.querySelector(".side-new")?.classList.toggle("active", activeKey === "chat");
}

function buildShell() {
	attentionBadgeEl = h("span", { class: "nav-badge side-icon-badge", hidden: true }, "0");
	const connection = h("span", { class: "side-conn", title: "控制面连接正常（轮询中）" }, h("span", { class: "dot" }));
	const themeBtn = h(
		"button",
		{ class: "side-icon", type: "button", title: "切换亮色/暗色主题", onclick: toggleTheme },
		currentTheme() === "dark" ? "☀" : "☾",
	);
	onThemeChange((theme) => (themeBtn.textContent = theme === "dark" ? "☀" : "☾"));

	const newBtn = h(
		"button",
		{ class: "side-new", type: "button" },
		h("span", { class: "side-new-icon", html: ICON.plus }),
		h("span", {}, "新对话"),
	);
	newBtn.addEventListener("click", async () => {
		try {
			const workdir = localStorage.getItem("ze-chat-workdir") || "";
			const { id } = await post("/api/chat/sessions", workdir ? { workdir } : {});
			await refreshChatSessions();
			location.hash = `#/chat/${encodeURIComponent(id)}`;
		} catch (error) {
			toast(error.message, { error: true });
		}
	});

	sidebarSessions = h("div", { class: "side-sessions" });
	const conversationRail = h("aside", { class: "conversation-rail" },
		h("div", { class: "conversation-rail-head" }, h("strong", {}, "对话历史"), h("button", { class: "btn small", type: "button", onclick: () => newBtn.click() }, "+ 新建对话")),
		h("div", { class: "side-label" }, "工作区与会话"),
		sidebarSessions,
	);
	const sidebar = h(
		"aside",
		{ class: "sidebar" },
		h(
			"a",
			{ class: "brand", href: "#/chat" },
			h("span", { class: "brand-mark" }, "澤"),
			h("span", { class: "brand-text" }, h("h1", {}, "澤agent"), h("small", {}, "Control Plane")),
		),
		newBtn,
		h(
			"div",
			{ class: "side-icons" },
			iconLink("#/", "", "运行", ICON.runs),
			iconLink("#/attention", "attention", "待办中心", ICON.intake, attentionBadgeEl),
			iconLink("#/platform", "platform", "平台调度", ICON.trophy),
			iconLink("#/settings", "settings", "设置", ICON.settings),
			themeBtn,
			connection,
		),
	);

	const main = h("main", { class: "main", id: "view" });
	document.querySelector("#app").append(h("div", { class: "shell" }, sidebar, conversationRail, main));

	subscribe(renderSessions);
	renderSessions();
}

// ---------------------------------------------------------------------------
// Shared pollers: runs + attention + chat sessions (5s), settings (30s)
// ---------------------------------------------------------------------------

let attentionPolling = false;
let lastAttentionPoll = 0;

async function pollAttentionBadge(runs, intake) {
	if (attentionPolling || Date.now() - lastAttentionPoll < 15000) return;
	attentionPolling = true;
	lastAttentionPoll = Date.now();
	try {
		const results = await Promise.all(runs.slice(0, 24).map(async (run) => {
			const id = encodeURIComponent(run.id);
			const [flags, forest, consoleView] = await Promise.all([
				run.active ? api(`/api/runs/${id}/flags`).catch(() => null) : null,
				run.active ? api(`/api/runs/${id}/forest`).catch(() => null) : null,
				run.active ? api(`/api/runs/${id}/console`).catch(() => null) : null,
			]);
			return (run.active ? flags?.pending?.length || 0 : 0) + (consoleView?.pendingQuestion ? 1 : 0) + (forest?.snapshot?.blockedAgents > 0 ? 1 : 0);
		}));
		setState({ attentionCount: results.reduce((total, count) => total + count, intake?.waiting ? 1 : 0) });
	} finally {
		attentionPolling = false;
	}
}

async function pollRuns() {
	try {
		const data = await api("/api/runs");
		setState({ runs: data.runs || [], intake: data.intake || null });
		void pollAttentionBadge(data.runs || [], data.intake).catch(() => {});
		const counter = document.querySelector(".suite-live-count");
		if (counter) counter.textContent = `${(data.runs || []).filter((run) => run.active).length} 个运行中`;
	} catch {
		// transient — the next tick retries; pages show their own errors
	}
}

async function pollChatSessions() {
	try {
		const data = await api("/api/chat/sessions");
		setState({ chatSessions: data.sessions || [] });
	} catch {
		// transient — sidebar keeps the last good list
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
	pollChatSessions();
	setInterval(pollRuns, 5000);
	setInterval(pollChatSessions, 5000);
	setInterval(pollSettings, 30000);
	document.addEventListener("visibilitychange", () => !document.hidden && pollRuns());
}

// Public for pages that mutate state (settings save, chat send, abort…).
export async function refreshRuns() {
	await pollRuns();
}

export async function refreshChatSessions() {
	await pollChatSessions();
}

// ---------------------------------------------------------------------------

document.body.classList.add("workbench-mode");
buildShell();
startPollers();
window.addEventListener("hashchange", render);
render();

// Global surface for unhandled promise rejections (defense in depth).
window.addEventListener("unhandledrejection", (event) => {
	console.error(event.reason);
	toast(event.reason?.message || "操作失败", { error: true });
});

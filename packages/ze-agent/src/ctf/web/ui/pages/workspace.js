/**
 * workspace.js — the shared run-workspace chrome: hero status band, tab bar,
 * SSE lifecycle, and forest/console data with in-place patching. Tabs render
 * into the content slot and receive data via onData without ever having
 * their form controls re-created.
 */

import { debounce, h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { acquire, release } from "../lib/sse.js";
import { fmtDuration, formatClock, formatDateTime } from "../lib/fmt.js";
import { confirmDialog, gauge, metric, statusPill } from "../components/kit.js";
import { toast } from "../components/toast.js";
import { refreshRuns } from "../app.js";

const REFRESH_TYPES = new Set([
	"seeds",
	"plant",
	"archive",
	"revive",
	"refill",
	"flag",
	"finish",
	"abort",
	"ask",
	"wake",
	"kill",
	"patrol",
	"run",
	"error",
]);

const END_LABELS = {
	flag: "已夺旗",
	finished: "已完成",
	aborted: "已中止",
	"no-seeds": "无种子结束",
	error: "运行出错",
};

export function lifecycleOf(consoleView, forest) {
	if (consoleView?.active) return "active";
	const end = consoleView?.result?.end;
	if (end) return end;
	if (forest?.flag) return "flag";
	return "ended";
}

export async function mountWorkspace(el, { runID, tab, tabs, mountTab }) {
	const stream = acquire(runID);

	const connDot = h("span", { class: "dot" });
	const hero = h("div", { class: "hero" });
	const timingSlot = h("div", { class: "muted small hero-timing" });
	const metricsRow = h("div", { class: "grid metrics" });
	const content = h("div", { class: "workspace-content" });
	const breadcrumbTitle = h("span", { class: "wb-breadcrumb-title" }, runID);
	const shareButton = h("button", { class: "btn wb-share", type: "button", onclick: async () => {
		try {
			await navigator.clipboard.writeText(location.href);
			toast("运行链接已复制");
		} catch { toast("复制链接失败", { error: true }); }
	} }, "分享");

	const tabLinks = tabs.map(([key, label, href]) =>
		h("a", { href, class: key === tab ? "active" : "", dataset: { tab: key } }, label),
	);

	el.append(
		h(
			"div",
			{ class: "page workspace" },
			h(
				"header",
				{ class: "topbar" },
				h("div", { class: "wb-workspace-title" },
					h("div", { class: "eyebrow" }, h("span", { class: "conn-inline" }, connDot), "Run workspace"),
					h("div", { class: "wb-breadcrumb" }, h("a", { href: "#/" }, "运行"), h("span", {}, "/"), breadcrumbTitle),
					h("h2", { class: "mono run-title" }, runID),
					h("div", { class: "hero-slot" }, hero, timingSlot),
				),
				h("div", { class: "wb-header-actions" }, shareButton),
			),
			metricsRow,
			h("div", { class: "tabs" }, tabLinks),
			content,
		),
	);

	const offStatus = stream.onStatus((status) => {
		connDot.className = `dot${status === "live" ? " live" : ""}`;
		connDot.title = status === "live" ? "实时事件已连接" : "连接中…";
	});

	const ctx = { runID, stream, forest: null, consoleView: null };
	let tabApi = null;

	function patchHero() {
		const { forest, consoleView } = ctx;
		const lifecycle = lifecycleOf(consoleView, forest);
		const result = consoleView?.result;
		const flag = forest?.flag ?? result?.flag;
		breadcrumbTitle.textContent = forest?.trees?.[0]?.seed?.title || runID;

		const abortBtn =
			lifecycle === "active"
				? h("button", {
						class: "btn danger",
						type: "button",
						onclick: async () => {
							if (!(await confirmDialog("中止运行", "立即终止调度并中止所有正在运行的代理？该操作不可撤销。"))) return;
							try {
								await post(`/api/runs/${encodeURIComponent(runID)}/abort`);
								toast("运行已中止");
								refreshRuns();
							} catch (error) {
								toast(error.message, { error: true });
							}
						},
					}, "中止运行")
				: null;

		// F13 multi-slot progress: confirmed slots out of the scope's flagCount.
		const slotCount = forest?.flagCount ?? 1;
		const slotProgress = slotCount > 1 ? pill(`slots ${(forest?.flagSlots ?? []).length}/${slotCount}`, "amber") : null;

		patch(
			hero,
			h(
				"div",
				{ class: "hero-line" },
				statusPill(lifecycle, { label: lifecycle === "active" ? forest?.campaign?.phase === "terminal" ? "验证与报告中" : "运行中" : END_LABELS[lifecycle] ?? "已结束" }),
				result?.finishedAt ? h("span", { class: "muted small" }, `结束于 ${formatDateTime(result.finishedAt)}`) : null,
				ctx.consoleView?.pendingQuestion ? pill("等待你的回答", "amber") : null,
				slotProgress,
				h("span", { class: "hero-actions" }, abortBtn),
			),
			flag ? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), flag) : null,
			result?.errorMessage ? h("div", { class: "chat-err" }, h("strong", {}, "运行失败原因"), h("span", { class: "chat-err-msg" }, result.errorMessage)) : null,
			forest?.snapshot?.latestHighlight ? h("div", { class: "muted small hero-highlight" }, forest.snapshot.latestHighlight) : null,
		);

		if (forest) {
			const s = forest.snapshot;
			patch(
				metricsRow,
				metric("存活树", s.liveTrees, `${s.deadTrees} 死`),
				metric("运行中代理", s.runningAgents, `共 ${s.totalAgents}`),
				metric("黑板记录", s.totalRecords, `${s.blockedAgents} 受阻 · ${s.usedRefills} 补充`),
				h("div", { class: "metric" }, h("div", { class: "metric-label" }, "节点预算"), gauge(s.totalAgents, forest.budgets?.maxTotalNodes ?? 0)),
			);
		}
		renderTiming();
	}

	// F12 run timing: start/end/duration in the header. The elapsed figure
	// ticks locally once a second while the run is live — no extra polling.
	function renderTiming() {
		const startedAt = ctx.forest?.startedAt ?? ctx.consoleView?.startedAt;
		const finishedAt = ctx.forest?.finishedAt ?? ctx.consoleView?.result?.finishedAt;
		if (!startedAt) {
			patch(timingSlot);
			return;
		}
		patch(
			timingSlot,
			finishedAt
				? `开始 ${formatClock(startedAt)} · 结束 ${formatClock(finishedAt)} · 总耗时 ${fmtDuration(finishedAt - startedAt)}`
				: `开始 ${formatClock(startedAt)} · 进行中 · 已运行 ${fmtDuration(Date.now() - startedAt)}`,
		);
	}
	async function refresh() {
		try {
			const [forest, consoleView] = await Promise.all([
				api(`/api/runs/${encodeURIComponent(runID)}/forest`),
				api(`/api/runs/${encodeURIComponent(runID)}/console`),
			]);
			ctx.forest = forest;
			ctx.consoleView = consoleView;
			patchHero();
			tabApi?.onData?.(ctx);
		} catch (error) {
			patch(hero, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
		}
	}

	const debouncedRefresh = debounce(refresh, 600);
	const offEvents = stream.on("*", (event) => {
		if (REFRESH_TYPES.has(event.type)) debouncedRefresh();
	});

	tabApi = (await mountTab(content, ctx)) || null;
	await refresh();

	const timingTimer = setInterval(() => {
		const finishedAt = ctx.forest?.finishedAt ?? ctx.consoleView?.result?.finishedAt;
		if (!finishedAt) renderTiming();
	}, 1000);

	return () => {
		clearInterval(timingTimer);
		offEvents();
		offStatus();
		tabApi?.unmount?.();
		release(runID);
	};
}

function pill(text, tone) {
	return h("span", { class: `pill tone-${tone}` }, text);
}

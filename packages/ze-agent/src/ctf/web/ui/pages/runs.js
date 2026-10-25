/** Run overview driven by the live run summaries and forest snapshots. */
import { h, patch, truncate } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { getState, subscribe } from "../lib/store.js";
import { fmtDuration, formatClock, timeAgo } from "../lib/fmt.js";
import { emptyState, statusPill } from "../components/kit.js";

const endStates = new Map();
const forests = new Map();
const loading = new Set();
const END_LABELS = { flag: "已夺旗", finished: "已完成", aborted: "已中止", "no-seeds": "无种子", error: "出错" };

function href(run) { return `#/runs/${encodeURIComponent(run.id)}/${run.active ? "console" : "forest"}`; }
function status(run) { return run.active ? "active" : run.flag ? "flag" : endStates.get(run.id) || "ended"; }
function title(run) { return forests.get(run.id)?.trees?.[0]?.seed?.title || run.id; }

export async function mount(el) {
	const search = h("input", { class: "search", type: "search", placeholder: "搜索运行 ID、任务名称或 Flag…", autocomplete: "off" });
	const summary = h("div", { class: "suite-run-summary" });
	const tabs = h("div", { class: "suite-filter-tabs" });
	const list = h("div", { class: "suite-run-list" });
	const count = h("span", { class: "muted small" });
	const sidebar = h("aside", { class: "suite-runs-aside" });
	let filter = "all";
	const expanded = new Set();

	el.append(h("div", { class: "page suite-runs-page" },
		h("section", { class: "suite-runs-main" },
			h("header", { class: "topbar" }, h("div", {}, h("div", { class: "eyebrow" }, "RUN OPERATIONS"), h("h2", {}, "运行总览"), h("p", { class: "subtitle" }, "查看运行状态、调查树与结果，进入工作台继续操作。")), h("a", { class: "btn primary", href: "#/chat" }, "+ 发起新任务")),
			summary, h("div", { class: "suite-run-toolbar" }, tabs, search), list,
			h("div", { class: "suite-run-footer" }, count),
		), sidebar));

	function row(run) {
		const forest = forests.get(run.id);
		const state = status(run);
		const isExpanded = expanded.has(run.id);
		const duration = run.startedAt ? fmtDuration((run.finishedAt || Date.now()) - run.startedAt) : "—";
		const line = h("div", { class: `suite-run-row${isExpanded ? " expanded" : ""}` },
			h("button", { class: "suite-run-expand", type: "button", "aria-label": isExpanded ? "收起运行详情" : "展开运行详情", "aria-expanded": String(isExpanded), onclick: () => { if (isExpanded) expanded.delete(run.id); else expanded.add(run.id); render(getState()); } }, isExpanded ? "⌄" : "›"),
			h("span", { class: `suite-run-state ${state}` }, state === "active" ? "◉" : "✓"),
			h("div", { class: "suite-run-name" }, h("strong", {}, title(run)), h("small", { class: "mono muted" }, run.id)),
			statusPill(state, { label: state === "active" ? "运行中" : END_LABELS[state] || "已结束" }),
			h("span", { class: "mono suite-run-duration" }, duration),
			h("span", { class: "suite-run-number mono" }, `${run.liveTrees}/${run.trees} 树`),
			h("span", { class: "suite-run-number mono" }, `${run.agents} 代理`),
			h("span", { class: "suite-run-number mono" }, `${run.records} 记录`),
			h("a", { class: "btn small suite-run-open", href: href(run) }, run.active ? "进入工作台" : "查看结果"));
		if (!isExpanded) return line;
		return h("div", { class: "suite-run-entry" }, line, h("div", { class: "suite-run-expanded" },
			h("div", { class: "suite-run-progress-title" }, h("strong", {}, "执行概览"), h("span", { class: "muted small" }, run.startedAt ? `开始 ${formatClock(run.startedAt)} · 更新于 ${timeAgo(run.updatedAt)}` : `更新于 ${timeAgo(run.updatedAt)}`)),
			h("div", { class: "suite-run-progress" }, forest?.trees?.length ? forest.trees.map((tree) => h("a", { class: "suite-progress-step", href: `#/runs/${encodeURIComponent(run.id)}/trees/${encodeURIComponent(tree.root)}` }, h("span", { class: `suite-progress-dot${tree.dead ? " dead" : tree.archived ? " done" : " live"}` }), h("span", { class: "mono" }, tree.root), h("strong", {}, tree.seed?.title || tree.seedIdea || "调查树"), h("span", { class: "muted small" }, `${tree.agents} 代理 · ${tree.records} 记录`))) : h("span", { class: "muted small" }, "正在读取任务树…")),
			forest?.snapshot?.latestHighlight ? h("p", { class: "suite-run-highlight" }, truncate(forest.snapshot.latestHighlight, 180)) : null));
	}

	function fetchDetails(runs) {
		for (const run of runs.slice(0, 30)) {
			if (!forests.has(run.id) && !loading.has(run.id)) {
				loading.add(run.id);
				api(`/api/runs/${encodeURIComponent(run.id)}/forest`).then((data) => { forests.set(run.id, data); render(getState()); }).catch(() => {}).finally(() => loading.delete(run.id));
			}
			if (!run.active && !run.flag && !endStates.has(run.id)) {
				endStates.set(run.id, "ended");
				api(`/api/runs/${encodeURIComponent(run.id)}/console`).then((view) => { if (view.result?.end) { endStates.set(run.id, view.result.end); render(getState()); } }).catch(() => {});
			}
		}
	}

	function render(state) {
		const runs = state.runs || [];
		const active = runs.filter((run) => run.active);
		const finished = runs.filter((run) => !run.active);
		const flagged = runs.filter((run) => run.flag);
		patch(summary, [["运行中", active.length, "active"], ["已结束", finished.length, "finished"], ["已夺旗", flagged.length, "flag"]].map(([label, value, tone]) => h("div", { class: `suite-summary-card ${tone}` }, h("span", { class: "suite-summary-icon" }, tone === "active" ? "▶" : tone === "flag" ? "⚑" : "✓"), h("div", {}, h("span", { class: "muted" }, label), h("strong", { class: "mono" }, String(value)), h("small", { class: "muted" }, "个运行")))));
		patch(tabs, [["all", "全部", runs.length], ["active", "运行中", active.length], ["finished", "已结束", finished.length], ["flag", "已夺旗", flagged.length]].map(([key, label, value]) => h("button", { class: `suite-filter-tab${filter === key ? " active" : ""}`, type: "button", onclick: () => { filter = key; render(getState()); } }, label, h("span", { class: "mono" }, String(value)))));
		const query = search.value.trim().toLowerCase();
		const visible = runs.filter((run) => (filter === "all" || (filter === "active" && run.active) || (filter === "finished" && !run.active) || (filter === "flag" && run.flag)) && (!query || run.id.toLowerCase().includes(query) || run.flag?.toLowerCase().includes(query) || title(run).toLowerCase().includes(query)));
		patch(list, h("div", { class: "suite-run-head" }, ["", "", "任务 / 运行 ID", "状态", "运行时长", "任务树", "智能体", "记录", "操作"].map((label) => h("span", {}, label))), visible.length ? visible.map(row) : emptyState(runs.length ? "没有匹配的运行" : "暂无运行记录", runs.length ? "调整筛选条件或搜索关键词。" : "点击「发起新任务」开始调查。"));
		patch(count, `共 ${visible.length} 个运行 · 运行槽 ${active.length}/${state.settings?.config?.maxConcurrentRuns ?? 2}`);
		patch(sidebar,
			h("section", { class: "suite-aside-section" }, h("h3", {}, "待处理"), h("a", { class: "suite-aside-card intake", href: "#/attention" }, h("strong", {}, `待办中心 · ${state.attentionCount ?? (state.intake?.waiting ? 1 : 0)} 项`), h("p", {}, state.intake?.waiting ? truncate(state.intake.prompt || "接入阶段等待回答", 140) : "查看候选 Flag、等待回答的问题与受阻代理。"), h("span", {}, "打开待办中心 →"))),
			h("section", { class: "suite-aside-section" }, h("h3", {}, "活跃运行"), active.length ? active.slice(0, 5).map((run) => h("a", { class: "suite-aside-card", href: href(run) }, h("strong", {}, title(run)), h("span", { class: "muted small mono" }, `${run.agents} 代理 · ${run.records} 记录`))) : h("p", { class: "muted small" }, "暂无活跃运行。")),
			h("section", { class: "suite-aside-section" }, h("h3", {}, "最近更新"), runs.slice(0, 5).map((run) => h("a", { class: "suite-recent-row", href: href(run) }, h("span", { class: "suite-progress-dot live" }), h("span", {}, title(run)), h("time", {}, timeAgo(run.updatedAt))))));
		fetchDetails(runs);
	}

	search.addEventListener("input", () => render(getState()));
	const unsubscribe = subscribe(render);
	render(getState());
	return () => unsubscribe();
}

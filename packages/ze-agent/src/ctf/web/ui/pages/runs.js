/**
 * runs.js — the lobby: every run with an honest lifecycle status, search,
 * slots usage, and the intake banner. Polls via the shared store (5s) and
 * lazily resolves exact end states (aborted/finished/error) per card.
 */

import { h, patch, truncate } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { getState, subscribe } from "../lib/store.js";
import { fmtDuration, formatClock, timeAgo } from "../lib/fmt.js";
import { emptyState, statusPill } from "../components/kit.js";

const END_LABELS = { flag: "已夺旗", finished: "已完成", aborted: "已中止", "no-seeds": "无种子", error: "出错" };

// Exact end states don't change once a run finishes — cache per run id.
const endStateCache = new Map();

function cardStatus(run) {
	if (run.active) return "active";
	if (run.flag) return "flag";
	return "ended";
}

function runCard(run) {
	const status = cardStatus(run);
	const pillNode = endStateCache.has(run.id) && status === "ended" ? statusPill(endStateCache.get(run.id), { label: END_LABELS[endStateCache.get(run.id)] ?? endStateCache.get(run.id) }) : statusPill(status);
	const card = h(
		"a",
		{ class: "card run-card", href: `#/runs/${encodeURIComponent(run.id)}${run.active ? "/console" : "/forest"}` },
		h("div", { class: "row" }, h("strong", { class: "mono run-id" }, run.id), pillNode),
		h(
			"div",
			{ class: "muted small" },
			`更新于 ${timeAgo(run.updatedAt)}`,
			run.startedAt
				? ` · 开始 ${formatClock(run.startedAt)} · ${
						run.finishedAt
							? `总耗时 ${fmtDuration(run.finishedAt - run.startedAt)}`
							: `已运行 ${fmtDuration(Date.now() - run.startedAt)}`
					}`
				: null,
		),
		h(
			"div",
			{ class: "run-stats small" },
			h("span", {}, `${run.trees} 树 (${run.liveTrees}活/${run.deadTrees}死)`),
			h("span", {}, `${run.agents} 代理`),
			h("span", {}, `${run.records} 记录`),
		),
		run.flag ? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), truncate(run.flag, 60)) : null,
	);

	// Resolve the exact end state for finished runs (the list only says "ended").
	if (status === "ended" && !endStateCache.has(run.id)) {
		api(`/api/runs/${encodeURIComponent(run.id)}/console`)
			.then((view) => {
				const end = view.result?.end;
				if (!end) return;
				endStateCache.set(run.id, end);
				pillNode.replaceWith(statusPill(end, { label: END_LABELS[end] ?? end }));
			})
			.catch(() => {});
	}
	return card;
}

export async function mount(el) {
	const search = h("input", { class: "search", type: "search", placeholder: "搜索运行 ID / flag…", autocomplete: "off" });
	const banner = h("div", { class: "intake-banner-slot" });
	const slots = h("span", { class: "slots muted small" });
	const grid = h("div", { class: "grid cards" });

	el.append(
		h(
			"div",
			{ class: "page" },
			h(
				"header",
				{ class: "topbar" },
				h(
					"div",
					{},
					h("div", { class: "eyebrow" }, "CTF Recursive Tree-GoT"),
					h("h2", {}, "运行控制台"),
					h("p", { class: "subtitle" }, "查看历史运行，或进入当前森林进行实时控制。"),
				),
				h("div", { class: "actions" }, h("a", { class: "btn primary", href: "#/launch" }, "+ 新建运行")),
			),
			banner,
			h("div", { class: "toolbar" }, search, slots),
			grid,
		),
	);

	const renderCards = (state) => {
		// intake banner
		const intake = state.intake;
		patch(
			banner,
			intake?.waiting
				? h(
						"a",
						{ class: "banner intake-banner", href: "#/intake" },
						h("span", { class: "banner-icon" }, "⇄"),
						h("div", {}, h("strong", {}, "引擎正在等待接入确认"), h("div", { class: "muted small" }, truncate(intake.prompt || "", 120))),
						h("span", { class: "btn small" }, "去回答 →"),
					)
				: null,
		);

		// slots
		const max = state.settings?.config?.maxConcurrentRuns ?? 2;
		const active = state.runs.filter((run) => run.active).length;
		patch(slots, h("span", { class: active >= max ? "slots-full" : "" }, `运行槽 ${active}/${max}`));

		// cards
		const query = search.value.trim().toLowerCase();
		const runs = state.runs.filter(
			(run) => !query || run.id.toLowerCase().includes(query) || run.flag?.toLowerCase().includes(query),
		);
		patch(
			grid,
			runs.length
				? runs.map(runCard)
				: emptyState(
						state.runs.length === 0 ? "暂无运行记录" : "没有匹配的运行",
						state.runs.length === 0 ? "点击右上角「新建运行」启动一次 CTF 运行。" : "换个关键词试试。",
					),
		);
	};

	search.addEventListener("input", () => renderCards(getState()));
	const unsubscribe = subscribe(renderCards);
	renderCards(getState());

	return () => unsubscribe();
}

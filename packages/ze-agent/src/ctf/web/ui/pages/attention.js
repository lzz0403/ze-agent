/** Operator attention center across runs. The legacy browser intake remains at #/intake. */
import { h, patch, truncate } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { formatDateTime, timeAgo } from "../lib/fmt.js";
import { setState } from "../lib/store.js";
import { confirmDialog, emptyState, statusPill } from "../components/kit.js";
import { toast } from "../components/toast.js";

const MAX_RUNS = 24;
const FILTERS = [["all", "全部待办"], ["decision", "待决策"], ["blocked", "受阻运行"], ["runs", "运行观察"]];
const LABELS = { intake: "接入回答", question: "等待回答", flag: "Flag 候选", blocked: "代理受阻" };

function runTitle(run, forest) {
	return forest?.trees?.[0]?.seed?.title || run.id;
}

function linkTo(runID, tab = "console") {
	return `#/runs/${encodeURIComponent(runID)}/${tab}`;
}

export async function mount(el) {
	const nav = h("aside", { class: "attention-nav" });
	const metrics = h("div", { class: "attention-metrics" });
	const queue = h("div", { class: "attention-queue" });
	const runsSlot = h("div", { class: "attention-runs" });
	const inspector = h("aside", { class: "attention-inspector" });
	const search = h("input", { type: "search", placeholder: "搜索运行、候选或问题…", "aria-label": "搜索待办" });
	const refreshButton = h("button", { class: "btn small", type: "button", onclick: () => void refresh() }, "↻ 同步");
	const updated = h("span", { class: "muted small" });
	const errorSlot = h("div");
	let snapshot = { runs: [], items: [], runDetails: new Map(), intake: null };
	let filter = "all";
	let selectedKey = null;
	let loading = false;
	let disposed = false;
	let generation = 0;
	let answerDraft = "";

	el.append(h("div", { class: "page attention-page" },
		nav,
		h("main", { class: "attention-main" },
			h("header", { class: "attention-header" }, h("div", {}, h("span", { class: "eyebrow" }, "OPERATOR INBOX"), h("h2", {}, "待办中心"), h("p", { class: "muted small" }, "跨运行查看需要人工决策的事项，及时定位受阻任务。")), h("div", { class: "attention-header-actions" }, updated, refreshButton)),
			metrics,
			errorSlot,
			h("div", { class: "attention-toolbar" }, h("strong", {}, "需要处理"), search),
			queue,
			h("div", { class: "attention-section-title" }, h("strong", {}, "运行观察"), h("a", { href: "#/" }, "查看全部运行 →")),
			runsSlot,
		),
		inspector,
	));

	function filteredItems() {
		const needle = search.value.trim().toLowerCase();
		return snapshot.items.filter((item) => {
			if (filter === "runs") return false;
			if (filter === "decision" && item.kind === "blocked") return false;
			if (filter === "blocked" && item.kind !== "blocked") return false;
			return !needle || [item.title, item.description, item.runID, item.entry?.candidateFlag, item.entry?.recordId].some((value) => String(value || "").toLowerCase().includes(needle));
		});
	}

	function selected() {
		const item = snapshot.items.find((entry) => entry.key === selectedKey);
		if (item) return item;
		const runID = selectedKey?.startsWith("run:") ? selectedKey.slice(4) : null;
		return runID ? snapshot.runDetails.get(runID) : null;
	}

	function renderNav() {
		const decisions = snapshot.items.filter((item) => item.kind !== "blocked").length;
		const blocked = snapshot.items.filter((item) => item.kind === "blocked").length;
		const counts = { all: snapshot.items.length, decision: decisions, blocked, runs: snapshot.runs.length };
		patch(nav,
			h("div", { class: "attention-nav-head" }, h("strong", {}, "操作队列"), h("span", { class: "mono" }, String(snapshot.items.length))),
			h("div", { class: "attention-nav-links" }, FILTERS.map(([key, label]) => h("button", { class: `attention-nav-link${filter === key ? " active" : ""}`, type: "button", onclick: () => { filter = key; render(); } }, h("span", {}, label), h("span", { class: "mono" }, String(counts[key]))))),
			h("div", { class: "attention-nav-footer" }, h("strong", {}, "常用入口"), h("a", { href: "#/chat" }, "+ 发起新任务"), h("a", { href: "#/" }, "运行总览 →")),
		);
	}

	function renderRuns() {
		const needle = search.value.trim().toLowerCase();
		const runs = snapshot.runs.filter((run) => !needle || [run.id, snapshot.runDetails.get(run.id)?.title, run.flag].some((value) => String(value || "").toLowerCase().includes(needle)));
		patch(runsSlot, runs.length ? runs.map((run) => {
			const detail = snapshot.runDetails.get(run.id);
			return h("button", { class: `attention-run${selectedKey === `run:${run.id}` ? " selected" : ""}`, type: "button", onclick: () => { selectedKey = `run:${run.id}`; render(); } },
				h("span", { class: `attention-run-dot${run.active ? " live" : ""}` }),
				h("span", { class: "attention-run-title" }, h("strong", {}, detail?.title || run.id), h("small", { class: "mono muted" }, run.id)),
				statusPill(run.active ? "active" : run.flag ? "flag" : "ended"),
				h("span", { class: "mono muted small" }, `${run.liveTrees}/${run.trees} 树 · ${run.agents} 代理`),
				h("time", { class: "muted small" }, timeAgo(run.updatedAt)),
			);
		}) : emptyState(needle ? "没有匹配的运行" : "暂无运行记录"));
	}

	function renderInspector() {
		const item = selected();
		if (!item) {
			patch(inspector, h("div", { class: "attention-inspector-head" }, "事项详情"), h("div", { class: "attention-inspector-empty" }, h("strong", {}, "选择一条待办"), h("p", { class: "muted small" }, "这里会显示证据、关联运行和下一步操作。"), h("a", { class: "btn small", href: "#/chat" }, "发起新任务")));
			return;
		}
		if (item.kind === "run") {
			const { run, forest } = item;
			patch(inspector,
				h("div", { class: "attention-inspector-head" }, "运行详情"),
				h("div", { class: "attention-inspector-body" }, h("span", { class: "eyebrow" }, "RUN SNAPSHOT"), h("h3", {}, item.title), statusPill(run.active ? "active" : run.flag ? "flag" : "ended"),
					h("dl", { class: "attention-facts" }, [["运行 ID", run.id], ["任务树", `${run.liveTrees}/${run.trees} 活跃`], ["代理", String(run.agents)], ["记录", String(run.records)], ["受阻代理", String(forest?.snapshot?.blockedAgents ?? "—")], ["最近更新", formatDateTime(run.updatedAt)]].map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value)))),
					forest?.snapshot?.latestHighlight ? h("div", { class: "attention-note" }, h("strong", {}, "最近发现"), h("p", {}, forest.snapshot.latestHighlight)) : null,
					h("div", { class: "attention-actions" }, h("a", { class: "btn primary", href: linkTo(run.id) }, "打开控制台"), h("a", { class: "btn", href: linkTo(run.id, "forest") }, "查看调查树"), h("a", { class: "btn", href: linkTo(run.id, "events") }, "事件记录")),
				));
			return;
		}
		const run = snapshot.runDetails.get(item.runID);
		const factRows = [["运行", run?.title || item.runID], ["时间", item.at ? formatDateTime(item.at) : "当前"], ["类型", LABELS[item.kind]]];
		if (item.entry?.tree) factRows.push(["任务树", item.entry.tree]);
		if (item.entry?.recordId) factRows.push(["记录", item.entry.recordId]);
		if (item.entry?.target) factRows.push(["目标", `${item.entry.target}${item.entry.port ? `:${item.entry.port}` : ""}`]);
		const answer = item.kind === "question" ? h("textarea", { rows: "4", value: answerDraft, placeholder: "输入对当前问题的回答…", oninput: (event) => { answerDraft = event.target.value; } }) : null;
		const answerForm = answer ? h("form", { class: "attention-answer" }, h("label", {}, "直接回答"), answer, h("button", { class: "btn primary", type: "submit" }, "发送回答")) : null;
		answerForm?.addEventListener("submit", async (event) => {
			event.preventDefault();
			const line = answer.value.trim();
			if (!line) return;
			try { await post(`/api/runs/${encodeURIComponent(item.runID)}/console/input`, { line }); answerDraft = ""; toast("回答已发送"); await refresh(); }
			catch (error) { toast(error.message, { error: true }); }
		});
		patch(inspector,
			h("div", { class: "attention-inspector-head" }, "事项详情"),
			h("div", { class: "attention-inspector-body" },
				h("span", { class: "eyebrow" }, LABELS[item.kind]), h("h3", {}, item.title), h("p", { class: "muted small" }, item.description),
				h("dl", { class: "attention-facts" }, factRows.map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value)))),
				item.kind === "flag" ? h("div", { class: "attention-proof" }, h("strong", {}, "候选 Flag"), h("code", {}, item.entry.candidateFlag), item.entry.command ? h("div", {}, h("strong", {}, "验证命令"), h("pre", {}, item.entry.command)) : null, item.entry.observation ? h("p", {}, item.entry.observation) : null) : null,
				answerForm,
				item.kind === "flag" ? h("div", { class: "attention-actions" }, h("button", { class: "btn primary", type: "button", onclick: () => void decideFlag(item, "accept") }, "确认候选"), h("button", { class: "btn danger", type: "button", onclick: () => void decideFlag(item, "reject") }, "拒绝候选")) : null,
				h("div", { class: "attention-actions" }, item.kind === "intake" ? h("a", { class: "btn primary", href: "#/intake" }, "打开接入回答") : h("a", { class: "btn", href: linkTo(item.runID) }, "打开运行控制台"), item.kind === "blocked" ? h("a", { class: "btn", href: linkTo(item.runID, "forest") }, "查看任务森林") : null),
			));
	}

	function render() {
		const decisionCount = snapshot.items.filter((item) => item.kind !== "blocked").length;
		const blockedCount = snapshot.items.length - decisionCount;
		patch(metrics, [["待决策", decisionCount, "decision"], ["受阻运行", blockedCount, "blocked"], ["运行中", snapshot.runs.filter((run) => run.active).length, "active"]].map(([label, value, tone]) => h("div", { class: `attention-metric ${tone}` }, h("span", {}, label), h("strong", { class: "mono" }, String(value)), h("small", { class: "muted" }, tone === "active" ? "个任务" : "个事项"))));
		renderNav();
		const visible = filteredItems();
		patch(queue, visible.length ? visible.map((item) => h("button", { class: `attention-item ${item.kind}${selectedKey === item.key ? " selected" : ""}`, type: "button", onclick: () => { selectedKey = item.key; render(); } },
			h("span", { class: "attention-item-mark" }, item.kind === "flag" ? "⚑" : item.kind === "blocked" ? "!" : "?"),
			h("span", { class: "attention-item-copy" }, h("span", { class: "eyebrow" }, LABELS[item.kind]), h("strong", {}, item.title), h("small", { class: "muted" }, truncate(item.description, 170)), h("small", { class: "mono muted" }, `${item.runID || "接入阶段"} · ${item.at ? timeAgo(item.at) : "当前"}`)),
			h("span", { class: "attention-item-arrow" }, "›"),
		)) : emptyState(filter === "runs" ? "当前查看运行观察" : "当前没有需要处理的事项", filter === "runs" ? "下方选择运行查看详情。" : "新的候选 Flag、操作问题或受阻代理出现后会列在这里。"));
		renderRuns();
		renderInspector();
	}

	async function decideFlag(item, action) {
		const { entry, flagsData } = item;
		const url = `/api/runs/${encodeURIComponent(item.runID)}/flags/${action}`;
		try {
			if (action === "reject") {
				const reason = prompt(`拒绝候选 ${entry.recordId} 的理由（取消则不操作）：`, "");
				if (reason === null) return;
				await post(url, { recordId: entry.recordId, reason });
			} else {
				let slot;
				if (flagsData.flagCount > 1) {
					const filled = new Set((flagsData.slots || []).filter((saved) => saved.tree === entry.tree).map((saved) => saved.slot));
					const open = Array.from({ length: flagsData.flagCount }, (_, index) => `flag${index + 1}`).filter((name) => !filled.has(name));
					const chosen = prompt(`选择 ${entry.tree} 的槽位（可用：${open.join(", ") || "无"}；取消则不操作）：`, entry.slot && open.includes(entry.slot) ? entry.slot : open[0] || "");
					if (chosen === null) return;
					slot = chosen.trim() || undefined;
				} else if (flagsData.flagCount === 0) {
					const chosen = prompt("Auto 模式：可指定槽位名，留空由引擎分配；取消则不操作：", entry.slot || "");
					if (chosen === null) return;
					slot = chosen.trim() || undefined;
				}
				if (!(await confirmDialog("确认候选 Flag", `确认 ${entry.recordId} 的候选值并写入${slot ? ` ${slot}` : "运行结果"}？请先核对验证命令与证据。`))) return;
				await post(url, slot ? { recordId: entry.recordId, slot } : { recordId: entry.recordId });
			}
			toast(action === "accept" ? "候选 Flag 已确认" : "候选 Flag 已拒绝");
			await refresh();
		} catch (error) { toast(error.message, { error: true }); }
	}

	async function refresh() {
		if (loading || disposed) return;
		loading = true;
		refreshButton.disabled = true;
		const token = ++generation;
		try {
			const data = await api("/api/runs");
			const runs = (data.runs || []).slice(0, MAX_RUNS);
			const details = await Promise.all(runs.map(async (run) => {
				const id = encodeURIComponent(run.id);
				const [flagsData, forest, consoleView] = await Promise.all([
					run.active ? api(`/api/runs/${id}/flags`).catch(() => null) : null,
					api(`/api/runs/${id}/forest`).catch(() => null),
					run.active ? api(`/api/runs/${id}/console`).catch(() => null) : Promise.resolve(null),
				]);
				return { kind: "run", key: `run:${run.id}`, runID: run.id, run, title: runTitle(run, forest), flagsData, forest, consoleView };
			}));
			if (disposed || token !== generation) return;
			const runDetails = new Map(details.map((detail) => [detail.runID, detail]));
			const items = [];
			if (data.intake?.waiting) items.push({ key: "intake", kind: "intake", runID: data.intake.runID, title: "接入阶段等待回答", description: data.intake.prompt || "引擎正在等待操作员回答。", at: 0 });
			for (const detail of details) {
				const { run, forest, flagsData, consoleView } = detail;
				if (consoleView?.pendingQuestion) items.push({ key: `question:${run.id}`, kind: "question", runID: run.id, title: `${detail.title} · 等待回答`, description: consoleView.pendingQuestion, at: run.updatedAt });
				if (run.active) for (const entry of flagsData?.pending || []) items.push({ key: `flag:${run.id}:${entry.recordId}`, kind: "flag", runID: run.id, title: `${detail.title} · Flag 待核验`, description: `${entry.candidateFlag}${entry.observation ? ` · ${entry.observation}` : ""}`, at: entry.at, entry, flagsData });
				if (run.active && forest?.snapshot?.blockedAgents > 0) items.push({ key: `blocked:${run.id}`, kind: "blocked", runID: run.id, title: `${detail.title} · ${forest.snapshot.blockedAgents} 个代理受阻`, description: forest.snapshot.latestHighlight || "查看任务森林和证据，决定是否调整方向或唤醒代理。", at: run.updatedAt });
			}
			items.sort((a, b) => (a.kind === "blocked") - (b.kind === "blocked") || (b.at || 0) - (a.at || 0));
			snapshot = { runs, items, runDetails, intake: data.intake };
			if (!selectedKey || (!items.some((item) => item.key === selectedKey) && !(selectedKey.startsWith("run:") && runDetails.has(selectedKey.slice(4))))) selectedKey = items[0]?.key || (runs[0] ? `run:${runs[0].id}` : null);
			setState({ attentionCount: items.length });
			patch(errorSlot);
			patch(updated, `更新于 ${formatDateTime(Date.now())}`);
			render();
		} catch (error) {
			if (!disposed) patch(errorSlot, h("div", { class: "problem" }, `同步失败：${error.message}`));
		} finally { loading = false; refreshButton.disabled = false; }
	}

	search.addEventListener("input", render);
	render();
	await refresh();
	const timer = setInterval(refresh, 12000);
	return () => { disposed = true; clearInterval(timer); };
}

/**
 * consoleTab.js — the run console: result banner, pending-question card,
 * the §14.9/F12 operator flag-confirmation panel (5s poll + "flag" SSE
 * refresh), persistent input line (never re-rendered — fixes the input-wipe
 * bug), and a compact live event feed.
 */

import { h, patch, truncate } from "../../lib/dom.js";
import { api, post } from "../../lib/api.js";
import { createWorkbenchActivity } from "../../components/workbenchActivity.js";
import { fetchLiveHistory, openLiveStream } from "../../lib/liveView.js";
import { fmtDuration, formatClock } from "../../lib/fmt.js";
import { emptyState, statusPill } from "../../components/kit.js";
import { toast } from "../../components/toast.js";

const INPUT_HINT =
	'选择 ALL、主代理、某棵树或具体节点后，直接输入提示即可定向发送。revive / wake / kill / flag / quit 等操作命令仍可直接输入；待回答的问题使用上方独立回答框。';

export async function mount(el, ctx) {
	const { runID, stream } = ctx;
	document.body.classList.add("workbench-mode");
	let disposed = false;
	let selectedTree = null;
	let selectedAgent = null;
	let selectedActivity = null;
	let treeLoad = 0;
	let liveTail = 0;
	let liveClose = null;
	let initializedActivity = false;
	const treeDetails = new Map();
	const targetLoads = new Set();
	const taskSlot = h("div", { class: "wb-task-list" });
	const taskSummary = h("div", { class: "wb-task-summary" });
	const parallelSlot = h("div", { class: "wb-parallel" });
	const contextSlot = h("div", { class: "wb-context-body" });
	const flagBadge = h("span", { class: "wb-count", hidden: true });
	const contextTab = h("button", { class: "wb-inspector-tab active", type: "button" }, "当前详情");
	const flagsTab = h("button", { class: "wb-inspector-tab", type: "button" }, "待确认", flagBadge);
	let inspectorMode = "context";

	// --- data regions (safe to patch) -------------------------------------
	const bannerSlot = h("div", { class: "banner-slot" });
	const askSlot = h("div", { class: "ask-slot" });
	const flagSlot = h("div", { class: "flag-slot" });

	// --- persistent form regions (never re-created after mount) ------------
	const input = h("input", {
		name: "line",
		placeholder: "输入要发送的提示或干预方向…",
		autocomplete: "off",
		required: true,
	});
	const targetSelect = h("select", { class: "wb-steer-select", "aria-label": "选择提示接收对象" },
		h("option", { value: "all" }, "ALL · 广播给所有 Agent"),
		h("option", { value: "main" }, "主代理 main"));
	const sendBtn = h("button", { class: "btn primary", type: "submit" }, "发送");
	const inputForm = h(
		"form",
		{ class: "card form console-input" },
		h("div", { class: "wb-steer-target" }, h("span", { class: "small muted" }, "发送给"), targetSelect),
		h("div", { class: "field" }, h("label", {}, "控制台输入"), input),
		sendBtn,
		h("details", { class: "wb-command-help" }, h("summary", {}, "命令帮助"), h("small", { class: "muted" }, INPUT_HINT)),
	);

	inputForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		const line = input.value.trim();
		if (!line) return;
		sendBtn.disabled = true;
		try {
			const command = /^(?:revive|wake|kill|flag|quit|exit|abort|q|steer)(?:\s|$)/i.test(line);
			if (command) await post(`/api/runs/${encodeURIComponent(runID)}/console/input`, { line });
			else {
				const selected = targetSelect.value;
				const target = selected === "main" ? { kind: "main" }
					: selected.startsWith("tree:") ? { kind: "tree", id: selected.slice(5) }
					: selected.startsWith("agent:") ? { kind: "agent", id: selected.slice(6) }
					: { kind: "all" };
				await post(`/api/runs/${encodeURIComponent(runID)}/steer`, { text: line, target });
			}
			input.value = "";
			toast("已发送");
		} catch (error) {
			toast(error.message, { error: true });
		} finally {
			sendBtn.disabled = false;
			input.focus();
		}
	});

	// Engine events, persisted live tool frames and blackboard records share one timeline.
	const suggestions = h("div", { class: "wb-suggestions" });
	const activity = createWorkbenchActivity({ onSelect: selectActivity, onCounts: updateCounts, footer: suggestions });
	activity.setEvents(stream.buffer);
	const search = h("input", { class: "wb-search", type: "search", placeholder: "搜索步骤、证据或关键词…", "aria-label": "搜索调查过程" });
	const agentSelect = h("select", { class: "wb-agent-select", "aria-label": "按智能体筛选调查过程" }, h("option", { value: "all" }, "全部智能体"));
	agentSelect.addEventListener("change", () => activity.setAgent(agentSelect.value));
	const filterModes = [
		["all", "全部"], ["agent", "智能体"], ["command", "命令"], ["request", "请求"], ["discovery", "发现"],
	];
	let activeFilter = "all";
	const filterButtons = filterModes.map(([key, label]) => h("button", {
		class: `wb-filter${key === activeFilter ? " active" : ""}`,
		type: "button",
		onclick: () => {
			activeFilter = key;
			for (const button of filterButtons) button.classList.toggle("active", button.dataset.filter === key);
			activity.setFilter(key);
		},
		dataset: { filter: key },
	}, label, h("span", { class: "wb-filter-count", dataset: { count: key } }, "0")));
	function updateCounts(counts) {
		for (const button of filterButtons) button.querySelector(".wb-filter-count").textContent = String(counts[button.dataset.filter] ?? 0);
	}
	search.addEventListener("input", () => activity.setQuery(search.value));

	contextTab.addEventListener("click", () => showInspector("context"));
	flagsTab.addEventListener("click", () => showInspector("flags"));
	const leftDivider = h("div", { class: "wb-divider", role: "separator", tabindex: "0", "aria-label": "调整任务栏宽度" });
	const rightDivider = h("div", { class: "wb-divider", role: "separator", tabindex: "0", "aria-label": "调整详情栏宽度" });
	const layout = h(
		"div",
		{ class: "console-tab wb-layout" },
		h(
			"aside",
			{ class: "wb-tasks" },
			h("div", { class: "wb-panel-head" }, h("h3", {}, "任务与智能体"), h("a", { href: `#/runs/${encodeURIComponent(runID)}/forest`, title: "查看完整森林" }, "↗")),
			taskSummary,
			taskSlot,
			parallelSlot,
		),
		leftDivider,
		h(
			"section",
			{ class: "wb-investigation" },
			h("div", { class: "wb-panel-head wb-investigation-head" }, h("div", {}, h("h3", {}, "调查过程"), h("small", {}, "工具输出 · 黑板证据 · 调度事件")), h("div", { class: "wb-investigation-tools" }, search, agentSelect)),
			h("div", { class: "wb-filters" }, filterButtons),
			h("div", { class: "wb-timeline" }, bannerSlot, activity.el),
			h("div", { class: "wb-command" }, askSlot, inputForm),
		),
		rightDivider,
		h(
			"aside",
			{ class: "wb-inspector" },
			h("div", { class: "wb-panel-head" }, h("h3", {}, "节点详情"), h("a", { href: `#/runs/${encodeURIComponent(runID)}/forest`, title: "查看完整森林" }, "↗")),
			h("div", { class: "wb-inspector-tabs" }, contextTab, flagsTab),
			contextSlot,
			flagSlot,
		),
	);
	el.append(layout);
	showInspector("context");

	function resizeColumn(which, delta) {
		const rect = layout.getBoundingClientRect();
		const property = which === "left" ? "--wb-left" : "--wb-right";
		const current = Number.parseInt(getComputedStyle(layout).getPropertyValue(property), 10) || (which === "left" ? 270 : 330);
		const width = Math.min(which === "left" ? 390 : 450, Math.max(which === "left" ? 220 : 290, current + delta));
		if (rect.width - width < 650) return;
		layout.style.setProperty(property, `${width}px`);
		localStorage.setItem(`ze-workbench-${which}`, String(width));
	}
	for (const [divider, which] of [[leftDivider, "left"], [rightDivider, "right"]]) {
		const saved = Number(localStorage.getItem(`ze-workbench-${which}`));
		if (Number.isFinite(saved) && saved > 0) layout.style.setProperty(which === "left" ? "--wb-left" : "--wb-right", `${saved}px`);
		divider.addEventListener("pointerdown", (event) => {
			event.preventDefault();
			divider.setPointerCapture(event.pointerId);
			let previous = event.clientX;
			const move = (moveEvent) => {
				resizeColumn(which, (moveEvent.clientX - previous) * (which === "right" ? -1 : 1));
				previous = moveEvent.clientX;
			};
			const stop = () => {
				divider.removeEventListener("pointermove", move);
				divider.removeEventListener("pointerup", stop);
				divider.removeEventListener("pointercancel", stop);
			};
			divider.addEventListener("pointermove", move);
			divider.addEventListener("pointerup", stop);
			divider.addEventListener("pointercancel", stop);
		});
		divider.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			event.preventDefault();
			resizeColumn(which, (event.key === "ArrowRight" ? 16 : -16) * (which === "right" ? -1 : 1));
		});
	}

	function showInspector(mode) {
		inspectorMode = mode;
		contextTab.classList.toggle("active", mode === "context");
		flagsTab.classList.toggle("active", mode === "flags");
		contextSlot.hidden = mode !== "context";
		flagSlot.hidden = false;
		flagSlot.classList.toggle("full", mode === "flags");
	}

	function selectActivity(item) {
		selectedActivity = item;
		if (item.record?.tree) selectedTree = item.record.tree;
		if (item.agent && item.agent !== "main") selectedAgent = item.agent;
		renderContext();
		showInspector("context");
	}

	function recordTitle(record) {
		const payload = record.payload ?? {};
		return payload.summary || payload.statement || payload.title || payload.candidateFlag || payload.text || record.id;
	}

	function renderContext() {
		if (selectedActivity) {
			const item = selectedActivity;
			const record = item.record;
			const tree = record ? treeDetails.get(record.tree) : null;
			const refs = record?.refs?.map((id) => tree?.records?.[id]).filter(Boolean) ?? [];
			patch(
				contextSlot,
				h("div", { class: "wb-context-kicker" }, item.category === "discovery" ? "已记录证据" : "调查步骤", " · ", formatClock(item.ts)),
				h("h4", {}, item.title),
				h("p", { class: "wb-context-copy" }, item.description),
				(item.agent || record) ? h("div", { class: "wb-facts" },
				item.agent ? h("div", {}, h("span", {}, "智能体"), h("strong", {}, item.agent)) : null,
				record ? h("div", {}, h("span", {}, "记录 ID"), h("strong", {}, record.id)) : null,
				record ? h("div", {}, h("span", {}, "记录类型"), h("strong", {}, record.kind)) : null,
				) : null,
				item.command ? h("div", {}, h("div", { class: "wb-context-section" }, "执行内容"), h("pre", { class: "wb-event-detail" }, item.command)) : null,
				item.output ? h("div", {}, h("div", { class: "wb-context-section" }, "原始输出"), h("pre", { class: "wb-event-detail" }, item.output)) : null,
				refs.length ? h("div", {}, h("div", { class: "wb-context-section" }, `引用证据 (${refs.length})`), h("div", { class: "wb-evidence-list" }, refs.map((ref) => h("div", { class: "wb-evidence-item" }, h("span", { class: "mono" }, ref.id), h("strong", {}, recordTitle(ref)))))) : null,
				record ? h("a", { class: "wb-detail-link", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(record.tree)}` }, "打开完整树视图 ↗") : h("a", { class: "wb-detail-link", href: `#/runs/${encodeURIComponent(runID)}/live` }, "查看完整实况 ↗"),
			);
			return;
		}
		const summary = ctx.forest?.trees?.find((entry) => entry.root === selectedTree);
		const tree = treeDetails.get(selectedTree);
		if (!summary) {
			patch(contextSlot, emptyState("等待森林数据", "运行开始后，选择左侧任务可查看详情。"));
			return;
		}
		const agent = selectedAgent ? tree?.agents?.[selectedAgent] : null;
		const idea = agent ? tree?.records?.[agent.ideaRecord]?.payload : null;
		const records = tree ? Object.values(tree.records ?? {}).filter((record) => ["observation", "claim", "fact", "flag", "tool-evidence"].includes(record.kind)).sort((a, b) => b.ts - a.ts).slice(0, 5) : [];
		patch(
			contextSlot,
			h("div", { class: "wb-context-kicker mono" }, selectedAgent || selectedTree),
			h("h4", {}, agent ? idea?.title || agent.id : summary.seed?.title || summary.seedIdea || summary.root),
			statusPill(agent?.state ?? (summary.archived ? "archived" : summary.dead ? "dead" : "alive")),
			h("div", { class: "wb-context-section" }, "节点描述"),
			(idea?.prompt || summary.seed?.prompt) ? h("p", { class: "wb-context-copy" }, truncate(idea?.prompt || summary.seed.prompt, 420)) : null,
			h("div", { class: "wb-facts" },
				h("div", {}, h("span", {}, "代理"), h("strong", {}, String(summary.agents))),
				h("div", {}, h("span", {}, "活动"), h("strong", {}, String(summary.activeAgents))),
				h("div", {}, h("span", {}, "记录"), h("strong", {}, String(summary.records))),
			),
			agent ? h("a", { class: "wb-detail-link", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(selectedTree)}/agents/${encodeURIComponent(agent.id)}` }, "查看代理会话 ↗") : null,
			h("div", { class: "wb-context-section" }, "近期证据"),
			records.length
				? h("div", { class: "wb-evidence-list" }, records.map((record) => h("div", { class: "wb-evidence-item" },
					h("span", { class: "mono" }, record.kind),
					h("strong", {}, truncate(recordTitle(record), 92)),
					h("small", {}, record.id),
				)))
				: h("p", { class: "muted small" }, tree ? "暂无黑板记录" : "正在加载证据…"),
			h("a", { class: "wb-detail-link", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(selectedTree)}` }, "打开完整树视图 ↗"),
		);
	}

	function renderRoster() {
		const trees = ctx.forest?.trees ?? [];
		if (!selectedTree && trees.length > 0) selectedTree = trees[0].root;
		loadTargetTrees(trees);
		const snapshot = ctx.forest?.snapshot;
		const focus = trees.find((tree) => tree.root === selectedTree) ?? trees[0];
		const runActive = Boolean(ctx.consoleView?.active);
		const elapsed = ctx.forest?.startedAt ? fmtDuration((ctx.forest.finishedAt ?? Date.now()) - ctx.forest.startedAt) : "—";
		const seedPrompt = focus?.seed?.prompt;
		patch(taskSummary,
			h("div", { class: "wb-run-card-top" }, h("span", { class: "wb-run-icon" }, "◎"), h("strong", {}, focus?.seed?.title || runID)),
			h("span", { class: "wb-run-meta" }, h("i", { class: `wb-live-dot${runActive ? "" : " ended"}` }), runActive ? "运行中" : "已结束", ` · ${elapsed}`),
			h("p", { class: "wb-run-summary" }, seedPrompt ? truncate(seedPrompt, 150) : (snapshot ? `${snapshot.runningAgents} 个代理运行中 · ${snapshot.totalRecords} 条记录` : "等待主代理播种任务")),
			seedPrompt ? h("a", { class: "wb-run-details-link", href: `#/runs/${encodeURIComponent(runID)}/forest` }, "查看完整任务说明 ↗") : null,
		);
		patch(taskSlot, trees.length ? trees.map((tree, index) => {
			const active = tree.root === selectedTree;
			const finished = tree.archived || tree.dead;
			const phase = finished ? "archived" : !runActive ? "ended" : tree.activeAgents ? "active" : "waiting";
			const detail = treeDetails.get(tree.root);
			const agents = Object.values(detail?.agents ?? {}).sort((a, b) => (a.lineage?.length ?? 1) - (b.lineage?.length ?? 1) || a.id.localeCompare(b.id));
			return h("div", { class: "wb-tree-group" },
				h("button", { class: `wb-tree${active ? " active" : ""}`, type: "button", onclick: () => {
				selectedTree = tree.root;
				selectedAgent = null;
				selectedActivity = null;
				renderRoster();
				renderContext();
				showInspector("context");
				void loadTree(tree.root);
			} },
				h("span", { class: `wb-phase-mark ${phase}` }, finished ? "✓" : runActive && tree.activeAgents ? "◌" : "○"),
				h("span", { class: "wb-tree-text" }, h("strong", {}, `${index + 1}. ${tree.seed?.title || tree.seedIdea || tree.root}`), h("small", {}, !runActive ? "已结束" : tree.activeAgents ? "进行中" : finished ? "已完成" : "等待中")),
				h("span", { class: "wb-tree-count mono" }, String(tree.agents)),
			),
				active ? h("div", { class: "wb-agent-list" }, detail ? agents.map((agent, agentIndex) => {
					const title = detail.records?.[agent.ideaRecord]?.payload?.title || agent.id;
					const depth = Math.max(0, (agent.lineage?.length ?? 1) - 1);
					return h("button", { class: `wb-agent${selectedAgent === agent.id ? " active" : ""}`, style: { paddingLeft: `${7 + depth * 17}px` }, type: "button", onclick: () => {
						selectedAgent = agent.id;
						selectedActivity = null;
						renderRoster();
						renderContext();
						showInspector("context");
					} }, h("span", { class: `wb-state ${agent.state}` }), h("span", {}, `${agentIndex === 0 ? "A" : `${tree.root.toUpperCase()} · `}${truncate(title, 27)}`), h("small", { class: "mono" }, agent.id));
				}) : h("div", { class: "wb-agent-loading" }, "加载代理分支…")) : null,
			);
		}) : emptyState("等待任务", "主代理播种后，分支会显示在这里。"));
		patch(parallelSlot, h("div", { class: "wb-parallel-head" }, "并行智能体", h("span", {}, snapshot ? String(snapshot.runningAgents) : "0")),
			...trees.filter((tree) => tree.root !== selectedTree && tree.activeAgents > 0).slice(0, 3).map((tree) => h("button", { class: "wb-parallel-item", type: "button", onclick: () => {
				selectedTree = tree.root; selectedAgent = null; selectedActivity = null; renderRoster(); renderContext(); void loadTree(tree.root);
			} }, h("span", { class: "wb-state active" }), h("span", {}, tree.seed?.title || tree.root), h("small", {}, "运行中"))));
		const options = [h("option", { value: "all" }, "全部智能体"), h("option", { value: "main" }, "主代理")];
		for (const tree of trees) for (const agent of Object.values(treeDetails.get(tree.root)?.agents ?? {})) options.push(h("option", { value: agent.id }, agent.id));
		const choice = agentSelect.value;
		patch(agentSelect, options);
		agentSelect.value = options.some((option) => option.value === choice) ? choice : "all";
		renderTargets();
	}

	function renderTargets() {
		const choice = targetSelect.value;
		const options = [h("option", { value: "all" }, "ALL · 广播给所有 Agent"), h("option", { value: "main" }, "主代理 main")];
		for (const tree of ctx.forest?.trees ?? []) {
			options.push(h("option", { value: `tree:${tree.root}` }, `树 ${tree.root} · ${truncate(tree.seed?.title || tree.seedIdea || "调查树", 35)}`));
			for (const agent of Object.values(treeDetails.get(tree.root)?.agents ?? {}))
				options.push(h("option", { value: `agent:${agent.id}` }, `节点 ${agent.id}`));
		}
		patch(targetSelect, options);
		targetSelect.value = options.some((option) => option.value === choice) ? choice : "all";
	}

	function loadTargetTrees(trees) {
		for (const tree of trees) {
			if (tree.root === selectedTree || treeDetails.has(tree.root) || targetLoads.has(tree.root)) continue;
			targetLoads.add(tree.root);
			void api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}`)
				.then((response) => { if (!disposed) { treeDetails.set(tree.root, response.tree); renderTargets(); } })
				.catch(() => {})
				.finally(() => targetLoads.delete(tree.root));
		}
	}

	async function loadTree(root) {
		const token = ++treeLoad;
		try {
			const { tree } = await api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}`);
			if (disposed || token !== treeLoad || root !== selectedTree) return;
			treeDetails.set(root, tree);
			renderTargets();
			activity.setRecords(Object.values(tree.records ?? {}));
			if (!initializedActivity) {
				initializedActivity = true;
				activity.focusLatestDiscovery();
			}
			renderSuggestions(tree);
			renderRoster();
			renderContext();
		} catch {
			if (disposed || token !== treeLoad) return;
			patch(contextSlot, emptyState("任务详情加载失败", "可通过完整树视图重试。"));
		}
	}

	function renderSuggestions(tree) {
		if (!ctx.consoleView?.active) {
			patch(suggestions);
			return;
		}
		const ideas = Object.values(tree.records ?? {}).filter((record) => record.kind === "idea" && record.payload?.status !== "dead")
			.sort((a, b) => b.ts - a.ts).slice(0, 3);
		patch(suggestions, ideas.length ? h("div", { class: "wb-suggestion-inner" },
			h("div", { class: "wb-suggestion-title" }, "下一步建议", h("span", {}, "选择后可编辑方向")),
			h("div", { class: "wb-suggestion-actions" }, ideas.map((record) => h("button", { type: "button", onclick: () => {
				targetSelect.value = selectedAgent ? `agent:${selectedAgent}` : `tree:${selectedTree}`;
				input.value = record.payload.prompt || record.payload.title || "";
				input.focus();
			} }, h("strong", {}, truncate(record.payload.title || record.id, 34)), h("small", {}, truncate(record.payload.prompt || "", 60)))))
		) : null);
	}

	// --- §14.9/F12 operator flag queue -------------------------------------
	const flagsUrl = `/api/runs/${encodeURIComponent(runID)}/flags`;

	async function decideFlag(entry, action, flagCount, slots) {
		try {
			if (action === "accept") {
				let slot;
				if (flagCount > 1) {
					// F16: always offer the slot choice — the candidate's tree
					// open slots are listed; the default is the declared slot
					// when it is still open, else the first open one (an empty
					// answer keeps the default).
					const filled = new Set((slots ?? []).filter((filled_) => filled_.tree === entry.tree).map((filled_) => filled_.slot));
					const open = Array.from({ length: flagCount }, (_, index) => `flag${index + 1}`).filter((name) => !filled.has(name));
					const fallback = entry.slot && open.includes(entry.slot) ? entry.slot : open[0];
					const answer = prompt(
						`确认候选 ${entry.recordId} 到哪个槽位？（${entry.tree} 空槽: ${open.length > 0 ? open.join(", ") : "无"}；候选声明${entry.slot ? ` ${entry.slot}` : "（未声明）"}；留空 = ${fallback ?? "沿用声明"}；取消 = 不操作）:`,
						fallback ?? entry.slot ?? "",
					);
					if (answer === null) return;
					const chosen = answer.trim();
					slot = chosen !== "" ? chosen : fallback;
				} else if (flagCount === 0) {
					// F25 auto: slot names are free-form; an empty answer lets the
					// engine assign the next free flagN in the candidate's tree.
					const answer = prompt(
						`确认候选 ${entry.recordId} 到哪个槽位？（Auto 模式槽位名自由，建议按来源命名如 web-8080；候选声明${entry.slot ? ` ${entry.slot}` : "（未声明）"}；留空 = 自动分配；取消 = 不操作）:`,
						entry.slot ?? "",
					);
					if (answer === null) return;
					const chosen = answer.trim();
					slot = chosen !== "" ? chosen : undefined;
				}
				await post(`${flagsUrl}/accept`, slot ? { recordId: entry.recordId, slot } : { recordId: entry.recordId });
				toast(`已确认 flag：${entry.candidateFlag}`);
			} else {
				const reason = prompt(`拒绝候选 ${entry.recordId} 的理由（留空 = 无理由；取消 = 不操作）:`, "");
				if (reason === null) return;
				await post(`${flagsUrl}/reject`, { recordId: entry.recordId, reason });
				toast(`已拒绝候选：${entry.candidateFlag}`);
			}
			refreshFlags();
		} catch (error) {
			toast(error.message, { error: true });
		}
	}

	function renderFlags(data) {
		const pending = data?.pending ?? [];
		const rejected = data?.rejected ?? [];
		const slots = data?.slots ?? [];
		const flagCount = data?.flagCount ?? 1;
		flagBadge.textContent = String(pending.length);
		flagBadge.hidden = pending.length === 0;
		const auto = flagCount === 0; // F25: 开放槽位，确认不结束运行
		const multiSlot = flagCount > 1;
		if (!data?.flag && pending.length === 0 && rejected.length === 0 && slots.length === 0) {
			patch(flagSlot, emptyState("暂无待确认候选", "发现候选 flag 后会出现在这里。"));
			return;
		}
		// F13/F14: slot occupancy grouped per tree — slots live in a per-tree
		// namespace, so every tree fills its own flag1..flagN.
		const targetOf = (entry) => {
			const target = String(entry?.target ?? "");
			return target && entry?.port !== undefined && !/:\d+(?=[/?#]|$)/.test(target) ? `${target}:${entry.port}` : target;
		};
		const contextOf = (entry) =>
			[
				targetOf(entry) || undefined,
				entry?.service,
				entry?.vuln,
			]
				.filter(Boolean)
				.join(" ");
		const filledByTree = new Map();
		for (const entry of slots) {
			if (!filledByTree.has(entry.tree)) filledByTree.set(entry.tree, new Map());
			filledByTree.get(entry.tree).set(entry.slot, entry);
		}
		const treeNames = [
			...new Set([...(data?.trees ?? []), ...slots.map((entry) => entry.tree), ...pending.map((entry) => entry.tree)]),
		];
		const slotGrid = auto
			? h(
					"div",
					{ class: "flag-slots" },
					h(
						"div",
						{ class: "muted small" },
						"Auto 模式 —— 槽位开放、数量不限：确认候选不会结束运行；收集够了请到「森林」页点「中止运行」收尾：",
					),
					...treeNames.map((tree) => {
						const filled = filledByTree.get(tree);
						const entries = filled ? [...filled.entries()] : [];
						return h(
							"div",
							{ class: "flag-tree", key: tree },
							h("div", { class: "muted small mono" }, `${tree} — 已确认 ${entries.length} 个`),
							entries.length === 0
								? h("div", { class: "flag-slot-line mono small" }, h("span", { class: "muted" }, "（尚无已确认槽位）"))
								: entries.map(([name, entry]) => {
										const context = contextOf(entry);
										return h(
											"div",
											{ class: "flag-slot-line mono small confirmed", key: name },
											h(
												"span",
												{},
												h("strong", {}, name),
												`：已确认 — ${entry.flag}`,
												context ? h("span", { class: "muted" }, ` (${context})`) : null,
											),
										);
									}),
						);
					}),
				)
			: multiSlot
				? h(
					"div",
					{ class: "flag-slots" },
					h(
						"div",
						{ class: "muted small" },
						`槽位按树命名空间 —— 每棵树各自填满 flag1..flag${flagCount}，全部树填满后运行才结束：`,
					),
					...treeNames.map((tree) => {
						const filled = filledByTree.get(tree);
						return h(
							"div",
							{ class: "flag-tree", key: tree },
							h("div", { class: "muted small mono" }, `${tree} — ${filled?.size ?? 0}/${flagCount}`),
							...Array.from({ length: flagCount }, (_, index) => {
								const name = `flag${index + 1}`;
								const entry = filled?.get(name);
								const context = entry ? contextOf(entry) : "";
								return h(
									"div",
									{ class: `flag-slot-line mono small${entry ? " confirmed" : ""}` },
									entry
										? h(
												"span",
												{},
												h("strong", {}, name),
												`：已确认 — ${entry.flag}`,
												context ? h("span", { class: "muted" }, ` (${context})`) : null,
											)
										: h("span", { class: "muted" }, `${name}：待定（open）`),
								);
							}),
						);
					}),
				)
			: null;
		patch(
			flagSlot,
			h(
				"div",
				{ class: "card flag-queue" },
				h("h3", {}, "Flag 确认队列"),
				data?.flag
					? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), data.flag)
					: null,
				slotGrid,
				pending.map((entry) =>
					h(
						"div",
						{ class: "flag-candidate", key: entry.recordId },
						h(
							"div",
							{ class: "row" },
							h("span", { class: "mono small muted" }, entry.recordId),
							h("span", { class: "pill small" }, entry.tree),
							entry.slot ? h("span", { class: "pill small" }, entry.slot) : null,
							h("span", { class: "flag-line mono" }, entry.candidateFlag),
						),
						targetOf(entry) ? h("div", { class: "wb-flag-target" }, h("span", {}, "目标"), h("strong", { class: "mono" }, targetOf(entry))) : null,
						(entry.service || entry.vuln) ? h("div", { class: "wb-flag-context" }, [entry.service, entry.vuln].filter(Boolean).join(" · ")) : null,
						h("div", { class: "wb-proof-label" }, "证明命令"),
						h("pre", { class: "wb-proof mono" }, entry.command),
						entry.observation ? h("div", {}, h("div", { class: "wb-proof-label" }, "原始内容", h("button", { class: "wb-copy", type: "button", onclick: async () => {
							try { await navigator.clipboard.writeText(entry.observation); toast("已复制证据"); } catch { toast("复制失败", { error: true }); }
						} }, "复制")), h("pre", { class: "wb-proof mono" }, entry.observation)) : null,
						h(
							"div",
							{ class: "row" },
							h(
								"button",
								{ class: "btn primary small", type: "button", onclick: () => decideFlag(entry, "accept", flagCount, slots) },
								"确认",
							),
							h(
								"button",
								{ class: "btn danger small", type: "button", onclick: () => decideFlag(entry, "reject", flagCount, slots) },
								"拒绝",
							),
						),
					),
				),
				rejected.length > 0
					? h(
							"div",
							{ class: "muted small" },
							`已拒绝 ${rejected.length} 个候选（同一字符串不会再次进入队列）：`,
							h(
								"ul",
								{ class: "muted small" },
								rejected.map((entry) => h("li", {}, h("span", { class: "mono" }, entry.candidateFlag), ` — ${entry.reason}`)),
							),
						)
					: null,
			),
		);
	}

	async function refreshFlags() {
		try {
			renderFlags(await api(flagsUrl));
		} catch {
			// the run may be gone mid-teardown — keep the last rendered panel
		}
	}

	function renderData() {
		const view = ctx.consoleView;
		const forest = ctx.forest;
		const result = view?.result;
		const flag = forest?.flag ?? result?.flag;

		// result banner
		patch(
			bannerSlot,
			result
				? h(
						"div",
						{ class: `banner ${result.end === "flag" || flag ? "flagged" : ""}` },
						h(
							"div",
							{ class: "row" },
							h("strong", {}, result.end === "flag" ? "运行结束：夺得 flag" : `运行已结束：${result.end ?? "finished"}`),
						),
						flag ? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), flag) : null,
						h("div", { class: "muted small" }, `完成于 ${new Date(result.finishedAt).toLocaleString()}`),
						h("div", {}, h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/artifacts` }, "查看 writeup →")),
					)
				: null,
		);

		// pending question card — keyed on the question text so typing in an
		// unchanged card is never interrupted.
		const question = view?.pendingQuestion;
		if (question && askSlot.dataset.question !== question) {
			askSlot.dataset.question = question;
			const answer = h("input", { name: "line", required: true, autocomplete: "off", placeholder: "输入回答…" });
			const form = h(
				"form",
				{ class: "card form pending-question" },
				h("h3", {}, "引擎正在等待回答"),
				h("div", { class: "prompt" }, question),
				h("div", { class: "field" }, h("label", {}, "Answer"), answer),
				h("button", { class: "btn primary", type: "submit" }, "提交回答"),
			);
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				try {
					await post(`/api/runs/${encodeURIComponent(runID)}/console/input`, { line: answer.value.trim() });
					toast("已提交回答");
				} catch (error) {
					toast(error.message, { error: true });
				}
			});
			patch(askSlot, form);
		} else if (!question) {
			delete askSlot.dataset.question;
			patch(askSlot);
		}

		// input enablement follows run state without re-creating the form
		const closed = !!result;
		input.disabled = closed;
		sendBtn.disabled = closed;
		input.placeholder = closed
			? "运行已结束，控制台输入已关闭"
		: "输入提示，选择接收对象后发送；操作命令仍可直接输入";
		renderRoster();
		renderContext();
		if (selectedTree) void loadTree(selectedTree);
	}

	const offFeed = stream.on("*", (event) => {
		activity.addEvent(event);
	});
	// The live history endpoint is backed by persisted live.jsonl, so evidence
	// survives a page reload and remains visible after the run has ended.
	async function loadLive() {
		try {
			const page = await fetchLiveHistory(runID, { limit: 2000 });
			if (disposed) return;
			liveTail = page.tail ?? 0;
			activity.setFrames(page.frames ?? []);
			if (selectedActivity?.record) activity.focusLatestDiscovery();
			liveClose = openLiveStream(runID, liveTail, (frame) => {
				if (frame.seq <= liveTail) return;
				liveTail = frame.seq;
				activity.addFrame(frame);
			});
		} catch {
			// Older servers can still show engine events and blackboard records.
		}
	}
	void loadLive();
	// the panel mirrors the queue: poll on a 5s cadence, refresh immediately on
	// every engine/web "flag" event (pending add, operator accept/reject).
	const offFlag = stream.on("flag", () => refreshFlags());
	const flagTimer = setInterval(refreshFlags, 5000);
	const onShortcut = (event) => {
		if (event.key === "Escape" && document.activeElement === search) {
			search.value = "";
			activity.setQuery("");
			search.blur();
			return;
		}
		if (event.key !== "/" || event.altKey || event.ctrlKey || event.metaKey) return;
		if (["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
		event.preventDefault();
		search.focus();
	};
	document.addEventListener("keydown", onShortcut);
	renderData();
	refreshFlags();

	return {
		onData: renderData,
		unmount: () => {
			disposed = true;
			document.body.classList.remove("workbench-mode");
			document.removeEventListener("keydown", onShortcut);
			offFeed();
			offFlag();
			clearInterval(flagTimer);
			liveClose?.();
			activity.dispose();
		},
	};
}

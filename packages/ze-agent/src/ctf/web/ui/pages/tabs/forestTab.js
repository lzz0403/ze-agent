/**
 * forestTab.js — the forest overview: tree cards, leftover seeds (full
 * content, expandable), manual wake, operator shutdown (F15), live budget
 * editor, and the danger zone.
 * Data regions re-render on refresh; both forms are persistent.
 */

import { h, patch } from "../../lib/dom.js";
import { api, post } from "../../lib/api.js";
import { BUDGET_KEYS } from "../../lib/schema.js";
import { confirmDialog, emptyState, field, sectionTitle, statusPill } from "../../components/kit.js";
import { toast } from "../../components/toast.js";

function treeCard(runID, tree, selected, onSelect) {
	const status = tree.archived ? "archived" : tree.dead ? "dead" : "alive";
	return h(
		"article",
		{ class: `card tree-card st-border-${status}${selected ? " selected" : ""}` },
		h("div", { class: "row" }, h("strong", { class: "mono" }, tree.root), statusPill(status)),
		h("div", { class: "node-title clamp-3", title: tree.seed?.title || tree.seedIdea }, tree.seed?.title || tree.seedIdea),
		tree.seed?.prompt ? h("p", { class: "muted small clamp-3" }, tree.seed.prompt) : null,
		h(
			"div",
			{ class: "row small muted" },
			h("span", {}, `${tree.agents} 代理 · ${tree.records} 记录`),
			h("span", {}, tree.activeAgents > 0 ? `${tree.activeAgents} 运行中` : "无活动代理"),
		),
		h("div", { class: "forest-tree-actions" }, h("button", { class: "btn small", type: "button", onclick: () => onSelect(tree.root) }, "查看摘要"), h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}` }, "打开调查树 →")),
	);
}

function hypothesisCard(runID, item, expandedHypotheses) {
	const expected = item.expectedObservation || "未填写";
	const actual = item.actualObservation || "待观测";
	const details = h("details", { class: "hero-hypothesis-details", open: expandedHypotheses.has(item.tree) }, h("summary", {}, "展开完整结论与证据"), h("div", {}, h("strong", {}, item.title), h("p", {}, `预期：${expected}`), h("p", {}, `实际：${actual}`), h("p", {}, `证据：${item.evidenceRefs?.join(", ") || "暂无"}`)));
	details.addEventListener("toggle", () => {
		if (details.open) expandedHypotheses.add(item.tree);
		else expandedHypotheses.delete(item.tree);
	});
	return h(
		"article",
		{ class: "card hero-hypothesis-card" },
		h("div", { class: "hero-hypothesis-top" }, h("strong", { class: "hero-hypothesis-title", title: item.title }, item.title), statusPill(item.status)),
		h("p", { class: "muted hero-hypothesis-preview" }, expected),
		h("div", { class: "hero-hypothesis-result" }, h("span", { class: "muted" }, "实际"), h("span", { title: actual }, actual)),
		h("div", { class: "hero-hypothesis-footer" }, h("span", { class: "muted" }, `证据 ${item.evidenceRefs?.length || 0}`), h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(item.tree)}` }, `查看 ${item.tree} →`)),
		details,
	);
}

function seedCard(seed, index) {
	return h(
		"details",
		{ class: "seed-card" },
		h("summary", {}, h("span", { class: "seed-index mono" }, `#${index + 1}`), h("span", { class: "seed-title" }, seed.title || "未命名种子")),
		h("p", { class: "muted small" }, seed.prompt || ""),
	);
}

export async function mount(el, ctx) {
	const { runID } = ctx;

	// data regions
	const treesGrid = h("div", { class: "grid cards" });
	const heroSlot = h("div", { class: "seeds-slot" });
	const seedsSlot = h("div", { class: "seeds-slot" });
	const flagSlot = h("div", { class: "flag-slot" });
	const inspector = h("div", { class: "forest-tree-inspector" });
	const filterTabs = h("div", { class: "suite-filter-tabs" });
	const search = h("input", { type: "search", placeholder: "搜索任务树…", "aria-label": "搜索任务树" });
	let filter = "all";
	let selectedRoot = null;
	let inspectorGeneration = 0;
	const expandedHypotheses = new Set();

	function selectTree(root) { selectedRoot = root; renderData(); }

	async function renderInspector(tree) {
		const generation = ++inspectorGeneration;
		if (!tree) { patch(inspector, h("div", { class: "muted small" }, "选择一棵调查树查看详情。")); return; }
		const prompt = tree.seed?.prompt || "";
		const expanded = inspector.querySelector(".forest-inspector-details")?.open && inspector.dataset.root === tree.root;
		inspector.dataset.root = tree.root;
		patch(inspector, h("div", { class: "forest-inspector-head" }, h("span", { class: "mono" }, tree.root), statusPill(tree.archived ? "archived" : tree.dead ? "dead" : "alive")), h("h3", {}, tree.seed?.title || tree.seedIdea), h("p", { class: "muted small forest-inspector-preview" }, prompt), prompt ? h("details", { class: "forest-inspector-details", open: expanded }, h("summary", {}, "查看完整任务说明"), h("p", { class: "muted small" }, prompt)) : null, h("div", { class: "forest-inspector-metrics" }, h("span", {}, `${tree.agents} 代理`), h("span", {}, `${tree.records} 记录`), h("span", {}, `${tree.activeAgents} 活跃`)), h("div", { class: "forest-inspector-agents muted small" }, "正在读取代理…"), h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}` }, "查看完整调查树 →"));
		try {
			const { tree: detail } = await api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}`);
			if (generation !== inspectorGeneration) return;
			const agents = Object.values(detail.agents || {});
			patch(inspector.querySelector(".forest-inspector-agents"), agents.length ? agents.map((agent) => h("a", { class: "forest-inspector-agent", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}/agents/${encodeURIComponent(agent.id)}` }, h("span", { class: "mono" }, agent.id), h("span", {}, detail.tree.records?.[agent.ideaRecord]?.payload?.title || agent.title || agent.name || agent.ideaRecord || "代理"), statusPill(agent.state))) : "暂无代理");
		} catch { if (generation === inspectorGeneration) patch(inspector.querySelector(".forest-inspector-agents"), "代理详情暂不可用"); }
	}

	// persistent wake form
	const wakeInput = h("input", { name: "agentID", placeholder: "t1/a0", required: true, autocomplete: "off" });
	const wakeBtn = h("button", { class: "btn", type: "submit" }, "唤醒代理");
	const wakeForm = h("form", { class: "card form" }, h("h3", {}, "手动唤醒"), field("Agent ID", wakeInput, "唤醒一个 stalled/waiting 代理（同巡逻路径，事件日志标记 manual）。"), wakeBtn);
	wakeForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		wakeBtn.disabled = true;
		try {
			await post(`/api/runs/${encodeURIComponent(runID)}/wake`, { agentID: wakeInput.value.trim() });
			toast(`已排队唤醒 ${wakeInput.value.trim()}`);
		} catch (error) {
			toast(error.message, { error: true });
		} finally {
			wakeBtn.disabled = false;
		}
	});

	// persistent shutdown form (F15: operator kill cascades the subtree)
	const killInput = h("input", { name: "agentID", placeholder: "t1/a0", required: true, autocomplete: "off" });
	const killBtn = h("button", { class: "btn danger", type: "submit" }, "关闭代理");
	const killForm = h(
		"form",
		{ class: "card form" },
		h("h3", {}, "定点关闭"),
		field("Agent ID", killInput, "关闭该代理及其全部后代（级联）；运行中的回合将被中止，可用 revive <recordID> 逐个救回。"),
		killBtn,
	);
	killForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		const agentID = killInput.value.trim();
		if (
			!(await confirmDialog("关闭代理", `关闭 ${agentID} 及其全部后代？运行中的回合将被中止，可用 revive <recordID> 逐个救回。`))
		)
			return;
		killBtn.disabled = true;
		try {
			await post(`/api/runs/${encodeURIComponent(runID)}/kill`, { agentID });
			toast(`已关闭 ${agentID} 及其后代`);
		} catch (error) {
			toast(error.message, { error: true });
		} finally {
			killBtn.disabled = false;
		}
	});

	// persistent budget form (populated once from the first forest load)
	const budgetInputs = new Map();
	const budgetGrid = h("div", { class: "budget-grid" });
	for (const [key, label] of BUDGET_KEYS) {
		const input = h("input", { name: key, type: "number", min: "1", required: true });
		budgetInputs.set(key, input);
		budgetGrid.append(field(label, input, key));
	}
	const budgetBtn = h("button", { class: "btn", type: "submit" }, "应用预算");
	const budgetForm = h(
		"form",
		{ class: "card form" },
		h("h3", {}, "实时预算"),
		h("p", { class: "muted small" }, "引擎在下一次 spawn 决策时采纳（§9）。数值为当前生效值。"),
		budgetGrid,
		budgetBtn,
	);
	let budgetsFilled = false;
	budgetForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		const body = {};
		for (const [key, input] of budgetInputs) body[key] = Number(input.value);
		budgetBtn.disabled = true;
		try {
			const result = await post(`/api/runs/${encodeURIComponent(runID)}/budgets`, body);
			toast("预算已更新");
			if (result.budgets) fillBudgets(result.budgets);
		} catch (error) {
			toast(error.message, { error: true });
		} finally {
			budgetBtn.disabled = false;
		}
	});
	function fillBudgets(budgets) {
		for (const [key, input] of budgetInputs) {
			if (budgets[key] !== undefined) input.value = budgets[key];
		}
		budgetsFilled = true;
	}

	// danger zone
	const abortBtn = h(
		"button",
		{
			class: "btn danger",
			type: "button",
			onclick: async () => {
				if (!(await confirmDialog("中止运行", "立即终止调度并中止所有正在运行的代理？该操作不可撤销。"))) return;
				try {
					await post(`/api/runs/${encodeURIComponent(runID)}/abort`);
					toast("运行已中止");
				} catch (error) {
					toast(error.message, { error: true });
				}
			},
		},
		"中止运行",
	);
	const dangerZone = h(
		"div",
		{ class: "card danger-zone" },
		h("h3", {}, "Danger zone"),
		h("p", { class: "muted small" }, "立即终止调度并中止所有正在运行的代理。"),
		abortBtn,
	);

	el.append(
		h(
			"div",
			{ class: "forest-tab" },
			flagSlot,
			heroSlot,
			h("div", { class: "forest-head" }, h("div", {}, h("h2", {}, "任务森林"), h("p", { class: "muted small" }, "管理运行中的调查树、候选任务与资源。")), search),
			filterTabs,
			h(
				"div",
				{ class: "split" },
				h(
					"section",
					{},
					sectionTitle("调查树", h("span", { class: "muted small" }, "选择摘要或打开完整调查树")),
					treesGrid,
					seedsSlot,
				),
				h("aside", { class: "stack forest-operator" }, inspector, h("details", { class: "forest-operator-controls" }, h("summary", {}, "运行控制与预算"), h("div", { class: "stack" }, wakeForm, killForm, budgetForm, dangerZone))),
			),
		),
	);

	function renderData() {
		const forest = ctx.forest;
		if (!forest) return;
		const hypotheses = forest.hero?.hypotheses || [];
		patch(heroSlot, hypotheses.length ? h("section", { class: "stack" }, sectionTitle("HERO-GoT 假设对照", h("span", { class: "muted small" }, `证据修订 ${forest.hero.revision}`)), h("div", { class: "grid cards hero-hypothesis-grid" }, hypotheses.map((item) => hypothesisCard(runID, item, expandedHypotheses)))) : forest.solverStage === "solo" ? h("div", { class: "card" }, h("strong", {}, "主 agent 独立解题中"), h("p", { class: "muted small" }, "主 agent 正在直接侦察、验证与利用；只有它明确提交无可行下一步后，才会进入 HERO-GoT。")) : null);
		const trees = forest.trees || [];
		if (!selectedRoot || !trees.some((tree) => tree.root === selectedRoot)) selectedRoot = trees[0]?.root || null;
		patch(filterTabs, [["all", "全部", trees.length], ["alive", "活跃", trees.filter((tree) => !tree.dead && !tree.archived).length], ["archived", "已归档", trees.filter((tree) => tree.archived).length], ["dead", "已停止", trees.filter((tree) => tree.dead).length]].map(([key, label, count]) => h("button", { class: `suite-filter-tab${filter === key ? " active" : ""}`, type: "button", onclick: () => { filter = key; renderData(); } }, label, h("span", { class: "mono" }, String(count)))));
		const query = search.value.trim().toLowerCase();
		const visible = trees.filter((tree) => (filter === "all" || (filter === "alive" && !tree.dead && !tree.archived) || (filter === "dead" && tree.dead) || (filter === "archived" && tree.archived)) && (!query || tree.root.toLowerCase().includes(query) || (tree.seed?.title || tree.seedIdea || "").toLowerCase().includes(query)));
		patch(
			treesGrid,
			visible.length ? visible.map((tree) => treeCard(runID, tree, tree.root === selectedRoot, selectTree)) : emptyState(trees.length ? "没有匹配的调查树" : "等待主代理种下第一棵树…"),
		);
		void renderInspector(trees.find((tree) => tree.root === selectedRoot));
		const seeds = forest.leftoverSeeds || [];
		patch(
			seedsSlot,
			seeds.length
				? h("div", {}, sectionTitle(`剩余种子 (${seeds.length})`, h("span", { class: "muted small" }, "主代理可在后续巡逻中补种")), h("div", { class: "stack" }, seeds.map(seedCard)))
				: null,
		);
		if (!budgetsFilled && forest.budgets) fillBudgets(forest.budgets);
		const active = ctx.consoleView?.active ?? false;
		wakeInput.disabled = !active;
		wakeBtn.disabled = !active;
		killInput.disabled = !active;
		killBtn.disabled = !active;
		budgetBtn.disabled = !active;
		abortBtn.disabled = !active;
	}

	renderData();
	search.addEventListener("input", renderData);
	return { onData: renderData };
}

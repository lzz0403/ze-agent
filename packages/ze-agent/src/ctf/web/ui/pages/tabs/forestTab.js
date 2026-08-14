/**
 * forestTab.js — the forest overview: tree cards, leftover seeds (full
 * content, expandable), manual wake, operator shutdown (F15), live budget
 * editor, and the danger zone.
 * Data regions re-render on refresh; both forms are persistent.
 */

import { h, patch } from "../../lib/dom.js";
import { post } from "../../lib/api.js";
import { BUDGET_KEYS } from "../../lib/schema.js";
import { confirmDialog, emptyState, field, sectionTitle, statusPill } from "../../components/kit.js";
import { toast } from "../../components/toast.js";

function treeCard(runID, tree) {
	const status = tree.archived ? "archived" : tree.dead ? "dead" : "alive";
	return h(
		"a",
		{ class: `card tree-card st-border-${status}`, href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}` },
		h("div", { class: "row" }, h("strong", { class: "mono" }, tree.root), statusPill(status)),
		h("div", { class: "node-title" }, tree.seed?.title || tree.seedIdea),
		tree.seed?.prompt ? h("p", { class: "muted small clamp-3" }, tree.seed.prompt) : null,
		h(
			"div",
			{ class: "row small muted" },
			h("span", {}, `${tree.agents} 代理 · ${tree.records} 记录`),
			h("span", {}, tree.activeAgents > 0 ? `${tree.activeAgents} 运行中` : "无活动代理"),
		),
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
	const seedsSlot = h("div", { class: "seeds-slot" });
	const flagSlot = h("div", { class: "flag-slot" });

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
			h(
				"div",
				{ class: "split" },
				h(
					"section",
					{},
					sectionTitle("森林", h("span", { class: "muted small" }, "点击树卡进入树详情")),
					treesGrid,
					seedsSlot,
				),
				h("aside", { class: "stack sticky" }, wakeForm, killForm, budgetForm, dangerZone),
			),
		),
	);

	function renderData() {
		const forest = ctx.forest;
		if (!forest) return;
		const trees = forest.trees || [];
		patch(
			treesGrid,
			trees.length ? trees.map((tree) => treeCard(runID, tree)) : emptyState("等待主代理种下第一棵树…"),
		);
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
	return { onData: renderData };
}

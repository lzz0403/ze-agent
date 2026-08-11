/**
 * launch.js — the §13.9 launch wizard. The validated form IS the intake:
 * category/description/optional target/scope/constraints + overrides → POST /api/runs.
 * Shows the live run-slot usage so the cap is visible before submission.
 */

import { h, patch } from "../lib/dom.js";
import { post } from "../lib/api.js";
import { getState, subscribe } from "../lib/store.js";
import { BUDGET_KEYS, MODEL_FIELDS } from "../lib/schema.js";
import { field, problemList, sectionTitle } from "../components/kit.js";
import { toast } from "../components/toast.js";

export async function mount(el) {
	const problems = h("div", { class: "problems-slot" });
	const slotsNote = h("div", { class: "slots-note" });

	const category = h(
		"select",
		{ name: "category", required: true },
		...["web", "pwn", "re", "crypto", "misc", "pentest"].map((value) => h("option", { value }, value)),
	);
	const description = h("textarea", {
		name: "description",
		required: true,
		rows: "6",
		placeholder: "题目描述、附件路径、Flag 格式及已知条件",
	});
	const target = h("input", { name: "target", placeholder: "可选，例如 http://localhost:3000 或 tcp://host:port", autocomplete: "off" });
	const scope = h("input", { name: "scope", placeholder: "api.example.com, static.example.com", autocomplete: "off" });
	const constraints = h("input", { name: "constraints", placeholder: "仅被动扫描, 禁止暴力破解", autocomplete: "off" });
	const flagTemplate = h("input", { name: "flagTemplate", placeholder: "例如 flag\\{[0-9a-f]{32}\\}", autocomplete: "off" });
	// F13: operator-confirmed flag slots; pentest pre-fills 3 (editable).
	const flagCount = h("input", { name: "flagCount", type: "number", min: "1", max: "32", value: "1" });

	const budgetFields = BUDGET_KEYS.map(([key, label]) => {
		const input = h("input", { name: `budget:${key}`, type: "number", min: "1", placeholder: "不覆盖" });
		return { key, input, el: field(`${label}`, input, key) };
	});
	const budgetInputs = budgetFields.map((entry) => entry.el);
	// F14: pentest campaigns pre-fill forest-scale budgets (still editable);
	// fields the operator already typed into are never overwritten.
	const PENTEST_BUDGET_PRESET = { maxTrees: "6", maxDepth: "6", maxConcurrentAgents: "4" };
	category.addEventListener("change", () => {
		if (category.value !== "pentest") return;
		if (flagCount.value === "1") flagCount.value = "3";
		for (const { key, input } of budgetFields) {
			if (PENTEST_BUDGET_PRESET[key] !== undefined && input.value.trim() === "") input.value = PENTEST_BUDGET_PRESET[key];
		}
	});

	const modelInputs = MODEL_FIELDS.map(([key, label]) =>
		field(label, h("input", { name: `model:${key}`, placeholder: "留空沿用配置", autocomplete: "off" })),
	);

	const submit = h("button", { class: "btn primary", type: "submit" }, "启动运行");

	const form = h(
		"form",
		{ class: "card form" },
		h("h3", {}, "启动向导"),
		field("方向（必填）", category),
		field("描述（必填）", description, "Main Agent 将先据此读取文件并执行初步侦查。"),
		field("Target（可空）", target, "填写时必须是已授权靶标；留空表示本地题目。"),
		field("Scope（逗号分隔，可空）", scope),
		field("Constraints（逗号分隔，可空）", constraints),
		field("Flag 模板 (regex，可选)", flagTemplate, "候选 flag 必须全串匹配该正则，否则确定性闸门自动拒绝。"),
		field("Flag 槽位数（1–32）", flagCount, "大于 1 时森林维护 flag1..flagN 槽位：每次确认只填一槽，全部槽位被确认后运行才结束。pentest 方向预填 3，并预填 maxTrees 6 / maxDepth 6 / 并发 4（均可改）。"),
		sectionTitle("Budget overrides", h("span", { class: "muted small" }, "留空 = 不覆盖")),
		h("div", { class: "budget-grid" }, budgetInputs),
		sectionTitle("Role model overrides", h("span", { class: "muted small" }, "留空 = 沿用配置")),
		h("div", { class: "budget-grid" }, modelInputs),
		problems,
		submit,
	);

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
					h("div", { class: "eyebrow" }, "Launch wizard"),
					h("h2", {}, "启动运行"),
					h("p", { class: "subtitle" }, "通过向导提交一次新的 CTF 运行；表单校验即接入确认。"),
				),
				slotsNote,
			),
			h(
				"div",
				{ class: "split" },
				h("section", {}, form),
				h(
					"aside",
					{ class: "stack sticky" },
					h(
						"div",
						{ class: "card" },
						h("h3", {}, "说明"),
						h("p", { class: "muted small" }, "启动后引擎会先创建运行目录，由主代理生成种子并开始种树。并发上限由 maxConcurrentRuns 控制；达到上限或没有可用模型时，启动会被拒绝并逐条列出原因。"),
						h("p", { class: "muted small" }, "启动成功后自动跳转到新运行的控制台，可实时观察事件流并发送控制台指令。"),
					),
				),
			),
		),
	);

	const renderSlots = (state) => {
		const max = state.settings?.config?.maxConcurrentRuns ?? 2;
		const active = state.runs.filter((run) => run.active).length;
		const full = active >= max;
		patch(
			slotsNote,
			h("span", { class: `pill ${full ? "st-failed" : "st-active"}` }, `运行槽 ${active}/${max}${full ? " · 已满" : ""}`),
		);
		submit.disabled = full;
		submit.textContent = full ? "运行槽已满" : "启动运行";
	};
	const unsubscribe = subscribe(renderSlots);
	renderSlots(getState());

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const list = (input) => input.value.split(",").map((item) => item.trim()).filter(Boolean);
		const body = { category: category.value, description: description.value.trim() };
		if (target.value.trim()) body.target = target.value.trim();
		if (list(scope).length) body.scope = list(scope);
		if (list(constraints).length) body.constraints = list(constraints);
		if (flagTemplate.value.trim()) body.flagTemplate = flagTemplate.value.trim();
		if (flagCount.value.trim()) body.flagCount = Number(flagCount.value);
		const budgets = {};
		for (const [key] of BUDGET_KEYS) {
			const input = form.querySelector(`[name="budget:${key}"]`);
			if (input.value.trim()) budgets[key] = Number(input.value);
		}
		if (Object.keys(budgets).length) body.budgets = budgets;
		for (const [key] of MODEL_FIELDS) {
			const input = form.querySelector(`[name="model:${key}"]`);
			if (input.value.trim()) body[key] = input.value.trim();
		}
		submit.disabled = true;
		patch(problems);
		try {
			const result = await post("/api/runs", body);
			toast(`运行已启动：${result.runID}`);
			location.hash = `#/runs/${encodeURIComponent(result.runID)}/console`;
		} catch (error) {
			patch(problems, problemList(error.problems) ?? h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
			toast(error.message, { error: true });
			submit.disabled = false;
		}
	});

	return () => unsubscribe();
}

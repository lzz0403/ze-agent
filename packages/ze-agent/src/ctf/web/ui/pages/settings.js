/**
 * settings.js — ze-agent.json CRUD with the full problem list on rejection,
 * plus the user skill library. The token field is an explicit tri-state
 * (keep / replace / remove) so a save can never silently drop it.
 */

import { h, patch } from "../lib/dom.js";
import { api, put } from "../lib/api.js";
import { BUDGET_KEYS, MODEL_FIELDS } from "../lib/schema.js";
import { emptyState, field, problemList, sectionTitle } from "../components/kit.js";
import { toast } from "../components/toast.js";
import { refreshRuns } from "../app.js";

function textField(key, label, value, { type = "text", hint = "" } = {}) {
	return field(label, h("input", { name: key, type, value: value ?? "", autocomplete: "off" }), hint);
}

function numField(key, label, value, hint) {
	return field(label, h("input", { name: key, type: "number", min: "1", value: value ?? "" }), hint ?? key);
}

export async function mount(el) {
	const container = h("div", { class: "page" }, h("div", { class: "empty" }, "加载中…"));
	el.append(container);

	let data;
	try {
		data = await api("/api/settings");
	} catch (error) {
		patch(container, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
		return () => {};
	}
	const config = data.config || {};

	// --- skills library (right rail) ---------------------------------------
	const skillsSlot = h("div", { class: "stack" });
	api("/api/skills")
		.then((skillsData) => {
			const skills = skillsData.skills || [];
			patch(
				skillsSlot,
				(skillsData.diagnostics || []).length
					? h("div", { class: "problems" }, skillsData.diagnostics.map((line) => h("div", { class: "problem" }, line)))
					: null,
				skills.length
					? skills.map((skill) => {
							const body = h("pre", { class: "skill-body mono small" }, "展开加载…");
							const node = h(
								"details",
								{ class: "skill" },
								h("summary", {}, h("strong", {}, skill.name), " ", h("span", { class: "muted small" }, skill.description || "")),
								body,
							);
							node.addEventListener("toggle", async () => {
								if (!node.open || node.dataset.loaded) return;
								node.dataset.loaded = "1";
								try {
									const full = await api(`/api/skills/${encodeURIComponent(skill.name)}`);
									body.textContent = full.content;
								} catch (error) {
									body.textContent = `加载失败：${error.message}`;
								}
							});
							return node;
						})
					: emptyState("未发现用户技能。"),
			);
		})
		.catch(() => patch(skillsSlot, emptyState("技能库不可用（supervisor 未提供 skills API）。")));

	// --- token tri-state -----------------------------------------------------
	const tokenMode = { current: config.token !== undefined ? "keep" : "set" };
	const tokenInput = h("input", { name: "token", type: "password", autocomplete: "off", placeholder: "输入新 token" });
	const tokenRadios = h(
		"div",
		{ class: "radio-row" },
		[
			["keep", "保持不变", config.token === undefined],
			["set", "设置新值", false],
			["remove", "从配置删除", config.token === undefined],
		].map(([value, label, hidden]) =>
			h(
				"label",
				{ class: `radio${hidden ? " hidden" : ""}` },
				h("input", {
					type: "radio",
					name: "token-mode",
					value,
					...(tokenMode.current === value ? { checked: true } : {}),
					onchange: () => {
						tokenMode.current = value;
						tokenInput.disabled = value !== "set";
					},
				}),
				label,
			),
		),
	);
	tokenInput.disabled = tokenMode.current !== "set";

	// --- wire protocol select -------------------------------------------------
	const apiSelect = h(
		"select",
		{ name: "api" },
		[
			["anthropic", "anthropic 兼容（messages）"],
			["openai", "openai 兼容（chat/completions）"],
		].map(([value, label]) => h("option", { value }, label)),
	);
	apiSelect.value = config.api ?? "anthropic";
	const baseUrlModeSelect = h(
		"select",
		{ name: "baseUrlMode" },
		[
			["base", "基础 URL（由协议自动追加请求路径）"],
			["exact", "完整请求 URL（不追加任何后缀）"],
		].map(([value, label]) => h("option", { value }, label)),
	);
	baseUrlModeSelect.value = config.baseUrlMode ?? "base";
	const modeSelect = h("select", { name: "mode" }, h("option", { value: "normal" }, "普通模式"), h("option", { value: "platform" }, "混合平台模式"));
	modeSelect.value = config.mode ?? (config.platform ? "platform" : "normal");
	const normalSettings = h("div", { class: "stack" },
		sectionTitle("模型与 API"),
		MODEL_FIELDS.map(([key, label]) => textField(key, label, config[key])),
		textField("baseUrl", "Base URL", config.baseUrl),
		field("URL 模式", baseUrlModeSelect, "完整请求 URL 不追加协议后缀；基础 URL 由协议追加标准路径。"),
		field("协议", apiSelect, "anthropic messages 或 openai chat/completions 兼容协议。"),
		field("Token", h("div", { class: "stack" }, tokenRadios, tokenInput), "token 优先于 credentials。"),
		textField("credentials", "Credentials 文件路径", config.credentials, "JSON 文件，内含 access_token。"),
	);
	const platformSettings = h("div", { class: "card stack" }, h("strong", {}, "混合平台配置已迁移"), h("div", { class: "muted" }, "Platform Skill、平台连接、平台模型和 Campaign 控制统一在“混合赛题”页面管理。"), h("a", { class: "btn primary", href: "#/platform" }, "打开混合赛题设置"));
	const updateMode = () => {
		normalSettings.hidden = modeSelect.value !== "normal";
		platformSettings.hidden = modeSelect.value !== "platform";
	};
	modeSelect.addEventListener("change", updateMode);
	updateMode();

	// --- form -----------------------------------------------------------------
	const problems = h("div", { class: "problems-slot" });
	const form = h(
		"form",
		{ class: "card form" },
		h("h3", {}, "配置文件"),
		h("div", { class: "row small" }, h("span", { class: "muted" }, "路径"), h("span", { class: "mono small" }, data.path)),
		h("div", { class: "row small" }, h("span", { class: "muted" }, "状态"), h("span", {}, data.exists ? "已存在" : "尚未创建（保存时将新建）")),
		problemList(data.problems),
		field("运行模式", modeSelect, "普通模式用于单题/渗透任务；混合平台模式用于自动获取和调度整个平台题目。"),
		normalSettings,
		platformSettings,
		sectionTitle("预算（§9）", h("span", { class: "muted small" }, "留空表示不写入该键")),
		h("div", { class: "budget-grid" }, BUDGET_KEYS.map(([key, label]) => numField(key, label, config.budgets?.[key]))),
		sectionTitle("其他"),
		h("div", { class: "budget-grid" }, numField("webPort", "webPort", config.webPort), numField("maxConcurrentRuns", "maxConcurrentRuns", config.maxConcurrentRuns)),
		problems,
		h("button", { class: "btn primary", type: "submit" }, "保存设置"),
	);

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const values = Object.fromEntries(new FormData(form));
		const doc = structuredClone(config);
		doc.mode = values.mode === "platform" ? "platform" : "normal";
		for (const [key] of MODEL_FIELDS) if (values[key]?.trim()) doc[key] = values[key].trim();
		if (values.baseUrl?.trim()) doc.baseUrl = values.baseUrl.trim();
		if (values.baseUrlMode === "exact") doc.baseUrlMode = "exact";
		// "anthropic" is the default — omit it to keep the config file clean
		// (and to drop a previously saved "openai" when switching back).
		if (values.api === "openai") doc.api = "openai";
		if (values.credentials?.trim()) doc.credentials = values.credentials.trim();
		if (tokenMode.current === "set" && tokenInput.value.trim()) doc.token = tokenInput.value.trim();
		// tokenMode "remove": key absent → dropped; "keep": carry the old value back.
		if (tokenMode.current === "keep" && config.token !== undefined) doc.token = config.token;
		const budgets = {};
		for (const [key] of BUDGET_KEYS) if (values[key]?.trim()) budgets[key] = Number(values[key]);
		if (Object.keys(budgets).length) doc.budgets = budgets;
		for (const key of ["webPort", "maxConcurrentRuns"]) if (values[key]?.trim()) doc[key] = Number(values[key]);
		patch(problems);
		try {
			const result = await put("/api/settings", doc);
			toast(`设置已保存：${result.path}`);
			refreshRuns();
		} catch (error) {
			patch(problems, problemList(error.problems) ?? h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
			toast(error.message, { error: true });
		}
	});

	patch(
		container,
		h(
			"header",
			{ class: "topbar" },
			h("div", {}, h("div", { class: "eyebrow" }, "Settings"), h("h2", {}, "设置"), h("p", { class: "subtitle" }, "查看并编辑 ze-agent.json；保存为整体替换（token 按所选模式处理），写入前经完整校验。")),
		),
		h("div", { class: "split" }, h("section", {}, form), h("aside", { class: "stack sticky" }, h("div", { class: "card" }, h("h3", {}, "普通技能库"), skillsSlot))),
	);

	return () => {};
}

/**
 * settings.js — ze-agent.json CRUD with the full problem list on rejection,
 * plus the user skill library. The token field is an explicit tri-state
 * (keep / replace / remove) so a save can never silently drop it.
 */

import { h, patch } from "../lib/dom.js";
import { api, post, put } from "../lib/api.js";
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
	const platformSkillFile = h("input", { type: "file", accept: ".md,text/markdown" });
	const importPlatformSkill = h("button", { class: "btn", type: "button" }, "导入平台 Skill");
	importPlatformSkill.addEventListener("click", async () => {
		const file = platformSkillFile.files?.[0];
		if (!file) return toast("请选择 SKILL.md", { error: true });
		try {
			const result = await post("/api/skills/import", { content: await file.text() });
			toast(`平台 Skill 已导入：${result.name}`);
		} catch (error) { toast(error.message, { error: true }); }
	});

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
	const platformApiSelect = h("select", { name: "platformApi" },
		[["anthropic", "anthropic 类请求/响应"], ["openai", "openai 类请求/响应"]].map(([value, label]) => h("option", { value }, label)),
	);
	platformApiSelect.value = config.platformModel?.api ?? "anthropic";
	const platformAdapterSelect = h("select", { name: "platformAdapter" },
		[["dasctf", "DASCTF 现有适配器"], ["skill", "通用 Platform Skill"], ["compare", "DASCTF + Skill 对比"]].map(([value, label]) => h("option", { value }, label)),
	);
	platformAdapterSelect.value = config.platform?.adapter ?? "dasctf";
	const platformBaseUrlModeSelect = h("select", { name: "platformBaseUrlMode" },
		[["base", "基础 URL"], ["exact", "完整请求 URL"]].map(([value, label]) => h("option", { value }, label)),
	);
	platformBaseUrlModeSelect.value = config.platformModel?.baseUrlMode ?? "exact";

	// --- form -----------------------------------------------------------------
	const problems = h("div", { class: "problems-slot" });
	const form = h(
		"form",
		{ class: "card form" },
		h("h3", {}, "配置文件"),
		h("div", { class: "row small" }, h("span", { class: "muted" }, "路径"), h("span", { class: "mono small" }, data.path)),
		h("div", { class: "row small" }, h("span", { class: "muted" }, "状态"), h("span", {}, data.exists ? "已存在" : "尚未创建（保存时将新建）")),
		problemList(data.problems),
		sectionTitle("模型与 API"),
		MODEL_FIELDS.map(([key, label]) => textField(key, label, config[key])),
		textField("baseUrl", "Base URL", config.baseUrl),
		field(
			"URL 模式",
			baseUrlModeSelect,
			"选择“完整请求 URL”时，系统仍按下方协议生成请求体和解析响应，但最终请求会直接发送到 Base URL，不拼接 /v1/messages 或 /chat/completions。",
		),
		field("协议", apiSelect, "自定义端点的线协议：anthropic 兼容（默认，如 Kimi coding 端点）或 openai 兼容（DeepSeek/OpenRouter/vLLM/OneAPI 等）。"),
		field("Token", h("div", { class: "stack" }, tokenRadios, tokenInput), "token 优先于 credentials；当前已配置时可保持不变、设置新值或删除。"),
		textField("credentials", "Credentials 文件路径", config.credentials, "JSON 文件，内含 access_token。"),
		sectionTitle("混合赛题平台"),
		field("平台适配方式", platformAdapterSelect, "compare 保留 DASCTF 主执行，并用通用 Skill 做影子读取和差异报告。"),
		textField("platformSkill", "平台 Skill 名称", config.platform?.skill, "skill/compare 模式必填。"),
		textField("platformServerHost", "Server Host", config.platform?.serverHost, "平台根地址；Agent API 路径由协调器固定追加。"),
		textField("platformAccessKey", "AccessKey", "", { type: "password", hint: config.platform?.accessKey ? "留空保持当前 AccessKey。" : "仅协调器持有，不会写入题目运行。" }),
		numField("platformPollIntervalSec", "轮询间隔（秒）", config.platform?.pollIntervalSec ?? 30),
		numField("platformManualReviewRemainingAttempts", "人工确认阈值", config.platform?.manualReviewRemainingAttempts ?? 5, "平台剩余提交次数小于或等于此值时暂停自动提交；0 表示只在最后一次前确认。"),
		field("自动启动题目环境", h("input", { name: "platformAutoStart", type: "checkbox", checked: config.platform?.autoStartEnvironments !== false }), "需要初始化的题目将由协调器启动，题目 Agent 不接触平台接口。"),
		sectionTitle("平台专用模型网关"),
		textField("platformModel", "模型", config.platformModel?.model, "由用户配置，不再强制 k3-256k。"),
		textField("platformBaseUrl", "Gateway URL", config.platformModel?.baseUrl, "可使用基础 URL 或完整请求 URL。"),
		field("URL 模式", platformBaseUrlModeSelect, "exact 不追加后缀；base 根据协议追加标准路径。"),
		field("请求协议", platformApiSelect, "控制请求体与响应解析格式。"),
		textField("platformToken", "模型 API Key", "", { type: "password", hint: config.platformModel?.token ? "留空保持当前 API Key。" : "可改用 credentials。" }),
		textField("platformCredentials", "Credentials 文件", config.platformModel?.credentials, "与 token 二选一。"),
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
		const doc = {};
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
		if (values.platformServerHost?.trim()) {
			doc.platform = {
				serverHost: values.platformServerHost.trim(),
				accessKey: values.platformAccessKey?.trim() || config.platform?.accessKey || "",
				adapter: values.platformAdapter || "dasctf",
				...(values.platformSkill?.trim() ? { skill: values.platformSkill.trim() } : {}),
				pollIntervalSec: Number(values.platformPollIntervalSec || 30),
				autoStartEnvironments: values.platformAutoStart === "on",
				manualReviewRemainingAttempts: Number(values.platformManualReviewRemainingAttempts || 0),
			};
		}
		if (values.platformBaseUrl?.trim() && values.platformModel?.trim()) {
			doc.platformModel = {
				model: values.platformModel.trim(),
				baseUrl: values.platformBaseUrl.trim(),
				baseUrlMode: values.platformBaseUrlMode === "base" ? "base" : "exact",
				api: values.platformApi === "openai" ? "openai" : "anthropic",
				...(values.platformToken?.trim() || config.platformModel?.token ? { token: values.platformToken?.trim() || config.platformModel?.token } : {}),
				...(values.platformCredentials?.trim() || config.platformModel?.credentials ? { credentials: values.platformCredentials?.trim() || config.platformModel?.credentials } : {}),
			};
		}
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
		h("div", { class: "split" }, h("section", {}, form), h("aside", { class: "stack sticky" }, h("div", { class: "card" }, h("h3", {}, "技能库"), platformSkillFile, importPlatformSkill, skillsSlot))),
	);

	return () => {};
}

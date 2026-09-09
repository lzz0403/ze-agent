/**
 * settings.js — 分类设置页（仿 dsh 设置）：左侧分类导航 + 右侧设置行
 * （label + 描述在左，控件在右，行间 1px 细线）。
 *
 * 分类：通用 / 模型与 API / 预算 / 平台（混合平台接入，自原「混合赛题」页
 * 并入：Platform Skill 导入与生成、平台连接、平台专用模型网关）/ 技能库。
 *
 * 保存仍是 ze-agent.json 整体替换（PUT /api/settings）：token 三态
 * （keep/replace/remove），平台 AccessKey/API Key 留空保持现值，
 * 写入前经完整校验。
 */

import { h, patch } from "../lib/dom.js";
import { api, del, post, put } from "../lib/api.js";
import { BUDGET_KEYS, MODEL_FIELDS } from "../lib/schema.js";
import { emptyState, field, problemList } from "../components/kit.js";
import { toast } from "../components/toast.js";
import { refreshRuns } from "../app.js";

function textInput(name, value = "", type = "text") {
	return h("input", { name, value: value ?? "", type, autocomplete: "off" });
}

function selectInput(name, options, value) {
	const control = h("select", { name }, options.map(([key, label]) => h("option", { value: key }, label)));
	control.value = value;
	return control;
}

/** dsh 式设置行：左 label(14/22) + desc(12/18 灰)，右控件。 */
function row(label, desc, control) {
	return h(
		"div",
		{ class: "settings-row" },
		h("div", { class: "settings-row-text" }, h("div", { class: "settings-row-label" }, label), desc ? h("div", { class: "settings-row-desc" }, desc) : null),
		h("div", { class: "settings-row-ctrl" }, control),
	);
}

export async function mount(el) {
	const container = h("div", { class: "page" }, h("div", { class: "empty" }, "加载中…"));
	el.append(container);

	let settingsData;
	let skillsData;
	let workerData;
	try {
		[settingsData, skillsData, workerData] = await Promise.all([
			api("/api/settings"),
			api("/api/skills"),
			// 409 when the supervisor runs without a worker manager (F6 posture)
			api("/api/worker").catch(() => undefined),
		]);
	} catch (error) {
		patch(container, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
		return () => {};
	}
	let config = settingsData.config || {};
	const skills = skillsData.skills || [];

	// --- token tri-state -------------------------------------------------------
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

	// --- 通用 -------------------------------------------------------------------
	const workerStatusSlot = h("div", { class: "settings-block" });
	const renderWorkerStatus = (data) => {
		if (!data) return patch(workerStatusSlot, h("div", { class: "small muted" }, "worker 状态不可用（当前服务未挂载工具 worker 管理器）。"));
		const workers = data.workers || [];
		const on = data.enabled === true;
		patch(
			workerStatusSlot,
			h(
				"div",
				{},
				h(
					"div",
					{ class: "row" },
					h("span", { class: "pill" }, on ? "已开启" : "已关闭"),
					h(
						"span",
						{ class: `small ${data.effective === "docker" ? "" : "muted"}` },
						`当前：${data.effective === "docker" ? "Docker 工具容器" : "内置执行"} · ${data.detail}`,
					),
				),
				h("div", { class: "small muted" }, `镜像：${data.image}`),
				workers.length
					? h(
							"div",
							{ class: "small muted" },
							workers.map((worker) =>
								h(
									"div",
									{},
									`· ${worker.kind}${worker.containerId ? ` (${worker.containerId})` : ""} — ${worker.workdir ?? ""}：${worker.detail}${worker.available ? "" : "（不可用）"}`,
								),
							),
						)
					: h(
							"div",
							{ class: "small muted" },
							on
								? "暂无活跃 worker（首次执行 bash 时按需创建容器）。"
								: "Worker 已关闭 — bash 在宿主机执行，没有容器里的安全工具链。",
						),
			),
		);
	};
	renderWorkerStatus(workerData);
	const workerControlButton = (label, action, done, title) => {
		const button = h("button", { class: "btn small", type: "button", title }, label);
		button.addEventListener("click", async () => {
			button.disabled = true;
			try {
				workerData = await post("/api/worker/control", { action });
				renderWorkerStatus(workerData);
				// 开关已即时写入 ze-agent.json；同步本地快照，避免「保存设置」回写旧 mode。
				config.toolWorker = { ...(config.toolWorker ?? {}), mode: workerData.mode };
				toast(done);
			} catch (error) {
				toast(error.message, { error: true });
			} finally {
				button.disabled = false;
			}
		});
		return button;
	};
	const workerButtons = h(
		"div",
		{ class: "settings-btn-row" },
		workerControlButton("启动", "start", "Docker worker 已启动", "开启并预热工具容器（写入配置，重启服务后保持开启）"),
		workerControlButton("关闭", "stop", "Docker worker 已关闭", "关闭并停掉所有工具容器（写入配置，bash 回退宿主机）"),
		workerControlButton("重启", "restart", "Docker worker 已重启", "停掉所有工具容器并重新探测、预热（不改配置）"),
	);
	const generalPanel = h(
		"div",
		{ class: "settings-panel" },
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "配置文件"),
			row("路径", "", h("span", { class: "mono small" }, settingsData.path)),
			row("状态", "", h("span", {}, settingsData.exists ? "已存在" : "尚未创建（保存时将新建）")),
		),
		problemList(settingsData.problems),
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "控制面"),
			row("Web 端口", "控制面 web 服务监听端口。", h("input", { name: "webPort", type: "number", min: "1", value: config.webPort ?? "" })),
			row("最大并发运行", "同时保持活跃的运行数量上限。", h("input", { name: "maxConcurrentRuns", type: "number", min: "1", value: config.maxConcurrentRuns ?? "" })),
		),
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "工具 Worker"),
			row(
				"Worker 开关",
				"只有开启后，对话和解题运行的 bash 才会走 Docker 工具容器（含 nmap 等安全工具链）；关闭立即停掉所有容器。启动/关闭会写入配置文件。",
				workerButtons,
			),
			row("Worker 镜像", "工具容器使用的镜像，留空默认 ze-agent-attack:latest；改动保存后点「重启」生效。", textInput("toolWorkerImage", config.toolWorker?.image ?? "")),
			workerStatusSlot,
		),
	);

	// --- 模型与 API ---------------------------------------------------------------
	const apiSelect = selectInput(
		"api",
		[
			["anthropic", "anthropic 兼容（messages）"],
			["openai", "openai 兼容（chat/completions）"],
		],
		config.api ?? "anthropic",
	);
	const baseUrlModeSelect = selectInput(
		"baseUrlMode",
		[
			["base", "基础 URL（由协议自动追加请求路径）"],
			["exact", "完整请求 URL（不追加任何后缀）"],
		],
		config.baseUrlMode ?? "base",
	);
	const modelPanel = h(
		"div",
		{ class: "settings-panel" },
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "角色模型"),
			MODEL_FIELDS.map(([key, label]) => row(label, key === "model" ? "未单独设置时各角色沿用该模型。" : "", textInput(key, config[key]))),
		),
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "网关与凭据"),
			row("Base URL", "", textInput("baseUrl", config.baseUrl)),
			row("URL 模式", "完整请求 URL 不追加协议后缀；基础 URL 由协议追加标准路径。", baseUrlModeSelect),
			row("协议", "anthropic messages 或 openai chat/completions 兼容协议。", apiSelect),
			row("Token", "token 优先于 credentials。", h("div", { class: "settings-token" }, tokenRadios, tokenInput)),
			row("Credentials 文件", "JSON 文件，内含 access_token。", textInput("credentials", config.credentials)),
		),
	);

	// --- 预算 -------------------------------------------------------------------
	const budgetPanel = h(
		"div",
		{ class: "settings-panel" },
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "预算（§9）", h("span", { class: "muted small" }, "留空表示不写入该键")),
			h(
				"div",
				{ class: "budget-grid" },
				BUDGET_KEYS.map(([key, label]) => field(label, h("input", { name: key, type: "number", min: "1", value: config.budgets?.[key] ?? "" }), key)),
			),
		),
	);

	// --- 平台（原「混合赛题」页配置并入）--------------------------------------------
	const platformSkills = skills.filter((skill) => skill.name.startsWith("platform-"));
	const enabled = h("input", {
		name: "platformEnabled",
		type: "checkbox",
		checked: config.mode === "platform" || (!config.mode && !!config.platform),
	});
	const skillSelect = selectInput(
		"platformSkill",
		platformSkills.map((skill) => [skill.name, skill.name]),
		config.platform?.skill || platformSkills[0]?.name || "",
	);
	const adapterSelect = selectInput(
		"platformAdapter",
		[
			["skill", "通用 Platform Skill"],
			["dasctf", "DASCTF 现有适配器"],
			["compare", "DASCTF + Skill 对比"],
		],
		config.platform?.adapter || "skill",
	);
	const platformApiSelect = selectInput(
		"platformApi",
		[
			["anthropic", "Anthropic 类"],
			["openai", "OpenAI 类"],
		],
		config.platformModel?.api || "anthropic",
	);
	const platformBaseModeSelect = selectInput(
		"platformBaseUrlMode",
		[
			["exact", "完整请求 URL"],
			["base", "基础 URL"],
		],
		config.platformModel?.baseUrlMode || "exact",
	);
	const importFile = h("input", { type: "file", accept: ".md,text/markdown" });
	const apiDocFile = h("input", { type: "file", accept: ".md,.txt,.json,text/markdown,text/plain,application/json" });
	const draftSlot = h("div", { class: "stack" });
	let draft;

	const importSkill = async () => {
		const file = importFile.files?.[0];
		if (!file) return toast("请选择一个 SKILL.md", { error: true });
		try {
			const result = await post("/api/skills/import", { content: await file.text() });
			if (![...skillSelect.options].some((option) => option.value === result.name)) skillSelect.append(h("option", { value: result.name }, result.name));
			skillSelect.value = result.name;
			toast(`平台 Skill 已导入：${result.name}`);
		} catch (error) {
			toast(error.message, { error: true });
		}
	};

	const renderDraft = () => {
		if (!draft) return patch(draftSlot);
		const editor = h("textarea", { class: "mono", rows: "24" }, draft.content);
		const unresolved = draft.unresolvedFields || [];
		const confirmed = h("input", { type: "checkbox", checked: unresolved.length === 0 });
		const installButton = h("button", { class: "btn primary", type: "button", disabled: unresolved.length > 0 }, "校验并安装草稿");
		const install = async () => {
			try {
				const result = await post("/api/skills/import", { content: editor.value });
				if (![...skillSelect.options].some((option) => option.value === result.name)) skillSelect.append(h("option", { value: result.name }, result.name));
				skillSelect.value = result.name;
				toast(`生成的 Platform Skill 已安装：${result.name}`);
			} catch (error) {
				toast(error.message, { error: true });
			}
		};
		confirmed.addEventListener("change", () => {
			installButton.disabled = unresolved.length > 0 && !confirmed.checked;
		});
		installButton.addEventListener("click", install);
		patch(
			draftSlot,
			h(
				"div",
				{ class: "card stack" },
				h("h3", {}, `Skill 草稿：${draft.name}`),
				unresolved.length
					? h("div", { class: "problems" }, h("strong", {}, "需要人工确认"), unresolved.map((value) => h("div", { class: "problem" }, value)))
					: h("div", { class: "small muted" }, "模型未报告未解决字段；仍需人工检查接口和字段映射。"),
				editor,
				unresolved.length ? field("我已核对并补齐上述未解决字段", confirmed, "未确认前禁止安装。") : null,
				installButton,
			),
		);
	};

	const generateSkill = async () => {
		const file = apiDocFile.files?.[0];
		if (!file) return toast("请选择 API 文档", { error: true });
		try {
			patch(draftSlot, h("div", { class: "empty" }, "正在调用平台模型分析 API 文档并生成 Skill 草稿…"));
			draft = await post("/api/platform/skills/generate", { filename: file.name, document: await file.text() });
			renderDraft();
		} catch (error) {
			patch(draftSlot, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
		}
	};

	const platformBody = h(
		"div",
		{},
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "Platform Skill"),
			row("已安装 Skill", "", skillSelect),
			row("适配方式", "compare 只让现有 DASCTF 客户端执行写操作，通用 Skill 影子读取并报告差异。", adapterSelect),
		),
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "Skill 导入与生成"),
			h(
				"div",
				{ class: "settings-block" },
				h("strong", {}, "导入现有 Platform Skill"),
				h("div", { class: "row" }, importFile, h("button", { class: "btn small", type: "button", onclick: importSkill }, "导入 SKILL.md")),
			),
			h(
				"div",
				{ class: "settings-block" },
				h("strong", {}, "从 API 文档生成 Platform Skill"),
				h("div", { class: "small muted" }, "支持 Markdown、文本和 JSON。模型只生成草稿，必须预览并通过确定性校验后才能安装。"),
				h("div", { class: "row" }, apiDocFile, h("button", { class: "btn small", type: "button", onclick: generateSkill }, "调用平台模型生成草稿")),
			),
			draftSlot,
		),
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "平台连接"),
			row("Server Host", "", textInput("platformServerHost", config.platform?.serverHost)),
			row("AccessKey", config.platform?.accessKey ? "留空保持现有 AccessKey。" : "仅协调器持有。", textInput("platformAccessKey", "", "password")),
			row("轮询间隔（秒）", "", textInput("platformPollIntervalSec", config.platform?.pollIntervalSec ?? 30, "number")),
			row("人工确认阈值", "剩余提交次数低于该值时转入人工确认。", textInput("platformManualReviewRemainingAttempts", config.platform?.manualReviewRemainingAttempts ?? 5, "number")),
			row("最大并发题目数", "允许同时保持运行或暂停状态的题目 run；保存后重启 supervisor 生效。", textInput("platformMaxConcurrentExercises", config.platform?.maxConcurrentExercises ?? 2, "number")),
			row("自动启动环境", "", h("input", { name: "platformAutoStart", type: "checkbox", checked: config.platform?.autoStartEnvironments !== false })),
		),
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "平台专用模型网关"),
			row("模型", "由用户选择，不限制具体模型。", textInput("platformModel", config.platformModel?.model)),
			row("Gateway URL", "", textInput("platformBaseUrl", config.platformModel?.baseUrl)),
			row("URL 模式", "", platformBaseModeSelect),
			row("请求协议", "", platformApiSelect),
			row("模型 API Key", config.platformModel?.token ? "留空保持现有 API Key。" : "与 credentials 二选一。", textInput("platformToken", "", "password")),
			row("Credentials 文件", "", textInput("platformCredentials", config.platformModel?.credentials)),
		),
	);
	platformBody.hidden = !enabled.checked;
	enabled.addEventListener("change", () => {
		platformBody.hidden = !enabled.checked;
	});
	const platformPanel = h(
		"div",
		{ class: "settings-panel" },
		h(
			"div",
			{ class: "settings-group" },
			row("启用混合平台模式", "关闭后普通单题模式生效，平台配置会保留但 Campaign 不会注册。", enabled),
		),
		platformBody,
	);

	// --- 技能库 -------------------------------------------------------------------
	// 开关即时写入 ze-agent.json 的 skills.disabled（下一次启动 run 生效，
	// 无需重启服务）；写入后同步本地 config 快照，避免「保存设置」回写旧值。
	const disabledSkills = new Set(config.skills?.disabled ?? []);
	const toggleSkill = async (name, enable, checkbox) => {
		checkbox.disabled = true;
		try {
			const doc = structuredClone(config);
			const disabled = new Set(doc.skills?.disabled ?? []);
			if (enable) disabled.delete(name);
			else disabled.add(name);
			if (disabled.size) doc.skills = { disabled: [...disabled] };
			else delete doc.skills;
			await put("/api/settings", doc);
			config = doc;
			if (enable) disabledSkills.delete(name);
			else disabledSkills.add(name);
			toast(enable ? `已启用技能 ${name}` : `已停用技能 ${name}，下一次运行生效`);
		} catch (error) {
			checkbox.checked = !enable;
			toast(error.message, { error: true });
		} finally {
			checkbox.disabled = false;
		}
	};
	const skillRow = (skill) => {
		const body = h("pre", { class: "skill-body mono small" }, "展开加载…");
		const toggle = h("input", {
			type: "checkbox",
			title: "停用后该技能不进索引、load_skill 拒载（写入 ze-agent.json 的 skills.disabled）",
			...(disabledSkills.has(skill.name) ? {} : { checked: true }),
			onchange: () => toggleSkill(skill.name, toggle.checked, toggle),
		});
		const children = [
			h("summary", {},
				h("label", { class: "skill-toggle", onclick: (e) => e.stopPropagation() }, toggle),
				h("strong", { class: disabledSkills.has(skill.name) ? "muted" : "" }, skill.name),
				" ",
				h("span", { class: "pill small" }, skill.source === "user" ? "用户" : "内置"),
				" ",
				h("span", { class: "muted small" }, skill.description || ""),
			),
			body,
		];
		if (skill.source === "user") {
			const delBtn = h("button", { class: "btn small danger", type: "button" }, "删除");
			delBtn.addEventListener("click", async (e) => {
				e.stopPropagation();
				if (!confirm(`删除用户技能 ${skill.name}？内置同名技能会重新生效。`)) return;
				delBtn.disabled = true;
				try {
					await del(`/api/skills/${encodeURIComponent(skill.name)}`);
					node.remove();
					toast(`已删除技能 ${skill.name}`);
				} catch (error) {
					delBtn.disabled = false;
					toast(error.message, { error: true });
				}
			});
			children.push(h("div", {}, delBtn));
		}
		const node = h("details", { class: "skill" }, ...children);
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
	};
	const skillsPanel = h(
		"div",
		{ class: "settings-panel" },
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "技能库"),
			h(
				"div",
				{ class: "small muted" },
				"勾选即加载：取消勾选后该技能不进 run 的技能索引、load_skill 拒载，下一次启动 run 生效。内置技能不可删除，用开关停用；用户技能可删除。",
			),
			(skillsData.diagnostics || []).length
				? h("div", { class: "problems" }, skillsData.diagnostics.map((line) => h("div", { class: "problem" }, line)))
				: null,
			skills.length ? skills.map(skillRow) : emptyState("未发现技能。"),
		),
	);

	// --- 分类导航 + 面板 ------------------------------------------------------------
	const CATS = [
		["general", "通用", generalPanel],
		["model", "模型与 API", modelPanel],
		["budget", "预算", budgetPanel],
		["platform", "平台", platformPanel],
		["skills", "技能库", skillsPanel],
	];
	let activeCat = "general";
	const navBtns = new Map();
	const showCat = (key) => {
		activeCat = key;
		for (const [catKey, , panel] of CATS) panel.hidden = catKey !== key;
		for (const [catKey, btn] of navBtns) btn.classList.toggle("active", catKey === key);
	};
	const nav = h(
		"nav",
		{ class: "settings-nav" },
		CATS.map(([key, label]) => {
			const btn = h("button", { class: "settings-nav-item", type: "button", onclick: () => showCat(key) }, label);
			navBtns.set(key, btn);
			return btn;
		}),
	);
	showCat(activeCat);

	// --- 提交：普通设置 + 平台配置合并成一次整体替换 ----------------------------------
	const problems = h("div", { class: "problems-slot" });
	const form = h(
		"form",
		{ class: "settings-form" },
		h(
			"div",
			{ class: "settings-layout" },
			nav,
			h(
				"div",
				{ class: "settings-content" },
				CATS.map(([, , panel]) => panel),
				problems,
				h("div", { class: "settings-savebar" }, h("button", { class: "btn primary", type: "submit" }, "保存设置")),
			),
		),
	);

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const values = Object.fromEntries(new FormData(form));
		const doc = structuredClone(config);
		doc.mode = enabled.checked ? "platform" : "normal";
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
		// 工具 Worker：mode 由「启动/关闭」按钮即时写入；表单只管镜像。
		const workerDoc = { ...(config.toolWorker ?? {}) };
		if (values.toolWorkerImage?.trim()) workerDoc.image = values.toolWorkerImage.trim();
		else delete workerDoc.image;
		if (Object.keys(workerDoc).length) doc.toolWorker = workerDoc;
		else delete doc.toolWorker;
		if (enabled.checked) {
			doc.platform = {
				serverHost: String(values.platformServerHost || "").trim(),
				accessKey: String(values.platformAccessKey || "").trim() || config.platform?.accessKey || "",
				adapter: values.platformAdapter || "skill",
				skill: values.platformSkill || "",
				pollIntervalSec: Number(values.platformPollIntervalSec || 30),
				autoStartEnvironments: values.platformAutoStart === "on",
				manualReviewRemainingAttempts: Number(values.platformManualReviewRemainingAttempts || 0),
				maxConcurrentExercises: Number(values.platformMaxConcurrentExercises || 2),
			};
			doc.platformModel = {
				model: String(values.platformModel || "").trim(),
				baseUrl: String(values.platformBaseUrl || "").trim(),
				baseUrlMode: values.platformBaseUrlMode === "base" ? "base" : "exact",
				api: values.platformApi === "openai" ? "openai" : "anthropic",
				...(String(values.platformToken || "").trim() || config.platformModel?.token
					? { token: String(values.platformToken || "").trim() || config.platformModel?.token }
					: {}),
				...(String(values.platformCredentials || "").trim() || config.platformModel?.credentials
					? { credentials: String(values.platformCredentials || "").trim() || config.platformModel?.credentials }
					: {}),
			};
		}
		patch(problems);
		try {
			const result = await put("/api/settings", doc);
			config = doc;
			toast(`设置已保存：${result.path}。重启 supervisor 后生效。`);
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
			h(
				"div",
				{},
				h("div", { class: "eyebrow" }, "Settings"),
				h("h2", {}, "设置"),
				h("p", { class: "subtitle" }, "分类管理 ze-agent.json；保存为整体替换（敏感字段留空保持现值），写入前经完整校验。"),
			),
		),
		form,
	);

	return () => {};
}

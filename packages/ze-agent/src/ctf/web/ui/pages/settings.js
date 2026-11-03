/**
 * settings.js — 分类设置页（仿 dsh 设置）：左侧分类导航 + 右侧设置行
 * （label + 描述在左，控件在右，行间 1px 细线）。
 *
 * 分类：通用 / 模型与 API / 预算 / 平台（中心协调器连接与专用模型）/ 技能库。
 *
 * 保存仍是 ze-agentdev.json 整体替换（PUT /api/settings）：token 三态
 * （keep/replace/remove），Benchmark Token / 模型 API Key 留空保持现值，
 * 写入前经完整校验。
 */

import { h, patch } from "../lib/dom.js";
import { api, post, put } from "../lib/api.js";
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
	let demoMode = false;
	try {
		[settingsData, skillsData, workerData] = await Promise.all([
			api("/api/settings"),
			api("/api/skills"),
			// 409 when the supervisor runs without a worker manager (F6 posture)
			api("/api/worker").catch(() => undefined),
		]);
	} catch (error) {
		if (error.status !== 404) {
			patch(container, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
			return () => {};
		}
		demoMode = true;
		settingsData = { config: {}, path: "演示服务未提供配置文件", exists: false, problems: [] };
		skillsData = { skills: [], diagnostics: [] };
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
		const button = h("button", { class: "btn small", type: "button", title, disabled: demoMode }, label);
		button.addEventListener("click", async () => {
			button.disabled = true;
			try {
				workerData = await post("/api/worker/control", { action });
				renderWorkerStatus(workerData);
				// 开关已即时写入 ze-agentdev.json；同步本地快照，避免「保存设置」回写旧 mode。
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
			["opencode-go", "OpenCode Go（专用适配）"],
		],
		config.api ?? "anthropic",
	);
	const baseUrlInput = textInput("baseUrl", config.baseUrl);
	const baseUrlModeSelect = selectInput(
		"baseUrlMode",
		[
			["base", "基础 URL（由协议自动追加请求路径）"],
			["exact", "完整请求 URL（不追加任何后缀）"],
		],
		config.baseUrlMode ?? "base",
	);
	const syncModelAdapterFields = () => {
		const managed = apiSelect.value === "opencode-go";
		baseUrlModeSelect.disabled = managed;
		if (managed) baseUrlModeSelect.value = "exact";
		baseUrlInput.placeholder = managed ? "留空使用模型目录端点，或填写完整请求 URL" : "";
	};
	apiSelect.addEventListener("change", syncModelAdapterFields);
	syncModelAdapterFields();
	const webSearchEnabled = h("input", { name: "webSearchEnabled", type: "checkbox", checked: config.webSearch?.enabled === true });
	const webSearchToken = h("input", { name: "webSearchToken", type: "password", autocomplete: "off", placeholder: config.webSearch?.token ? "留空保持现有密钥" : "DeepSeek Search API Key" });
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
			row("Base URL", "OpenCode Go 留空时按模型自动选择端点；填写完整请求 URL 时沿用会话标识请求头。", baseUrlInput),
			row("URL 模式", "完整请求 URL 不追加协议后缀；基础 URL 由协议追加标准路径。", baseUrlModeSelect),
			row("API 适配器", "OpenCode Go 会自动选择 messages、chat/completions 或 responses，并为每个 Agent 会话发送稳定会话标识。", apiSelect),
			row("Token", "token 优先于 credentials。", h("div", { class: "settings-token" }, tokenRadios, tokenInput)),
			row("Credentials 文件", "JSON 文件，内含 access_token。", textInput("credentials", config.credentials)),
		),
		h("div", { class: "settings-group" },
			h("div", { class: "settings-group-title" }, "网页搜索与抓取"),
			row("启用 Web Search", "主 Agent、树 Agent 与普通/平台解题 Run 共用；关闭时不会向模型提供搜索工具。", webSearchEnabled),
			row("Search API 地址", "DeepSeek 官方地址；与上方模型 Base URL 独立。", textInput("webSearchBaseUrl", config.webSearch?.baseUrl ?? "https://api.deepseek.com")),
			row("Search API Key", "与模型 Token 独立；留空保持现有密钥。", webSearchToken),
			h("div", { class: "small muted" }, "启用后可调用 web_search 和 web_fetch。保存后重启服务生效；搜索请求由 DeepSeek 按次计费。"),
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

	// --- 平台中心协调器 ----------------------------------------------------------
	const enabled = h("input", {
		name: "platformEnabled",
		type: "checkbox",
		checked: config.mode === "platform" || (!config.mode && !!config.platform),
	});
	const platformProviderSelect = selectInput("platformProvider", [["tsec", "TSec Benchmark"], ["slab-match", "Slab Match"]], config.platform?.provider || "tsec");
	const flagFormats = ["content", "wrapped", "both"];
	const flagFormatLabels = ["只交内容", "带括号提交", "两种都试"];
	const initialFlagFormat = config.platform?.flagSubmissionFormat ?? (platformProviderSelect.value === "slab-match" ? "content" : "wrapped");
	const flagFormatSlider = h("input", { name: "platformFlagFormat", type: "range", min: "0", max: "2", step: "1", value: String(flagFormats.indexOf(initialFlagFormat)), "aria-label": "平台 Flag 提交格式" });
	const flagFormatValue = h("strong", { class: "platform-flag-format-value" });
	let flagFormatTouched = false;
	const syncFlagFormat = () => {
		flagFormatValue.textContent = flagFormatLabels[Number(flagFormatSlider.value)];
	};
	flagFormatSlider.addEventListener("input", () => { flagFormatTouched = true; syncFlagFormat(); });
	syncFlagFormat();
	const flagFormatControl = h("div", { class: "platform-flag-format" }, flagFormatValue, flagFormatSlider,
		h("div", { class: "platform-flag-format-labels" }, flagFormatLabels.map((label) => h("span", {}, label))));
	const slabGatewayEnabled = h("input", { name: "slabGatewayEnabled", type: "checkbox", checked: config.platform?.useGateway === true });
	const slabGatewayBody = h("div", { class: "settings-group" },
		row("网关 URL", "复制比赛控制台给出的完整网关 URL；模型名称、API Key 和 URL 模式继续使用“模型与 API”中的配置。", textInput("slabGatewayUrl", config.platform?.gatewayUrl)),
	);
	slabGatewayBody.hidden = !slabGatewayEnabled.checked;
	slabGatewayEnabled.addEventListener("change", () => { slabGatewayBody.hidden = !slabGatewayEnabled.checked; });
	const platformApiSelect = selectInput(
		"platformApi",
		[
			["anthropic", "Anthropic 类"],
			["openai", "OpenAI 类"],
			["opencode-go", "OpenCode Go（专用适配）"],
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
	const platformBaseUrlInput = textInput("platformBaseUrl", config.platformModel?.baseUrl);
	const syncPlatformAdapterFields = () => {
		const managed = platformApiSelect.value === "opencode-go";
		platformBaseModeSelect.disabled = managed;
		if (managed) platformBaseModeSelect.value = "exact";
		platformBaseUrlInput.placeholder = managed ? "留空使用模型目录端点，或填写完整请求 URL" : "";
	};
	platformApiSelect.addEventListener("change", syncPlatformAdapterFields);
	syncPlatformAdapterFields();
	const platformGatewayEnabled = h("input", {
		name: "platformGatewayEnabled",
		type: "checkbox",
		checked: !!config.platformModel,
	});
	const platformGatewayBody = h(
		"div",
		{ class: "settings-group" },
		h("div", { class: "settings-group-title" }, "中心调度专用模型网关"),
		row("模型", "仅启用独立网关时使用；否则继承上方默认模型。", textInput("platformModel", config.platformModel?.model)),
		row("Gateway URL", "OpenCode Go 可选完整请求 URL；留空使用模型目录端点。", platformBaseUrlInput),
		row("URL 模式", "", platformBaseModeSelect),
		row("请求适配器", "", platformApiSelect),
		row("模型 API Key", config.platformModel?.token ? "留空保持现有 API Key。" : "与 credentials 二选一。", textInput("platformToken", "", "password")),
		row("Credentials 文件", "", textInput("platformCredentials", config.platformModel?.credentials)),
	);
	platformGatewayBody.hidden = !platformGatewayEnabled.checked;
	platformGatewayEnabled.addEventListener("change", () => {
		platformGatewayBody.hidden = !platformGatewayEnabled.checked;
	});
	const tsecFields = h("div", { class: "settings-group" },
		row("Benchmark Token", config.platform?.benchmarkToken ? "留空保持现有 BENCHMARK_TOKEN。" : "仅协调器持有。", textInput("platformBenchmarkToken", "", "password")),
	);
	const slabFields = h("div", { class: "settings-group" },
		row("Agent AccessKey", config.platform?.accessKey ? "留空保持现有 AccessKey。只用于比赛 API，不发送给模型网关。" : "从比赛控制台获取。", textInput("platformAccessKey", "", "password")),
		row("使用比赛模型网关", "默认关闭，直接调用自己的模型 API；开启后只替换模型 Base URL。", slabGatewayEnabled),
	);
	const tsecGatewayToggleGroup = h("div", { class: "settings-group" },
		row("使用独立模型网关", "不勾选时，中心调度和解题 run 直接继承默认模型与 API 配置。", platformGatewayEnabled),
	);
	const syncPlatformProvider = () => {
		const slab = platformProviderSelect.value === "slab-match";
		if (config.platform?.flagSubmissionFormat === undefined && !flagFormatTouched) {
			flagFormatSlider.value = slab ? "0" : "1";
			syncFlagFormat();
		}
		tsecFields.hidden = slab;
		tsecGatewayToggleGroup.hidden = slab;
		platformGatewayBody.hidden = slab || !platformGatewayEnabled.checked;
		slabFields.hidden = !slab;
		slabGatewayBody.hidden = !slab || !slabGatewayEnabled.checked;
	};
	platformProviderSelect.addEventListener("change", syncPlatformProvider);
	const platformBody = h(
		"div",
		{},
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "比赛平台 API"),
			row("平台类型", "切换后保存设置并重启服务；各平台题目与状态互不混用。", platformProviderSelect),
			row("Flag 提交格式", "仅用于平台调度。两种都试时，平台明确拒绝第一种格式后才提交第二种；平台报错仍等待人工确认。", flagFormatControl),
			row("平台地址", "TSec 填 Benchmark Base URL；Slab Match 填服务器地址或完整 /slab-match/api/v1/agent 地址。", textInput("platformBenchmarkBaseUrl", config.platform?.baseUrl)),
			row("轮询间隔（秒）", "", textInput("platformPollIntervalSec", config.platform?.pollIntervalSec ?? 30, "number")),
			row("最大并发题目数", "当前上限 3 道；保存后重启服务生效。", textInput("platformMaxConcurrentExercises", config.platform?.maxConcurrentExercises ?? 3, "number")),
			row("自动启动环境", "", h("input", { name: "platformAutoStart", type: "checkbox", checked: config.platform?.autoStartEnvironments !== false })),
		),
		tsecFields,
		slabFields,
		slabGatewayBody,
		tsecGatewayToggleGroup,
		platformGatewayBody,
	);
	syncPlatformProvider();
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
			row("启用中心调度模式", "关闭后普通单题模式生效；开启后协调器轮询题目、Flag 进度、容器状态和解题 run。", enabled),
		),
		platformBody,
	);

	// --- 技能库 -------------------------------------------------------------------
	const skillsPanel = h(
		"div",
		{ class: "settings-panel" },
		h(
			"div",
			{ class: "settings-group" },
			h("div", { class: "settings-group-title" }, "用户技能库"),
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
	let activeCat = "model";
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
				h("div", { class: "settings-savebar" }, h("span", { class: "muted small" }, demoMode ? "当前演示服务未提供设置 API，表单仅供预览。" : "配置写入前会完整校验；部分改动需要重启后生效。"), h("button", { class: "btn primary", type: "submit", disabled: demoMode }, "保存设置")),
			),
		),
	);

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const values = Object.fromEntries(new FormData(form));
		const doc = structuredClone(config);
		doc.mode = enabled.checked ? "platform" : "normal";
		for (const [key] of MODEL_FIELDS) if (values[key]?.trim()) doc[key] = values[key].trim();
		if (values.api === "opencode-go") {
			if (values.baseUrl?.trim()) {
				doc.baseUrl = values.baseUrl.trim();
				doc.baseUrlMode = "exact";
			} else {
				delete doc.baseUrl;
				delete doc.baseUrlMode;
			}
		} else {
			if (values.baseUrl?.trim()) doc.baseUrl = values.baseUrl.trim();
			if (values.baseUrlMode === "exact") doc.baseUrlMode = "exact";
			else delete doc.baseUrlMode;
		}
		// "anthropic" is the default — omit it to keep the config file clean
		// (and to drop a previously saved "openai" when switching back).
		if (values.api === "openai" || values.api === "opencode-go") doc.api = values.api;
		else delete doc.api;
		if (values.credentials?.trim()) doc.credentials = values.credentials.trim();
		if (tokenMode.current === "set" && tokenInput.value.trim()) doc.token = tokenInput.value.trim();
		// tokenMode "remove": key absent → dropped; "keep": carry the old value back.
		if (tokenMode.current === "keep" && config.token !== undefined) doc.token = config.token;
		const searchToken = webSearchToken.value.trim() || config.webSearch?.token;
		doc.webSearch = {
			enabled: values.webSearchEnabled === "on",
			...(String(values.webSearchBaseUrl || "").trim() ? { baseUrl: String(values.webSearchBaseUrl).trim() } : {}),
			...(searchToken ? { token: searchToken } : {}),
		};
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
			const slab = values.platformProvider === "slab-match";
			doc.platform = {
				provider: slab ? "slab-match" : "tsec",
				flagSubmissionFormat: flagFormats[Number(values.platformFlagFormat)] || (slab ? "content" : "wrapped"),
				baseUrl: String(values.platformBenchmarkBaseUrl || "").trim(),
				...(slab
					? { accessKey: String(values.platformAccessKey || "").trim() || config.platform?.accessKey || "",
						useGateway: values.slabGatewayEnabled === "on",
						...(String(values.slabGatewayUrl || "").trim() ? { gatewayUrl: String(values.slabGatewayUrl).trim() } : {}) }
					: { benchmarkToken: String(values.platformBenchmarkToken || "").trim() || config.platform?.benchmarkToken || "" }),
				pollIntervalSec: Number(values.platformPollIntervalSec || 30),
				autoStartEnvironments: values.platformAutoStart === "on",
				maxConcurrentExercises: Number(values.platformMaxConcurrentExercises || 3),
			};
			if (!slab && values.platformGatewayEnabled === "on") {
				const platformApi = ["openai", "opencode-go"].includes(values.platformApi)
					? values.platformApi
					: "anthropic";
				doc.platformModel = {
					model: String(values.platformModel || "").trim(),
					...(platformApi === "opencode-go"
						? (String(values.platformBaseUrl || "").trim()
							? { baseUrl: String(values.platformBaseUrl).trim(), baseUrlMode: "exact" }
							: {})
						: {
								baseUrl: String(values.platformBaseUrl || "").trim(),
								baseUrlMode: values.platformBaseUrlMode === "base" ? "base" : "exact",
							}),
					api: platformApi,
					...(String(values.platformToken || "").trim() || config.platformModel?.token
						? { token: String(values.platformToken || "").trim() || config.platformModel?.token }
						: {}),
					...(String(values.platformCredentials || "").trim() || config.platformModel?.credentials
						? { credentials: String(values.platformCredentials || "").trim() || config.platformModel?.credentials }
						: {}),
				};
			} else delete doc.platformModel;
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
				h("h2", {}, "应用设置"),
				h("p", { class: "subtitle" }, "分类管理 ze-agentdev.json；保存为整体替换（敏感字段留空保持现值），写入前经完整校验。"),
			),
		),
		demoMode ? h("div", { class: "settings-demo-note" }, "演示服务未提供设置 API。连接完整的 ze-agent 服务后可查看并保存实际配置。") : null,
		form,
	);

	return () => {};
}

import { h, patch } from "../lib/dom.js";
import { api, post, put } from "../lib/api.js";
import { toast } from "../components/toast.js";

function input(name, value = "", type = "text") {
	return h("input", { name, value, type, autocomplete: "off" });
}

function labelled(label, control, hint = "") {
	return h("label", { class: "field" }, h("span", { class: "field-label" }, label), control, hint ? h("span", { class: "hint" }, hint) : null);
}

function select(name, options, value) {
	const control = h("select", { name }, options.map(([key, label]) => h("option", { value: key }, label)));
	control.value = value;
	return control;
}

function exerciseCard(exercise, refresh) {
	const control = async (action) => {
		if (action === "close" && !window.confirm(`确定终结题目 ${exercise.exerciseId}？当前 run 将不可恢复。`)) return;
		try {
			await post(`/api/platform/exercises/${exercise.exerciseId}/${action}`);
			toast(
				action === "pause"
					? `题目 ${exercise.exerciseId} 已暂停`
					: action === "resume"
						? `题目 ${exercise.exerciseId} 已恢复`
						: action === "close"
							? `题目 ${exercise.exerciseId} 已终结`
							: `题目 ${exercise.exerciseId} 已启动新 run`,
			);
			await refresh();
		} catch (error) {
			toast(error.message, { error: true });
		}
	};
	const submitReviewed = async () => {
		try {
			await post(`/api/platform/exercises/${exercise.exerciseId}/submit`);
			toast(`题目 ${exercise.exerciseId} 的候选已提交平台`);
		} catch (error) { toast(error.message, { error: true }); }
	};
	return h("div", { class: "card stack" },
		h("div", { class: "row" }, h("strong", {}, `${exercise.categoryName} / ${exercise.name}`), h("span", { class: "pill" }, exercise.status)),
		h("div", { class: "mono small muted" }, `exercise ${exercise.exerciseId}${exercise.runID ? ` · run ${exercise.runID}` : ""}`),
		exercise.lastError ? h("div", { class: "problem" }, exercise.lastError) : null,
		h("div", { class: "small muted" }, `已提交候选：${exercise.submissions?.length ?? 0}`),
		exercise.remainingAttempts !== undefined ? h("div", { class: "small muted" }, `平台剩余提交次数：${exercise.remainingAttempts}`) : null,
		exercise.status === "awaiting-review" ? h("div", { class: "stack" }, h("div", { class: "problem" }, "剩余次数已达到人工确认阈值，请核对证据后提交。"), h("button", { class: "btn primary", onclick: submitReviewed }, "确认并提交此候选")) : null,
		h("div", { class: "row" },
			exercise.status === "running" ? h("button", { class: "btn", onclick: () => control("pause") }, "暂停") : null,
			exercise.status === "paused" ? h("button", { class: "btn primary", onclick: () => control("resume") }, "恢复") : null,
			["discovered", "closed", "error", "exhausted"].includes(exercise.status) ? h("button", { class: "btn primary", onclick: () => control("start") }, exercise.status === "closed" ? "重新启动新 run" : "启动") : null,
			!["solved", "closed"].includes(exercise.status) ? h("button", { class: "btn danger", onclick: () => control("close") }, "终结") : null,
		),
		exercise.runID ? h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(exercise.runID)}` }, "打开题目运行") : null,
	);
}

export async function mount(el) {
	const container = h("div", { class: "page" }, h("div", { class: "empty" }, "加载混合平台设置…"));
	el.append(container);
	let timer;
	let settingsData;
	let skillsData;
	let draft;
	try {
		[settingsData, skillsData] = await Promise.all([api("/api/settings"), api("/api/skills")]);
	} catch (error) {
		patch(container, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
		return () => {};
	}

	let config = settingsData.config || {};
	const enabled = h("input", { type: "checkbox", checked: config.mode === "platform" || (!config.mode && config.platform) });
	const platformSkills = (skillsData.skills || []).filter((skill) => skill.name.startsWith("platform-"));
	const skillSelect = select("platformSkill", platformSkills.map((skill) => [skill.name, skill.name]), config.platform?.skill || platformSkills[0]?.name || "");
	const adapterSelect = select("platformAdapter", [["skill", "通用 Platform Skill"], ["dasctf", "DASCTF 现有适配器"], ["compare", "DASCTF + Skill 对比"]], config.platform?.adapter || "skill");
	const apiSelect = select("platformApi", [["anthropic", "Anthropic 类"], ["openai", "OpenAI 类"]], config.platformModel?.api || "anthropic");
	const baseModeSelect = select("platformBaseUrlMode", [["exact", "完整请求 URL"], ["base", "基础 URL"]], config.platformModel?.baseUrlMode || "exact");
	const accessKey = input("platformAccessKey", "", "password");
	const modelToken = input("platformToken", "", "password");
	const configPanel = h("div", { class: "stack" });
	const importFile = h("input", { type: "file", accept: ".md,text/markdown" });
	const apiDocFile = h("input", { type: "file", accept: ".md,.txt,.json,text/markdown,text/plain,application/json" });
	const draftSlot = h("div", { class: "stack" });

	const importSkill = async () => {
		const file = importFile.files?.[0];
		if (!file) return toast("请选择一个 SKILL.md", { error: true });
		try {
			const result = await post("/api/skills/import", { content: await file.text() });
			if (![...skillSelect.options].some((option) => option.value === result.name)) skillSelect.append(h("option", { value: result.name }, result.name));
			skillSelect.value = result.name;
			toast(`平台 Skill 已导入：${result.name}`);
		} catch (error) { toast(error.message, { error: true }); }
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
			} catch (error) { toast(error.message, { error: true }); }
		};
		confirmed.addEventListener("change", () => { installButton.disabled = unresolved.length > 0 && !confirmed.checked; });
		installButton.addEventListener("click", install);
		patch(draftSlot,
			h("div", { class: "card stack" },
				h("h3", {}, `Skill 草稿：${draft.name}`),
				unresolved.length ? h("div", { class: "problems" }, h("strong", {}, "需要人工确认"), unresolved.map((value) => h("div", { class: "problem" }, value))) : h("div", { class: "small muted" }, "模型未报告未解决字段；仍需人工检查接口和字段映射。"),
				editor,
				unresolved.length ? labelled("我已核对并补齐上述未解决字段", confirmed, "未确认前禁止安装。") : null,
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

	const form = h("form", { class: "card form" },
		h("h3", {}, "混合平台配置"),
		labelled("启用混合平台模式", enabled, "关闭后普通单题模式生效，平台配置会保留但 Campaign 不会注册。"),
		configPanel,
		h("button", { class: "btn primary", type: "submit" }, "保存混合平台配置"),
	);

	const renderConfigPanel = () => patch(configPanel, enabled.checked ? [
		h("h4", {}, "Platform Skill"),
		labelled("已安装 Skill", skillSelect),
		labelled("适配方式", adapterSelect, "compare 只让现有 DASCTF 客户端执行写操作，通用 Skill 影子读取并报告差异。"),
		h("div", { class: "card stack" }, h("strong", {}, "导入现有 Platform Skill"), importFile, h("button", { class: "btn", type: "button", onclick: importSkill }, "导入 SKILL.md")),
		h("div", { class: "card stack" }, h("strong", {}, "从 API 文档生成 Platform Skill"), h("div", { class: "small muted" }, "支持 Markdown、文本和 JSON。模型只生成草稿，必须预览并通过确定性校验后才能安装。"), apiDocFile, h("button", { class: "btn", type: "button", onclick: generateSkill }, "调用平台模型生成草稿"), draftSlot),
		h("h4", {}, "平台连接"),
		labelled("Server Host", input("platformServerHost", config.platform?.serverHost || "")),
		labelled("AccessKey", accessKey, config.platform?.accessKey ? "留空保持现有 AccessKey。" : "仅协调器持有。"),
		labelled("轮询间隔（秒）", input("platformPollIntervalSec", config.platform?.pollIntervalSec ?? 30, "number")),
		labelled("人工确认阈值", input("platformManualReviewRemainingAttempts", config.platform?.manualReviewRemainingAttempts ?? 5, "number")),
		labelled("最大并发题目数", input("platformMaxConcurrentExercises", config.platform?.maxConcurrentExercises ?? 2, "number"), "允许同时保持运行或暂停状态的题目 run；保存后重启 supervisor 生效。"),
		labelled("自动启动环境", h("input", { name: "platformAutoStart", type: "checkbox", checked: config.platform?.autoStartEnvironments !== false })),
		h("h4", {}, "平台专用模型网关"),
		labelled("模型", input("platformModel", config.platformModel?.model || ""), "由用户选择，不限制具体模型。"),
		labelled("Gateway URL", input("platformBaseUrl", config.platformModel?.baseUrl || "")),
		labelled("URL 模式", baseModeSelect),
		labelled("请求协议", apiSelect),
		labelled("模型 API Key", modelToken, config.platformModel?.token ? "留空保持现有 API Key。" : "与 credentials 二选一。"),
		labelled("Credentials 文件", input("platformCredentials", config.platformModel?.credentials || "")),
	] : [h("div", { class: "empty" }, "当前为普通模式。勾选上方开关后显示混合平台设置。")]);
	enabled.addEventListener("change", renderConfigPanel);
	renderConfigPanel();

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const values = Object.fromEntries(new FormData(form));
		const doc = structuredClone(config);
		doc.mode = enabled.checked ? "platform" : "normal";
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
				...(String(values.platformToken || "").trim() || config.platformModel?.token ? { token: String(values.platformToken || "").trim() || config.platformModel?.token } : {}),
				...(String(values.platformCredentials || "").trim() || config.platformModel?.credentials ? { credentials: String(values.platformCredentials || "").trim() || config.platformModel?.credentials } : {}),
			};
		}
		try {
			const result = await put("/api/settings", doc);
			config = doc;
			toast(`混合平台设置已保存：${result.path}。重启 supervisor 后生效。`);
		} catch (error) { toast(error.message, { error: true }); }
	});

	async function renderCampaign() {
		let state;
		try { state = await api("/api/platform"); } catch { state = undefined; }
		const campaignSlot = h("div", { class: "stack" });
		if (state === undefined) {
			patch(campaignSlot, h("div", { class: "card stack" }, h("h3", {}, "Campaign 尚未注册"), h("div", { class: "muted" }, "保存混合平台配置并重启 supervisor 后，可在这里启动 Campaign。")));
		} else {
			const action = async (name) => {
				try {
					patch(campaignSlot, h("div", { class: "empty" }, name === "stop" ? "正在停止 Campaign…" : name === "start" ? "正在启动 Campaign…" : "正在同步…"));
					await post(`/api/platform/${name}`);
					await render();
				} catch (error) { toast(error.message, { error: true }); await render(); }
			};
			const exercises = Object.values(state.exercises || {}).sort((left, right) => left.exerciseId - right.exerciseId);
			patch(campaignSlot,
				h("div", { class: "card stack" },
					h("div", { class: "row" }, h("strong", {}, state.serverHost), h("span", { class: "pill" }, state.running ? "运行中" : "已停止")),
					h("div", { class: "row" },
						state.running ? h("button", { class: "btn", onclick: () => action("sync") }, "立即同步") : null,
						state.running ? h("button", { class: "btn danger", onclick: () => action("stop") }, "停止 Campaign") : h("button", { class: "btn primary", onclick: () => action("start") }, "启动 Campaign"),
					),
					h("div", { class: "small muted" }, `最近同步：${state.lastSyncedAt ? new Date(state.lastSyncedAt).toLocaleString() : "尚未同步"} · 公告 ${state.notices?.length ?? 0} 条`),
				),
				(state.comparisonProblems || []).length ? h("div", { class: "problems" }, h("strong", {}, "适配器差异"), state.comparisonProblems.map((problem) => h("div", { class: "problem mono small" }, problem))) : null,
				h("div", { class: "stack" }, exercises.length ? exercises.map((exercise) => exerciseCard(exercise, render)) : h("div", { class: "empty" }, "尚未发现题目。")),
			);
		}
		patch(container,
			h("header", { class: "topbar" }, h("div", {}, h("div", { class: "eyebrow" }, "Mixed Platform"), h("h2", {}, "混合赛题"), h("p", { class: "subtitle" }, "配置平台 Skill、平台 API、专用模型网关和自动 Campaign。"))),
			h("div", { class: "split" }, h("section", { class: "stack" }, form), h("aside", { class: "stack sticky" }, campaignSlot)),
		);
	}

	const render = renderCampaign;
	await render();
	timer = setInterval(render, 5000);
	return () => clearInterval(timer);
}

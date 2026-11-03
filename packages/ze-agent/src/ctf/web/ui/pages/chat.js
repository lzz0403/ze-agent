/**
 * chat.js — 对话页（#/chat）：模仿 dsh（deepseek-harness）web 聊天界面的
 * 自由对话页。会话历史列表在外壳侧边栏（按工作区分组）；本页是 748px 消息列
 * 居中 + sticky 输入卡（顶部 36px 渐变遮罩）、右对齐用户气泡、全宽助手
 * markdown、折叠思考行/工具卡、流式 shimmer 状态行、回到底部浮钮。
 * 后端是 web/chat.ts 的 ChatService（服务端 JSONL 多会话，按 cwd 分组）。
 *
 * 空态 hero 里有 dsh 风格的工作区 chip：点开目录选择弹窗（/api/chat/browse），
 * 选中的工作区在会话创建时绑定（POST /api/chat/sessions { workdir }），
 * 该会话的 bash/read/write/edit 工具即以它为 cwd。
 *
 * composer 左下是 dsh 风格模式 chip：对话（自由聊天）/ 解题（消息正文即
 * 描述，POST /api/runs，方向 chip 选方向、弹层底部可填 target）/ 平台调度
 * （composer 上方出现中心协调器状态胶囊，点开的弹层里是题目卡片与
 * 启动/停止/同步控制）。
 *
 * 解题启动后的运行卡片下方内嵌可折叠实况面板（lib/liveView.js 的 LiveFeed）：
 * 单 agent 视野，默认主代理，面板顶部 chip 条可切到任意树代理；「完整实况 →」
 * 跳到 #/runs/:id/live 名录视图。F24：历史先走 /live/history 分页批量渲染，
 * 活跃 run 再开 SSE 从 after 续传（无回放突刺）；已结束的 run 静态回放最后
 * 一页，不开的 SSE 也避免一堆挂死的长连接挤占浏览器同源连接数。
 */

import { api, post } from "../lib/api.js";
import { streamChat } from "../lib/chatStream.js";
import { chip, popupItem, attachPopup, closeChipPopup } from "../lib/chips.js";
import { CONVO_SVG, ConvoStream, assistantBlock, msgActions, pinBottom } from "../lib/convo.js";
import { h, patch, clear } from "../lib/dom.js";
import { shortRunID } from "../lib/fmt.js";
import { LiveFeed, fetchLiveAgents, fetchLiveHistory, liveAgentLabel, openLiveStream } from "../lib/liveView.js";
import { getState, subscribe } from "../lib/store.js";
import { pickWorkspace } from "../components/workspacePicker.js";
import { toast } from "../components/toast.js";
import { refreshRuns, refreshChatSessions } from "../app.js";

// ---------------------------------------------------------------------------
// icons（dsh 风格的小尺寸线性 SVG）
// ---------------------------------------------------------------------------

const SVG = {
	send: '<svg viewBox="0 0 16 16" width="15" height="15"><path d="M8 12.5v-9M4.2 7.3L8 3.5l3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	stop: '<svg viewBox="0 0 16 16" width="12" height="12"><rect x="3.2" y="3.2" width="9.6" height="9.6" rx="2" fill="currentColor"/></svg>',
	chat: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M2.8 3h10.4a1.3 1.3 0 011.3 1.3v6.4a1.3 1.3 0 01-1.3 1.3H7.2l-3 2.4v-2.4H2.8a1.3 1.3 0 01-1.3-1.3V4.3A1.3 1.3 0 012.8 3z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
	flag: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3.8 13.8V2.6M3.8 3h8.4L10 5.8l2.2 2.7H3.8" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	layers: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M8 2.4l5.6 2.8L8 8 2.4 5.2zM2.8 8.2L8 10.8l5.2-2.6M2.8 10.9L8 13.5l5.2-2.6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
	target: '<svg viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="5.1" fill="none" stroke="currentColor" stroke-width="1.25"/><circle cx="8" cy="8" r="1.5" fill="currentColor"/><path d="M8 1.6v1.8M8 12.6v1.8M1.6 8h1.8M12.6 8h1.8" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
	folder: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M2 4.2A1.2 1.2 0 013.2 3h2.9l1.4 1.7h5.3A1.2 1.2 0 0114 5.9v5.9a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 11.8z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>',
};

// 思考/工具/复制/chevron/down 图标与渲染组件在 ../lib/convo.js（与实况页共享）。

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

/** 用户气泡内 `/name`、`@name` 投影成 chip（dsh MessageItem 正则投影）。 */
function bubbleContent(text) {
	const frag = document.createDocumentFragment();
	const re = /(^|\s)([/@][\w-]+)(?=\s|$)/g;
	let last = 0;
	for (const match of text.matchAll(re)) {
		const start = match.index + match[1].length;
		frag.append(document.createTextNode(text.slice(last, start)));
		frag.append(h("span", { class: "chat-chip" }, match[2]));
		last = start + match[2].length;
	}
	frag.append(document.createTextNode(text.slice(last)));
	return frag;
}

function userRow(text, timestamp) {
	return h(
		"div",
		{ class: "chat-msg chat-user" },
		h("div", { class: "chat-bubble" }, bubbleContent(text)),
		msgActions(timestamp, () => text),
	);
}

// ---------------------------------------------------------------------------
// page
// ---------------------------------------------------------------------------

export async function mount(el, params) {
	let chatID = params.id ?? null;
	let running = false;
	let abortCtrl = null;
	let turn = null; // 流式中的当前助手轮次
	const liveCards = []; // 运行卡片内嵌实况：{ source, feed }，loadHistory/卸载时统一关闭
	let selectedWorkdir = localStorage.getItem("ze-chat-workdir") || "";

	// ---- skeleton ----------------------------------------------------------

	const flow = h("div", { class: "chat-flow" });
	const totopBtn = h("button", { class: "chat-totop", type: "button", title: "回到底部", html: CONVO_SVG.down });
	const totopWrap = h("div", { class: "chat-totop-wrap" }, totopBtn);

	const mirror = h("div", { class: "chat-mirror" });
	const input = h("textarea", {
		class: "chat-input",
		rows: "2",
		placeholder: "发送消息…（Enter 发送，Shift+Enter 换行）",
	});
	const sendBtn = h("button", { class: "chat-send", type: "button", title: "发送", html: SVG.send });

	// ---- 模式 chip（对话 / 解题 / 平台调度）+ 协调器胶囊 -------------------------

	const MODES = {
		chat: { label: "对话", icon: SVG.chat, desc: "自由对话与工具操作", placeholder: "发送消息…（Enter 发送，Shift+Enter 换行）" },
		solve: { label: "解题", icon: SVG.flag, desc: "启动一次完整解题运行", placeholder: "描述题目…（Enter 启动解题运行）" },
		platform: { label: "平台调度", icon: SVG.layers, desc: "中心协调器自动分发、监控和升级解题", placeholder: "发送消息…（平台调度仍可自由对话）" },
	};
	const HERO_SUB = {
		chat: "和 ze-agent 自由对话 — 支持 bash / read / write / edit 工具，直接操作当前工作目录",
		solve: "描述题目后发送即启动一次解题运行；方向用左侧 chip 选择，target 可在方向弹层底部填",
		platform: "中心协调器监控题目、公告与 hint；主 agent 先独立侦察解题，明确卡住后自动进入 HERO-GoT",
	};
	const CATEGORIES = ["web", "pwn", "re", "crypto", "misc", "pentest"];
	const storedMode = localStorage.getItem("ze-chat-mode");
	let mode = storedMode && MODES[storedMode] ? storedMode : "chat";
	let solveCategory = localStorage.getItem("ze-chat-category") || "web";
	let solveTarget = localStorage.getItem("ze-chat-target") || "";
	// F25：flag 数量 —— 默认 1；Auto（flagCount 0）= 不限数量，确认不结束运行
	let solveFlagCount = Math.min(32, Math.max(1, Number(localStorage.getItem("ze-chat-flagcount")) || 1));
	let solveFlagAuto = localStorage.getItem("ze-chat-flagauto") === "1";
	let campState; // undefined = 协调器未注册（平台模式未启用）
	let campTimer = null;
	let campMenuEl = null; // 打开中的协调器弹层内容（轮询/操作后原地刷新）

	const modeChip = chip({ icon: SVG.chat, label: "对话", title: "选择工作模式" });
	const catChip = chip({ icon: SVG.target, label: solveCategory, title: "解题方向（弹层底部可填 target）" });
	const campChip = chip({ icon: SVG.layers, label: "中心协调器", title: "协调器状态与题目列表" });

	const renderCampaign = async () => {
		let state;
		try {
			state = await api("/api/platform");
		} catch {
			state = undefined;
		}
		campState = state;
		if (mode !== "platform") return;
		const act = async (name) => {
			try {
				await post(`/api/platform/${name}`);
			} catch (error) {
				toast(error.message, { error: true });
			}
			await renderCampaign();
		};
		if (state === undefined) {
			patch(
				campaignSeat,
				h(
					"div",
					{ class: "chat-campaign" },
					h("span", { class: "chat-campaign-dot" }),
					h("span", { class: "chat-campaign-text muted" }, "未启用平台协调器"),
					h("a", { class: "chat-campaign-link", href: "#/settings" }, "去设置开启 →"),
				),
			);
			return;
		}
		const count = Object.keys(state.exercises || {}).length;
		campChip.set({ label: `${state.baseUrl || "协调器"} · ${state.running ? "运行中" : "已停止"} · ${count} 题` });
		patch(
			campaignSeat,
			h(
				"div",
				{ class: `chat-campaign${state.running ? " live" : ""}` },
				h("span", { class: `chat-campaign-dot${state.running ? " on" : ""}` }),
				campAnchor,
				h("span", { class: "chat-campaign-spacer" }),
				state.running ? h("button", { class: "chat-campaign-act", type: "button", onclick: () => void act("sync") }, "同步") : null,
				state.running
					? h("button", { class: "chat-campaign-act danger", type: "button", onclick: () => void act("stop") }, "停止")
					: h("button", { class: "chat-campaign-act primary", type: "button", onclick: () => void act("start") }, "启动"),
			),
		);
		if (campMenuEl?.isConnected) fillCampaignMenu();
	};

	const setMode = (next) => {
		mode = next;
		localStorage.setItem("ze-chat-mode", next);
		const spec = MODES[next];
		modeChip.set({ icon: spec.icon, label: spec.label });
		modeChip.el.title = `模式：${spec.label} — ${spec.desc}`;
		catAnchor.hidden = next !== "solve";
		campaignSeat.hidden = next !== "platform";
		input.placeholder = spec.placeholder;
		if (campTimer) {
			clearInterval(campTimer);
			campTimer = null;
		}
		if (next === "platform") {
			void renderCampaign();
			campTimer = setInterval(() => void renderCampaign(), 5000);
		}
		const heroSub = flow.querySelector(".chat-hero-sub");
		if (heroSub) heroSub.textContent = HERO_SUB[next];
		if (flow.querySelector(".chat-hero")) {
			clear(flow);
			flow.append(hero());
		}
		renderContext();
	};

	const exerciseCard = (exercise) => {
		const control = async (action) => {
			if (action === "close" && !window.confirm(`确定终结题目 ${exercise.exerciseId}？当前 run 将不可恢复。`)) return;
			try {
				await post(`/api/platform/exercises/${encodeURIComponent(exercise.exerciseId)}/${action}`);
				toast(
					action === "pause"
						? `题目 ${exercise.exerciseId} 已暂停`
						: action === "resume"
							? `题目 ${exercise.exerciseId} 已恢复`
							: action === "close"
								? `题目 ${exercise.exerciseId} 已终结`
								: `题目 ${exercise.exerciseId} 已启动新 run`,
				);
			} catch (error) {
				toast(error.message, { error: true });
			}
			await renderCampaign();
		};
		return h(
			"div",
			{ class: "camp-card" },
			h("div", { class: "camp-card-head" }, h("strong", {}, `${exercise.categoryName} / ${exercise.name}`), h("span", { class: "pill" }, exercise.status)),
			h(
				"div",
				{ class: "mono small muted" },
				`exercise ${exercise.exerciseId} · ${exercise.solverStage === "solo-hero" ? "主 agent → HERO" : exercise.solverStage === "hero" ? "HERO-GoT" : exercise.solverStage === "forest" ? "多 Agent 回退" : "单根 GoT"}${exercise.runID ? ` · run ${shortRunID(exercise.runID)}` : ""}`,
			),
			exercise.lastError ? h("div", { class: "problem" }, exercise.lastError) : null,
			h(
				"div",
				{ class: "small muted" },
				`Flag ${exercise.correctFlagCount}/${exercise.flagCount} · 容器 ${exercise.containerStatus} · 已提交候选 ${exercise.submissions?.length ?? 0}`,
			),
			h(
				"div",
				{ class: "camp-card-acts" },
				exercise.status === "running" ? h("button", { class: "btn small", onclick: () => control("pause") }, "暂停") : null,
				exercise.status === "paused" ? h("button", { class: "btn primary small", onclick: () => control("resume") }, "恢复") : null,
				["discovered", "closed", "error", "exhausted"].includes(exercise.status)
					? h("button", { class: "btn primary small", onclick: () => control("start") }, exercise.status === "closed" ? "重新启动" : "启动")
					: null,
				!["solved", "closed"].includes(exercise.status) ? h("button", { class: "btn danger small", onclick: () => control("close") }, "终结") : null,
				exercise.runID ? h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(exercise.runID)}` }, "打开运行 →") : null,
			),
		);
	};

	const fillCampaignMenu = () => {
		if (!campMenuEl) return;
		const state = campState;
		if (state === undefined) {
			patch(campMenuEl, h("div", { class: "chip-empty muted small" }, "尚未启用平台协调器，请到设置页的「平台」分类开启。"));
			return;
		}
		const exercises = Object.values(state.exercises || {}).sort((left, right) =>
			left.exerciseId.localeCompare(right.exerciseId),
		);
		patch(
			campMenuEl,
			h(
				"div",
				{ class: "camp-meta small muted" },
				`最近同步：${state.lastSyncedAt ? new Date(state.lastSyncedAt).toLocaleString() : "尚未同步"} · 模型路由 ${state.modelRoute === "gateway" ? "独立网关" : "默认模型"}`,
			),
			(state.events || []).length
				? h(
						"div",
						{ class: "camp-problems" },
						h("strong", { class: "small" }, "最近调度事件"),
						state.events
							.slice(-5)
							.reverse()
							.map((event) => h("div", { class: "mono small muted" }, `${event.type} · ${event.message}`)),
					)
				: null,
			exercises.length ? exercises.map(exerciseCard) : h("div", { class: "chip-empty muted small" }, "尚未发现题目。"),
		);
	};

	const buildCampaignPopup = () => {
		campMenuEl = h("div", { class: "chip-menu camp-menu" });
		fillCampaignMenu();
		return campMenuEl;
	};

	const buildModePopup = (close) =>
		h(
			"div",
			{ class: "chip-menu" },
			Object.entries(MODES).map(([key, spec]) =>
				popupItem({
					icon: spec.icon,
					label: spec.label,
					hint: spec.desc,
					checked: key === mode,
					onSelect: () => {
						if (key !== mode) setMode(key);
						close();
					},
				}),
			),
		);

	const buildCategoryPopup = (close) => {
		const targetInput = h("input", {
			class: "chip-target",
			type: "text",
			placeholder: "目标 URL / IP（可选）",
			autocomplete: "off",
			value: solveTarget,
		});
		targetInput.addEventListener("input", () => {
			solveTarget = targetInput.value;
			localStorage.setItem("ze-chat-target", solveTarget);
		});
		targetInput.addEventListener("keydown", (event) => event.stopPropagation());
		// F25 flag 数量行：数字 1-32 或 Auto（0 = 不限，确认后运行继续）
		const flagInput = h("input", {
			type: "number",
			min: "1",
			max: "32",
			value: String(solveFlagCount),
			disabled: solveFlagAuto,
			title: "要收集的 flag 数量（每棵树各自的槽位数）",
		});
		flagInput.addEventListener("input", () => {
			solveFlagCount = Math.min(32, Math.max(1, Number(flagInput.value) || 1));
			localStorage.setItem("ze-chat-flagcount", String(solveFlagCount));
		});
		flagInput.addEventListener("keydown", (event) => event.stopPropagation());
		const autoCheck = h("input", { type: "checkbox", checked: solveFlagAuto });
		autoCheck.addEventListener("change", () => {
			solveFlagAuto = autoCheck.checked;
			localStorage.setItem("ze-chat-flagauto", solveFlagAuto ? "1" : "0");
			flagInput.disabled = solveFlagAuto;
		});
		const flagRow = h(
			"div",
			{ class: "chip-flagrow" },
			h("span", {}, "flag 数量"),
			flagInput,
			h("label", { title: "不限数量：agent 找到多少收多少，确认 flag 不会结束运行；收尾在运行页「森林」点「中止运行」" }, autoCheck, "Auto"),
		);
		return h(
			"div",
			{ class: "chip-menu" },
			CATEGORIES.map((value) =>
				popupItem({
					label: value,
					checked: value === solveCategory,
					onSelect: () => {
						solveCategory = value;
						localStorage.setItem("ze-chat-category", value);
						catChip.set({ label: value });
						close();
					},
				}),
			),
			h("div", { class: "chip-foot" }, targetInput, flagRow),
		);
	};

	const modeAnchor = attachPopup(modeChip, buildModePopup);
	const catAnchor = attachPopup(catChip, buildCategoryPopup);
	const campAnchor = attachPopup(campChip, buildCampaignPopup);
	const chipRow = h("div", { class: "chat-chips" }, modeAnchor, catAnchor);
	const campaignSeat = h("div", { class: "chat-campaign-seat", hidden: true });
	const composer = h(
		"div",
		{ class: "chat-composer" },
		campaignSeat,
		h("div", { class: "chat-input-wrap" }, mirror, input),
		h("div", { class: "chat-composer-bar" }, chipRow, sendBtn),
	);
	const composerSeat = h("div", { class: "chat-composer-seat" }, composer);
	const scroll = h("div", { class: "chat-scroll" }, flow, totopWrap, composerSeat);
	const mainCol = h("div", { class: "chat-main" }, scroll);
	const context = h("aside", { class: "chat-context" });
	const page = h("div", { class: "chat-page" }, mainCol, context);
	el.append(page);

	// ---- scroll machinery（吸底跟随 + 回到底部浮钮 + composer 高度变量）-------

	const composerProbe = new ResizeObserver(() => {
		page.style.setProperty("--chat-composer-height", `${composerSeat.offsetHeight}px`);
	});
	composerProbe.observe(composerSeat);

	const scroller = pinBottom(scroll, totopWrap, totopBtn);
	const followBottom = scroller.followBottom;

	// ---- 工作区（dsh：先选工作区再对话；会话在创建时绑定工作区）-------------------

	const workdirBase = (path) => path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || path;

	const openWorkspacePicker = async () => {
		const picked = await pickWorkspace(selectedWorkdir);
		if (picked === undefined) return;
		selectedWorkdir = picked;
		localStorage.setItem("ze-chat-workdir", picked);
		if (flow.querySelector(".chat-hero")) {
			clear(flow);
			flow.append(hero());
			followBottom(true);
		}
	};

	/** 已建会话（尚无消息）换工作区：后端重建会话并返回新 id。 */
	const changeWorkdir = async () => {
		if (chatID === null) return openWorkspacePicker();
		const bound = getState().chatSessions.find((session) => session.id === chatID)?.workdir;
		const picked = await pickWorkspace(bound || selectedWorkdir);
		if (picked === undefined) return;
		try {
			const moved = await post(`/api/chat/sessions/${encodeURIComponent(chatID)}/workdir`, { workdir: picked });
			chatID = moved.id;
			history.replaceState(null, "", `#/chat/${encodeURIComponent(chatID)}`);
			selectedWorkdir = picked;
			localStorage.setItem("ze-chat-workdir", picked);
			if (flow.querySelector(".chat-hero")) {
				clear(flow);
				flow.append(hero());
				followBottom(true);
			}
			void refreshChatSessions();
			toast("工作区已更换");
		} catch (error) {
			toast(error.message, { error: true });
		}
	};

	/** 工作区 chip（hero 两个分支共用）：未建会话 → 选草稿工作区；已建空会话 → 换绑定。 */
	const wsChipButton = (label, title, onClick) =>
		h(
			"button",
			{ class: "chat-ws-chip", type: "button", title, onclick: () => void onClick() },
			h("span", { class: "chat-ws-icon", html: SVG.folder }),
			h("span", { class: "chat-ws-label" }, label),
			h("span", { class: "chat-ws-chevron", html: CONVO_SVG.chevron }),
		);

	// ---- 空态 Hero -----------------------------------------------------------

	const hero = () => {
		const options = h("div", { class: "chat-start-actions" },
			[["chat", "自由对话", "提问、查看文件并使用工具"], ["solve", "发起解题", "提交题目并启动调查运行"], ["platform", "平台调度", "协调多道题目的运行"]].map(([key, label, description]) =>
				h("button", { class: `chat-start-option${mode === key ? " active" : ""}`, type: "button", onclick: () => setMode(key) },
					h("strong", {}, label), h("small", {}, description))),
		);
		const solveSetup = mode === "solve" ? h("div", { class: "chat-solve-setup" },
			h("div", { class: "chat-solve-categories" }, CATEGORIES.map((category) => h("button", { class: `chat-solve-category${solveCategory === category ? " active" : ""}`, type: "button", onclick: () => { solveCategory = category; localStorage.setItem("ze-chat-category", category); catChip.set({ label: category }); clear(flow); flow.append(hero()); } }, category))),
			h("label", {}, "目标 URL / IP（可选）", h("input", { type: "text", placeholder: "https://target.example.com", autocomplete: "off", value: solveTarget, oninput: (event) => { solveTarget = event.target.value; localStorage.setItem("ze-chat-target", solveTarget); } })),
		) : null;
		if (chatID !== null) {
			// 已建会话（hero 只在无消息时渲染）：工作区仍可更换，首条消息后锁定
			const bound = getState().chatSessions.find((session) => session.id === chatID)?.workdir;
			return h(
				"div",
				{ class: "chat-hero" },
				h("div", { class: "chat-hero-glow" }),
				h("div", { class: "chat-hero-title" }, "开始对话"),
				h("div", { class: "chat-hero-sub" }, HERO_SUB[mode]),
				options,
				solveSetup,
				h(
					"div",
					{ class: "chat-ws-row" },
					wsChipButton(
						bound ? workdirBase(bound) : "默认工作区",
						`${bound || "supervisor 启动目录"} — 点击更换工作区（首条消息前有效）`,
						changeWorkdir,
					),
					h("span", { class: "chat-ws-hint muted small" }, "工作区在首条消息前可更换"),
				),
			);
		}
		return h(
			"div",
			{ class: "chat-hero" },
			h("div", { class: "chat-hero-glow" }),
			h("div", { class: "chat-hero-title" }, mode === "solve" ? "发起调查任务" : "开始对话"),
			h("div", { class: "chat-hero-sub" }, HERO_SUB[mode]),
			options,
			solveSetup,
			h(
				"div",
				{ class: "chat-ws-row" },
				wsChipButton(
					selectedWorkdir ? workdirBase(selectedWorkdir) : "选择工作区",
					selectedWorkdir || "点击选择工作区（不选则使用 supervisor 启动目录）",
					openWorkspacePicker,
				),
				selectedWorkdir ? null : h("span", { class: "chat-ws-hint muted small" }, "对话的工作目录；不选则使用 supervisor 启动目录"),
			),
		);
	};

	function renderContext() {
		const bound = chatID ? getState().chatSessions.find((session) => session.id === chatID)?.workdir : null;
		const workdir = bound || selectedWorkdir;
		const active = getState().runs.find((run) => run.active);
		patch(context,
			h("div", { class: "chat-context-head" }, h("strong", {}, "当前上下文")),
			h("section", { class: "chat-context-section" }, h("h3", {}, "工作区"), h("div", { class: "chat-context-value" }, h("strong", {}, workdir ? workdirBase(workdir) : "默认工作区"), h("span", { class: "mono muted small" }, workdir || "supervisor 启动目录")), h("button", { class: "btn small", type: "button", onclick: () => void (chatID ? changeWorkdir() : openWorkspacePicker()) }, "切换工作区")),
			h("section", { class: "chat-context-section" }, h("h3", {}, "当前模式"), h("div", { class: "chat-context-value" }, h("strong", {}, MODES[mode].label), h("span", { class: "muted small" }, MODES[mode].desc))),
			h("section", { class: "chat-context-section" }, h("h3", {}, "活跃运行"), active ? h("div", { class: "chat-context-value" }, h("strong", { class: "mono" }, active.id), h("span", { class: "muted small" }, `${active.agents} 个代理 · ${active.records} 条记录`), h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(active.id)}/console` }, "打开工作台 →")) : h("p", { class: "muted small" }, "暂无活跃运行。")),
			h("section", { class: "chat-context-section" }, h("h3", {}, "快捷入口"), h("a", { href: "#/" }, "查看运行总览 →"), h("a", { href: "#/platform" }, "平台题目调度 →")),
		);
	}

	// ---- 历史渲染 ------------------------------------------------------------

	const loadHistory = async () => {
		closeLiveCards();
		clear(flow);
		turn = null;
		if (chatID === null) {
			flow.append(hero());
			return;
		}
		try {
			const data = await api(`/api/chat/sessions/${encodeURIComponent(chatID)}/messages`);
			const items = data.messages ?? [];
			if (items.length === 0) {
				flow.append(hero());
				return;
			}
			const resultsById = new Map();
			for (const item of items) if (item.role === "toolResult") resultsById.set(item.toolCallId, item);
			for (const item of items) {
				if (item.role === "user") flow.append(userRow(item.text ?? "", item.timestamp));
				else if (item.role === "assistant") flow.append(assistantBlock(item, resultsById));
				else if (item.role === "launch") {
					flow.append(userRow(item.text ?? "", item.timestamp));
					flow.append(launchRow(item.category, item.runID, "auto"));
				}
			}
			followBottom(true);
			// 兜底：markdown/字体落定后再吸一次底（仅当用户没主动上滚）
			requestAnimationFrame(() => followBottom());
		} catch (error) {
			if (error.status === 404) {
				toast("会话不存在", { error: true });
				chatID = null;
				history.replaceState(null, "", "#/chat");
				flow.append(hero());
			} else {
				flow.append(h("div", { class: "empty" }, h("div", { class: "empty-title" }, "加载失败"), h("div", { class: "empty-sub" }, error.message)));
			}
		}
	};

	// ---- 流式轮次 ------------------------------------------------------------

	const beginTurn = () => {
		const asst = h("div", { class: "chat-msg chat-asst" });
		const status = h("div", { class: "chat-status" }, "正在深入…");
		flow.append(asst, status);
		const startedAt = Date.now();
		const timer = setInterval(() => {
			const sec = Math.floor((Date.now() - startedAt) / 1000);
			status.textContent = sec >= 15 ? `正在深入…（${sec}s）` : "正在深入…";
		}, 1000);
		turn = { asst, status, timer, stream: new ConvoStream(asst, followBottom) };
		followBottom(true);
		// 兜底：布局落定后再吸一次（用户在此间隙上滚则不拽回）
		requestAnimationFrame(() => followBottom());
	};

	const handleEvent = (event) => {
		turn?.stream.handle(event);
	};

	const endTurn = (timestamp) => {
		if (!turn) return;
		clearInterval(turn.timer);
		turn.status.remove();
		turn.stream.end(timestamp);
		turn = null;
		followBottom();
	};

	const updateSendBtn = () => {
		sendBtn.innerHTML = running ? SVG.stop : SVG.send;
		sendBtn.title = running ? "停止" : "发送";
		sendBtn.classList.toggle("stopping", running);
		sendBtn.disabled = !running && input.value.trim() === "";
	};

	/** 关闭并清空所有内嵌实况卡片（loadHistory 重建与卸载时调用）。 */
	const closeLiveCards = () => {
		for (const card of liveCards) {
			card.source?.close();
			card.dispose?.();
			card.unsubStore?.();
		}
		liveCards.length = 0;
	};

	/** 解题运行卡片（实时插入与历史渲染共用）：卡片下方内嵌可折叠的实况流，
	 * 直接从 /api/runs/:id/live 订阅。单 agent 视野：默认主代理，面板顶部的
	 * chip 条可切到任意已出现的树代理；帧按 agent 缓存，切换时重放。
	 * mode="open" 立即订阅（刚启动的 run）；mode="auto" 先查运行列表——
	 * 已结束的 run 不开 SSE（浏览器同源连接数有限），只留实况页回放入口。 */
	const launchRow = (category, runID, mode = "open") => {
		const card = h(
			"div",
			{ class: "chat-runcard" },
			h("span", { class: "chat-runcard-icon", html: SVG.flag }),
			h("span", { class: "pill" }, category ?? "misc"),
			h("span", { class: "chat-runcard-text" }, "解题运行已启动"),
			h("span", { class: "mono small muted" }, shortRunID(runID ?? "")),
			runID ? h("a", { class: "chat-runcard-link", href: `#/runs/${encodeURIComponent(runID)}/live` }, "完整实况 →") : null,
			runID ? h("a", { class: "chat-runcard-link", href: `#/runs/${encodeURIComponent(runID)}/console` }, "打开控制台 →") : null,
		);
		if (!runID) return h("div", { class: "chat-msg chat-asst" }, card);

		const colEl = h("div", { class: "live-col" });
		const placeholder = h("div", { class: "small muted chat-live-wait" }, "等待主代理的实况帧…");
		colEl.append(placeholder);
		const liveScroll = h("div", { class: "chat-live-scroll" }, colEl);
		const chipsEl = h("div", { class: "chat-live-agents", hidden: true });
		const panel = h("div", { class: "chat-live" }, chipsEl, liveScroll);
		let panelPinned = true;
		liveScroll.addEventListener("scroll", () => {
			panelPinned = liveScroll.scrollHeight - liveScroll.scrollTop - liveScroll.clientHeight <= 24;
		});
		const growth = () => {
			if (!batching && panelPinned) liveScroll.scrollTop = liveScroll.scrollHeight;
		};

		// 单 agent 视野：selected 默认主代理；帧按 agent 缓存，切换时重建 feed 重放。
		// F24：历史走 /live/history 分页批量渲染，SSE 从 after 续传，无回放突刺。
		const CARD_PAGE_SIZE = 200;
		let selected = "main";
		const perAgent = new Map(); // agentID → frame[]
		const agentChips = new Map(); // agentID → button
		let feed = new LiveFeed(colEl, { onGrowth: growth });
		let tailSeq = 0; // 全流最新 seq：SSE 续传锚点 + 帧去重
		let batching = false;
		let closed = false;
		let starting = false;
		const entry = {
			source: null,
			unsubStore: null,
			dispose: () => {
				closed = true;
				feed.dispose();
			},
		};
		liveCards.push(entry);

		const syncChips = () => {
			chipsEl.hidden = agentChips.size === 0;
			for (const [id, node] of agentChips) node.classList.toggle("active", id === selected);
		};
		const ensureChip = (agentID) => {
			if (agentChips.has(agentID)) return;
			const node = h(
				"button",
				{ class: "live-chip mono small", type: "button", title: "看这个 agent 的实况", onclick: () => void selectAgent(agentID) },
				liveAgentLabel(agentID),
			);
			agentChips.set(agentID, node);
			chipsEl.append(node);
			syncChips();
		};
		const showPlaceholder = (text) => {
			placeholder.textContent = text;
			if (!placeholder.isConnected) colEl.append(placeholder);
		};
		const renderCached = (agentID) => {
			feed.dispose();
			clear(colEl);
			feed = new LiveFeed(colEl, { onGrowth: growth });
			const frames = perAgent.get(agentID) ?? [];
			if (frames.length === 0) {
				showPlaceholder("这个 agent 还没有实况帧…");
				return;
			}
			batching = true;
			for (const frame of frames) feed.accept(frame);
			batching = false;
			liveScroll.scrollTop = liveScroll.scrollHeight;
		};
		const loadAgentPage = async (agentID) => {
			try {
				const page = await fetchLiveHistory(runID, { agent: agentID, limit: CARD_PAGE_SIZE });
				if (closed) return;
				tailSeq = Math.max(tailSeq, page.tail ?? 0);
				perAgent.set(agentID, page.frames ?? []);
			} catch {
				if (!closed) perAgent.set(agentID, []);
			}
		};
		const selectAgent = async (agentID) => {
			if (selected === agentID) return;
			selected = agentID;
			syncChips();
			if (!perAgent.has(agentID)) {
				showPlaceholder("加载这个 agent 的实况历史…");
				await loadAgentPage(agentID);
				if (closed || selected !== agentID) return;
			}
			renderCached(agentID);
		};
		const acceptFrame = (frame) => {
			if (!frame || !Number.isInteger(frame.seq) || frame.agent === undefined) return;
			if (frame.seq <= tailSeq) return; // SSE 重连回放重叠
			tailSeq = frame.seq;
			const id = frame.agent.id;
			ensureChip(id);
			const per = perAgent.get(id);
			if (per !== undefined) per.push(frame);
			if (id === selected && per !== undefined) {
				placeholder.remove();
				feed.accept(frame);
			}
		};
		ensureChip("main"); // 默认视野的 chip 预置

		/** 拉名录 + 当前视野历史页并批量渲染；withStream 时再开 SSE 从尾部续传。 */
		const startLive = async (withStream) => {
			if (starting) return;
			starting = true;
			try {
				const data = await fetchLiveAgents(runID);
				if (closed) return;
				tailSeq = Math.max(tailSeq, data.tail ?? 0);
				for (const info of data.agents ?? []) ensureChip(info.id);
			} catch {
				// 名录退化为实时帧驱动
			}
			await loadAgentPage(selected);
			if (closed) return;
			renderCached(selected);
			if (!withStream || entry.source !== null) return;
			const close = openLiveStream(runID, tailSeq, acceptFrame);
			entry.source = { close };
		};

		const settleEnded = (text) => {
			// F24：已结束的 run 直接内嵌回顾最后一页（不开 SSE）；完全无历史才静态提示
			void (async () => {
				await startLive(false);
				if (!closed && (perAgent.get(selected) ?? []).length === 0) showPlaceholder(text);
			})();
			if (entry.unsubStore !== null) {
				entry.unsubStore();
				entry.unsubStore = null;
			}
		};

		if (mode === "open") {
			void startLive(true);
		} else {
			// auto：列表未加载时等一次 store 更新再决定；已结束/不在列表 → 静态回放最后一页
			const decide = () => {
				const runs = getState().runs;
				const run = runs.find((item) => item.id === runID);
				if (run?.active === true) {
					void startLive(true);
					return true;
				}
				if (runs.length === 0) return false; // 列表还没拉到，继续等
				settleEnded(run === undefined ? "运行不在当前列表 · 去实况页看回放 →" : "运行已结束 · 去实况页看回放 →");
				return true;
			};
			if (!decide()) {
				entry.unsubStore = subscribe(() => {
					if (decide() && entry.unsubStore !== null) {
						entry.unsubStore();
						entry.unsubStore = null;
					}
				});
			}
		}

		const toggle = h(
			"button",
			{ class: "btn btn-ghost btn-icon chat-live-toggle", type: "button", title: "收起/展开实况", html: CONVO_SVG.chevron },
		);
		toggle.addEventListener("click", () => {
			panel.hidden = !panel.hidden;
			toggle.classList.toggle("collapsed", panel.hidden);
			if (!panel.hidden) {
				liveScroll.scrollTop = liveScroll.scrollHeight;
			}
		});
		card.append(toggle);
		return h("div", { class: "chat-msg chat-asst" }, h("div", { class: "chat-runcard-wrap" }, card, panel));
	};

	/** 解题模式：消息正文即描述；先确保会话存在（侧边栏同步出现），启动后把这次启动持久化进会话。 */
	const launchSolve = async (text) => {
		if (chatID === null) {
			try {
				const created = await post("/api/chat/sessions", selectedWorkdir ? { workdir: selectedWorkdir } : {});
				chatID = created.id;
				history.replaceState(null, "", `#/chat/${encodeURIComponent(chatID)}`);
				void refreshChatSessions();
			} catch (error) {
				toast(error.message, { error: true });
				return;
			}
		}
		const body = { category: solveCategory, description: text, orchestrationMode: "solo-hero" };
		if (solveTarget.trim()) body.target = solveTarget.trim();
		// F25：flag 数量 —— Auto 传 0（开放槽位），非默认数量才带上
		if (solveFlagAuto) body.flagCount = 0;
		else if (solveFlagCount > 1) body.flagCount = solveFlagCount;
		// F23：run 在会话绑定的工作区执行；刚创建的会话可能还没进 store，退回当前选择
		const sessionWorkdir = getState().chatSessions.find((session) => session.id === chatID)?.workdir;
		const workdir = sessionWorkdir || selectedWorkdir;
		if (workdir) body.workdir = workdir;
		try {
			const result = await post("/api/runs", body);
			const heroEl = flow.querySelector(".chat-hero");
			if (heroEl) heroEl.remove();
			input.value = "";
			syncMirror();
			flow.append(userRow(text, Date.now()));
			flow.append(launchRow(solveCategory, result.runID));
			followBottom(true);
			// 持久化到会话（custom_message，不进模型上下文），失败只影响重载后的展示
			post(`/api/chat/sessions/${encodeURIComponent(chatID)}/launches`, {
				text,
				runID: result.runID,
				category: solveCategory,
			}).catch(() => {});
			toast(`运行已启动：${result.runID}`);
			void refreshRuns();
		} catch (error) {
			toast(error.problems?.join("；") || error.message, { error: true });
		}
	};

	const send = async () => {
		const text = input.value.trim();
		if (text === "") return;
		if (running) {
			toast("上一轮还在进行中，可先点击右侧停止按钮");
			return;
		}
		if (mode === "solve") {
			await launchSolve(text);
			return;
		}
		if (chatID === null) {
			try {
				const created = await post("/api/chat/sessions", selectedWorkdir ? { workdir: selectedWorkdir } : {});
				chatID = created.id;
				history.replaceState(null, "", `#/chat/${encodeURIComponent(chatID)}`);
				void refreshChatSessions();
			} catch (error) {
				toast(error.message, { error: true });
				return;
			}
		}
		const heroEl = flow.querySelector(".chat-hero");
		if (heroEl) heroEl.remove();
		input.value = "";
		syncMirror();
		flow.append(userRow(text, Date.now()));
		beginTurn();
		running = true;
		updateSendBtn();
		abortCtrl = new AbortController();
		try {
			await streamChat(chatID, text, { signal: abortCtrl.signal, onEvent: handleEvent });
		} catch (error) {
			if (abortCtrl.signal.aborted) {
				if (turn) turn.asst.append(h("span", { class: "chat-stopped" }, "已停止"));
			} else if (turn) {
				handleEvent({ type: "error", message: error.message });
			}
		} finally {
			abortCtrl = null;
			running = false;
			endTurn(Date.now());
			updateSendBtn();
			input.focus();
			void refreshChatSessions(); // 首条消息落地后标题出现，刷新侧边栏
		}
	};

	const stop = async () => {
		abortCtrl?.abort(); // fetch 断开 → 服务端 cancel → harness abort（双保险见下行）
		if (chatID !== null) {
			try {
				await post(`/api/chat/sessions/${encodeURIComponent(chatID)}/stop`);
			} catch {
				// 已经停了
			}
		}
	};

	sendBtn.addEventListener("click", () => (running ? void stop() : void send()));

	// ---- composer 行为（mirror 自动增高 + Enter/IME）---------------------------

	const syncMirror = () => {
		mirror.textContent = `${input.value}\n`;
		updateSendBtn();
	};
	input.addEventListener("input", syncMirror);
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		void send();
	});
	syncMirror();

	// ---- boot ---------------------------------------------------------------

	await loadHistory();
	setMode(mode); // 同步 chip/胶囊/placeholder；持久化为 platform 时启动轮询
	renderContext();
	input.focus();
	// 会话列表到达后刷新 hero 里的工作区展示（创建时绑定的只读说明）
	const unsubscribe = subscribe(() => {
		renderContext();
		if (chatID !== null && flow.querySelector(".chat-hero")) {
			clear(flow);
			flow.append(hero());
		}
	});

	return () => {
		composerProbe.disconnect();
		scroller.dispose();
		abortCtrl?.abort();
		if (campTimer) clearInterval(campTimer);
		closeChipPopup();
		unsubscribe();
		closeLiveCards();
		if (turn?.timer) clearInterval(turn.timer);
		turn?.stream.dispose();
	};
}

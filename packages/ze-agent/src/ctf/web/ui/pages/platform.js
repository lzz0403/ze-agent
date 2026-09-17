/**
 * platform.js — 固定平台 API 的中心调度控制台。
 *
 * 区块：协调器状态与控制（启动/停止/同步）、得分与排名、竞赛注意事项与规则、
 * 公告（列表 + 详情 + 附件链接）、题目卡片（状态 / 启动 / 暂停 / 恢复 / 重启 / 关闭、
 * 可展开详情：描述、分值难度、靶机 endpoints、本机附件缓存与下载）。
 * 题目的启动/关闭/重启随解题 run 一并启停平台环境（后端 controlExercise 处理）。
 *
 * 轮询只刷新协调器状态与题目列表；展开的题目详情、公告详情从本地缓存渲染，
 * 不被轮询冲掉（抽屉内有独立的刷新按钮）。
 */

import { h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { bytes, formatDateTime, timeAgo } from "../lib/fmt.js";
import { confirmDialog, copyButton, metric, pill, sectionTitle, statusPill } from "../components/kit.js";
import { toast } from "../components/toast.js";

const EXERCISE_STATUS = {
	discovered: "待启动",
	preparing: "环境准备中",
	running: "解题中",
	paused: "已暂停",
	closed: "已关闭",
	"awaiting-review": "待人工确认",
	solved: "已解出",
	exhausted: "已耗尽",
	error: "出错",
};

const SOLVER_STAGE = {
	focused: "单根 GoT",
	forest: "多 Agent 回退",
};

function fmtTime(ts) {
	return ts ? formatDateTime(ts) : "—";
}

/** 靶机过期倒计时（expireTime 为毫秒时间戳）。 */
function expireLine(endpoint) {
	if (!endpoint.expireTime) return null;
	const left = endpoint.expireTime - Date.now();
	const min = Math.max(0, Math.floor(left / 60000));
	return h(
		"div",
		{ class: "small muted" },
		`环境过期：${formatDateTime(endpoint.expireTime)}（${left > 0 ? `剩余 ${min} 分钟` : "已过期"}）`,
	);
}

function endpointView(endpoint) {
	const direct = endpoint.exposeIps.length ? `${endpoint.exposeIps.join(", ")} 端口 ${endpoint.ports.join(", ") || "—"}` : null;
	const proxied = endpoint.proxyIps.length
		? `${endpoint.proxyIps.join(", ")} 映射 ${endpoint.portMappings.map((m) => `${m.port}→${m.proxy}`).join(", ") || "—"}`
		: null;
	return h(
		"div",
		{ class: "card stack" },
		h(
			"div",
			{ class: "row" },
			h("strong", {}, endpoint.isProxy ? "代理连接（优先）" : "直连"),
			endpoint.isProxy ? pill("proxy", "cyan") : pill("direct", "gray"),
		),
		direct ? h("div", { class: "mono small" }, direct) : null,
		proxied ? h("div", { class: "mono small" }, proxied) : null,
		endpoint.users.map((user) =>
			h(
				"div",
				{ class: "row mono small" },
				h("span", {}, `${user.username} / ${user.password}`),
				copyButton(`${user.username}:${user.password}`),
			),
		),
		expireLine(endpoint),
	);
}

export async function mount(el) {
	const container = h("div", { class: "page" }, h("div", { class: "empty" }, "加载平台协调器状态…"));
	el.append(container);

	// 展开的详情缓存：exerciseId → { detail, files }；noticeId → detail。
	const openExercises = new Map();
	const openNotices = new Map();
	let matchInfo;
	let matchInfoError;
	let overview;
	let overviewError;

	const overviewSlot = h("div", { class: "grid metrics" });
	const matchInfoSlot = h("div", { class: "stack" });
	const noticeSlot = h("div", { class: "stack" });
	const campaignSlot = h("div", { class: "stack" });
	const exerciseSlot = h("div", { class: "stack" });

	// ------------------------------------------------------------------ 数据加载

	async function loadStatics(force = false) {
		if (force || matchInfo === undefined) {
			try {
				matchInfo = await api("/api/platform/match-info");
				matchInfoError = undefined;
			} catch (error) {
				matchInfoError = error.message;
			}
		}
		if (force || overview === undefined) {
			try {
				overview = await api("/api/platform/overview");
				overviewError = undefined;
			} catch (error) {
				overviewError = error.message;
			}
		}
		renderStatics();
	}

	async function loadExerciseDetail(exerciseId) {
		const entry = openExercises.get(exerciseId);
		if (entry === undefined) return;
		try {
			const [detail, attachments] = await Promise.all([
				api(`/api/platform/exercises/${exerciseId}`),
				api(`/api/platform/exercises/${exerciseId}/attachments`),
			]);
			entry.detail = detail;
			entry.files = attachments.files || [];
			entry.error = undefined;
		} catch (error) {
			entry.error = error.message;
		}
	}

	async function loadNoticeDetail(id) {
		try {
			openNotices.set(id, await api(`/api/platform/notices/${id}`));
		} catch (error) {
			toast(error.message, { error: true });
			openNotices.delete(id);
		}
	}

	// ------------------------------------------------------------------ 操作

	async function campaignAction(name) {
		try {
			await post(`/api/platform/${name}`);
			toast(name === "stop" ? "协调器已停止" : name === "start" ? "协调器已启动" : "已同步");
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function control(exercise, action) {
		if (action === "close" && !(await confirmDialog("关闭题目", `确定关闭「${exercise.name}」？解题 run 将被终结，平台环境一并回收。`)))
			return;
		if (action === "restart" && !(await confirmDialog("重启题目", `确定重启「${exercise.name}」？当前 run 与环境会被回收后重建。`)))
			return;
		try {
			await post(`/api/platform/exercises/${exercise.exerciseId}/${action}`);
			toast(
				action === "pause"
					? `「${exercise.name}」已暂停`
					: action === "resume"
						? `「${exercise.name}」已恢复`
						: action === "close"
							? `「${exercise.name}」已关闭`
							: action === "restart"
								? `「${exercise.name}」正在重启`
								: `「${exercise.name}」已启动`,
			);
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function submitReviewed(exercise) {
		try {
			await post(`/api/platform/exercises/${exercise.exerciseId}/submit`);
			toast(`「${exercise.name}」的人工确认候选已提交平台`);
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function downloadAttachments(exercise) {
		try {
			const result = await post(`/api/platform/exercises/${exercise.exerciseId}/attachments`);
			const entry = openExercises.get(exercise.exerciseId);
			if (entry !== undefined) entry.files = result.files || [];
			toast(`「${exercise.name}」附件已下载（${(result.files || []).length} 个）`);
		} catch (error) {
			toast(error.message, { error: true });
		}
		renderExercises(lastState);
	}

	// ------------------------------------------------------------------ 渲染

	function renderStatics() {
		patch(
			overviewSlot,
			metric("阶段得分", overviewError ? "—" : (overview?.stagePoint ?? "—"), overviewError),
			metric("阶段排名", overviewError ? "—" : (overview?.stageRank ?? "—"), overviewError ? undefined : "answer-panel/overview"),
			metric("已解出", `${solvedCount}/${totalCount}`, "协调器状态"),
			h(
				"div",
				{ class: "metric" },
				h("div", { class: "metric-label" }, "数据"),
				h("button", { class: "btn small", style: { marginTop: "10px" }, onclick: () => loadStatics(true) }, "刷新得分/规则"),
			),
		);
		if (matchInfoError !== undefined && matchInfo === undefined) {
			patch(matchInfoSlot, h("div", { class: "small muted" }, `竞赛信息不可用：${matchInfoError}`));
			return;
		}
		if (matchInfo === undefined) return;
		patch(
			matchInfoSlot,
			h(
				"details",
				{ class: "card" },
				h("summary", { class: "small" }, "竞赛注意事项"),
				h("pre", { class: "mono small", style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, matchInfo.note || "（空）"),
			),
			h(
				"details",
				{ class: "card" },
				h("summary", { class: "small" }, "竞赛规则"),
				h("pre", { class: "mono small", style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, matchInfo.rule || "（空）"),
			),
		);
	}

	function noticeView(notice) {
		const detail = openNotices.get(notice.id);
		const toggle = async () => {
			if (openNotices.has(notice.id)) openNotices.delete(notice.id);
			else {
				openNotices.set(notice.id, null); // loading 占位
				renderNotices(lastState);
				await loadNoticeDetail(notice.id);
			}
			renderNotices(lastState);
		};
		return h(
			"div",
			{ class: "card stack" },
			h(
				"div",
				{ class: "row" },
				h("button", { class: "btn ghost small", type: "button", onclick: toggle }, detail ? "▾ " : "▸ "),
				h("strong", {}, notice.title),
				h("span", { class: "small muted" }, fmtTime(notice.createdTime)),
			),
			detail === null ? h("div", { class: "small muted" }, "加载公告详情…") : null,
			detail
				? h(
						"div",
						{ class: "stack" },
						detail.content
							? h("pre", { class: "mono small", style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, detail.content)
							: null,
						(detail.files || []).map((file) =>
							h("a", { class: "btn small", href: file.url, target: "_blank", rel: "noreferrer" }, `附件：${file.name}`),
						),
						detail.url && !(detail.files || []).length
							? h("a", { class: "btn small", href: detail.url, target: "_blank", rel: "noreferrer" }, "打开公告链接")
							: null,
					)
				: null,
		);
	}

	function renderNotices(state) {
		const notices = state?.notices ?? [];
		patch(
			noticeSlot,
			notices.length
				? notices.map((notice) => noticeView(notice))
				: h("div", { class: "small muted" }, "暂无公告。"),
		);
	}

	function attachmentView(exercise, file) {
		return h(
			"div",
			{ class: "row" },
			h("span", { class: "mono small" }, `${file.name}（${bytes(file.size)}）`),
			h(
				"a",
				{
					class: "btn ghost small",
					href: `/api/platform/exercises/${exercise.exerciseId}/attachments/${encodeURIComponent(file.name)}`,
					download: file.name,
					title: "下载",
				},
				"↓",
			),
		);
	}

	function detailDrawer(exercise) {
		const entry = openExercises.get(exercise.exerciseId);
		if (entry === undefined) return null;
		if (entry.error) return h("div", { class: "problems" }, h("div", { class: "problem" }, entry.error));
		if (entry.detail === undefined) return h("div", { class: "small muted" }, "加载题目详情…");
		const detail = entry.detail;
		return h(
			"div",
			{ class: "stack" },
			h(
				"div",
				{ class: "row small muted" },
				h(
					"span",
					{},
					`分值 ${detail.score ?? "—"} · 难度 ${detail.difficulty ?? "—"}` +
						(detail.isNeedCheck ? " · 环境准备中" : detail.isNeedInit ? " · 环境未启动（启动题目时自动构建）" : ""),
				),
				h(
					"button",
					{
						class: "btn ghost small",
						type: "button",
						onclick: async () => {
							await loadExerciseDetail(exercise.exerciseId);
							renderExercises(lastState);
						},
					},
					"刷新详情",
				),
			),
			h("pre", { class: "mono small", style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, detail.description || "（无描述）"),
			detail.endpoints.length
				? h("div", { class: "stack" }, h("strong", { class: "small" }, "靶机连接"), detail.endpoints.map(endpointView))
				: h("div", { class: "small muted" }, "暂无靶机连接信息。"),
			h(
				"div",
				{ class: "stack" },
				h(
					"div",
					{ class: "row" },
					h("strong", { class: "small" }, `附件（${(entry.files || []).length} 个已缓存）`),
					h(
						"button",
						{ class: "btn small", type: "button", onclick: () => downloadAttachments(exercise) },
						(entry.files || []).length ? "重新下载附件" : "下载附件",
					),
				),
				(detail.attachments || []).length
					? h("div", { class: "small muted" }, `平台提供：${detail.attachments.map((file) => file.name).join(", ")}`)
					: null,
				(entry.files || []).map((file) => attachmentView(exercise, file)),
			),
		);
	}

	function exerciseCard(exercise) {
		const drawerOpen = openExercises.has(exercise.exerciseId);
		const toggleDetail = async () => {
			if (drawerOpen) openExercises.delete(exercise.exerciseId);
			else {
				openExercises.set(exercise.exerciseId, {});
				renderExercises(lastState);
				await loadExerciseDetail(exercise.exerciseId);
			}
			renderExercises(lastState);
		};
		const status = exercise.status;
		return h(
			"div",
			{ class: "card stack" },
			h(
				"div",
				{ class: "row" },
				h("strong", {}, `${exercise.categoryName} / ${exercise.name}`),
				h("span", {}, status === "solved" ? pill("已解出 ✓", "green") : statusPill(status, { label: EXERCISE_STATUS[status] ?? status })),
			),
			h(
				"div",
				{ class: "mono small muted" },
				`exercise ${exercise.exerciseId} · ${SOLVER_STAGE[exercise.solverStage] ?? exercise.solverStage}${exercise.runID ? ` · run ${exercise.runID}` : ""}`,
			),
			exercise.lastError ? h("div", { class: "problem" }, exercise.lastError) : null,
			h(
				"div",
				{ class: "small muted" },
				`已提交候选：${exercise.submissions?.length ?? 0}` +
					(exercise.remainingAttempts !== undefined ? ` · 平台剩余提交次数：${exercise.remainingAttempts}` : ""),
			),
			status === "awaiting-review"
				? h(
						"div",
						{ class: "stack" },
						h("div", { class: "problem" }, "剩余次数达到人工确认阈值，请核对证据后提交。"),
						h("button", { class: "btn primary", onclick: () => submitReviewed(exercise) }, "确认并提交此候选"),
					)
				: null,
			h(
				"div",
				{ class: "row" },
				h(
					"div",
					{ class: "row" },
					["discovered", "closed", "error", "exhausted", "awaiting-review"].includes(status)
						? h("button", { class: "btn primary", onclick: () => control(exercise, "start") }, status === "closed" ? "重新启动" : "启动")
						: null,
					status === "running" ? h("button", { class: "btn", onclick: () => control(exercise, "pause") }, "暂停") : null,
					status === "paused" ? h("button", { class: "btn primary", onclick: () => control(exercise, "resume") }, "恢复") : null,
					["running", "paused", "preparing"].includes(status)
						? h("button", { class: "btn", onclick: () => control(exercise, "restart") }, "重启")
						: null,
					!["solved", "closed"].includes(status)
						? h("button", { class: "btn danger", onclick: () => control(exercise, "close") }, "关闭")
						: null,
				),
				h("button", { class: "btn ghost small", type: "button", onclick: toggleDetail }, drawerOpen ? "收起详情 ▾" : "详情 ▸"),
			),
			detailDrawer(exercise),
			exercise.runID ? h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(exercise.runID)}` }, "打开题目运行") : null,
		);
	}

	let lastState;
	function renderExercises(state) {
		lastState = state;
		const exercises = Object.values(state?.exercises ?? {}).sort((left, right) => left.exerciseId - right.exerciseId);
		if (state === undefined) {
			patch(exerciseSlot);
			return;
		}
		if (exercises.length === 0) {
			patch(exerciseSlot, h("div", { class: "empty" }, "尚未发现题目——启动协调器或点击「立即同步」。"));
			return;
		}
		const groups = new Map();
		for (const exercise of exercises) {
			if (!groups.has(exercise.categoryName)) groups.set(exercise.categoryName, []);
			groups.get(exercise.categoryName).push(exercise);
		}
		patch(
			exerciseSlot,
			[...groups.entries()].map(([category, items]) =>
				h(
					"div",
					{ class: "stack" },
					sectionTitle(`${category}（${items.length}）`),
					h("div", { class: "grid cards" }, items.map(exerciseCard)),
				),
			),
		);
	}

	function renderCampaign(state) {
		if (state === undefined) {
			patch(
				campaignSlot,
				h(
					"div",
					{ class: "card stack" },
					h("h3", {}, "中心协调器未注册"),
					h("div", { class: "muted small" }, "在设置页启用「中心调度模式」并配置 Server Host / AccessKey，重启 supervisor 后此页可用。"),
					h("a", { class: "btn small", href: "#/settings" }, "前往设置"),
				),
			);
			return;
		}
		patch(
			campaignSlot,
			h(
				"div",
				{ class: "card stack" },
				h(
					"div",
					{ class: "row" },
					h("strong", { class: "mono" }, state.serverHost),
					h("span", {}, statusPill(state.running ? "active" : "ended", { label: state.running ? "运行中" : "已停止" })),
				),
				h(
					"div",
					{ class: "small muted" },
					`最近同步：${state.lastSyncedAt ? `${formatDateTime(state.lastSyncedAt)}（${timeAgo(state.lastSyncedAt)}）` : "尚未同步"}`,
				),
				h(
					"div",
					{ class: "row" },
					state.running
						? h("button", { class: "btn danger", onclick: () => campaignAction("stop") }, "停止协调器")
						: h("button", { class: "btn primary", onclick: () => campaignAction("start") }, "启动协调器"),
					h("button", { class: "btn", onclick: () => campaignAction("sync") }, "立即同步"),
				),
			),
			(state.events || []).length
				? h(
						"details",
						{ class: "card" },
						h("summary", { class: "small" }, `协调器事件（${state.events.length}）`),
						h(
							"div",
							{ class: "stack small" },
							state.events
								.slice(-20)
								.reverse()
								.map((event) => h("div", {}, `${fmtTime(event.at)} · ${event.type} · ${event.message}`)),
						),
					)
				: null,
		);
	}

	async function refresh() {
		let state;
		try {
			state = await api("/api/platform");
		} catch {
			state = undefined;
		}
		renderCampaign(state);
		renderNotices(state);
		renderExercises(state);
		const exercises = Object.values(state?.exercises ?? {});
		solvedCount = exercises.filter((exercise) => exercise.status === "solved").length;
		totalCount = exercises.length;
		renderStatics();
	}

	let solvedCount = 0;
	let totalCount = 0;

	patch(
		container,
		h(
			"header",
			{ class: "topbar" },
			h(
				"div",
				{},
				h("div", { class: "eyebrow" }, "Central Challenge Coordinator"),
				h("h2", {}, "平台题目调度"),
				h("p", { class: "subtitle" }, "统一分发和监控新题、公告、题面更新与解题 run；先单根 GoT，未解出时自动升级到完整多 Agent 森林。"),
			),
		),
		campaignSlot,
		overviewSlot,
		matchInfoSlot,
		sectionTitle("公告"),
		noticeSlot,
		sectionTitle("题目"),
		exerciseSlot,
	);

	await refresh();
	await loadStatics();
	const timer = setInterval(refresh, 5000);
	return () => clearInterval(timer);
}

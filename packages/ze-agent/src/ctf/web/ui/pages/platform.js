/** TSec Benchmark central coordinator console. */

import { h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { formatDateTime, timeAgo } from "../lib/fmt.js";
import { confirmDialog, copyButton, metric, sectionTitle, statusPill } from "../components/kit.js";
import { toast } from "../components/toast.js";

const EXERCISE_STATUS = {
	discovered: "待启动",
	preparing: "容器准备中",
	running: "解题中",
	paused: "已暂停",
	closed: "已关闭",
	solved: "已完成",
	exhausted: "已耗尽",
	error: "出错",
};

const CONTAINER_STATUS = {
	pending: "启动中",
	available: "可访问",
	stop_pending: "停止中",
	stopped: "已停止",
};

function encoded(exercise) {
	return encodeURIComponent(exercise.exerciseId);
}

export async function mount(el) {
	const container = h("div", { class: "page" }, h("div", { class: "empty" }, "加载 TSec Benchmark 协调器…"));
	el.append(container);

	const coordinatorSlot = h("div", { class: "stack" });
	const metricsSlot = h("div", { class: "grid metrics" });
	const eventSlot = h("div", { class: "stack" });
	const exerciseSlot = h("div", { class: "stack" });

	async function coordinatorAction(action) {
		try {
			await post(`/api/platform/${action}`);
			toast(action === "stop" ? "协调器已停止" : action === "start" ? "协调器已启动" : "平台状态已同步");
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function control(exercise, action) {
		if (
			(action === "close" || action === "restart") &&
			!(await confirmDialog(
				action === "close" ? "关闭题目容器" : "重启题目",
				action === "close"
					? `确定关闭「${exercise.exerciseId}」？解题 run 会终止，并调用平台 close 释放容器。`
					: `确定重启「${exercise.exerciseId}」？当前 run 和容器都会被回收。`,
			))
		)
			return;
		try {
			await post(`/api/platform/exercises/${encoded(exercise)}/${action}`);
			toast(`「${exercise.exerciseId}」操作已提交：${action}`);
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function requestHint(exercise) {
		if (
			!(await confirmDialog(
				"领取扣分 Hint",
				`平台说明领取「${exercise.exerciseId}」的 Hint 会降低后续 Flag 得分。确认继续？`,
			))
		)
			return;
		try {
			const result = await post(`/api/platform/exercises/${encoded(exercise)}/hint`);
			toast(result.hint ? "Hint 已写入统一黑板" : "平台没有返回 Hint");
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	function exerciseCard(exercise) {
		const status = exercise.status;
		return h(
			"div",
			{ class: "card stack" },
			h(
				"div",
				{ class: "row" },
				h("strong", { class: "mono" }, exercise.exerciseId),
				statusPill(status, { label: EXERCISE_STATUS[status] ?? status }),
			),
			h(
				"div",
				{ class: "small muted" },
				`${exercise.categoryName} · ${exercise.difficulty} · Level ${exercise.level} · ${exercise.totalScore} 分 · ` +
					`${exercise.solverStage === "forest" ? "多 Agent 回退" : "单根 GoT"}`,
			),
			h(
				"div",
				{ class: "small" },
				`Flag 进度 ${exercise.correctFlagCount}/${exercise.flagCount} · 容器 ${CONTAINER_STATUS[exercise.containerStatus] ?? exercise.containerStatus}`,
			),
			h("pre", { class: "mono small", style: { whiteSpace: "pre-wrap", wordBreak: "break-word" } }, exercise.description),
			exercise.containerAddresses.length
				? h(
						"div",
						{ class: "stack" },
						h("strong", { class: "small" }, "VPN 直连地址"),
						exercise.containerAddresses.map((address) =>
							h("div", { class: "row mono small" }, h("span", {}, address), copyButton(address)),
						),
					)
				: h("div", { class: "small muted" }, "容器尚未返回入口地址。请确认已连接平台 VPN。"),
			exercise.hint
				? h("div", { class: "card stack" }, h("strong", { class: "small" }, "已领取 Hint"), h("div", { class: "small" }, exercise.hint))
				: null,
			exercise.lastError ? h("div", { class: "problem" }, exercise.lastError) : null,
			h(
				"div",
				{ class: "row" },
				h(
					"div",
					{ class: "row" },
					["discovered", "closed", "error", "exhausted"].includes(status)
						? h("button", { class: "btn primary", onclick: () => control(exercise, "start") }, "启动")
						: null,
					status === "running" ? h("button", { class: "btn", onclick: () => control(exercise, "pause") }, "暂停") : null,
					status === "paused" ? h("button", { class: "btn primary", onclick: () => control(exercise, "resume") }, "恢复") : null,
					["running", "paused", "preparing"].includes(status)
						? h("button", { class: "btn", onclick: () => control(exercise, "restart") }, "重启")
						: null,
					!["solved", "closed"].includes(status)
						? h("button", { class: "btn danger", onclick: () => control(exercise, "close") }, "关闭")
						: null,
					exercise.hintRequestedAt === undefined && status !== "solved"
						? h("button", { class: "btn", onclick: () => requestHint(exercise) }, "领取 Hint（会扣分）")
						: null,
				),
				exercise.runID
					? h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(exercise.runID)}` }, "打开解题运行")
					: null,
			),
		);
	}

	function render(state) {
		if (state === undefined) {
			patch(
				coordinatorSlot,
				h(
					"div",
					{ class: "card stack" },
					h("h3", {}, "中心协调器未注册"),
					h("div", { class: "muted small" }, "请在设置页启用中心调度模式并配置 Benchmark Base URL / Token。"),
					h("a", { class: "btn small", href: "#/settings" }, "前往设置"),
				),
			);
			patch(metricsSlot);
			patch(eventSlot);
			patch(exerciseSlot);
			return;
		}
		const exercises = Object.values(state.exercises ?? {}).sort((left, right) =>
			left.exerciseId.localeCompare(right.exerciseId),
		);
		const solved = exercises.filter((exercise) => exercise.status === "solved").length;
		const correctFlags = exercises.reduce((total, exercise) => total + exercise.correctFlagCount, 0);
		const totalFlags = exercises.reduce((total, exercise) => total + exercise.flagCount, 0);
		const activeContainers = exercises.filter((exercise) =>
			["pending", "available", "stop_pending"].includes(exercise.containerStatus),
		).length;
		patch(
			coordinatorSlot,
			h(
				"div",
				{ class: "card stack" },
				h(
					"div",
					{ class: "row" },
					h("strong", { class: "mono" }, state.baseUrl),
					statusPill(state.running ? "active" : "ended", { label: state.running ? "运行中" : "已停止" }),
				),
				h(
					"div",
					{ class: "small muted" },
					`模型路由：${state.modelRoute === "gateway" ? "中心调度专用网关" : "默认模型"} · 最近同步：${
						state.lastSyncedAt ? `${formatDateTime(state.lastSyncedAt)}（${timeAgo(state.lastSyncedAt)}）` : "尚未同步"
					}`,
				),
				h(
					"div",
					{ class: "row" },
					state.running
						? h("button", { class: "btn danger", onclick: () => coordinatorAction("stop") }, "停止协调器")
						: h("button", { class: "btn primary", onclick: () => coordinatorAction("start") }, "启动协调器"),
					h("button", { class: "btn", onclick: () => coordinatorAction("sync") }, "立即同步"),
				),
			),
		);
		patch(
			metricsSlot,
			metric("已完成题目", `${solved}/${exercises.length}`, "平台 is_completed"),
			metric("Flag 进度", `${correctFlags}/${totalFlags}`, "支持一题多 Flag"),
			metric("活跃容器", activeContainers, "平台上限 3"),
			metric("模型路由", state.modelRoute === "gateway" ? "独立网关" : "默认模型"),
		);
		patch(
			eventSlot,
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
								.map((event) => h("div", {}, `${formatDateTime(event.at)} · ${event.type} · ${event.message}`)),
						),
					)
				: null,
		);
		patch(
			exerciseSlot,
			exercises.length
				? exercises.map(exerciseCard)
				: h("div", { class: "empty" }, "尚未发现题目——启动协调器或点击「立即同步」。"),
		);
	}

	async function refresh() {
		try {
			render(await api("/api/platform"));
		} catch {
			render(undefined);
		}
	}

	patch(
		container,
		h(
			"header",
			{ class: "topbar" },
			h(
				"div",
				{},
				h("div", { class: "eyebrow" }, "TSec Benchmark Coordinator"),
				h("h2", {}, "平台题目调度"),
				h(
					"p",
					{ class: "subtitle" },
					"轮询题目与 Flag 进度，管理 VPN 靶场容器；先单根 GoT，未解出时自动升级为完整多 Agent 森林。Hint 只在人工确认后领取。",
				),
			),
		),
		coordinatorSlot,
		metricsSlot,
		eventSlot,
		sectionTitle("题目"),
		exerciseSlot,
	);

	await refresh();
	const timer = setInterval(refresh, 5000);
	return () => clearInterval(timer);
}

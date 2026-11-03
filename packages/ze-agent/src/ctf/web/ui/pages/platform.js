/** TSec Benchmark central coordinator console. */

import { h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { formatDateTime, timeAgo } from "../lib/fmt.js";
import { confirmDialog, copyButton, metric, sectionTitle, statusPill } from "../components/kit.js";
import { toast } from "../components/toast.js";
import { pickWorkspace } from "../components/workspacePicker.js";

const EXERCISE_STATUS = {
	discovered: "待启动",
	preparing: "容器准备中",
	waiting: "等待重试",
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

const SOLVER_STAGE_LABELS = {
	"solo-hero": "主 agent → HERO-GoT",
	hero: "HERO-GoT 证据驱动",
	forest: "多 Agent 回退",
	focused: "单根 GoT",
};

function encoded(exercise) {
	return encodeURIComponent(exercise.exerciseId);
}

export async function mount(el) {
	const container = h("div", { class: "page platform-page" }, h("div", { class: "empty" }, "加载 TSec Benchmark 协调器…"));
	el.append(container);

	const coordinatorSlot = h("div", { class: "stack" });
	const metricsSlot = h("div", { class: "grid metrics" });
	const eventSlot = h("div", { class: "stack" });
	const exerciseSlot = h("div", { class: "stack" });
	const inspectorSlot = h("aside", { class: "platform-inspector" });
	const search = h("input", { class: "platform-search", type: "search", placeholder: "搜索题目名称、ID 或分类…" });
	let selectedExerciseID = null;
	let statusFilter = "all";
	let lastState;
	let lastSnapshot = "";
	let renderedListSnapshot = "";
	let renderedInspectorSnapshot = "";
	let disposed = false;
	let refreshing = null;
	const connectionNotice = h("div", { class: "problem small", hidden: true });
	const flagDrafts = new Map();
	let submittingExerciseID = null;
	search.addEventListener("input", () => { const at = search.selectionStart; render(lastState); search.focus(); search.setSelectionRange(at, at); });
	const liveFeed = h("div", { class: "event-feed-list" });
	const directiveInput = h("textarea", {
		rows: "2",
		placeholder: "向中心协调 Agent 下达指令；写明题目 ID 可只干预对应题目，否则作为全局调度指令。",
	});
	const directiveButton = h("button", { class: "btn primary", type: "submit" }, "发送指令");
	const directiveForm = h(
		"form",
		{
			class: "stack",
			onsubmit: async (event) => {
				event.preventDefault();
				const text = directiveInput.value.trim();
				if (!text) return;
				directiveButton.disabled = true;
				try {
					const result = await post("/api/platform/steer", { text });
					directiveInput.value = "";
					toast(result.appliedTo?.length ? `指令已送达 ${result.appliedTo.join("、")}` : "指令已由协调器记录");
				} catch (error) {
					toast(error.message, { error: true });
				} finally {
					directiveButton.disabled = false;
				}
				await refresh();
			},
		},
		directiveInput,
		h(
			"div",
			{ class: "row" },
			h("span", { class: "small muted" }, "指令会写入协调器实况，并送达当前或后续解题 Run。"),
			directiveButton,
		),
	);
	eventSlot.append(
		h(
			"div",
			{ class: "card stack" },
			h("div", { class: "row" }, h("strong", {}, "协调 Agent 实况"), h("span", { class: "small muted" }, "最近 40 条")),
			liveFeed,
			directiveForm,
		),
	);

	async function coordinatorAction(action) {
		try {
			await post(`/api/platform/${action}`);
			toast(action === "stop" ? "协调器已停止" : action === "start" ? "协调器已启动" : "平台状态已同步");
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function changeWorkdir() {
		const picked = await pickWorkspace(lastState?.workdir || "");
		if (picked === undefined || picked === lastState?.workdir) return;
		try {
			await post("/api/platform/workdir", { workdir: picked });
			toast("平台工作区已保存，新启动的题目将使用此目录");
		} catch (error) {
			toast(error.message, { error: true });
		}
		await refresh();
	}

	async function resetWorkdir() {
		try {
			await post("/api/platform/workdir", { workdir: null });
			toast("已恢复每道题独立的默认工作区");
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

	async function controlContainer(exercise, action) {
		if (
			!(await confirmDialog(
				action === "close" ? "只关闭平台容器" : "重启平台容器",
				action === "close"
					? `只释放「${exercise.exerciseId}」的容器，题目流程与 Run 保持暂停。确认继续？`
					: `关闭并重新启动「${exercise.exerciseId}」的容器，题目 Run 仍保持暂停。确认继续？`,
			))
		)
			return;
		try {
			await post(`/api/platform/exercises/${encoded(exercise)}/container/${action}`);
			toast(`「${exercise.exerciseId}」容器操作已提交：${action}`);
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

	async function submitFlag(exercise) {
		const flag = (flagDrafts.get(exercise.exerciseId) || "").trim();
		if (!flag) return toast("请输入要提交的平台 Flag", { error: true });
		submittingExerciseID = exercise.exerciseId;
		try {
			const result = await post(`/api/platform/exercises/${encoded(exercise)}/submit`, { flag });
			toast(result.accepted ? "平台已接受 Flag" : `平台拒绝 Flag：${result.message || "答案不正确"}`, { error: !result.accepted });
			if (result.accepted) flagDrafts.delete(exercise.exerciseId);
		} catch (error) {
			toast(error.message, { error: true });
		} finally {
			submittingExerciseID = null;
			await refresh();
		}
	}

	async function retryFlag(exercise) {
		const pending = exercise.pendingSubmission;
		if (!pending) return;
		if (!(await confirmDialog("确认再次提交", `平台上次提交报错：${pending.error}\n\n确认重试「${exercise.exerciseId}」的同一 Flag？`))) return;
		submittingExerciseID = exercise.exerciseId;
		try {
			const result = await post(`/api/platform/exercises/${encoded(exercise)}/retry-submit`);
			toast(result.accepted ? "重试成功：平台已接受 Flag" : `重试完成：平台拒绝 Flag（${result.message || "答案不正确"}）`, { error: !result.accepted });
		} catch (error) {
			toast(`重试失败：${error.message}`, { error: true });
		} finally {
			submittingExerciseID = null;
			await refresh();
		}
	}

	function exerciseCard(exercise) {
		const status = exercise.status;
		const displayStatus = exercise.pendingSubmission ? "waiting" : status;
		const displayStatusLabel = exercise.pendingSubmission ? "待确认重试" : EXERCISE_STATUS[status] ?? status;
		const containerOpen = !exercise.runnableWithoutContainer && ["pending", "available", "stop_pending"].includes(exercise.containerStatus);
		const canCloseContainer =
			status === "paused" ||
			(exercise.runID === undefined && ["solved", "exhausted", "closed", "error"].includes(status));
		const lastSubmission = exercise.submissions?.at(-1);
		const needsContainer = lastState?.provider === "slab-match" && !exercise.runnableWithoutContainer && exercise.containerStatus !== "available";
		const submissionUnavailable = status === "solved" || needsContainer || submittingExerciseID === exercise.exerciseId;
		const submitDisabled = submissionUnavailable || Boolean(exercise.pendingSubmission);
		return h(
			"div",
			{ class: "card stack" },
			h(
				"div",
				{ class: "row" },
				h("strong", { class: "mono" }, exercise.exerciseId),
				statusPill(displayStatus, { label: displayStatusLabel }),
			),
			h(
				"div",
				{ class: "small muted" },
				`${exercise.categoryName} · ${exercise.difficulty} · Level ${exercise.level} · ${exercise.totalScore} 分 · ` +
					`${SOLVER_STAGE_LABELS[exercise.solverStage] ?? exercise.solverStage}`,
			),
			h(
				"div",
				{ class: "small" },
				`Flag 进度 ${exercise.correctFlagCount}/${exercise.flagCount} · ${exercise.runnableWithoutContainer ? "无需题目环境" : `容器 ${CONTAINER_STATUS[exercise.containerStatus] ?? exercise.containerStatus}`}` +
					(exercise.awaitingWriteupSince
						? exercise.status === "solved"
							? " · 已夺旗，等待 writeup 后自动关闭容器"
							: exercise.lastError?.includes("platform rejected candidate")
								? " · 平台拒绝后保留容器供排查"
								: " · 解题 Run 已结束，等待 writeup 后自动关闭容器"
						: ""),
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
			: h("div", { class: "small muted" }, exercise.runnableWithoutContainer ? "此题无需启动靶机；附件链接见题目描述。" : "容器尚未返回入口地址。请确认已连接平台 VPN。"),
			exercise.hint
				? h("div", { class: "card stack" }, h("strong", { class: "small" }, "已领取 Hint"), h("div", { class: "small" }, exercise.hint))
				: null,
			exercise.lastError ? h("div", { class: "problem" }, exercise.lastError) : null,
			h("section", { class: "platform-flag-box stack" },
				h("strong", { class: "small" }, "平台 Flag 提交"),
				h("div", { class: "small muted" }, "平台回执是最终判定；自动发现的候选也会先提交到平台。"),
				lastSubmission ? h("div", { class: `platform-flag-verdict ${lastSubmission.accepted ? "accepted" : "rejected"}` },
					lastSubmission.accepted ? "平台已接受" : "平台已拒绝",
					lastSubmission.message ? ` · ${lastSubmission.message}` : "",
					` · ${formatDateTime(lastSubmission.submittedAt)}`,
				) : null,
				exercise.pendingSubmission ? h("div", { class: "platform-flag-retry stack" },
					h("div", { class: "small" }, "平台提交报错，等待你确认是否重试。"),
					h("div", { class: "mono small", style: { overflowWrap: "anywhere" } }, exercise.pendingSubmission.submittedFlag ?? exercise.pendingSubmission.candidateFlag),
					h("button", { class: "btn small", type: "button", disabled: submissionUnavailable, onclick: () => retryFlag(exercise) }, "确认重试提交"),
				) : null,
				h("form", { class: "platform-flag-form", onsubmit: (event) => { event.preventDefault(); void submitFlag(exercise); } },
					h("input", { type: "text", autocomplete: "off", spellcheck: "false", class: "mono", placeholder: "输入 Flag 后提交到平台", value: flagDrafts.get(exercise.exerciseId) || "", dataset: { flagExercise: exercise.exerciseId }, oninput: (event) => flagDrafts.set(exercise.exerciseId, event.target.value) }),
					h("button", { class: "btn primary small", type: "submit", disabled: submitDisabled }, submittingExerciseID === exercise.exerciseId ? "提交中…" : "提交 Flag"),
				),
				needsContainer ? h("div", { class: "small muted" }, "动态 Flag 需在题目容器运行时提交。") : null,
				exercise.pendingSubmission ? h("div", { class: "small muted" }, "请先确认重试上一次提交，再提交其他 Flag。") : null,
			),
			h(
				"div",
				{ class: "row" },
				h(
					"div",
					{ class: "row" },
					["discovered", "closed", "error", "exhausted"].includes(status)
						? h("button", { class: "btn primary", onclick: () => control(exercise, "start") }, "启动")
						: null,
					["running", "preparing", "waiting"].includes(status)
						? h("button", { class: "btn", onclick: () => control(exercise, "pause") }, "暂停")
						: null,
					status === "paused" ? h("button", { class: "btn primary", onclick: () => control(exercise, "resume") }, "恢复") : null,
					["running", "paused", "preparing", "waiting"].includes(status)
						? h("button", { class: "btn", onclick: () => control(exercise, "restart") }, "重启题目")
						: null,
					!["solved", "closed"].includes(status)
						? h("button", { class: "btn danger", onclick: () => control(exercise, "close") }, "关闭题目")
						: null,
					containerOpen
						? h(
								"button",
								{
									class: "btn",
									disabled: !canCloseContainer,
									title: canCloseContainer ? "题目保持不变，只关闭容器" : "请先暂停题目",
									onclick: () => controlContainer(exercise, "close"),
								},
								"只关容器",
							)
						: null,
					status === "paused" && !exercise.runnableWithoutContainer
						? h("button", { class: "btn", onclick: () => controlContainer(exercise, "restart") }, "重启容器")
						: null,
						lastState?.provider !== "slab-match" && exercise.hintRequestedAt === undefined && status !== "solved"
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
		lastState = state;
		if (state === undefined) {
			renderedListSnapshot = "";
			renderedInspectorSnapshot = "";
			patch(
				coordinatorSlot,
				h(
					"div",
					{ class: "card stack platform-unconfigured" },
					h("span", { class: "eyebrow" }, "COORDINATOR OFFLINE"),
					h("h3", {}, "连接平台调度中心"),
					h("div", { class: "muted small" }, "在应用设置中启用中心调度模式并配置 Benchmark Base URL 与 Token。连接后，这里会显示题目进度、容器和协调代理的实时状态。"),
					h("a", { class: "btn primary small", href: "#/settings" }, "打开平台设置 →"),
				),
			);
			patch(metricsSlot, metric("已解出题目", "—", "等待平台连接"), metric("运行中任务", "—", "等待平台连接"), metric("活跃容器", "—", "等待平台连接"), metric("Flag 进度", "—", "等待平台连接"));
			eventSlot.hidden = true;
			patch(exerciseSlot, h("div", { class: "platform-empty-list" }, h("span", { class: "eyebrow" }, "EXERCISES"), h("h3", {}, "题目将在同步后显示"), h("p", { class: "muted small" }, "连接平台后可按状态筛选题目、查看运行和容器，并在详情面板执行操作。")));
			patch(inspectorSlot, h("div", { class: "platform-inspector-head" }, "题目详情"), h("div", { class: "platform-inspector-empty muted small" }, "连接平台后选择一道题目查看详情。"));
			return;
		}
		eventSlot.hidden = false;
		const statusRank = (exercise) => {
			if (["running", "paused", "preparing", "waiting"].includes(exercise.status) || exercise.runID) return 0;
			if (exercise.status === "solved") return 1;
			return 2;
		};
		const exercises = Object.values(state.exercises ?? {}).sort(
			(left, right) => statusRank(left) - statusRank(right) || left.exerciseId.localeCompare(right.exerciseId),
		);
		if (!selectedExerciseID || !exercises.some((exercise) => exercise.exerciseId === selectedExerciseID)) selectedExerciseID = exercises[0]?.exerciseId ?? null;
		const solved = exercises.filter((exercise) => exercise.status === "solved").length;
		const correctFlags = exercises.reduce((total, exercise) => total + exercise.correctFlagCount, 0);
		const totalFlags = exercises.reduce((total, exercise) => total + exercise.flagCount, 0);
		const activeContainers = exercises.filter((exercise) =>
			!exercise.runnableWithoutContainer && ["pending", "available", "stop_pending"].includes(exercise.containerStatus),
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
						`平台：${state.provider === "slab-match" ? "Slab Match" : "TSec Benchmark"} · 模型路由：${state.modelRoute === "gateway" ? "比赛网关" : "默认模型 API"} · 最近同步：${
						state.lastSyncedAt ? `${formatDateTime(state.lastSyncedAt)}（${timeAgo(state.lastSyncedAt)}）` : "尚未同步"
					}`,
				),
				h(
					"div",
					{ class: "platform-workdir" },
					h("div", { class: "platform-workdir-copy" },
						h("strong", { class: "small" }, "解题工作区"),
						h("span", { class: "mono small", title: state.workdir || "" }, state.workdir || "默认：每道题独立工作区"),
						h("span", { class: "small muted" }, "更改只影响新启动的题目；正在运行的题目保持原目录。"),
					),
					h("div", { class: "row" },
					state.workdir ? h("button", { class: "btn small", type: "button", onclick: () => void resetWorkdir() }, "恢复默认") : null,
					h("button", { class: "btn small", type: "button", onclick: () => void changeWorkdir() }, "选择工作区"),
				),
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
			metric("活跃容器", activeContainers, `平台上限 ${state.maxConcurrentExercises ?? 3}`),
			metric("模型路由", state.modelRoute === "gateway" ? "比赛网关" : "默认 API"),
		);
		patch(
			liveFeed,
			(state.events || []).length
				? state.events.slice(-40).map((event) =>
						h(
							"div",
							{ class: "event" },
							h("time", {}, formatDateTime(event.at)),
							h("span", { class: "event-type" }, event.type),
							h("span", { class: "event-msg" }, event.message),
						),
					)
				: h("div", { class: "empty small" }, "协调器尚无事件。"),
		);
		liveFeed.scrollTop = liveFeed.scrollHeight;
		const counts = { all: exercises.length, running: exercises.filter((exercise) => ["running", "preparing", "waiting"].includes(exercise.status)).length, solved, remaining: exercises.filter((exercise) => !["running", "preparing", "waiting", "solved"].includes(exercise.status)).length };
		const filterDefs = [["all", "全部题目"], ["running", "运行中"], ["solved", "已完成"], ["remaining", "其他"]];
		const needle = search.value.trim().toLowerCase();
		const visible = exercises.filter((exercise) => {
			const matchStatus = statusFilter === "all" || (statusFilter === "running" ? ["running", "preparing", "waiting"].includes(exercise.status) : statusFilter === "solved" ? exercise.status === "solved" : !["running", "preparing", "waiting", "solved"].includes(exercise.status));
			return matchStatus && (!needle || [exercise.exerciseId, exercise.categoryName, exercise.description].some((value) => String(value || "").toLowerCase().includes(needle)));
		});
		const listSnapshot = JSON.stringify([state.exercises, statusFilter, needle, selectedExerciseID]);
		if (listSnapshot !== renderedListSnapshot) {
			renderedListSnapshot = listSnapshot;
		patch(exerciseSlot,
			h("div", { class: "platform-list-toolbar" }, h("div", { class: "suite-filter-tabs" }, filterDefs.map(([key, label]) => h("button", { class: `suite-filter-tab${statusFilter === key ? " active" : ""}`, type: "button", onclick: () => { statusFilter = key; render(lastState); } }, label, h("span", {}, String(counts[key]))))), search),
			h("div", { class: "platform-table" }, h("div", { class: "platform-table-head" }, "题目 / ID", "分类", "难度", "分值", "状态", "Flag", "容器", "运行"), visible.length ? visible.map((exercise) => h("button", { class: `platform-table-row${selectedExerciseID === exercise.exerciseId ? " selected" : ""}`, type: "button", onclick: () => { selectedExerciseID = exercise.exerciseId; render(lastState); } }, h("span", { class: "mono" }, exercise.exerciseId), h("span", {}, exercise.categoryName || "—"), h("span", {}, exercise.difficulty || "—"), h("span", { class: "mono" }, String(exercise.totalScore ?? "—")), statusPill(exercise.pendingSubmission ? "waiting" : exercise.status, { label: exercise.pendingSubmission ? "待确认重试" : EXERCISE_STATUS[exercise.status] ?? exercise.status }), h("span", { class: "mono" }, `${exercise.correctFlagCount}/${exercise.flagCount}`), h("span", {}, exercise.runnableWithoutContainer ? "无需靶机" : CONTAINER_STATUS[exercise.containerStatus] ?? exercise.containerStatus), h("span", {}, exercise.runID ? "查看详情 →" : "—"))) : h("div", { class: "platform-empty-list" }, "没有匹配的题目。")),
		);
		}
		const focusedFlag = document.activeElement?.dataset?.flagExercise;
		const caret = focusedFlag ? document.activeElement.selectionStart : null;
		const selected = exercises.find((exercise) => exercise.exerciseId === selectedExerciseID);
		const inspectorSnapshot = JSON.stringify([selected, state.provider, submittingExerciseID]);
		if (inspectorSnapshot !== renderedInspectorSnapshot) {
			renderedInspectorSnapshot = inspectorSnapshot;
			patch(inspectorSlot, h("div", { class: "platform-inspector-head" }, "题目详情"), selected ? exerciseCard(selected) : h("div", { class: "platform-inspector-empty muted small" }, "选择一道题目查看详情。"));
			if (focusedFlag && focusedFlag === selectedExerciseID) {
				const input = inspectorSlot.querySelector("[data-flag-exercise]");
				if (input) { input.focus(); if (caret !== null) input.setSelectionRange(caret, caret); }
			}
		}
	}

	async function refresh() {
		if (disposed || refreshing) return refreshing;
		refreshing = (async () => {
			try {
				const state = await api("/api/platform", { signal: AbortSignal.timeout(10_000) });
				if (disposed) return;
				connectionNotice.hidden = true;
				const snapshot = JSON.stringify(state);
				if (snapshot !== lastSnapshot) { lastSnapshot = snapshot; render(state); }
			} catch (error) {
				if (disposed) return;
				if (error.status === 409 && lastState === undefined) { lastSnapshot = ""; render(undefined); connectionNotice.hidden = true; }
				else {
					connectionNotice.textContent = `平台状态暂时无法更新：${error.message || "请求超时"}。正在自动重试，已显示上次成功同步的内容。`;
					connectionNotice.hidden = false;
				}
			} finally { refreshing = null; }
		})();
		return refreshing;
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
					"轮询题目与 Flag 进度，管理 VPN 靶场容器；默认在同一 Run 内根据证据调整解题方向。Hint 只在人工确认后领取。",
				),
			),
		),
		h("div", { class: "platform-main" }, connectionNotice, coordinatorSlot, metricsSlot, sectionTitle("题目"), exerciseSlot, eventSlot),
		inspectorSlot,
	);

	await refresh();
	const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
	const onVisible = () => { if (!document.hidden) void refresh(); };
	document.addEventListener("visibilitychange", onVisible);
	return () => { disposed = true; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
}

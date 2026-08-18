import { h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { toast } from "../components/toast.js";

function exerciseCard(exercise) {
	const submitReviewed = async () => {
		try {
			await post(`/api/platform/exercises/${exercise.exerciseId}/submit`);
			toast(`题目 ${exercise.exerciseId} 的候选已提交平台`);
		} catch (error) {
			toast(error.message, { error: true });
		}
	};
	return h(
		"div",
		{ class: "card stack" },
		h("div", { class: "row" }, h("strong", {}, `${exercise.categoryName} / ${exercise.name}`), h("span", { class: "pill" }, exercise.status)),
		h("div", { class: "mono small muted" }, `exercise ${exercise.exerciseId}${exercise.runID ? ` · run ${exercise.runID}` : ""}`),
		exercise.lastError ? h("div", { class: "problem" }, exercise.lastError) : null,
		h("div", { class: "small muted" }, `已提交候选：${exercise.submissions?.length ?? 0}`),
		exercise.remainingAttempts !== undefined
			? h("div", { class: "small muted" }, `平台剩余提交次数：${exercise.remainingAttempts}`)
			: null,
		exercise.status === "awaiting-review"
			? h(
					"div",
					{ class: "stack" },
					h("div", { class: "problem" }, "剩余提交次数已达到人工确认阈值。请先打开题目运行核对证据，再确认提交。"),
					h("button", { class: "btn primary", onclick: submitReviewed }, "确认并提交此候选"),
				)
			: null,
		exercise.runID ? h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(exercise.runID)}` }, "打开题目运行") : null,
	);
}

export async function mount(el) {
	const container = h("div", { class: "page" }, h("div", { class: "empty" }, "加载平台状态…"));
	el.append(container);
	let timer;

	async function render() {
		try {
			const state = await api("/api/platform");
			const exercises = Object.values(state.exercises || {}).sort((left, right) => left.exerciseId - right.exerciseId);
			const action = async (name) => {
				try { await post(`/api/platform/${name}`); toast(`平台操作完成：${name}`); await render(); }
				catch (error) { toast(error.message, { error: true }); }
			};
			patch(container,
				h("header", { class: "topbar" }, h("div", {}, h("div", { class: "eyebrow" }, "Mixed Platform Campaign"), h("h2", {}, "混合赛题"), h("p", { class: "subtitle" }, "平台协调器获取全部题目，每题启动一个隔离的单树运行；仅协调器持有 AccessKey 并提交 Flag。"))),
				h("div", { class: "card stack" },
					h("div", { class: "row" }, h("strong", {}, state.serverHost), h("span", { class: "pill" }, state.running ? "运行中" : "已停止")),
					h("div", { class: "row" },
						h("button", { class: "btn primary", onclick: () => action("start") }, "启动全自动模式"),
						h("button", { class: "btn", onclick: () => action("sync") }, "立即同步"),
						h("button", { class: "btn danger", onclick: () => action("stop") }, "停止轮询"),
					),
					h("div", { class: "small muted" }, `最近同步：${state.lastSyncedAt ? new Date(state.lastSyncedAt).toLocaleString() : "尚未同步"} · 公告 ${state.notices?.length ?? 0} 条`),
				),
				(state.comparisonProblems || []).length
					? h("div", { class: "problems" }, h("strong", {}, "DASCTF / 通用 Skill 差异"), state.comparisonProblems.map((problem) => h("div", { class: "problem mono small" }, problem)))
					: null,
				h("div", { class: "stack" }, exercises.length ? exercises.map(exerciseCard) : h("div", { class: "empty" }, "尚未发现题目。")),
			);
		} catch (error) {
			patch(container, h("header", { class: "topbar" }, h("div", {}, h("h2", {}, "混合赛题"))), h("div", { class: "problems" }, h("div", { class: "problem" }, `${error.message}。请先在设置中配置 platform 与 platformModel，然后重启 supervisor。`)));
		}
	}

	await render();
	timer = setInterval(render, 5000);
	return () => clearInterval(timer);
}

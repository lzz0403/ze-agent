/**
 * consoleTab.js — the run console: result banner, pending-question card,
 * the §14.9/F12 operator flag-confirmation panel (5s poll + "flag" SSE
 * refresh), persistent input line (never re-rendered — fixes the input-wipe
 * bug), and a compact live event feed.
 */

import { h, patch } from "../../lib/dom.js";
import { api, post } from "../../lib/api.js";
import { createEventFeed } from "../../components/eventfeed.js";
import { sectionTitle } from "../../components/kit.js";
import { toast } from "../../components/toast.js";

const INPUT_HINT =
	'revive <recordID> <原因> · wake <agentID> · flag accept/reject <recordID> · quit —— 与 CLI 行语义一致；若有挂起问题，该行将作为回答。';

export async function mount(el, ctx) {
	const { runID, stream } = ctx;

	// --- data regions (safe to patch) -------------------------------------
	const bannerSlot = h("div", { class: "banner-slot" });
	const askSlot = h("div", { class: "ask-slot" });
	const flagSlot = h("div", { class: "flag-slot" });

	// --- persistent form regions (never re-created after mount) ------------
	const input = h("input", {
		name: "line",
		placeholder: "revive <recordID> <原因> · wake <agentID> · flag accept/reject <recordID> · quit",
		autocomplete: "off",
		required: true,
	});
	const sendBtn = h("button", { class: "btn primary", type: "submit" }, "发送");
	const inputForm = h(
		"form",
		{ class: "card form console-input" },
		h("div", { class: "field" }, h("label", {}, "控制台输入"), input, h("small", { class: "muted" }, INPUT_HINT)),
		h("div", { class: "row" }, h("span", {}), sendBtn),
	);

	inputForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		const line = input.value.trim();
		if (!line) return;
		sendBtn.disabled = true;
		try {
			await post(`/api/runs/${encodeURIComponent(runID)}/console/input`, { line });
			input.value = "";
			toast("已发送");
		} catch (error) {
			toast(error.message, { error: true });
		} finally {
			sendBtn.disabled = false;
			input.focus();
		}
	});

	// --- event feed ---------------------------------------------------------
	const feed = createEventFeed({ limit: 200 });
	feed.reset(stream.buffer);

	el.append(
		h(
			"div",
			{ class: "console-tab" },
			bannerSlot,
			askSlot,
			flagSlot,
			h(
				"div",
				{ class: "split" },
				h(
					"section",
					{},
					sectionTitle("实时事件流", h("span", { class: "muted small" }, "最新在底部 · 全部事件见「事件」页")),
					feed.el,
				),
				h("aside", { class: "stack sticky" }, inputForm),
			),
		),
	);

	// --- §14.9/F12 operator flag queue -------------------------------------
	const flagsUrl = `/api/runs/${encodeURIComponent(runID)}/flags`;

	async function decideFlag(entry, action) {
		try {
			if (action === "accept") {
				await post(`${flagsUrl}/accept`, { recordId: entry.recordId });
				toast(`已确认 flag：${entry.candidateFlag}`);
			} else {
				const reason = prompt(`拒绝候选 ${entry.recordId} 的理由（留空 = 无理由；取消 = 不操作）:`, "");
				if (reason === null) return;
				await post(`${flagsUrl}/reject`, { recordId: entry.recordId, reason });
				toast(`已拒绝候选：${entry.candidateFlag}`);
			}
			refreshFlags();
		} catch (error) {
			toast(error.message, { error: true });
		}
	}

	function renderFlags(data) {
		const pending = data?.pending ?? [];
		const rejected = data?.rejected ?? [];
		if (!data?.flag && pending.length === 0 && rejected.length === 0) {
			patch(flagSlot);
			return;
		}
		patch(
			flagSlot,
			h(
				"div",
				{ class: "card flag-queue" },
				h("h3", {}, "Flag 确认队列"),
				data?.flag
					? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), data.flag)
					: null,
				pending.map((entry) =>
					h(
						"div",
						{ class: "flag-candidate", key: entry.recordId },
						h(
							"div",
							{ class: "row" },
							h("span", { class: "mono small muted" }, entry.recordId),
							h("span", { class: "flag-line mono" }, entry.candidateFlag),
						),
						h("div", { class: "muted small mono" }, `证明命令: ${entry.command}`),
						h(
							"div",
							{ class: "row" },
							h(
								"button",
								{ class: "btn primary small", type: "button", onclick: () => decideFlag(entry, "accept") },
								"确认",
							),
							h(
								"button",
								{ class: "btn danger small", type: "button", onclick: () => decideFlag(entry, "reject") },
								"拒绝",
							),
						),
					),
				),
				rejected.length > 0
					? h(
							"div",
							{ class: "muted small" },
							`已拒绝 ${rejected.length} 个候选（同一字符串不会再次进入队列）：`,
							h(
								"ul",
								{ class: "muted small" },
								rejected.map((entry) => h("li", {}, h("span", { class: "mono" }, entry.candidateFlag), ` — ${entry.reason}`)),
							),
						)
					: null,
			),
		);
	}

	async function refreshFlags() {
		try {
			renderFlags(await api(flagsUrl));
		} catch {
			// the run may be gone mid-teardown — keep the last rendered panel
		}
	}

	function renderData() {
		const view = ctx.consoleView;
		const forest = ctx.forest;
		const result = view?.result;
		const flag = forest?.flag ?? result?.flag;

		// result banner
		patch(
			bannerSlot,
			result
				? h(
						"div",
						{ class: `banner ${result.end === "flag" || flag ? "flagged" : ""}` },
						h(
							"div",
							{ class: "row" },
							h("strong", {}, result.end === "flag" ? "运行结束：夺得 flag" : `运行已结束：${result.end ?? "finished"}`),
						),
						flag ? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), flag) : null,
						h("div", { class: "muted small" }, `完成于 ${new Date(result.finishedAt).toLocaleString()}`),
						h("div", {}, h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/artifacts` }, "查看 writeup →")),
					)
				: null,
		);

		// pending question card — keyed on the question text so typing in an
		// unchanged card is never interrupted.
		const question = view?.pendingQuestion;
		if (question && askSlot.dataset.question !== question) {
			askSlot.dataset.question = question;
			const answer = h("input", { name: "line", required: true, autocomplete: "off", placeholder: "输入回答…" });
			const form = h(
				"form",
				{ class: "card form pending-question" },
				h("h3", {}, "引擎正在等待回答"),
				h("div", { class: "prompt" }, question),
				h("div", { class: "field" }, h("label", {}, "Answer"), answer),
				h("button", { class: "btn primary", type: "submit" }, "提交回答"),
			);
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				try {
					await post(`/api/runs/${encodeURIComponent(runID)}/console/input`, { line: answer.value.trim() });
					toast("已提交回答");
				} catch (error) {
					toast(error.message, { error: true });
				}
			});
			patch(askSlot, form);
		} else if (!question) {
			delete askSlot.dataset.question;
			patch(askSlot);
		}

		// input enablement follows run state without re-creating the form
		const closed = !!result;
		input.disabled = closed;
		sendBtn.disabled = closed;
		input.placeholder = closed
			? "运行已结束，控制台输入已关闭"
			: "revive <recordID> <原因> · wake <agentID> · flag accept/reject <recordID> · quit";
	}

	const offFeed = stream.on("*", (event) => feed.add(event));
	// the panel mirrors the queue: poll on a 5s cadence, refresh immediately on
	// every engine/web "flag" event (pending add, operator accept/reject).
	const offFlag = stream.on("flag", () => refreshFlags());
	const flagTimer = setInterval(refreshFlags, 5000);
	renderData();
	refreshFlags();

	return {
		onData: renderData,
		unmount: () => {
			offFeed();
			offFlag();
			clearInterval(flagTimer);
		},
	};
}

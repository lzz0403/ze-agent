/**
 * intake.js — the browser intake (§19.6): live message log + answer form.
 * Subscribes to the intake run's SSE stream (the intake id is a pending-*
 * run id, so its events flow on that channel) — questions now appear the
 * moment the engine asks, no manual refresh.
 */

import { h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { acquire, release } from "../lib/sse.js";
import { toast } from "../components/toast.js";
import { refreshRuns } from "../app.js";

export async function mount(el) {
	const logSlot = h("div", { class: "card intake-log" }, "等待 ze-agent 启动 intake…");
	const formSlot = h("div", { class: "intake-form-slot" });

	el.append(
		h(
			"div",
			{ class: "page" },
			h(
				"header",
				{ class: "topbar" },
				h(
					"div",
					{},
					h("div", { class: "eyebrow" }, "Intake"),
					h("h2", {}, "接入确认"),
					h("p", { class: "subtitle" }, "浏览器可直接回答当前 intake 问题；确认后引擎才会创建运行目录并开始执行。"),
				),
			),
			h("div", { class: "intake stack" }, logSlot, formSlot),
		),
	);

	let stream = null;
	let waiting = false;

	function renderLog(messages) {
		patch(logSlot, messages?.length ? messages.join("\n\n") : "等待 ze-agent 启动 intake…");
		logSlot.scrollTop = logSlot.scrollHeight;
	}

	function renderForm(view) {
		waiting = !!view?.waiting;
		if (!waiting) {
			patch(formSlot, h("div", { class: "empty" }, "当前没有等待中的 intake 问题。"));
			return;
		}
		const input = h("input", {
			name: "answer",
			required: true,
			autocomplete: "off",
			value: /confirm/i.test(view.prompt || "") ? "yes" : "",
		});
		const form = h(
			"form",
			{ class: "card form" },
			h("div", { class: "prompt" }, view.prompt),
			h("div", { class: "field" }, h("label", {}, "Answer"), input),
			h("button", { class: "btn primary", type: "submit" }, "提交回答"),
		);
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			try {
				await post("/api/intake/confirm", { answer: input.value.trim() });
				toast("已提交 intake 回答");
				refreshRuns();
			} catch (error) {
				toast(error.message, { error: true });
			}
		});
		patch(formSlot, form);
		input.focus();
	}

	try {
		const view = await api("/api/intake");
		renderLog(view.messages);
		renderForm(view);

		// Live updates: intake events carry the intake controller's run id.
		if (view.runID) {
			stream = acquire(view.runID);
			stream.on("intake", async () => {
				const fresh = await api("/api/intake");
				// Only re-render the form when the waiting state or prompt changes —
				// never while the user is mid-answer on the same question.
				renderLog(fresh.messages);
				if (fresh.waiting !== waiting || (fresh.prompt && fresh.prompt !== formSlot.querySelector(".prompt")?.textContent)) {
					renderForm(fresh);
				}
			});
		}
	} catch (error) {
		patch(logSlot, `加载失败：${error.message}`);
	}

	return () => {
		if (stream) release(stream.runID);
	};
}

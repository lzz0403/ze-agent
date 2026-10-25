/** Intake confirmation: one live pending request with its real prompt and log. */
import { h, patch, truncate } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { acquire, release } from "../lib/sse.js";
import { toast } from "../components/toast.js";
import { refreshRuns } from "../app.js";

export async function mount(el) {
	const queue = h("aside", { class: "intake-queue" });
	const question = h("section", { class: "intake-center" });
	const steps = h("aside", { class: "intake-steps" },
		h("h3", {}, "接下来将执行的步骤"),
		[["1", "解析接入目标", "确认请求内容与运行条件。"], ["2", "初始化运行", "创建调查目录并载入代理配置。"], ["3", "生成调查树", "根据目标与上下文确定第一批任务。"], ["4", "操作员审阅", "关键发现会返回工作台等待确认。"]].map(([number, title, description]) => h("div", { class: "intake-step" }, h("span", { class: "intake-step-number mono" }, number), h("div", {}, h("strong", {}, title), h("p", {}, description)))),
	);
	el.append(h("div", { class: "page intake-workspace" }, queue, question, steps));

	let stream = null;
	let prompt = null;
	let waiting = false;
	let logSlot = null;

	function renderQuestion(view) {
		waiting = !!view.waiting;
		prompt = view.prompt || "";
		const messages = view.messages || [];
		patch(queue, h("div", { class: "intake-queue-head" }, h("strong", {}, "接入确认队列"), h("span", { class: "mono" }, waiting ? "1" : "0")),
			waiting ? h("div", { class: "intake-queue-card active" }, h("span", { class: "pill tone-amber" }, "待确认"), h("strong", {}, "当前接入请求"), h("p", {}, truncate(prompt, 180)), view.runID ? h("small", { class: "mono muted" }, view.runID) : null) : h("div", { class: "intake-queue-empty muted small" }, "当前没有待确认请求。"),
			h("div", { class: "intake-queue-note muted small" }, "当前引擎一次处理一个接入请求。"));

		const answer = h("input", { name: "answer", autocomplete: "off", required: true, placeholder: "输入回答或补充说明…", value: /confirm|确认/i.test(prompt) ? "yes" : "" });
		const submit = h("button", { class: "btn primary", type: "submit" }, "确认并继续");
		const form = h("form", { class: "intake-answer-form" },
			h("div", { class: "intake-prompt" }, h("span", { class: "intake-prompt-mark" }, "?"), h("div", {}, h("strong", {}, "引擎正在等待你的回答"), h("p", {}, prompt || "请核对接入请求并输入回答。"))),
			h("label", { for: "intake-answer" }, "回答或补充说明"), answer,
			h("div", { class: "intake-answer-actions" }, h("button", { class: "btn", type: "button", onclick: () => { answer.value = "no"; answer.focus(); } }, "填写拒绝"), submit),
		);
		answer.id = "intake-answer";
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			submit.disabled = true;
			try { await post("/api/intake/confirm", { answer: answer.value.trim() }); toast("接入回答已提交"); await refreshRuns(); await refresh(); }
			catch (error) { toast(error.message, { error: true }); }
			finally { submit.disabled = false; }
		});

		logSlot = h("div", { class: "intake-log-list" });
		patch(question,
			h("div", { class: "intake-title" }, h("span", { class: "intake-title-mark" }, "◎"), h("div", {}, h("h2", {}, waiting ? "等待接入确认" : "接入确认"), h("p", {}, waiting ? "核对引擎发来的请求，然后提交回答。" : "当前没有等待中的请求。"))),
			waiting ? h("div", { class: "intake-request" }, h("div", { class: "intake-request-row" }, h("span", {}, "运行 ID"), h("strong", { class: "mono" }, view.runID || "待创建")), h("div", { class: "intake-request-row" }, h("span", {}, "请求状态"), h("strong", {}, "等待操作员回答")), h("div", { class: "intake-request-row" }, h("span", {}, "请求内容"), h("strong", {}, truncate(prompt, 180)))) : null,
			waiting ? form : h("div", { class: "empty" }, "当前没有等待中的接入问题。", h("a", { class: "btn", href: "#/" }, "返回运行总览")),
			h("section", { class: "intake-history" }, h("h3", {}, `回声记录 (${messages.length})`), logSlot));
		patch(logSlot, messages.length ? messages.map((message, index) => h("div", { class: "intake-log-entry" }, h("span", { class: "mono" }, String(index + 1).padStart(2, "0")), h("p", {}, message))) : h("p", { class: "muted small" }, "暂无接入记录。"));
	}

	async function refresh() {
		try {
			const view = await api("/api/intake");
			if (view.waiting !== waiting || (view.prompt || "") !== prompt) renderQuestion(view);
			else if (logSlot) patch(logSlot, (view.messages || []).map((message, index) => h("div", { class: "intake-log-entry" }, h("span", { class: "mono" }, String(index + 1).padStart(2, "0")), h("p", {}, message))));
			if (view.runID && !stream) { stream = acquire(view.runID); stream.on("intake", refresh); }
		} catch (error) {
			if (error.status === 404) {
				renderQuestion({ waiting: false, messages: [] });
				queue.append(h("div", { class: "intake-queue-note muted small" }, "此演示服务未提供接入确认接口。"));
			} else patch(question, h("div", { class: "problem" }, error.message));
		}
	}

	await refresh();
	return () => { if (stream) release(stream.runID); };
}

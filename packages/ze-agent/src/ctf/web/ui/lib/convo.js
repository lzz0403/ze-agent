/**
 * convo.js — 对话页（chat.js）与实况页（tabs/liveTab.js）共用的 dsh 风格
 * 对话流渲染组件：思考折叠行、工具调用卡（单行摘要 + 点击展开 IN/OUT）、
 * markdown 流式累积（rAF 节流）、hover 消息操作行、吸底滚动助手。
 *
 * 流式协议与后端一致：ChatStreamEvent / LiveEvent 共用的
 * text / thinking / tool_start / tool_end / done / error 六帧——一个
 * ConvoStream 累积一个助手轮次，end() 收尾（终渲 markdown + 操作行）。
 */

import { h } from "./dom.js";
import { renderMarkdown } from "./md.js";
import { toast } from "../components/toast.js";

export const CONVO_SVG = {
	down: '<svg viewBox="0 0 16 16" width="15" height="15"><path d="M8 3.5v9M4.2 8.7L8 12.5l3.8-3.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	copy: '<svg viewBox="0 0 16 16" width="13" height="13"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 5.5V3.7A1.7 1.7 0 008.8 2H3.7A1.7 1.7 0 002 3.7v5.1A1.7 1.7 0 003.7 10.5h1.8" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
	chevron: '<svg viewBox="0 0 16 16" width="12" height="12"><path d="M5.5 3.5l5 4.5-5 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	think: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M5.2 12a3.1 3.1 0 01-.7-6.1A3.6 3.6 0 0111.2 4a3 3 0 01-.4 6z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M6.5 9.5h3M7 11h2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
	tool: {
		bash: '<svg viewBox="0 0 16 16" width="14" height="14"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M4.4 6l2.1 2-2.1 2M7.6 10h4" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>',
		read: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M4 1.8h5.4L12.5 5v9.2H4z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M6 6.8h4.5M6 9.2h4.5M6 11.6h2.8" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
		write: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M9.6 3.2l3.2 3.2L6.2 13H3v-3.2z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><path d="M8.4 4.4l3.2 3.2" stroke="currentColor" stroke-width="1.1"/></svg>',
		other: '<svg viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6L11 5M5 11l-1.4 1.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
	},
};

export const toolIcon = (name) => CONVO_SVG.tool[name] ?? (name === "edit" ? CONVO_SVG.tool.write : CONVO_SVG.tool.other);

export const FOLLOW_PX = 24; // 距底 ≤24px 视为吸底（dsh FOLLOW_THRESHOLD）

/** dsh 时间格式：当天 HH:mm，今年 M月D日 HH:mm，跨年加年份。 */
export function fmtMsgTime(ts) {
	if (!ts) return "";
	const d = new Date(ts);
	const now = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	if (d.toDateString() === now.toDateString()) return hm;
	const md = `${d.getMonth() + 1}月${d.getDate()}日`;
	return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}年${md} ${hm}`;
}

/** 复制按钮的 1s ✓ 反馈（dsh MessageIconActions 细节）。 */
async function copyFeedback(btn, text) {
	try {
		await navigator.clipboard.writeText(text);
		const old = btn.innerHTML;
		btn.innerHTML = "✓";
		btn.classList.add("ok");
		setTimeout(() => {
			btn.innerHTML = old;
			btn.classList.remove("ok");
		}, 1000);
	} catch {
		toast("复制失败", { error: true });
	}
}

/** 工具行的参数摘要：bash 取 command，read/write/edit 取 path。 */
function toolSummary(name, args) {
	if (args === null || typeof args !== "object") return "";
	const value = args.command ?? args.path ?? JSON.stringify(args);
	return String(value ?? "").replace(/\s+/g, " ").trim();
}

export const lastLine = (text) => text.trim().split("\n").filter(Boolean).pop() ?? "";

/** 思考块：默认折叠单行 [图标 + 思考 + 圆点 + 摘要]，流式时扫光。 */
export function thinkRow() {
	const summary = h("span", { class: "chat-think-summary" });
	const body = h("div", { class: "chat-think-body", hidden: true });
	const head = h(
		"button",
		{ class: "chat-think-head", type: "button", title: "展开/收起思考过程" },
		h("span", { class: "chat-think-icon", html: CONVO_SVG.think }),
		h("span", { class: "chat-think-title" }, "思考"),
		h("span", { class: "chat-dot" }, "·"),
		summary,
		h("span", { class: "chat-chevron", html: CONVO_SVG.chevron }),
	);
	const row = h("div", { class: "chat-think" }, head, body);
	head.addEventListener("click", () => {
		body.hidden = !body.hidden;
		row.classList.toggle("open", !body.hidden);
	});
	return { row, summary, body };
}

/** 工具调用卡：默认折叠单行，展开为 IN/OUT 两张 mono 卡片。 */
export function toolRow(name, args) {
	const outPre = h("pre", { class: "chat-io-body" }, "…");
	const body = h(
		"div",
		{ class: "chat-tool-body", hidden: true },
		h(
			"div",
			{ class: "chat-io" },
			h("span", { class: "chat-io-tag" }, "IN"),
			h("pre", { class: "chat-io-body" }, typeof args === "string" ? args : JSON.stringify(args, null, 2) ?? ""),
		),
		h("div", { class: "chat-io" }, h("span", { class: "chat-io-tag" }, "OUT"), outPre),
	);
	const stateDot = h("span", { class: "chat-tool-state" });
	const head = h(
		"button",
		{ class: "chat-tool-head", type: "button" },
		h("span", { class: "chat-tool-icon", html: toolIcon(name) }),
		h("span", { class: "chat-tool-name" }, name),
		h("span", { class: "chat-dot" }, "·"),
		h("span", { class: "chat-tool-summary" }, toolSummary(name, args)),
		stateDot,
		h("span", { class: "chat-chevron", html: CONVO_SVG.chevron }),
	);
	const row = h("div", { class: "chat-tool running" }, head, body);
	head.addEventListener("click", () => {
		body.hidden = !body.hidden;
		row.classList.toggle("open", !body.hidden);
	});
	const refs = {
		row,
		/** 填入执行结果并去掉 running 扫光。 */
		finish(isError, output) {
			row.classList.remove("running");
			row.classList.add(isError ? "error" : "done");
			outPre.textContent = output || (isError ? "(执行失败，无输出)" : "(无输出)");
		},
	};
	return refs;
}

/** hover 才显示的消息操作行：复制图标 + 时间戳。 */
export function msgActions(timestamp, copyText, usage) {
	const actions = h("div", { class: "chat-actions" });
	if (copyText) {
		const btn = h("button", { class: "chat-act", type: "button", title: "复制", html: CONVO_SVG.copy });
		btn.addEventListener("click", () => copyFeedback(btn, copyText()));
		actions.append(btn);
	}
	if (timestamp) {
		const usageTitle =
			usage && typeof usage === "object" ? `↑${usage.input ?? 0} ↓${usage.output ?? 0} tokens` : undefined;
		actions.append(h("span", { class: "chat-time", ...(usageTitle ? { title: usageTitle } : {}) }, fmtMsgTime(timestamp)));
	}
	return actions;
}

/** 历史助手消息（chat.js 会话历史渲染用）：text/thinking/toolCall 三块按序渲染。 */
export function assistantBlock(item, resultsById) {
	const asst = h("div", { class: "chat-msg chat-asst" });
	let allText = "";
	for (const part of item.parts ?? []) {
		if (part.kind === "text") {
			if (!part.text.trim()) continue;
			allText += `${part.text}\n\n`;
			asst.append(h("div", { class: "chat-md markdown", html: renderMarkdown(part.text, { codeHeader: true }) }));
		} else if (part.kind === "thinking") {
			const { row, summary, body } = thinkRow();
			summary.textContent = lastLine(part.text) || "（无内容）";
			body.textContent = part.text;
			asst.append(row);
		} else {
			const refs = toolRow(part.name, part.args);
			const result = resultsById.get(part.id);
			refs.finish(result?.isError === true, result?.output ?? "");
			asst.append(refs.row);
		}
	}
	if (item.stopReason === "aborted") asst.append(h("span", { class: "chat-stopped" }, "已停止"));
	if (item.stopReason === "error") {
		asst.append(
			h(
				"div",
				{ class: "chat-err" },
				h("span", { class: "chat-err-dot" }),
				h("strong", {}, "本轮失败"),
				h("span", { class: "chat-err-msg" }, item.errorMessage ?? "未知错误"),
			),
		);
	}
	asst.append(msgActions(item.timestamp, allText.trim() ? () => allText.trim() : null, item.usage));
	return asst;
}

/**
 * 流式助手轮次累积器：handle(event) 逐帧消费，end() 收尾。
 * onGrowth 在内容增长时回调（调用方做吸底滚动）。
 */
export class ConvoStream {
	constructor(asstEl, onGrowth) {
		this.asst = asstEl;
		this.onGrowth = typeof onGrowth === "function" ? onGrowth : () => {};
		this.tail = null; // "md" | "think" | "tool"
		this.mdEl = null;
		this.mdText = "";
		this.raf = 0;
		this.think = null; // thinkRow() refs
		this.thinkText = "";
		this.tools = new Map();
		this.ended = false;
	}

	handle(event) {
		if (this.ended) return;
		if (event.type === "text") this._mdAppend(event.delta);
		else if (event.type === "thinking") this._thinkAppend(event.delta);
		else if (event.type === "tool_start") {
			const refs = toolRow(event.name, event.args);
			this.tools.set(event.id, refs);
			this.asst.append(refs.row);
			this.tail = "tool";
			this.onGrowth();
		} else if (event.type === "tool_end") {
			const refs = this.tools.get(event.id);
			if (refs) refs.finish(event.isError, event.output ?? "");
			this.onGrowth();
		} else if (event.type === "done") {
			if (event.stopReason === "aborted") this.asst.append(h("span", { class: "chat-stopped" }, "本轮已中断"));
			if (event.stopReason === "error") {
				this.asst.append(h("div", { class: "chat-err" }, h("span", { class: "chat-err-dot" }), h("strong", {}, "模型请求失败"), h("span", { class: "chat-err-msg" }, event.errorMessage || "模型未提供错误详情")));
				this.onGrowth();
			}
		} else if (event.type === "error") {
			this.asst.append(
				h(
					"div",
					{ class: "chat-err" },
					h("span", { class: "chat-err-dot" }),
					h("strong", {}, "本轮失败"),
					h("span", { class: "chat-err-msg" }, event.message),
				),
			);
			this.onGrowth();
		}
	}

	_mdAppend(delta) {
		if (this.tail !== "md") {
			this.mdEl = h("div", { class: "chat-md markdown" });
			this.mdText = "";
			this.asst.append(this.mdEl);
			this.tail = "md";
		}
		this.mdText += delta;
		// rAF 节流：每个流式 chunk 只重渲染进行中的这一条 markdown
		if (!this.raf) {
			this.raf = requestAnimationFrame(() => {
				this.raf = 0;
				if (this.ended || !this.mdEl) return;
				this.mdEl.innerHTML = renderMarkdown(this.mdText, { codeHeader: true });
				this.onGrowth();
			});
		}
		this.onGrowth();
	}

	_thinkAppend(delta) {
		if (this.tail !== "think") {
			this.think = thinkRow();
			this.thinkText = "";
			this.think.row.classList.add("live");
			this.asst.append(this.think.row);
			this.tail = "think";
		}
		this.thinkText += delta;
		this.think.summary.textContent = lastLine(this.thinkText);
		this.think.body.textContent = this.thinkText;
		this.onGrowth();
	}

	/** 收尾：终渲进行中的 markdown、去掉扫光、追加操作行。 */
	end(timestamp) {
		if (this.ended) return;
		this.ended = true;
		if (this.raf) {
			cancelAnimationFrame(this.raf);
			this.raf = 0;
		}
		if (this.mdEl) this.mdEl.innerHTML = renderMarkdown(this.mdText, { codeHeader: true });
		this.think?.row.classList.remove("live");
		const asstEl = this.asst;
		const copySource = () =>
			[...asstEl.querySelectorAll(".chat-md")].map((node) => node.textContent.trim()).filter(Boolean).join("\n\n");
		this.asst.append(msgActions(timestamp ?? Date.now(), copySource));
		this.onGrowth();
	}

	/** 卸载时挂起未决的 rAF（页面切换后不再写 DOM）。 */
	dispose() {
		this.ended = true;
		if (this.raf) {
			cancelAnimationFrame(this.raf);
			this.raf = 0;
		}
	}
}

/**
 * 吸底滚动助手（dsh 语义）：pinned 布尔 + FOLLOW_PX 阈值；用户上翻解除
 * 钉底并显示「回到底部」浮钮，点浮钮或 followBottom(true) 强制吸底。
 * 返回 { followBottom, isPinned, dispose }。
 */
export function pinBottom(scroll, totopWrap, totopBtn) {
	let pinned = true;
	const onScroll = () => {
		pinned = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= FOLLOW_PX;
		totopWrap.classList.toggle("show", !pinned);
	};
	const onClick = () => {
		pinned = true;
		totopWrap.classList.remove("show");
		scroll.scrollTo({ top: scroll.scrollHeight, behavior: "smooth" });
	};
	scroll.addEventListener("scroll", onScroll);
	totopBtn.addEventListener("click", onClick);
	return {
		followBottom(force = false) {
			if (!pinned && !force) return;
			scroll.scrollTop = scroll.scrollHeight;
		},
		isPinned: () => pinned,
		dispose() {
			scroll.removeEventListener("scroll", onScroll);
			totopBtn.removeEventListener("click", onClick);
		},
	};
}

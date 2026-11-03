/**
 * liveView.js — 实况流列渲染器：实况 tab（liveTab.js）与对话页运行卡片的
 * 内嵌实况共用。消费 LiveFrame（{ seq, ts, agent, event }），把每个 agent
 * 的发言段渲染成 dsh 风格消息块（convo.js 的 ConvoStream）：
 *
 * - text/thinking/tool_start/tool_end/done/error → ConvoStream 流式累积；
 * - open/closed → 「agent 上线 / 已关闭」分隔行；
 * - 别的 agent 插话后，同一 agent 再起一段（聊天室式时间序）；
 * - agentChip 回调提供时每段头部带 chip（点击行为由调用方决定）。
 */

import { api, getToken } from "./api.js";
import { ConvoStream } from "./convo.js";
import { h } from "./dom.js";

export const liveAgentLabel = (id) => (id === "main" ? "main（主代理）" : id);

/** F24: 实况名录 — 由全流派生（含不在尾部窗口里的安静 agent）。 */
export async function fetchLiveAgents(runID) {
	return api(`/api/runs/${encodeURIComponent(runID)}/live/agents`);
}

/** F24: 分页历史 — agent 服务端过滤，beforeSeq 游标向前翻页。 */
export async function fetchLiveHistory(runID, { agent, beforeSeq, limit } = {}) {
	const params = new URLSearchParams();
	if (agent) params.set("agent", agent);
	if (Number.isInteger(beforeSeq)) params.set("beforeSeq", String(beforeSeq));
	if (Number.isInteger(limit)) params.set("limit", String(limit));
	const query = params.toString();
	return api(`/api/runs/${encodeURIComponent(runID)}/live/history${query ? `?${query}` : ""}`);
}

/** F24: SSE 从 after 续传（避开回放突刺）；onFrame 逐帧回调，返回关闭函数。 */
export function openLiveStream(runID, after, onFrame, onStatus = () => {}) {
	const params = new URLSearchParams();
	if (Number.isInteger(after) && after > 0) params.set("after", String(after));
	const token = getToken();
	if (token) params.set("token", token);
	const query = params.toString();
	const source = new EventSource(`/api/runs/${encodeURIComponent(runID)}/live${query ? `?${query}` : ""}`);
	source.onopen = () => onStatus("connected");
	source.onerror = () => onStatus("reconnecting");
	source.addEventListener("heartbeat", () => onStatus("connected"));
	source.onmessage = (message) => {
		try {
			onFrame(JSON.parse(message.data));
		} catch {
			// 坏帧不致命
		}
	};
	return () => source.close();
}

export class LiveFeed {
	constructor(column, { onGrowth, agentChip } = {}) {
		this.column = column;
		this.onGrowth = typeof onGrowth === "function" ? onGrowth : () => {};
		this.agentChip = agentChip ?? null;
		this.current = new Map(); // agentID → { el, stream }
	}

	sep(text) {
		this.column.append(h("div", { class: "live-sep muted small" }, text));
		this.onGrowth();
	}

	accept(frame) {
		const { agent, event, ts } = frame;
		if (event.type === "open") {
			this.end(agent.id, ts);
			this.sep(`${liveAgentLabel(agent.id)} 上线`);
			return;
		}
		if (event.type === "closed") {
			this.end(agent.id, ts);
			this.sep(`${liveAgentLabel(agent.id)} 已关闭`);
			return;
		}
		if (event.type === "retry") {
			this.end(agent.id, ts);
			this.sep(`${liveAgentLabel(agent.id)} 模型错误：${event.message}；${Math.ceil(event.delayMs / 1000)} 秒后重试 ${event.attempt}/${event.maxAttempts}`);
			return;
		}
		let segment = this.current.get(agent.id);
		if (segment !== undefined && this.column.lastElementChild !== segment.el) {
			segment.stream.end(ts);
			this.current.delete(agent.id);
			segment = undefined;
		}
		if (segment === undefined) {
			const chip = this.agentChip?.(agent.id) ?? null;
			const el = h("div", { class: "chat-msg chat-asst" }, ...(chip ? [chip] : []));
			this.column.append(el);
			segment = { el, stream: new ConvoStream(el, this.onGrowth) };
			this.current.set(agent.id, segment);
		}
		segment.stream.handle(event);
		if (event.type === "done") this.end(agent.id, ts);
	}

	end(agentID, ts) {
		const segment = this.current.get(agentID);
		if (segment !== undefined) {
			segment.stream.end(ts);
			this.current.delete(agentID);
		}
	}

	dispose() {
		for (const segment of this.current.values()) segment.stream.dispose();
		this.current.clear();
	}
}

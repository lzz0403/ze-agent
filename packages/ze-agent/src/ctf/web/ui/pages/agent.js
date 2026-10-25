/**
 * agent.js — per-agent page: meta card (state/refills/respawns/lastTurnAt)
 * plus the persistent JSONL transcript rendered as a conversation. Fixes the
 * old viewer, which dumped raw session-entry JSON because it never drilled
 * into message.content[] parts.
 */

import { h, patch, truncate } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { formatDateTime, timeAgo } from "../lib/fmt.js";
import { emptyState, statusPill } from "../components/kit.js";

// ---------------------------------------------------------------------------
// Session-entry → conversation rendering
// ---------------------------------------------------------------------------

function textParts(message) {
	const content = message?.content;
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content.filter((part) => part?.type === "text" && part.text).map((part) => part.text);
}

function thinkingParts(message) {
	const content = message?.content;
	if (!Array.isArray(content)) return [];
	return content.filter((part) => part?.type === "thinking" && part.thinking).map((part) => part.thinking);
}

function toolCallParts(message) {
	const content = message?.content;
	if (!Array.isArray(content)) return [];
	return content.filter((part) => part?.type === "toolCall");
}

function collapsible(summary, body, { open = false, className = "" } = {}) {
	return h(
		"details",
		{ class: className, ...(open ? { open: true } : {}) },
		h("summary", {}, summary),
		body,
	);
}

function toolCallNode(part) {
	const args = part.arguments;
	const preview = truncate(typeof args === "string" ? args : JSON.stringify(args), 160);
	return h(
		"div",
		{ class: "toolcall" },
		h("span", { class: "tool-glyph" }, "▶"),
		h("span", { class: "tool-name mono" }, part.name || "tool"),
		args ? collapsible(h("span", { class: "mono muted" }, preview), h("pre", { class: "mono small" }, typeof args === "string" ? args : JSON.stringify(args, null, 2)), { className: "tool-args" }) : null,
	);
}

function entryNode(entry) {
	if (!entry || entry.type === "session") return null;
	if (entry.type === "invalid") {
		return h("article", { class: "message system" }, h("pre", {}, entry.raw || ""));
	}
	const message = entry.message ?? entry.data?.message;
	const role = message?.role ?? entry.role ?? entry.type ?? "event";
	const stamp = entry.timestamp ? formatDateTime(new Date(entry.timestamp).getTime()) : "";

	if (role === "toolResult" || entry.type === "toolResult" || message?.role === "toolResult") {
		const source = message ?? entry;
		const text = textParts(source).join("\n");
		const name = source.toolName ?? "tool";
		const isError = source.isError === true;
		return h(
			"article",
			{ class: `message tool${isError ? " error" : ""}` },
			h("div", { class: "msg-head" }, h("strong", {}, `↳ ${name}`), h("span", { class: "muted mono small" }, stamp)),
			text
				? collapsible(h("span", { class: "muted" }, truncate(text.replace(/\s+/g, " "), 200)), h("pre", {}, text), { className: "tool-result" })
				: null,
			source.details ? collapsible("details", h("pre", { class: "mono small" }, JSON.stringify(source.details, null, 2)), { className: "tool-details" }) : null,
		);
	}

	const texts = textParts(message);
	const thinkings = thinkingParts(message);
	const toolCalls = toolCallParts(message);
	const fallback = texts.length === 0 && thinkings.length === 0 && toolCalls.length === 0;

	return h(
		"article",
		{ class: `message ${role}` },
		h("div", { class: "msg-head" }, h("strong", {}, role), h("span", { class: "muted mono small" }, stamp)),
		thinkings.map((text) => collapsible(h("span", { class: "muted" }, `思考过程 · ${truncate(text.replace(/\s+/g, " "), 120)}`), h("pre", { class: "thinking-body" }, text), { className: "thinking" })),
		texts.map((text) => h("pre", { class: "msg-text" }, text)),
		toolCalls.map(toolCallNode),
		fallback ? h("pre", { class: "msg-text" }, typeof entry.content === "string" ? entry.content : JSON.stringify(entry, null, 2)) : null,
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export async function mount(el, { id: runID, root, aid }) {
	const treeNavSlot = h("aside", { class: "agent-nav" });
	const metaSlot = h("div", { class: "agent-meta-slot" });
	const transcriptSlot = h("div", { class: "transcript" });

	el.append(
		h(
			"div",
			{ class: "page agent-detail-page" },
			h(
				"header",
				{ class: "topbar" },
				h(
					"div",
					{},
					h("div", { class: "eyebrow" }, "Agent transcript"),
					h("h2", { class: "mono" }, aid),
					h("p", { class: "subtitle" }, `树 ${root} · 持久化 JSONL 会话`),
				),
				h("div", { class: "actions" }, h("a", { class: "btn", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}` }, "← 返回树")),
			),
			h("div", { class: "agent-workspace" }, treeNavSlot, h("section", { class: "agent-transcript-panel" }, h("div", { class: "agent-transcript-heading" }, h("span", { class: "eyebrow" }, "SESSION TIMELINE"), h("strong", {}, "会话过程"), h("span", { class: "muted small" }, "思考、工具调用与结果")), transcriptSlot), h("aside", { class: "agent-inspector" }, h("div", { class: "agent-inspector-heading" }, "智能体详情"), metaSlot)),
		),
	);

	try {
		const [data, treeData] = await Promise.all([
			api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}/agents/${encodeURIComponent(aid)}/transcript`).catch((error) => ({ error })),
			api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}`).catch(() => null),
		]);
		const agent = data.agent ?? treeData?.tree?.agents?.[aid];
		if (!agent) throw data.error || new Error("找不到该代理");
		const agents = Object.values(treeData?.tree?.agents ?? {});
		patch(treeNavSlot,
			h("div", { class: "agent-nav-heading" }, h("strong", {}, "任务与智能体"), h("span", { class: "mono muted" }, String(agents.length))),
			h("a", { class: "agent-nav-root", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}` }, h("span", { class: "eyebrow" }, "调查树"), h("strong", {}, treeData?.tree?.records?.[treeData.tree.seedIdea]?.payload?.title || root), h("span", { class: "muted small" }, "查看拓扑与黑板记录 →")),
			h("div", { class: "agent-nav-list" }, agents.length ? agents.map((item) => h("a", { class: `agent-nav-row${item.id === aid ? " active" : ""}`, href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}/agents/${encodeURIComponent(item.id)}` }, h("span", { class: "mono" }, item.id), h("span", {}, treeData.tree.records?.[item.ideaRecord]?.payload?.title || item.ideaRecord || "代理"), statusPill(item.state))) : h("div", { class: "agent-nav-row active" }, h("span", { class: "mono" }, aid), h("span", {}, "当前代理"))),
		);
		patch(
			metaSlot,
			h(
				"div",
				{ class: "agent-meta" },
				h("div", { class: "agent-meta-title" }, h("span", { class: "eyebrow" }, "SELECTED AGENT"), h("strong", { class: "mono" }, aid)),
				h("div", { class: "row" }, h("span", { class: "muted" }, "状态"), statusPill(agent.state)),
				h("div", { class: "row" }, h("span", { class: "muted" }, "想法记录"), h("span", { class: "mono" }, agent.ideaRecord)),
				h("div", { class: "row" }, h("span", { class: "muted" }, "子代"), h("span", {}, String(agent.children?.length ?? 0))),
				h("div", { class: "row" }, h("span", { class: "muted" }, "补充 / 重生"), h("span", {}, `${agent.refills ?? 0} / ${agent.respawns ?? 0}`)),
				h("div", { class: "row" }, h("span", { class: "muted" }, "末回合"), h("span", {}, agent.lastTurnAt ? timeAgo(agent.lastTurnAt) : "暂无")),
				h("div", { class: "row" }, h("span", { class: "muted" }, "谱系"), h("span", { class: "mono small" }, (agent.lineage ?? []).join(" → ") || "—")),
			),
		);

		const sessions = data.sessions || [];
		if (sessions.length === 0) {
			patch(transcriptSlot, emptyState(data.error?.status === 404 ? "此服务未提供持久化会话接口。" : "该代理尚无持久化会话内容。"));
		} else {
			patch(
				transcriptSlot,
				sessions.map((session) =>
					h(
						"section",
						{ class: "session-block" },
						h("div", { class: "session-path mono small muted" }, session.path),
						session.entries.map(entryNode),
					),
				),
			);
		}
	} catch (error) {
		patch(transcriptSlot, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
	}

	return () => {};
}

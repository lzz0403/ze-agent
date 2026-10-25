/** A compact, evidence-first timeline for the run workbench. */

import { h, patch, truncate } from "../lib/dom.js";
import { formatClock } from "../lib/fmt.js";

const MAX_ITEMS = 140;
const HTTP_RE = /\b(?:http|fetch|request|browser|web)\b|请求/i;
const RECORD_LABELS = {
	observation: "观察记录",
	claim: "发现与判断",
	flag: "Flag 候选",
	"tool-evidence": "工具证据",
	fact: "共享事实",
	exhaustion: "受阻记录",
};
const EVENT_LABELS = {
	seeds: "侦察完成", plant: "创建任务", turn: "智能体回合", patrol: "调度巡检",
	wake: "唤醒智能体", steer: "方向调整", revive: "恢复任务", refill: "补充节点",
	archive: "归档任务", flag: "Flag 候选", finish: "运行结束", error: "运行异常",
	abort: "中止运行", run: "运行启动", console: "控制台操作", ask: "等待回答",
	kill: "关闭智能体", intake: "接入确认",
};

function jsonText(value) {
	if (typeof value === "string") return value;
	try { return JSON.stringify(value, null, 2) ?? ""; } catch { return String(value ?? ""); }
}

function recordSummary(record) {
	const p = record.payload ?? {};
	return p.summary || p.statement || p.title || p.candidateFlag || p.progress || p.text || record.id;
}

const eventKey = (event) => event.id ?? `${event.ts}:${event.type}:${event.message}`;

function itemsFromFrames(frames) {
	const tools = new Map();
	const speech = new Map();
	const items = [];
	const flushSpeech = (agent) => {
		const entry = speech.get(agent);
		if (!entry || !entry.text.trim()) return;
		items.push({ key: `say:${entry.seq}`, ts: entry.ts, category: "agent", agent,
			title: `${agent === "main" ? "主代理" : agent} · 调查记录`, description: entry.text.trim() });
		speech.delete(agent);
	};
	for (const frame of frames) {
		const e = frame.event;
		const agent = frame.agent?.id ?? "main";
		if (e.type === "text") {
			let entry = speech.get(agent);
			if (!entry) { entry = { seq: frame.seq, ts: frame.ts, text: "" }; speech.set(agent, entry); }
			entry.text += e.delta;
			continue;
		}
		if (e.type === "tool_start") {
			flushSpeech(agent);
			tools.set(`${agent}:${e.id}`, frame);
			continue;
		}
		if (e.type === "tool_end") {
			const start = tools.get(`${agent}:${e.id}`);
			const name = start?.event?.name ?? "工具调用";
			const args = start?.event?.args;
			const command = jsonText(args);
			const category = HTTP_RE.test(name) || (args && typeof args === "object" && "method" in args && "url" in args) ? "request" : "command";
			items.push({ key: `tool:${frame.seq}`, ts: start?.ts ?? frame.ts, category, agent,
				title: name, description: `${agent} ${e.isError ? "执行失败" : "执行完成"}`,
				command, output: e.output, error: e.isError, frame });
			tools.delete(`${agent}:${e.id}`);
			continue;
		}
		if (e.type === "done" || e.type === "closed" || e.type === "error") flushSpeech(agent);
		if (e.type === "error") items.push({ key: `error:${frame.seq}`, ts: frame.ts, category: "agent", agent,
			title: `${agent} · 运行异常`, description: e.message, error: true, frame });
	}
	for (const agent of speech.keys()) flushSpeech(agent);
	return items;
}

export function createWorkbenchActivity({ onSelect, onCounts, footer } = {}) {
	const list = h("div", { class: "wb-activity-list" });
	const el = h("div", { class: "wb-activity-scroll" }, list);
	let events = [];
	let frames = [];
	let records = [];
	let filter = "all";
	let query = "";
	let agentFilter = "all";
	let selected = null;
	let renderTimer = null;

	function prepare() {
		const activeLiveAgents = new Set(frames.filter((frame) => ["text", "tool_start", "tool_end"].includes(frame.event?.type)).map((frame) => frame.agent?.id));
		const eventItems = events.filter((event) => {
			if (event.type !== "turn") return true;
			const agentID = /\bt\d+\/a\d+\b/.exec(event.message)?.[0];
			return !agentID || !activeLiveAgents.has(agentID);
		}).map((event) => ({
			key: `event:${eventKey(event)}`, ts: event.ts,
			category: event.type === "flag" ? "discovery" : "agent", agent: null,
			title: EVENT_LABELS[event.type] ?? event.type, description: event.message, event,
		}));
		const cited = new Set(records.filter((record) => ["claim", "flag", "fact"].includes(record.kind)).flatMap((record) => record.refs ?? []));
		const recordItems = records.filter((record) => RECORD_LABELS[record.kind] && !(record.kind === "observation" && cited.has(record.id))).map((record) => ({
			key: `record:${record.id}`, ts: record.ts, category: "discovery", agent: record.author,
			title: RECORD_LABELS[record.kind], description: String(recordSummary(record)), record,
			command: record.kind === "flag" ? String(record.payload?.command ?? "") : "",
			output: record.kind === "flag" ? String(record.payload?.observation ?? "") : "",
		}));
		return [...eventItems, ...itemsFromFrames(frames), ...recordItems]
			.sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key)).slice(-MAX_ITEMS);
	}

	function row(item) {
		const icon = item.category === "request" ? "↗" : item.category === "command" ? "⌘" : item.category === "discovery" ? "◈" : "◉";
		const code = item.command || item.output;
		return h("button", { type: "button", class: `wb-activity wb-kind-${item.category}${item.error ? " is-error" : ""}${selected === item.key ? " selected" : ""}`,
			onclick: () => { selected = item.key; render(); onSelect?.(item); } },
			h("time", { class: "mono" }, formatClock(item.ts)),
			h("span", { class: "wb-activity-icon" }, icon),
			h("span", { class: "wb-activity-main" },
				h("span", { class: "wb-activity-title" }, item.title,
				item.agent ? h("span", { class: "wb-activity-agent mono" }, item.agent) : null),
				h("span", { class: "wb-activity-description" }, truncate(item.description, item.category === "discovery" ? 450 : 240)),
				code ? h("span", { class: "wb-activity-code mono" },
					item.command ? h("span", { class: "wb-activity-command" }, truncate(item.command, 180)) : null,
					item.output ? h("span", { class: "wb-activity-output" }, truncate(item.output, 680)) : null,
				) : null,
			),
		);
	}

	function render() {
		const all = prepare();
		const counts = Object.fromEntries(["all", "agent", "command", "request", "discovery"].map((key) => [key, key === "all" ? all.length : all.filter((item) => item.category === key).length]));
		onCounts?.(counts);
		const visible = all.filter((item) => (filter === "all" || item.category === filter)
			&& (agentFilter === "all" || item.agent === agentFilter)
			&& (!query || `${item.title} ${item.description} ${item.command ?? ""} ${item.output ?? ""} ${item.agent ?? ""}`.toLowerCase().includes(query)));
		const oldSelected = [...list.children].find((child) => child.classList.contains("selected"));
		const oldSelectedY = oldSelected?.getBoundingClientRect().top;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
		const oldTop = el.scrollTop;
		patch(list, visible.length ? visible.map(row) : h("div", { class: "wb-activity-empty" }, all.length ? "没有匹配的调查记录" : "代理开始调查后，工具输出和证据会显示在这里。"), footer);
		const newSelected = [...list.children].find((child) => child.classList.contains("selected"));
		if (oldSelectedY !== undefined && newSelected) el.scrollTop = oldTop + newSelected.getBoundingClientRect().top - oldSelectedY;
		else el.scrollTop = nearBottom ? el.scrollHeight : oldTop;
	}

	function schedule() {
		if (renderTimer !== null) return;
		renderTimer = setTimeout(() => { renderTimer = null; render(); }, 180);
	}

	return {
		el,
		setEvents(value) { events = [...new Map(value.map((event) => [eventKey(event), event])).values()]; schedule(); },
		addEvent(value) { if (events.some((event) => eventKey(event) === eventKey(value))) return; events = [...events.slice(-499), value]; schedule(); },
		setFrames(value) { frames = value; schedule(); },
		addFrame(value) { if (frames.some((frame) => frame.seq === value.seq)) return; frames = [...frames.slice(-2999), value]; schedule(); },
		setRecords(value) { records = value; schedule(); },
		setFilter(value) { filter = value; render(); },
		setQuery(value) { query = value.trim().toLowerCase(); render(); },
		setAgent(value) { agentFilter = value; render(); },
		focusLatestDiscovery() {
			const item = [...prepare()].reverse().find((entry) => entry.record && entry.record.kind !== "flag");
			if (!item) return;
			selected = item.key;
			render();
			onSelect?.(item);
			const node = [...list.children].find((child) => child.classList.contains("selected"));
			if (node) el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - Math.round(el.clientHeight * 0.5);
		},
		dispose() { if (renderTimer !== null) clearTimeout(renderTimer); },
	};
}

/**
 * tree.js — tree detail: the agent hierarchy (agent state and idea status
 * labeled separately), plus the structured blackboard record feed with
 * per-kind rendering, death attribution, and explicit revival.
 */

import { debounce, h, patch } from "../lib/dom.js";
import { api, post } from "../lib/api.js";
import { acquire, release } from "../lib/sse.js";
import { timeAgo } from "../lib/fmt.js";
import { emptyState, pill, promptDialog, sectionTitle, statusPill } from "../components/kit.js";
import { createForestGraph } from "../components/graph.js";
import { toast } from "../components/toast.js";

const KIND_TONES = { idea: "cyan", observation: "blue", claim: "purple", flag: "gold", exhaustion: "red", note: "gray" };
const KIND_LABELS = { idea: "想法", observation: "观察", claim: "断言", flag: "flag", exhaustion: "力竭", note: "笔记" };

// ---------------------------------------------------------------------------
// Agent hierarchy (rendered by the shared topology component)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Blackboard records
// ---------------------------------------------------------------------------

function kv(label, value, { mono = false, pre = false } = {}) {
	if (value === undefined || value === null || value === "") return null;
	return h(
		"div",
		{ class: "kv" },
		h("span", { class: "kv-label" }, label),
		h(pre ? "pre" : "span", { class: `kv-value${mono ? " mono" : ""}` }, String(value)),
	);
}

function recordBody(runID, record, active) {
	const p = record.payload ?? {};
	switch (record.kind) {
		case "idea": {
			const dead = p.status === "dead";
			const reviveBtn =
				dead && active
					? h("button", {
							class: "btn small",
							type: "button",
							onclick: async () => {
								const reason = await promptDialog(`复活想法 ${record.id}`, { placeholder: "复活原因（必填）" });
								if (!reason) return;
								try {
									await post(`/api/runs/${encodeURIComponent(runID)}/revive`, { recordID: record.id, reason });
									toast("想法已复活");
								} catch (error) {
									toast(error.message, { error: true });
								}
							},
						}, "复活此想法")
					: null;
			return h(
				"div",
				{ class: "record-body" },
				h("div", { class: "record-title" }, p.title || record.id),
				kv("Prompt", p.prompt, { pre: true }),
				kv("父步骤", p.parentStep),
				h("div", { class: "kv" }, h("span", { class: "kv-label" }, "状态"), statusPill(p.status ?? "alive")),
				p.death
					? h(
							"div",
							{ class: "death-box" },
							h("div", { class: "death-title" }, `死亡归因 · ${timeAgo(p.death.at)}`),
							h("div", {}, p.death.reason),
							p.death.evidence?.length ? h("div", { class: "muted small mono" }, `证据: ${p.death.evidence.join(", ")}`) : null,
						)
					: null,
				p.revival ? h("div", { class: "revival-box" }, `已复活（${p.revival.by}，${timeAgo(p.revival.at)}）：${p.revival.reason}`) : null,
				reviveBtn,
				p.fingerprint
					? h("details", { class: "fingerprint" }, h("summary", {}, "去重指纹"), h("pre", { class: "mono small" }, p.fingerprint))
					: null,
			);
		}
		case "claim":
			return h(
				"div",
				{ class: "record-body" },
				h("div", { class: "record-title" }, p.statement),
				h("div", { class: "kv" }, h("span", { class: "kv-label" }, "状态"), statusPill(p.status ?? "proposed")),
				p.evidence?.length ? kv("证据", p.evidence.join(", "), { mono: true }) : null,
				p.assumptions?.length ? kv("假设", p.assumptions.join("；")) : null,
			);
		case "observation":
			return h(
				"div",
				{ class: "record-body" },
				h("div", { class: "record-title" }, p.summary),
				h("div", { class: "kv" }, h("span", { class: "kv-label" }, "来源"), pill(p.source ?? "unknown", "blue")),
				kv("目标", p.target, { mono: true }),
			);
		case "flag":
			return h(
				"div",
				{ class: "record-body" },
				h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), p.candidateFlag || record.id),
				h("div", { class: "kv" }, h("span", { class: "kv-label" }, "状态"), statusPill(p.status ?? "verified")),
				kv("目标", p.target, { mono: true }),
				kv("命令", p.command, { mono: true, pre: true }),
				kv("观察", p.observation, { pre: true }),
			);
		case "exhaustion":
			return h(
				"div",
				{ class: "record-body" },
				kv("受阻于", p.blockedAt),
				kv("进展", p.progress, { pre: true }),
				kv("缺口", p.missing, { pre: true }),
				p.tried?.length
					? h(
							"div",
							{ class: "kv" },
							h("span", { class: "kv-label" }, "已尝试"),
							h("ul", { class: "tried-list" }, p.tried.map((t) => h("li", {}, h("strong", {}, t.idea), " → ", t.result))),
						)
					: null,
			);
		default: {
			const text = p.text ?? p.note ?? Object.entries(p).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
			return h("div", { class: "record-body" }, h("pre", { class: "kv-value" }, text));
		}
	}
}

function recordCard(runID, record, active) {
	return h(
		"article",
		{ class: `record kind-${record.kind}${record.kind === "idea" && record.payload?.status === "dead" ? " dead" : ""}` },
		h(
			"div",
			{ class: "record-head" },
			h("span", { class: `pill tone-${KIND_TONES[record.kind] ?? "gray"}` }, KIND_LABELS[record.kind] ?? record.kind),
			h("span", { class: "mono muted small" }, record.id),
			h("span", { class: "muted small" }, record.author),
			h("span", { class: "muted small" }, timeAgo(record.ts)),
		),
		recordBody(runID, record, active),
		record.refs?.length ? h("div", { class: "refs mono small" }, `refs: ${record.refs.join(", ")}`) : null,
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const KIND_FILTERS = ["idea", "observation", "claim", "flag", "exhaustion", "note"];

export async function mount(el, { id: runID, root }) {
	const stream = acquire(runID);

	let tree = null;
	let active = false;
	const kindFilter = new Set();

	// filter chips (persistent)
	const chips = KIND_FILTERS.map((kind) => {
		const chip = h(
			"button",
			{
				class: "chip",
				type: "button",
				dataset: { tone: KIND_TONES[kind] },
				onclick: () => {
					if (kindFilter.has(kind)) kindFilter.delete(kind);
					else kindFilter.add(kind);
					chip.classList.toggle("off", kindFilter.size > 0 && !kindFilter.has(kind));
					renderFeed();
				},
			},
			KIND_LABELS[kind],
		);
		return chip;
	});

	const graph = createForestGraph({
		onAgent: (t, agent) => {
			location.hash = `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(t.root)}/agents/${encodeURIComponent(agent.id)}`;
		},
	});
	const graphSlot = h("div", { class: "tree-graph-slot" }, graph.el);
	const feedSlot = h("div", { class: "record-feed" });
	const feedCount = h("span", { class: "muted small" });
	const summarySlot = h("aside", { class: "card sticky" });
	const treeNavSlot = h("aside", { class: "tree-nav" });

	el.append(
		h(
			"div",
			{ class: "page tree-detail-page" },
			h(
				"header",
				{ class: "topbar" },
				h(
					"div",
					{},
					h("div", { class: "eyebrow" }, "Tree detail"),
					h("h2", { class: "mono" }, root),
					h("p", { class: "subtitle" }, "代理层级图、黑板证据流与死亡归因。"),
				),
				h("div", { class: "actions" }, h("a", { class: "btn", href: `#/runs/${encodeURIComponent(runID)}/forest` }, "← 返回森林")),
			),
			h(
				"div",
				{ class: "tree-workspace" },
				treeNavSlot,
				h(
					"section",
					{ class: "tree-primary" },
					graphSlot,
					sectionTitle("黑板记录", h("span", {}, feedCount)),
					h("div", { class: "chips" }, chips),
					feedSlot,
				),
				summarySlot,
			),
		),
	);

	function renderGraph() {
		if (!tree) return;
		graph.setData([{ root: tree.root, dead: tree.dead, archived: tree.archived === true, agents: tree.agents, records: tree.records }]);
	}

	function renderFeed() {
		if (!tree) return;
		const records = Object.values(tree.records).sort((a, b) => b.ts - a.ts);
		const visible = records.filter((record) => kindFilter.size === 0 || kindFilter.has(record.kind));
		patch(feedCount, `${visible.length}/${records.length} 条`);
		patch(feedSlot, visible.length ? visible.map((record) => recordCard(runID, record, active)) : emptyState("没有匹配的记录"));
	}

	function renderSummary() {
		if (!tree) return;
		const status = tree.archived ? "archived" : tree.dead ? "dead" : "alive";
		const agents = Object.values(tree.agents);
		const titleFor = (agent) => tree.records?.[agent.ideaRecord]?.payload?.title || agent.id;
		patch(treeNavSlot,
			h("div", { class: "tree-nav-head" }, h("strong", {}, "任务与代理"), h("span", { class: "mono muted" }, String(agents.length))),
			h("div", { class: "tree-nav-seed" }, h("span", { class: "eyebrow" }, "当前调查树"), h("strong", {}, tree.records?.[tree.seedIdea]?.payload?.title || tree.seedIdea || tree.root), statusPill(status)),
			h("div", { class: "tree-nav-list" }, agents.map((agent, index) => h("a", { class: `tree-nav-agent${index === 0 ? " active" : ""}`, href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}/agents/${encodeURIComponent(agent.id)}` }, h("span", { class: "mono" }, agent.id), h("span", {}, titleFor(agent)), statusPill(agent.state)))),
			h("a", { class: "tree-nav-back", href: `#/runs/${encodeURIComponent(runID)}/forest` }, "← 查看全部任务树"),
		);
		patch(
			summarySlot,
			h("h3", {}, "树概要"),
			h("div", { class: "stack small" },
				h("div", { class: "row" }, h("span", { class: "muted" }, "状态"), statusPill(status)),
				h("div", { class: "row" }, h("span", { class: "muted" }, "代理"), h("strong", {}, String(agents.length))),
				h("div", { class: "row" }, h("span", { class: "muted" }, "运行中"), h("strong", {}, String(agents.filter((a) => a.state === "active").length))),
				h("div", { class: "row" }, h("span", { class: "muted" }, "受阻"), h("strong", {}, String(agents.filter((a) => a.state === "failed").length))),
				h("div", { class: "row" }, h("span", { class: "muted" }, "记录"), h("strong", {}, String(Object.keys(tree.records).length))),
				h("div", { class: "row" }, h("span", { class: "muted" }, "种子"), h("span", { class: "mono" }, tree.seedIdea)),
			),
			h("h3", {}, "代理进展"),
			h("div", { class: "tree-summary-agents" }, agents.map((agent) => h("a", { href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}/agents/${encodeURIComponent(agent.id)}` }, h("span", { class: "mono" }, agent.id), h("span", {}, titleFor(agent)), statusPill(agent.state)))),
		);
	}

	async function load() {
		try {
			const [{ tree: loaded }, consoleView] = await Promise.all([
				api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}`),
				api(`/api/runs/${encodeURIComponent(runID)}/console`).catch(() => null),
			]);
			tree = loaded;
			active = consoleView?.active ?? false;
			renderGraph();
			renderFeed();
			renderSummary();
		} catch (error) {
			patch(graphSlot, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
		}
	}

	const debouncedLoad = debounce(load, 800);
	const off = stream.on("*", (event) => {
		if (["turn", "plant", "archive", "revive", "refill", "flag", "finish", "wake", "kill", "patrol"].includes(event.type)) debouncedLoad();
	});
	await load();

	return () => {
		off();
		release(runID);
	};
}

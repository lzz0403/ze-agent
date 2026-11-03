/**
 * liveTab.js — 实况 tab（#/runs/:id/live）：dsh 对话风格的多 agent 实时视图。
 *
 * F24 数据流（dsh 式分页，取代 2000 帧环形缓冲的回放突刺）：
 * - 名录来自 GET /live/agents——由全流派生，安静的主代理也在列；
 * - 视野历史来自 GET /live/history?agent=<id> 的游标分页，顶部「加载更早」
 *   向前翻页，prepend 后做高度补偿保持滚动位置；
 * - SSE（/live?after=<tail>）只接新帧，不再有进入时的整段回放；
 * - 渲染分场合：翻页/切 agent 一次性批量渲染；流式帧只动当前那一段；
 *   名录只在 agent 集合/开关状态真正变化时重建（不再逐帧重建）。
 *
 * 视野是单 agent：默认主代理，点名录里的任意 agent 切换。帧按 agent 缓存。
 */

import { api } from "../../lib/api.js";
import { CONVO_SVG, pinBottom } from "../../lib/convo.js";
import { h, clear } from "../../lib/dom.js";
import { formatDateTime } from "../../lib/fmt.js";
import { LiveFeed, fetchLiveAgents, fetchLiveHistory, liveAgentLabel, openLiveStream } from "../../lib/liveView.js";

const PAGE_SIZE = 500;

export async function mount(el, ctx) {
	const { runID } = ctx;
	let selection = "main"; // 默认主代理；名录点击切换
	let disposed = false;
	let connection = "connecting";
	let lastHeartbeat = 0;

	// ---- 布局：左名录 + 右对话列（复用 chat-* 滚动/消息样式）------------------

	const rosterEl = h("div", { class: "live-roster" });
	const inspector = h("aside", { class: "live-inspector" });
	const streamTitle = h("div", { class: "live-stream-title" });
	const column = h("div", { class: "chat-flow live-flow" });
	const totopBtn = h("button", { class: "chat-totop", type: "button", title: "回到底部", html: CONVO_SVG.down });
	const totopWrap = h("div", { class: "chat-totop-wrap live-totop" }, totopBtn);
	const scroll = h("div", { class: "chat-scroll live-scroll" }, column, totopWrap);
	el.append(h("div", { class: "live-wrap" }, rosterEl, h("div", { class: "live-main" }, streamTitle, scroll), inspector));

	let batching = false; // 批量渲染期间不逐帧吸底
	const scroller = pinBottom(scroll, totopWrap, totopBtn);
	const growth = () => {
		if (!batching) scroller.followBottom();
	};

	// ---- 状态：agent 名录 + 每 agent 已加载帧缓存 + 分页游标 -------------------

	const agents = new Map(); // id → { ref, open, lastTs }
	const framesByAgent = new Map(); // id → frame[]（升序，已加载进缓存的）
	const pageInfo = new Map(); // id → { oldestSeq, hasMore }
	const pending = new Map(); // id → frame[]（该 agent 历史页拉取期间到达的实时帧暂存）
	const treeTitles = new Map(); // tree root → seed 标题
	let tailSeq = 0; // 全流最新 seq：SSE 续传锚点 + 帧去重
	let rosterSig = "";
	let viewToken = 0; // 慢响应不覆盖更新的视野
	let fetching = null; // 正在拉历史页的 agent
	let loadingOlder = false;

	let feed = new LiveFeed(column, { onGrowth: growth });
	const newFeed = () => new LiveFeed(column, { onGrowth: growth });

	// ---- 名录 ------------------------------------------------------------------

	const rosterRow = (key, label, opts = {}) =>
		h(
			"button",
			{
				class: `live-agent${selection === key ? " active" : ""}`,
				type: "button",
				onclick: () => void select(key),
			},
			opts.dot === undefined ? null : h("span", { class: `live-dot${opts.dot ? " on" : ""}` }),
			h("span", { class: "live-agent-label" }, label),
		);

	const renderInspector = () => {
		const entry = agents.get(selection);
		const frames = framesByAgent.get(selection) ?? [];
		const tree = entry?.ref.tree;
		clear(streamTitle);
		clear(inspector);
		const transport = connection === "reconnecting" || (lastHeartbeat > 0 && Date.now() - lastHeartbeat > 40_000)
			? "实况连接中断，正在重连"
			: connection === "connecting" ? "连接实况中" : "实况连接正常";
		const silence = entry?.open && entry.lastTs && Date.now() - entry.lastTs > 30_000
			? ` · 模型 ${Math.floor((Date.now() - entry.lastTs) / 1000)} 秒无新内容`
			: "";
		streamTitle.append(h("span", { class: "eyebrow" }, "LIVE STREAM"), h("strong", {}, liveAgentLabel(selection)), h("span", { class: "muted small" }, `${transport}${silence}`));
		inspector.append(
			h("div", { class: "live-inspector-heading" }, h("span", { class: "eyebrow" }, "AGENT INSPECTOR"), h("h3", {}, "代理详情")),
			h("div", { class: "live-inspector-id mono" }, selection),
			h("div", { class: "row" }, h("span", { class: "muted" }, "状态"), h("strong", {}, entry?.open === true ? "运行中" : entry?.open === false ? "已停止或无输出" : "状态未知")),
			h("div", { class: "row" }, h("span", { class: "muted" }, "角色"), h("strong", {}, entry?.ref.role === "main" || selection === "main" ? "主代理" : "树代理")),
			h("div", { class: "row" }, h("span", { class: "muted" }, "已加载帧"), h("strong", { class: "mono" }, String(frames.length))),
			h("div", { class: "row" }, h("span", { class: "muted" }, "最近活动"), h("span", { class: "small" }, entry?.lastTs ? formatDateTime(entry.lastTs) : "暂无")),
			tree ? h("div", { class: "live-inspector-links" }, h("span", { class: "muted small" }, "所属任务树"), h("strong", {}, treeTitles.get(tree) || tree), h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree)}/agents/${encodeURIComponent(selection)}` }, "打开完整会话 →"), h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree)}` }, "查看任务树")) : h("div", { class: "live-inspector-links" }, h("a", { class: "btn small", href: `#/runs/${encodeURIComponent(runID)}/console` }, "返回控制台")),
		);
	};

	const renderRoster = () => {
		if (disposed) return;
		rosterSig = [...agents.values()].map((entry) => `${entry.ref.id}:${entry.open ? 1 : 0}`).join("|");
		clear(rosterEl);
		rosterEl.append(h("div", { class: "live-roster-title muted small" }, "实况"));
		if (![...agents.values()].some((entry) => entry.ref.role === "main")) rosterEl.append(rosterRow("main", "主代理", { dot: false }));
		for (const entry of agents.values()) {
			if (entry.ref.role === "main") rosterEl.append(rosterRow(entry.ref.id, liveAgentLabel(entry.ref.id), { dot: entry.open }));
		}
		const trees = new Map(); // root → entries
		for (const entry of agents.values()) {
			if (entry.ref.role !== "tree") continue;
			const root = entry.ref.tree ?? "?";
			if (!trees.has(root)) trees.set(root, []);
			trees.get(root).push(entry);
		}
		for (const [root, entries] of [...trees.entries()].sort()) {
			const title = treeTitles.get(root);
			rosterEl.append(h("div", { class: "live-tree-head muted small" }, title !== undefined ? `${root} · ${title}` : root));
			for (const entry of entries.sort((a, b) => a.ref.id.localeCompare(b.ref.id))) {
				rosterEl.append(rosterRow(entry.ref.id, entry.ref.id, { dot: entry.open }));
			}
		}
		renderInspector();
	};

	/** 逐帧路径的名录门控：只有 agent 集合/开关状态变化才重建。 */
	const renderRosterIfChanged = () => {
		const sig = [...agents.values()].map((entry) => `${entry.ref.id}:${entry.open ? 1 : 0}`).join("|");
		if (sig !== rosterSig) renderRoster();
	};

	const ensureAgent = (ref) => {
		let entry = agents.get(ref.id);
		if (entry === undefined) {
			entry = { ref, open: false, lastTs: 0 };
			agents.set(ref.id, entry);
		}
		return entry;
	};

	const syncAgents = (list) => {
		for (const info of list) {
			const ref = { id: info.id, ...(typeof info.tree === "string" ? { tree: info.tree } : {}), role: info.role };
			const existing = agents.get(info.id);
			if (existing === undefined) agents.set(info.id, { ref, open: info.open === true, lastTs: info.lastTs ?? 0 });
			else {
				existing.open = info.open === true;
				existing.lastTs = info.lastTs ?? 0;
			}
		}
		renderRosterIfChanged();
	};

	// ---- 视野渲染（历史页批量渲染；follow=false 用于翻页 prepend）---------------

	const renderPage = ({ follow = true } = {}) => {
		feed.dispose();
		clear(column);
		feed = newFeed();
		olderBtn = null;
		const per = framesByAgent.get(selection) ?? [];
		const info = pageInfo.get(selection);
		if (info?.hasMore === true) {
			olderBtn = h(
				"button",
				{ class: "live-older", type: "button", onclick: () => void loadOlder() },
				loadingOlder ? "加载中…" : "加载更早",
			);
			column.append(h("div", { class: "live-older-wrap" }, olderBtn));
		}
		if (per.length === 0) {
			column.append(
				h(
					"div",
					{ class: "empty" },
					h("div", { class: "empty-sub" }, "这个 agent 还没有实况帧 — 它启动第一个回合后这里会出现内容。"),
				),
			);
			return;
		}
		batching = true;
		for (const frame of per) feed.accept(frame);
		batching = false;
		if (follow) {
			scroller.followBottom(true);
			requestAnimationFrame(() => scroller.followBottom());
		}
		renderInspector();
	};

	// ---- 翻页：向前拉一页，prepend 后补偿滚动高度 -------------------------------

	let olderBtn = null;
	const loadOlder = async () => {
		const key = selection;
		const info = pageInfo.get(key);
		if (info === undefined || !info.hasMore || loadingOlder) return;
		loadingOlder = true;
		if (olderBtn) olderBtn.textContent = "加载中…";
		const prevHeight = scroll.scrollHeight;
		const prevTop = scroll.scrollTop;
		try {
			const page = await fetchLiveHistory(runID, { agent: key, beforeSeq: info.oldestSeq, limit: PAGE_SIZE });
			if (disposed || selection !== key) return;
			const per = framesByAgent.get(key) ?? [];
			const older = page.frames.filter((frame) => frame.seq < info.oldestSeq);
			framesByAgent.set(key, [...older, ...per]);
			pageInfo.set(key, {
				oldestSeq: older.length > 0 ? older[0].seq : info.oldestSeq,
				hasMore: page.hasMore,
			});
			renderPage({ follow: false });
			// 高度补偿：视口停留在原来的内容上（dsh 的 prepend 锚定）
			scroll.scrollTop = scroll.scrollHeight - prevHeight + prevTop;
		} catch {
			if (!disposed && selection === key && olderBtn) olderBtn.textContent = "加载更早（重试）";
		} finally {
			loadingOlder = false;
		}
	};

	// ---- 视野切换：有缓存直接重放；没缓存先拉最后一页 -----------------------------

	const select = async (key) => {
		if (key === selection && framesByAgent.has(key)) return;
		selection = key;
		renderRoster();
		renderInspector();
		if (framesByAgent.has(key)) {
			renderPage();
			return;
		}
		const token = ++viewToken;
		feed.dispose();
		clear(column);
		feed = newFeed();
		column.append(h("div", { class: "empty" }, h("div", { class: "empty-sub" }, "加载这个 agent 的实况历史…")));
		fetching = key;
		try {
			const page = await fetchLiveHistory(runID, { agent: key, limit: PAGE_SIZE });
			if (disposed || token !== viewToken) return;
			tailSeq = Math.max(tailSeq, page.tail);
			const per = page.frames;
			if (!agents.has(key)) {
				const ref = per[per.length - 1]?.agent ?? { id: key, role: key === "main" ? "main" : "tree" };
				agents.set(key, { ref, open: null, lastTs: per[per.length - 1]?.ts ?? 0 });
				renderRoster();
			}
			framesByAgent.set(key, per);
			pageInfo.set(key, { oldestSeq: per.length > 0 ? per[0].seq : 0, hasMore: page.hasMore });
			// 合并拉取期间到达的实时帧（seq 去重）
			const lastLoaded = per.length > 0 ? per[per.length - 1].seq : 0;
			const queued = (pending.get(key) ?? []).filter((frame) => frame.seq > lastLoaded);
			pending.delete(key);
			per.push(...queued);
			renderPage();
		} catch {
			if (disposed || token !== viewToken) return;
			clear(column);
			column.append(h("div", { class: "empty" }, h("div", { class: "empty-sub" }, "实况历史加载失败，点左侧名录重试。")));
		} finally {
			if (fetching === key) fetching = null;
		}
	};

	// ---- 实时帧：名录增量 + 缓存追加 + 当前视野流式渲染 -----------------------------

	const acceptLive = (frame) => {
		if (!frame || !Number.isInteger(frame.seq) || frame.agent === undefined) return;
		if (frame.seq <= tailSeq) return; // SSE 重连回放重叠
		tailSeq = frame.seq;
		const entry = ensureAgent(frame.agent);
		entry.lastTs = frame.ts;
		if (frame.event.type === "open") entry.open = true;
		else if (frame.event.type === "closed") entry.open = false;
		const per = framesByAgent.get(frame.agent.id);
		if (per !== undefined) per.push(frame);
		else if (fetching === frame.agent.id) {
			const queued = pending.get(frame.agent.id) ?? [];
			queued.push(frame);
			pending.set(frame.agent.id, queued);
		}
		renderRosterIfChanged();
		if (frame.agent.id === selection && per !== undefined) feed.accept(frame);
		if (frame.agent.id === selection) renderInspector();
	};

	// ---- 启动：名录（全流）→ 默认视野历史页 → SSE 从尾部续传 -------------------------

	try {
		const data = await fetchLiveAgents(runID);
		if (disposed) return;
		tailSeq = data.tail ?? 0;
		syncAgents(Array.isArray(data.agents) ? data.agents : []);
	} catch {
		// 名录退化为实时帧驱动
	}
	renderRoster();
	await select("main");
	if (disposed) return;
	const closeStream = openLiveStream(runID, tailSeq, acceptLive, (state) => {
		connection = state;
		if (state === "connected") lastHeartbeat = Date.now();
		if (!disposed) renderInspector();
	});
	const statusTimer = setInterval(() => { if (!disposed) renderInspector(); }, 5000);

	// ---- forest 轮询（树标题）-------------------------------------------------------

	const pollForest = async () => {
		try {
			const forest = await api(`/api/runs/${encodeURIComponent(runID)}/forest`);
			for (const tree of forest.trees ?? []) {
				const title = typeof tree.seed?.title === "string" ? tree.seed.title : undefined;
				if (title !== undefined) treeTitles.set(tree.root, title);
			}
			renderRoster();
		} catch {
			// 已结束/不存在 — 名录保持实况数据驱动
		}
	};
	void pollForest();
	const forestTimer = setInterval(() => void pollForest(), 5000);

	return () => {
		disposed = true;
		closeStream();
		clearInterval(statusTimer);
		clearInterval(forestTimer);
		scroller.dispose();
		feed.dispose();
	};
}

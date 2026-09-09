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
	'直接输入自由文本可全局引导；steer [tN/a0] <方向> 可定向树 · revive <recordID> <原因> · wake <agentID> · kill <agentID> · flag accept/reject <recordID> · quit —— 挂起问题期间仍可执行明确命令，下一条非命令文本作为回答。';

export async function mount(el, ctx) {
	const { runID, stream } = ctx;

	// --- data regions (safe to patch) -------------------------------------
	const bannerSlot = h("div", { class: "banner-slot" });
	const askSlot = h("div", { class: "ask-slot" });
	const operatorSlot = h("div", { class: "operator-slot" });
	const flagSlot = h("div", { class: "flag-slot" });

	// --- persistent form regions (never re-created after mount) ------------
	const input = h("input", {
		name: "line",
		placeholder: "输入方向，或 steer t1/a0 <方向> · revive/wake/kill/flag/quit",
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
	let feedCount = stream.buffer.length;
	const feedEmpty = h(
		"div",
		{ class: "muted small feed-empty", hidden: true },
		"运行已结束 — 实时事件仅在运行期间的连接中可见；writeup 与产物见「产物」页。",
	);

	el.append(
		h(
			"div",
			{ class: "console-tab" },
			bannerSlot,
			askSlot,
			operatorSlot,
			flagSlot,
			h(
				"div",
				{ class: "split" },
				h(
					"section",
					{},
					sectionTitle("实时事件流", h("span", { class: "muted small" }, "最新在底部 · 全部事件见「事件」页")),
					feedEmpty,
					feed.el,
				),
				h("aside", { class: "stack sticky" }, inputForm),
			),
		),
	);

	// --- §14.9/F12 operator flag queue -------------------------------------
	const flagsUrl = `/api/runs/${encodeURIComponent(runID)}/flags`;

	async function decideFlag(entry, action, flagCount, slots) {
		try {
			if (action === "accept") {
				let slot;
				if (flagCount > 1) {
					// F16: always offer the slot choice — the candidate's tree
					// open slots are listed; the default is the declared slot
					// when it is still open, else the first open one (an empty
					// answer keeps the default).
					const filled = new Set((slots ?? []).filter((filled_) => filled_.tree === entry.tree).map((filled_) => filled_.slot));
					const open = Array.from({ length: flagCount }, (_, index) => `flag${index + 1}`).filter((name) => !filled.has(name));
					const fallback = entry.slot && open.includes(entry.slot) ? entry.slot : open[0];
					const answer = prompt(
						`确认候选 ${entry.recordId} 到哪个槽位？（${entry.tree} 空槽: ${open.length > 0 ? open.join(", ") : "无"}；候选声明${entry.slot ? ` ${entry.slot}` : "（未声明）"}；留空 = ${fallback ?? "沿用声明"}；取消 = 不操作）:`,
						fallback ?? entry.slot ?? "",
					);
					if (answer === null) return;
					const chosen = answer.trim();
					slot = chosen !== "" ? chosen : fallback;
				} else if (flagCount === 0) {
					// F25 auto: slot names are free-form; an empty answer lets the
					// engine assign the next free flagN in the candidate's tree.
					const answer = prompt(
						`确认候选 ${entry.recordId} 到哪个槽位？（Auto 模式槽位名自由，建议按来源命名如 web-8080；候选声明${entry.slot ? ` ${entry.slot}` : "（未声明）"}；留空 = 自动分配；取消 = 不操作）:`,
						entry.slot ?? "",
					);
					if (answer === null) return;
					const chosen = answer.trim();
					slot = chosen !== "" ? chosen : undefined;
				}
				await post(`${flagsUrl}/accept`, slot ? { recordId: entry.recordId, slot } : { recordId: entry.recordId });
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
		const slots = data?.slots ?? [];
		const targets = data?.targets ?? []; // F26: 目标台账（引擎维护：谁在打哪个目标）
		const access = data?.access ?? []; // F27: 持久化访问注册表（攻击图谱：已拿下主机的入口）
		const flagCount = data?.flagCount ?? 1;
		const auto = flagCount === 0; // F25: 开放槽位，确认不结束运行
		const multiSlot = flagCount > 1;
		if (!data?.flag && pending.length === 0 && rejected.length === 0 && slots.length === 0 && targets.length === 0 && access.length === 0) {
			patch(flagSlot);
			return;
		}
		// F13/F14: slot occupancy grouped per tree — slots live in a per-tree
		// namespace, so every tree fills its own flag1..flagN.
		const contextOf = (entry) =>
			[
				`${entry?.target ?? ""}${entry?.port !== undefined ? `:${entry.port}` : ""}` || undefined,
				entry?.service,
				entry?.vuln,
			]
				.filter(Boolean)
				.join(" ");
		const filledByTree = new Map();
		for (const entry of slots) {
			if (!filledByTree.has(entry.tree)) filledByTree.set(entry.tree, new Map());
			filledByTree.get(entry.tree).set(entry.slot, entry);
		}
		const treeNames = [
			...new Set([...(data?.trees ?? []), ...slots.map((entry) => entry.tree), ...pending.map((entry) => entry.tree)]),
		];
		const slotGrid = auto
			? h(
					"div",
					{ class: "flag-slots" },
					h(
						"div",
						{ class: "muted small" },
						"Auto 模式 —— 槽位开放、数量不限：确认候选不会结束运行；收集够了请到「森林」页点「中止运行」收尾：",
					),
					...treeNames.map((tree) => {
						const filled = filledByTree.get(tree);
						const entries = filled ? [...filled.entries()] : [];
						return h(
							"div",
							{ class: "flag-tree", key: tree },
							h("div", { class: "muted small mono" }, `${tree} — 已确认 ${entries.length} 个`),
							entries.length === 0
								? h("div", { class: "flag-slot-line mono small" }, h("span", { class: "muted" }, "（尚无已确认槽位）"))
								: entries.map(([name, entry]) => {
										const context = contextOf(entry);
										return h(
											"div",
											{ class: "flag-slot-line mono small confirmed", key: name },
											h(
												"span",
												{},
												h("strong", {}, name),
												`：已确认 — ${entry.flag}`,
												context ? h("span", { class: "muted" }, ` (${context})`) : null,
											),
										);
									}),
						);
					}),
				)
			: multiSlot
				? h(
					"div",
					{ class: "flag-slots" },
					h(
						"div",
						{ class: "muted small" },
						`槽位按树命名空间 —— 每棵树各自填满 flag1..flag${flagCount}，全部树填满后运行才结束：`,
					),
					...treeNames.map((tree) => {
						const filled = filledByTree.get(tree);
						return h(
							"div",
							{ class: "flag-tree", key: tree },
							h("div", { class: "muted small mono" }, `${tree} — ${filled?.size ?? 0}/${flagCount}`),
							...Array.from({ length: flagCount }, (_, index) => {
								const name = `flag${index + 1}`;
								const entry = filled?.get(name);
								const context = entry ? contextOf(entry) : "";
								return h(
									"div",
									{ class: `flag-slot-line mono small${entry ? " confirmed" : ""}` },
									entry
										? h(
												"span",
												{},
												h("strong", {}, name),
												`：已确认 — ${entry.flag}`,
												context ? h("span", { class: "muted" }, ` (${context})`) : null,
											)
										: h("span", { class: "muted" }, `${name}：待定（open）`),
								);
							}),
						);
					}),
				)
			: null;
		patch(
			flagSlot,
			h(
				"div",
				{ class: "card flag-queue" },
				h("h3", {}, "Flag 确认队列"),
				data?.flag
					? h("div", { class: "flag-line mono" }, h("span", { class: "flag-glyph" }, "⚑"), data.flag)
					: null,
				slotGrid,
				targets.length > 0
					? h(
							"div",
							{ class: "target-ledger" },
							h("div", { class: "muted small" }, "目标台账（引擎维护 —— 谁在打哪个目标；exhausted = 疑似枯竭，可推翻）："),
							...targets.map((entry) =>
								h(
									"div",
									{ class: `flag-slot-line mono small${entry.state === "exhausted" ? "" : " confirmed"}`, key: `${entry.target}:${entry.port ?? ""}` },
									h(
										"span",
										{},
										h("strong", {}, `${entry.target}${entry.port !== undefined ? `:${entry.port}` : ""}`),
										` [${entry.state}] flags=${entry.flagsConfirmed}`,
										entry.claimedBy ? ` claimedBy=${entry.claimedBy}` : "",
										entry.service ? ` service=${entry.service}` : "",
										entry.discoveredVia ? h("span", { class: "muted" }, ` via=${entry.discoveredVia}`) : null,
									),
								),
							),
						)
					: null,
				access.length > 0
					? h(
							"div",
							{ class: "target-ledger" },
							h("div", { class: "muted small" }, "已拿下主机（持久化访问 —— 复用入口，不要从外部重打；UNVERIFIED = 未验证重进）："),
							...access.map((entry) =>
								h(
									"div",
									{ class: `flag-slot-line mono small${entry.reentryProven ? " confirmed" : ""}`, key: entry.recordId },
									h(
										"span",
										{},
										h("strong", {}, `${entry.host}${entry.port !== undefined ? `:${entry.port}` : ""}`),
										` [${entry.accessKind}] `,
										entry.reentryProven ? h("strong", {}, "OWNED ") : h("span", { class: "muted" }, "UNVERIFIED "),
										`usage="${entry.usage}"`,
										h("span", { class: "muted" }, ` via=${entry.recordId}`),
									),
								),
							),
						)
					: null,
				pending.map((entry) =>
					h(
						"div",
						{ class: "flag-candidate", key: entry.recordId },
						h(
							"div",
							{ class: "row" },
							h("span", { class: "mono small muted" }, entry.recordId),
							h("span", { class: "pill small" }, entry.tree),
							entry.slot ? h("span", { class: "pill small" }, entry.slot) : null,
							h("span", { class: "flag-line mono" }, entry.candidateFlag),
						),
						contextOf(entry) ? h("div", { class: "muted small mono" }, `目标: ${contextOf(entry)}`) : null,
						h("div", { class: "muted small mono" }, `证明命令: ${entry.command}`),
						h(
							"div",
							{ class: "row" },
							h(
								"button",
								{ class: "btn primary small", type: "button", onclick: () => decideFlag(entry, "accept", flagCount, slots) },
								"确认",
							),
							h(
								"button",
								{ class: "btn danger small", type: "button", onclick: () => decideFlag(entry, "reject", flagCount, slots) },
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

	// F29: one pending operator request — auth cards get allow/deny buttons,
	// question cards a free-text answer field.
	function renderOperatorRequest(req) {
		const answer = async (payload, btn) => {
			if (btn) btn.disabled = true;
			try {
				await post(`/api/runs/${encodeURIComponent(runID)}/operator/${encodeURIComponent(req.id)}`, payload);
				toast(`已回答 ${req.id}`);
			} catch (error) {
				toast(error.message, { error: true });
				if (btn) btn.disabled = false;
			}
		};
		if (req.kind === "auth") {
			const mkBtn = (label, payload, cls, title) => {
				const btn = h("button", { class: `btn small ${cls}`, type: "button", title }, label);
				btn.addEventListener("click", () => answer(payload, btn));
				return btn;
			};
			return h(
				"div",
				{ class: "card pending-question operator-auth" },
				h("h3", {}, `危险操作授权 · ${req.agentID}`),
				h("div", { class: "prompt" }, req.summary),
				req.command ? h("pre", { class: "mono small" }, req.command) : null,
				h(
					"div",
					{ class: "row" },
					mkBtn("准许一次", { approved: true, scope: "once" }, "primary", "仅放行这一条命令"),
					mkBtn("准许此目标", { approved: true, scope: "target" }, "", "该 agent 对此目标的同类操作不再询问"),
					mkBtn("拒绝", { approved: false }, "danger", "拦截并让 agent 换方向（同类请求之后自动拒）"),
				),
			);
		}
		const input = h("input", { name: "text", required: true, autocomplete: "off", placeholder: "输入给 agent 的回答…" });
		const form = h(
			"form",
			{ class: "card form pending-question" },
			h("h3", {}, `Agent 求助 · ${req.agentID}`),
			h("div", { class: "prompt" }, req.summary),
			h("div", { class: "field" }, h("label", {}, "Answer"), input),
			h("button", { class: "btn primary", type: "submit" }, "提交回答"),
		);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			answer({ text: input.value.trim() }, form.querySelector("button"));
		});
		return form;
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

		// F29 operator request cards (dangerous-op auth + agent questions) —
		// keyed on the pending id list; answered requests vanish on next poll.
		const requests = view?.operatorRequests ?? [];
		const reqKey = requests.map((req) => req.id).join(",");
		if (requests.length === 0) {
			if (operatorSlot.dataset.key !== undefined) {
				delete operatorSlot.dataset.key;
				patch(operatorSlot);
			}
		} else if (operatorSlot.dataset.key !== reqKey) {
			operatorSlot.dataset.key = reqKey;
			patch(operatorSlot, ...requests.map((req) => renderOperatorRequest(req)));
		}

		// input enablement follows run state without re-creating the form
		const closed = !!result;
		feedEmpty.hidden = !(closed && feedCount === 0);
		input.disabled = closed;
		sendBtn.disabled = closed;
		input.placeholder = closed
			? "运行已结束，控制台输入已关闭"
			: "revive <recordID> <原因> · wake <agentID> · kill <agentID> · flag accept/reject <recordID> · quit";
	}

	const offFeed = stream.on("*", (event) => {
		feed.add(event);
		feedCount += 1;
		feedEmpty.hidden = true;
	});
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

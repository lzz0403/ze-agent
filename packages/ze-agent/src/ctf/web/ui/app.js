const app = document.querySelector("#app");
const toastRoot = document.querySelector("#toast");
const state = { events: [], source: null, token: localStorage.getItem("ze-agent-token") || "" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const fmt = (value) => new Date(value).toLocaleString();
const bytes = (value) => value < 1024 ? `${value} B` : value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;
const BUDGET_KEYS = ["maxTrees","maxDepth","maxNodesPerTree","maxTotalNodes","maxIdeasPerTurn","maxRefillsPerIdea","maxConcurrentAgents","agentTurnTimeoutSec","maxAgentRespawns","patrolIntervalSec"];
const MODEL_FIELDS = [["model","Model（默认）"],["mainModel","Main model（主代理）"],["treeModel","Tree model（树代理）"],["verifyModel","Verify model（验证）"]];
const api = async (path, options = {}, retried = false) => {
	const headers = { ...(options.body ? { "content-type": "application/json" } : {}), ...(state.token ? { authorization: `Bearer ${state.token}` } : {}) };
	const response = await fetch(path, { ...options, headers: { ...headers, ...(options.headers || {}) } });
	if (!response.ok) {
		const payload = await response.json().catch(() => ({}));
		if (response.status === 401 && !retried) {
			const token = prompt("Bearer token for the ze-agent control plane:");
			if (token) {
				state.token = token;
				localStorage.setItem("ze-agent-token", token);
				return api(path, options, true);
			}
		}
		const error = new Error(payload.error || `${response.status} ${response.statusText}`);
		error.problems = payload.problems;
		throw error;
	}
	return response.headers.get("content-type")?.includes("json") ? response.json() : response.text();
};
const post = (path, body = {}) => api(path, { method: "POST", body: JSON.stringify(body) });
const put = (path, body = {}) => api(path, { method: "PUT", body: JSON.stringify(body) });
function toast(message, error = false) { const node = document.createElement("div"); node.className = `toast${error ? " error" : ""}`; node.textContent = message; toastRoot.append(node); setTimeout(() => node.remove(), 3600); }
function route() { return location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent); }
function navLink(href, label) { const active = href === "#/" ? route().length === 0 : route()[0] === href.slice(2); return `<a href="${href}"${active ? ` class="active"` : ""}>${label}</a>`; }
function shell(title, subtitle, content, actions = "") {
	app.innerHTML = `<div class="shell"><aside class="sidebar"><a class="brand" href="#/"><span class="brand-mark">澤</span><span><h1>澤agent</h1><small>Control Plane</small></span></a><nav class="nav">${navLink("#/","运行")}${navLink("#/launch","启动")}${navLink("#/settings","设置")}${navLink("#/intake","接入确认")}</nav><div class="connection"><span class="dot ${state.source ? "live" : ""}"></span>${state.source ? "实时事件已连接" : "静态浏览"}</div></aside><main class="main"><header class="topbar"><div><div class="eyebrow">CTF Recursive Tree-GoT</div><h2>${esc(title)}</h2><p class="subtitle">${esc(subtitle)}</p></div><div class="actions">${actions}</div></header>${content}</main></div>`;
}
function runTabs(runID, active) {
	const id = encodeURIComponent(runID); const tabs = [["console","控制台","#/runs/"+id+"/console"],["forest","森林","#/runs/"+id],["artifacts","产物","#/runs/"+id+"/artifacts"]];
	return `<div class="tabs">${tabs.map(([key,label,href])=>`<a href="${href}"${key===active?` class="active"`:""}>${label}</a>`).join("")}</div>`;
}
function status(value) { return `<span class="status ${esc(value)}">${esc(value)}</span>`; }
function metric(label, value, foot = "") { return `<div class="metric"><div class="metric-label">${esc(label)}</div><div class="metric-value">${esc(value)}</div><div class="metric-foot">${esc(foot)}</div></div>`; }
function problemList(problems) { return problems?.length ? `<div class="problems">${problems.map((problem)=>`<div class="problem">${esc(problem)}</div>`).join("")}</div>` : ""; }
function payloadText(payload) { return Object.entries(payload || {}).filter(([key]) => !["status", "death", "revival"].includes(key)).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`).join("\n"); }
async function runsPage() {
	const data = await api("/api/runs");
	const intake = data.intake;
	const intakeCard = intake?.waiting ? `<a href="#/intake" class="card run-card"><div class="row"><strong>等待接入确认</strong>${status("waiting")}</div><p class="muted small">${esc(intake.prompt)}</p><div class="mono small">${esc(intake.runID)}</div></a>` : "";
	const cards = data.runs.map((run) => `<a class="card run-card" href="${run.active ? `#/runs/${encodeURIComponent(run.id)}/console` : `#/runs/${encodeURIComponent(run.id)}`}"><div class="row"><strong class="mono">${esc(run.id)}</strong>${status(run.active ? "active" : run.flag ? "completed" : run.liveTrees ? "alive" : "dead")}</div><p class="muted small">${fmt(run.updatedAt)}</p><div class="row small"><span>${run.trees} trees · ${run.agents} agents</span><span>${run.records} records</span></div>${run.flag ? `<p class="mono small">${esc(run.flag)}</p>` : ""}</a>`).join("");
	shell("运行控制台", "查看历史运行，或进入当前森林进行实时控制。", `<div class="grid cards">${intakeCard}${cards || `<div class="empty">暂无运行记录。点击右上角“新建运行”启动一次 CTF 运行。</div>`}</div>`, `<a class="btn primary" href="#/launch">新建运行</a>`);
}
function connectEvents(runID) {
	state.source?.close();
	state.events = [];
	const suffix = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
	const source = new EventSource(`/api/runs/${encodeURIComponent(runID)}/events${suffix}`);
	state.source = source;
	source.onopen = () => document.querySelector(".dot")?.classList.add("live");
	source.onmessage = (event) => appendEvent(JSON.parse(event.data));
	for (const type of ["console","ask","turn","wake","revive","plant","archive","patrol","flag","finish","error","abort","run","seeds","refill"]) source.addEventListener(type, (event) => appendEvent(JSON.parse(event.data)));
	source.onerror = () => document.querySelector(".dot")?.classList.remove("live");
}
function appendEvent(event) {
	state.events.push(event); if (state.events.length > 100) state.events.shift();
	const log = document.querySelector("#event-log");
	if (log) { log.insertAdjacentHTML("afterbegin", `<div class="event"><time>${fmt(event.ts)}</time><strong>${esc(event.type)}</strong> · ${esc(event.message)}</div>`); while (log.children.length > 100) log.lastElementChild.remove(); }
	if (["console","ask","turn","plant","archive","revive","flag","finish","abort"].includes(event.type)) clearTimeout(state.refreshTimer), state.refreshTimer = setTimeout(render, 500);
}
async function settingsPage() {
	const data = await api("/api/settings"); const config = data.config || {};
	const textField = (key, label, type = "text", hint = "") => `<div class="field"><label>${esc(label)}</label><input name="${esc(key)}" type="${type}" value="${esc(config[key] ?? "")}" autocomplete="off">${hint ? `<small class="muted">${hint}</small>` : ""}</div>`;
	const numField = (key, label, value) => `<div class="field"><label>${esc(label)}</label><input name="${esc(key)}" type="number" min="1" value="${esc(value ?? "")}"></div>`;
	const skillsData = await api("/api/skills").catch(() => null);
	const skills = skillsData?.skills || [];
	const skillItems = skills.map((skill) => `<details class="skill" data-skill="${esc(skill.name)}"><summary><strong>${esc(skill.name)}</strong> <span class="muted small">${esc(skill.description)}</span></summary><pre class="skill-body muted small">加载中…</pre></details>`).join("");
	const skillBlock = skillsData === null
		? `<div class="empty">技能库不可用（supervisor 未提供 skills API）。</div>`
		: `${skillsData.diagnostics?.length ? `<div class="problems">${skillsData.diagnostics.map((line)=>`<div class="problem">${esc(line)}</div>`).join("")}</div>` : ""}${skillItems || `<div class="empty">未发现用户技能。</div>`}`;
	const content = `<div class="split"><section class="stack"><form class="card form" id="settings-form"><h3>配置文件</h3><div class="row small"><span class="muted">路径</span><span class="mono">${esc(data.path)}</span></div><div class="row small"><span class="muted">状态</span><span>${data.exists ? "已存在" : "尚未创建（保存时将新建）"}</span></div>${problemList(data.problems)}<div class="section-title"><h3>模型与 API</h3></div>${MODEL_FIELDS.map(([key,label])=>textField(key,label)).join("")}${textField("baseUrl","Base URL")}${textField("token","Token（留空则不落盘）","password","token 优先于 credentials；留空表示从配置中删除该键（空串会被后端拒绝）。")}${textField("credentials","Credentials 文件路径")}<div class="section-title"><h3>预算（§9）</h3><span class="muted small">留空表示不写入该键</span></div><div class="budget-grid">${BUDGET_KEYS.map((key)=>numField(key,key,config.budgets?.[key])).join("")}</div><div class="section-title"><h3>其他</h3></div><div class="budget-grid">${numField("webPort","webPort",config.webPort)}${numField("maxConcurrentRuns","maxConcurrentRuns",config.maxConcurrentRuns)}</div><div id="settings-problems"></div><button class="btn primary" type="submit">保存设置</button></form></section><aside class="stack sticky"><div class="card"><h3>技能库</h3><div class="stack">${skillBlock}</div></div></aside></div>`;
	shell("设置", "查看并编辑 ze-agent.json；保存为整体替换，仅包含有值的键。", content);
	document.querySelector("#settings-form").onsubmit = async (event) => {
		event.preventDefault(); const values = Object.fromEntries(new FormData(event.currentTarget)); const document_ = {};
		for (const key of [...MODEL_FIELDS.map(([key])=>key),"baseUrl","credentials"]) if (values[key]?.trim()) document_[key] = values[key].trim();
		if (values.token?.trim()) document_.token = values.token.trim();
		const budgets = {};
		for (const key of BUDGET_KEYS) if (values[key]?.trim()) budgets[key] = Number(values[key]);
		if (Object.keys(budgets).length) document_.budgets = budgets;
		for (const key of ["webPort","maxConcurrentRuns"]) if (values[key]?.trim()) document_[key] = Number(values[key]);
		const box = document.querySelector("#settings-problems");
		try { const result = await put("/api/settings", document_); toast(`设置已保存：${result.path}`); render(); }
		catch (error) { box.innerHTML = problemList(error.problems) || `<div class="problems"><div class="problem">${esc(error.message)}</div></div>`; toast(error.message, true); }
	};
	document.querySelectorAll(".skill").forEach((node) => node.addEventListener("toggle", async () => {
		if (!node.open || node.dataset.loaded) return; node.dataset.loaded = "1";
		const body = node.querySelector(".skill-body");
		try { const skill = await api(`/api/skills/${encodeURIComponent(node.dataset.skill)}`); body.textContent = skill.content; }
		catch (error) { body.textContent = `加载失败：${error.message}`; }
	}));
}
async function launchPage() {
	const budgetFields = BUDGET_KEYS.map((key) => `<div class="field"><label>${esc(key)}</label><input name="budget:${esc(key)}" type="number" min="1" placeholder="不覆盖"></div>`).join("");
	const modelFields = MODEL_FIELDS.map(([key,label]) => `<div class="field"><label>${esc(label)}</label><input name="model:${esc(key)}" placeholder="留空沿用配置"></div>`).join("");
	const content = `<div class="split"><section><form class="card form" id="launch-form"><h3>启动向导</h3><div class="field"><label>Target（必填）</label><input name="target" required placeholder="例如 http://localhost:3000 或 challenge 名称"></div><div class="field"><label>Scope（逗号分隔，可空）</label><input name="scope" placeholder="api.example.com, static.example.com"></div><div class="field"><label>Constraints（逗号分隔，可空）</label><input name="constraints" placeholder="仅被动扫描, 禁止暴力破解"></div><div class="section-title"><h3>Budget overrides</h3><span class="muted small">留空 = 不覆盖</span></div><div class="budget-grid">${budgetFields}</div><div class="section-title"><h3>Role model overrides</h3><span class="muted small">留空 = 沿用配置</span></div><div class="budget-grid">${modelFields}</div><div id="launch-problems"></div><button class="btn primary" type="submit">启动运行</button></form></section><aside class="stack sticky"><div class="card"><h3>说明</h3><p class="muted small">目标必须是已授权靶标。启动后引擎会先进入接入确认（如有 intake 问题），随后创建运行目录并开始种树。</p><p class="muted small">并发上限由 maxConcurrentRuns 控制；达到上限或没有可用模型时，启动会被拒绝并逐条列出原因。</p></div></aside></div>`;
	shell("启动运行", "通过向导提交一次新的 CTF 运行。", content);
	document.querySelector("#launch-form").onsubmit = async (event) => {
		event.preventDefault(); const values = Object.fromEntries(new FormData(event.currentTarget)); const body = { target: values.target.trim() };
		const list = (value) => (value || "").split(",").map((item) => item.trim()).filter(Boolean);
		if (list(values.scope).length) body.scope = list(values.scope);
		if (list(values.constraints).length) body.constraints = list(values.constraints);
		const budgets = {};
		for (const key of BUDGET_KEYS) if (values[`budget:${key}`]?.trim()) budgets[key] = Number(values[`budget:${key}`]);
		if (Object.keys(budgets).length) body.budgets = budgets;
		for (const [key] of MODEL_FIELDS) if (values[`model:${key}`]?.trim()) body[key] = values[`model:${key}`].trim();
		const box = document.querySelector("#launch-problems");
		try { const result = await post("/api/runs", body); toast(`运行已启动：${result.runID}`); location.hash = `#/runs/${encodeURIComponent(result.runID)}/console`; }
		catch (error) { box.innerHTML = problemList(error.problems) || `<div class="problems"><div class="problem">${esc(error.message)}</div></div>`; toast(error.message, true); }
	};
}
async function consolePage(runID) {
	const [console_, forest] = await Promise.all([api(`/api/runs/${encodeURIComponent(runID)}/console`), api(`/api/runs/${encodeURIComponent(runID)}/forest`)]); connectEvents(runID);
	const s = forest.snapshot; const nodePct = Math.min(100, Math.round(s.totalAgents / forest.budgets.maxTotalNodes * 100));
	const id = encodeURIComponent(runID);
	const banner = console_.result ? `<div class="banner"><div class="row"><strong>运行已结束：${esc(console_.result.end || "finished")}</strong>${status("completed")}</div>${console_.result.flag ? `<div class="mono flag-line">${esc(console_.result.flag)}</div>` : ""}<div class="muted small">完成于 ${fmt(console_.result.finishedAt)}</div><a class="btn" href="#/runs/${id}/artifacts">查看 writeup</a></div>` : "";
	const ask = console_.pendingQuestion ? `<form class="card form pending-question" id="ask-form"><h3>引擎正在等待回答</h3><div class="prompt">${esc(console_.pendingQuestion)}</div><div class="field"><label>Answer</label><input name="line" required autofocus></div><button class="btn primary" type="submit">提交回答</button></form>` : "";
	const inputRow = console_.result ? `<div class="card"><p class="muted small">运行已结束，控制台输入已关闭。</p></div>` : `<form class="card form" id="console-form"><div class="field"><label>控制台输入</label><input name="line" placeholder="revive <recordID> <原因> · wake <agent> · quit" required></div><div class="row"><span class="muted small">与 CLI 行语义一致；若有挂起问题，该行将作为答案。</span><button class="btn" type="submit">发送</button></div></form>`;
	const content = `${runTabs(runID,"console")}${banner}${ask}<div class="grid metrics">${metric("Live trees",s.liveTrees,`${s.deadTrees} dead`)}${metric("Running agents",s.runningAgents,`${s.totalAgents} total`)}${metric("Records",s.totalRecords,`${s.blockedAgents} blocked`)}${metric("Node budget",`${s.totalAgents}/${forest.budgets.maxTotalNodes}`,`${nodePct}% used`)}</div><div class="split"><section><div class="section-title"><h3>实时事件流</h3><span class="muted small">${console_.active ? "active" : "inactive"}</span></div><div class="card event-log" id="event-log">${state.events.slice().reverse().map((e)=>`<div class="event"><time>${fmt(e.ts)}</time><strong>${esc(e.type)}</strong> · ${esc(e.message)}</div>`).join("") || `<span class="muted small">等待事件…</span>`}</div></section><aside class="stack sticky">${inputRow}${console_.result ? "" : `<div class="card danger-zone"><h3>Danger zone</h3><p class="muted small">立即终止调度并中止所有正在运行的代理。</p><button class="btn danger" id="abort-run">Abort run</button></div>`}<div class="card"><h3>预算</h3><p class="muted small">在森林页编辑实时预算。</p><a class="btn" href="#/runs/${id}">编辑预算</a></div></aside></div>`;
	shell(runID, console_.active ? "运行进行中：回答引擎问题、发送控制台指令并观察事件流。" : "运行控制台（当前不活跃）。", content, `<button class="btn" id="refresh">Refresh</button>`);
	document.querySelector("#refresh").onclick = render;
	const send = async (form) => { const body = Object.fromEntries(new FormData(form)); try { await post(`/api/runs/${id}/console/input`, body); toast("已发送"); form.reset(); setTimeout(render, 250); } catch (error) { toast(error.message, true); } };
	const consoleForm = document.querySelector("#console-form"); if (consoleForm) consoleForm.onsubmit = (event) => { event.preventDefault(); send(consoleForm); };
	const askForm = document.querySelector("#ask-form"); if (askForm) askForm.onsubmit = (event) => { event.preventDefault(); send(askForm); };
	const abort = document.querySelector("#abort-run"); if (abort) abort.onclick = async () => { if (!confirm("Abort this run now?")) return; try { await post(`/api/runs/${id}/abort`); toast("Run aborted"); render(); } catch (error) { toast(error.message, true); } };
}
async function forestPage(runID) {
	const forest = await api(`/api/runs/${encodeURIComponent(runID)}/forest`); connectEvents(runID);
	const s = forest.snapshot; const nodePct = Math.min(100, Math.round(s.totalAgents / forest.budgets.maxTotalNodes * 100));
	const trees = forest.trees.map((tree) => `<a class="card tree-card" href="#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}"><div class="row"><strong class="mono">${esc(tree.root)}</strong>${status(tree.archived ? "archived" : tree.dead ? "dead" : "alive")}</div><div class="node-title">${esc(tree.seed?.title || tree.seedIdea)}</div><p class="muted small">${esc(tree.seed?.prompt || "")}</p><div class="row small"><span>${tree.agents} agents · ${tree.records} records</span><span>${tree.activeAgents} running</span></div></a>`).join("");
	const budgets = Object.entries(forest.budgets).map(([key,value]) => `<div class="field"><label>${esc(key)}</label><input name="${esc(key)}" type="number" min="1" value="${esc(value)}"></div>`).join("");
	const content = `${runTabs(runID,"forest")}<div class="grid metrics">${metric("Live trees",s.liveTrees,`${s.deadTrees} dead`)}${metric("Running agents",s.runningAgents,`${s.totalAgents} total`)}${metric("Records",s.totalRecords,`${s.blockedAgents} blocked`)}${metric("Node budget",`${s.totalAgents}/${forest.budgets.maxTotalNodes}`,`${nodePct}% used`)}</div><div class="split"><section><div class="section-title"><h3>Forest</h3><span class="muted small">${forest.leftoverSeeds.length} leftover seeds</span></div><div class="grid cards">${trees || `<div class="empty">等待主代理种下第一棵树…</div>`}</div><div class="section-title"><h3>Live event stream</h3></div><div class="card event-log" id="event-log">${state.events.slice().reverse().map((e)=>`<div class="event"><time>${fmt(e.ts)}</time><strong>${esc(e.type)}</strong> · ${esc(e.message)}</div>`).join("") || `<span class="muted small">等待事件…</span>`}</div></section><aside class="stack sticky"><form class="card form" id="wake-form"><h3>Manual wake</h3><div class="field"><label>Agent ID</label><input name="agentID" placeholder="t1/a0" required></div><button class="btn" type="submit">Wake agent</button></form><form class="card form" id="budget-form"><h3>Budgets</h3><div class="budget-grid">${budgets}</div><button class="btn" type="submit">Apply budgets</button></form><div class="card danger-zone"><h3>Danger zone</h3><p class="muted small">立即终止调度并中止所有正在运行的代理。</p><button class="btn danger" id="abort-run">Abort run</button></div></aside></div>`;
	shell(runID, forest.flag ? `Verified flag: ${forest.flag}` : "实时观察森林状态、调整预算并控制代理。", content, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}/artifacts">Artifacts</a><button class="btn" id="refresh">Refresh</button>`);
	document.querySelector("#refresh").onclick = render;
	document.querySelector("#abort-run").onclick = async () => { if (!confirm("Abort this run now?")) return; try { await post(`/api/runs/${encodeURIComponent(runID)}/abort`); toast("Run aborted"); } catch(e){toast(e.message,true);} };
	document.querySelector("#wake-form").onsubmit = async (event) => { event.preventDefault(); const body = Object.fromEntries(new FormData(event.currentTarget)); try { await post(`/api/runs/${encodeURIComponent(runID)}/wake`, body); toast(`Wake queued for ${body.agentID}`); } catch(e){toast(e.message,true);} };
	document.querySelector("#budget-form").onsubmit = async (event) => { event.preventDefault(); const body = Object.fromEntries([...new FormData(event.currentTarget)].map(([key,value])=>[key,Number(value)])); try { await post(`/api/runs/${encodeURIComponent(runID)}/budgets`, body); toast("Budgets updated"); render(); } catch(e){toast(e.message,true);} };
}
function agentNode(runID, tree, agentID) {
	const agent = tree.agents[agentID]; if (!agent) return ""; const idea = tree.records[agent.ideaRecord]; const ideaStatus = idea?.payload?.status || agent.state;
	return `<div class="tree-node"><a class="node-card" href="#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}/agents/${encodeURIComponent(agent.id)}"><div class="node-meta"><span class="mono small">${esc(agent.id)}</span>${status(agent.state)}${status(ideaStatus)}</div><div class="node-title">${esc(idea?.payload?.title || agent.ideaRecord)}</div><div class="muted small">${agent.children.length} children · ${agent.refills} refills</div></a>${agent.children.map((id)=>agentNode(runID,tree,id)).join("")}</div>`;
}
async function treePage(runID, root) {
	const { tree } = await api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}`); const records = Object.values(tree.records).sort((a,b)=>b.ts-a.ts);
	const feed = records.map((record)=>{ const dead = record.kind === "idea" && record.payload.status === "dead"; return `<article class="record ${dead ? "death" : ""}"><div class="record-head"><span class="kind">${esc(record.kind)}</span><span class="mono muted small">${esc(record.id)} · ${esc(record.author)}</span></div><div class="payload">${esc(payloadText(record.payload))}</div>${dead ? `<div class="death-reason">${esc(record.payload.death?.reason || "dead")}</div><button class="btn small revive" data-record="${esc(record.id)}">Revive</button>` : ""}${record.refs.length ? `<div class="refs">refs: ${record.refs.map(esc).join(", ")}</div>` : ""}</article>`}).join("");
	shell(root, "代理层级图、黑板证据流和死亡归因。", `<div class="split"><section><div class="card tree-graph">${agentNode(runID,tree,tree.root)}</div><div class="section-title"><h3>Blackboard records</h3><span class="muted small">${records.length} records</span></div><div class="record-feed">${feed}</div></section><aside class="card sticky"><h3>Tree summary</h3><div class="stack small"><div class="row"><span class="muted">Status</span>${status(tree.archived ? "archived" : tree.dead ? "dead" : "alive")}</div><div class="row"><span class="muted">Agents</span><strong>${Object.keys(tree.agents).length}</strong></div><div class="row"><span class="muted">Seed</span><span class="mono">${esc(tree.seedIdea)}</span></div></div></aside></div>`, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}">Back to forest</a>`);
	document.querySelectorAll(".revive").forEach((button)=>button.onclick=async()=>{ const reason=prompt("Reason for explicit user revival:"); if(!reason)return; try{await post(`/api/runs/${encodeURIComponent(runID)}/revive`,{recordID:button.dataset.record,reason});toast("Idea revived");render();}catch(e){toast(e.message,true);} });
}
function messageFrom(entry) { const value = entry?.message ?? entry?.data?.message ?? entry?.content; if (typeof value === "string") return value; if (Array.isArray(value)) return value.map((part)=>part?.text || part?.content || JSON.stringify(part)).join("\n"); return JSON.stringify(entry,null,2); }
async function transcriptPage(runID, root, agentID) {
	const data = await api(`/api/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}/agents/${encodeURIComponent(agentID)}/transcript`); const entries = data.sessions.flatMap((s)=>s.entries).filter((e)=>e?.type !== "session");
	const messages = entries.map((entry)=>{const role=entry.role || entry.message?.role || entry.type || "event";return `<article class="message ${esc(role)}"><div class="row"><strong>${esc(role)}</strong><span class="muted mono small">${esc(entry.id || "")}</span></div><pre>${esc(messageFrom(entry))}</pre></article>`}).join("");
	shell(agentID, `Persistent JSONL transcript · ${data.sessions.length} session file(s)`, `<div class="transcript">${messages || `<div class="empty">该代理尚无持久化会话内容。</div>`}</div>`, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(root)}">Back to tree</a>`);
}
async function artifactsPage(runID) {
	const data = await api(`/api/runs/${encodeURIComponent(runID)}/artifacts`); const list = data.artifacts.map((item)=>`<a class="artifact" href="#/runs/${encodeURIComponent(runID)}/artifacts/${item.path.split("/").map(encodeURIComponent).join("/")}"><span class="mono small">${esc(item.path)}</span><span class="muted small">${bytes(item.size)}</span></a>`).join("");
	shell("Run artifacts", `安全浏览 ${runID} 的 writeup、exploit、mirror、source 与 local-lab 文件。`, `${runTabs(runID,"artifacts")}<div class="card artifact-list">${list || `<div class="empty">暂无可浏览产物。</div>`}</div>`, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}">Back to forest</a>`);
}
async function artifactView(runID, path) { const text = await api(`/api/runs/${encodeURIComponent(runID)}/artifacts/${path.map(encodeURIComponent).join("/")}`); shell(path.join("/"), runID, `<pre class="viewer">${esc(text)}</pre>`, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}/artifacts">Back to artifacts</a>`); }
async function intakePage() {
	const data = await api("/api/intake"); const logs = data.messages?.join("\n\n") || "等待 ze-agent 启动 intake…";
	shell("接入确认", "浏览器可直接回答当前 intake 问题；确认后引擎才会创建运行目录并开始执行。", `<div class="intake stack"><div class="card intake-log">${esc(logs)}</div>${data.waiting ? `<form class="card form" id="intake-form"><div class="prompt">${esc(data.prompt)}</div><div class="field"><label>Answer</label><input name="answer" value="${/confirm/i.test(data.prompt) ? "yes" : ""}" autofocus required></div><button class="btn primary">Submit</button></form>` : `<div class="empty">当前没有等待中的 intake 问题。</div>`}</div>`);
	const form=document.querySelector("#intake-form"); if(form) form.onsubmit=async(event)=>{event.preventDefault();const body=Object.fromEntries(new FormData(form));try{await post("/api/intake/confirm",body);toast("Intake answer submitted");setTimeout(render,250);}catch(e){toast(e.message,true);}};
}
async function render() {
	try { const parts=route(); if(parts.length===0)return runsPage(); if(parts[0]==="intake")return intakePage(); if(parts[0]==="settings")return settingsPage(); if(parts[0]==="launch")return launchPage(); if(parts[0]!=="runs"||!parts[1])return runsPage(); if(parts[2]==="console")return consolePage(parts[1]); if(parts[2]==="trees"&&parts[3]&&parts[4]==="agents"&&parts[5])return transcriptPage(parts[1],parts[3],parts[5]); if(parts[2]==="trees"&&parts[3])return treePage(parts[1],parts[3]); if(parts[2]==="artifacts"&&parts.length>3)return artifactView(parts[1],parts.slice(3)); if(parts[2]==="artifacts")return artifactsPage(parts[1]); return forestPage(parts[1]); } catch(error) { shell("Control plane error", error.message, `<div class="empty">${esc(error.stack || error.message)}</div>`, `<button class="btn" id="retry">Retry</button>`); document.querySelector("#retry").onclick=render; }
}
window.addEventListener("hashchange", render); render();

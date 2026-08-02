const app = document.querySelector("#app");
const toastRoot = document.querySelector("#toast");
const state = { events: [], source: null, token: localStorage.getItem("ze-agent-token") || "" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const fmt = (value) => new Date(value).toLocaleString();
const bytes = (value) => value < 1024 ? `${value} B` : value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;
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
		throw new Error(payload.error || `${response.status} ${response.statusText}`);
	}
	return response.headers.get("content-type")?.includes("json") ? response.json() : response.text();
};
const post = (path, body = {}) => api(path, { method: "POST", body: JSON.stringify(body) });
function toast(message, error = false) { const node = document.createElement("div"); node.className = `toast${error ? " error" : ""}`; node.textContent = message; toastRoot.append(node); setTimeout(() => node.remove(), 3600); }
function route() { return location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent); }
function shell(title, subtitle, content, actions = "") {
	app.innerHTML = `<div class="shell"><aside class="sidebar"><a class="brand" href="#/"><span class="brand-mark">澤</span><span><h1>澤agent</h1><small>Control Plane</small></span></a><nav class="nav"><a href="#/">运行</a><a href="#/intake">接入确认</a></nav><div class="connection"><span class="dot ${state.source ? "live" : ""}"></span>${state.source ? "实时事件已连接" : "静态浏览"}</div></aside><main class="main"><header class="topbar"><div><div class="eyebrow">CTF Recursive Tree-GoT</div><h2>${esc(title)}</h2><p class="subtitle">${esc(subtitle)}</p></div><div class="actions">${actions}</div></header>${content}</main></div>`;
}
function status(value) { return `<span class="status ${esc(value)}">${esc(value)}</span>`; }
function metric(label, value, foot = "") { return `<div class="metric"><div class="metric-label">${esc(label)}</div><div class="metric-value">${esc(value)}</div><div class="metric-foot">${esc(foot)}</div></div>`; }
function payloadText(payload) { return Object.entries(payload || {}).filter(([key]) => !["status", "death", "revival"].includes(key)).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`).join("\n"); }
async function runsPage() {
	const data = await api("/api/runs");
	const intake = data.intake;
	const intakeCard = intake?.waiting ? `<a href="#/intake" class="card run-card"><div class="row"><strong>等待接入确认</strong>${status("waiting")}</div><p class="muted small">${esc(intake.prompt)}</p><div class="mono small">${esc(intake.runID)}</div></a>` : "";
	const cards = data.runs.map((run) => `<a class="card run-card" href="#/runs/${encodeURIComponent(run.id)}"><div class="row"><strong class="mono">${esc(run.id)}</strong>${status(run.active ? "active" : run.flag ? "completed" : run.liveTrees ? "alive" : "dead")}</div><p class="muted small">${fmt(run.updatedAt)}</p><div class="row small"><span>${run.trees} trees · ${run.agents} agents</span><span>${run.records} records</span></div>${run.flag ? `<p class="mono small">${esc(run.flag)}</p>` : ""}</a>`).join("");
	shell("运行控制台", "查看历史运行，或进入当前森林进行实时控制。", `<div class="grid cards">${intakeCard}${cards || `<div class="empty">暂无运行记录。启动 ze-agent 后将在这里出现。</div>`}</div>`);
}
function connectEvents(runID) {
	state.source?.close();
	state.events = [];
	const suffix = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
	const source = new EventSource(`/api/runs/${encodeURIComponent(runID)}/events${suffix}`);
	state.source = source;
	source.onopen = () => document.querySelector(".dot")?.classList.add("live");
	source.onmessage = (event) => appendEvent(JSON.parse(event.data));
	for (const type of ["turn","wake","revive","plant","archive","patrol","flag","finish","error","abort","run","seeds","refill"]) source.addEventListener(type, (event) => appendEvent(JSON.parse(event.data)));
	source.onerror = () => document.querySelector(".dot")?.classList.remove("live");
}
function appendEvent(event) {
	state.events.push(event); if (state.events.length > 100) state.events.shift();
	const log = document.querySelector("#event-log");
	if (log) { log.insertAdjacentHTML("afterbegin", `<div class="event"><time>${fmt(event.ts)}</time><strong>${esc(event.type)}</strong> · ${esc(event.message)}</div>`); while (log.children.length > 100) log.lastElementChild.remove(); }
	if (["turn","plant","archive","revive","flag","finish"].includes(event.type)) clearTimeout(state.refreshTimer), state.refreshTimer = setTimeout(render, 500);
}
async function forestPage(runID) {
	const forest = await api(`/api/runs/${encodeURIComponent(runID)}/forest`); connectEvents(runID);
	const s = forest.snapshot; const nodePct = Math.min(100, Math.round(s.totalAgents / forest.budgets.maxTotalNodes * 100));
	const trees = forest.trees.map((tree) => `<a class="card tree-card" href="#/runs/${encodeURIComponent(runID)}/trees/${encodeURIComponent(tree.root)}"><div class="row"><strong class="mono">${esc(tree.root)}</strong>${status(tree.archived ? "archived" : tree.dead ? "dead" : "alive")}</div><div class="node-title">${esc(tree.seed?.title || tree.seedIdea)}</div><p class="muted small">${esc(tree.seed?.prompt || "")}</p><div class="row small"><span>${tree.agents} agents · ${tree.records} records</span><span>${tree.activeAgents} running</span></div></a>`).join("");
	const budgets = Object.entries(forest.budgets).map(([key,value]) => `<div class="field"><label>${esc(key)}</label><input name="${esc(key)}" type="number" min="1" value="${esc(value)}"></div>`).join("");
	const content = `<div class="grid metrics">${metric("Live trees",s.liveTrees,`${s.deadTrees} dead`)}${metric("Running agents",s.runningAgents,`${s.totalAgents} total`)}${metric("Records",s.totalRecords,`${s.blockedAgents} blocked`)}${metric("Node budget",`${s.totalAgents}/${forest.budgets.maxTotalNodes}`,`${nodePct}% used`)}</div><div class="split"><section><div class="section-title"><h3>Forest</h3><span class="muted small">${forest.leftoverSeeds.length} leftover seeds</span></div><div class="grid cards">${trees || `<div class="empty">等待主代理种下第一棵树…</div>`}</div><div class="section-title"><h3>Live event stream</h3></div><div class="card event-log" id="event-log">${state.events.slice().reverse().map((e)=>`<div class="event"><time>${fmt(e.ts)}</time><strong>${esc(e.type)}</strong> · ${esc(e.message)}</div>`).join("") || `<span class="muted small">等待事件…</span>`}</div></section><aside class="stack sticky"><form class="card form" id="wake-form"><h3>Manual wake</h3><div class="field"><label>Agent ID</label><input name="agentID" placeholder="t1/a0" required></div><button class="btn" type="submit">Wake agent</button></form><form class="card form" id="budget-form"><h3>Budgets</h3><div class="budget-grid">${budgets}</div><button class="btn" type="submit">Apply budgets</button></form><div class="card danger-zone"><h3>Danger zone</h3><p class="muted small">立即终止调度并中止所有正在运行的代理。</p><button class="btn danger" id="abort-run">Abort run</button></div></aside></div>`;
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
	shell("Run artifacts", `安全浏览 ${runID} 的 writeup、exploit、mirror、source 与 local-lab 文件。`, `<div class="card artifact-list">${list || `<div class="empty">暂无可浏览产物。</div>`}</div>`, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}">Back to forest</a>`);
}
async function artifactView(runID, path) { const text = await api(`/api/runs/${encodeURIComponent(runID)}/artifacts/${path.map(encodeURIComponent).join("/")}`); shell(path.join("/"), runID, `<pre class="viewer">${esc(text)}</pre>`, `<a class="btn" href="#/runs/${encodeURIComponent(runID)}/artifacts">Back to artifacts</a>`); }
async function intakePage() {
	const data = await api("/api/intake"); const logs = data.messages?.join("\n\n") || "等待 ze-agent 启动 intake…";
	shell("接入确认", "浏览器可直接回答当前 intake 问题；确认后引擎才会创建运行目录并开始执行。", `<div class="intake stack"><div class="card intake-log">${esc(logs)}</div>${data.waiting ? `<form class="card form" id="intake-form"><div class="prompt">${esc(data.prompt)}</div><div class="field"><label>Answer</label><input name="answer" value="${/confirm/i.test(data.prompt) ? "yes" : ""}" autofocus required></div><button class="btn primary">Submit</button></form>` : `<div class="empty">当前没有等待中的 intake 问题。</div>`}</div>`);
	const form=document.querySelector("#intake-form"); if(form) form.onsubmit=async(event)=>{event.preventDefault();const body=Object.fromEntries(new FormData(form));try{await post("/api/intake/confirm",body);toast("Intake answer submitted");setTimeout(render,250);}catch(e){toast(e.message,true);}};
}
async function render() {
	try { const parts=route(); if(parts.length===0)return runsPage(); if(parts[0]==="intake")return intakePage(); if(parts[0]!=="runs"||!parts[1])return runsPage(); if(parts[2]==="trees"&&parts[3]&&parts[4]==="agents"&&parts[5])return transcriptPage(parts[1],parts[3],parts[5]); if(parts[2]==="trees"&&parts[3])return treePage(parts[1],parts[3]); if(parts[2]==="artifacts"&&parts.length>3)return artifactView(parts[1],parts.slice(3)); if(parts[2]==="artifacts")return artifactsPage(parts[1]); return forestPage(parts[1]); } catch(error) { shell("Control plane error", error.message, `<div class="empty">${esc(error.stack || error.message)}</div>`, `<button class="btn" id="retry">Retry</button>`); document.querySelector("#retry").onclick=render; }
}
window.addEventListener("hashchange", render); render();

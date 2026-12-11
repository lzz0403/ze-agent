import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { QuestionManager } from "./question-manager.ts";

const UI = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ze-agent Dev4</title><style>
:root{font-family:system-ui,sans-serif;color:#171717;background:#f5f5f3}body{max-width:960px;margin:0 auto;padding:32px 20px}h1{font-size:24px}form,.question{background:#fff;border:1px solid #ddd;border-radius:12px;padding:16px;margin:16px 0}input,textarea,button{font:inherit;padding:9px;border:1px solid #bbb;border-radius:7px}input,textarea{box-sizing:border-box;width:100%;margin:5px 0 10px}textarea{min-height:90px}button{background:#171717;color:#fff;margin-right:8px}.meta{color:#666;font-size:13px}.status{font-weight:600}pre{white-space:pre-wrap;background:#f5f5f5;padding:10px;border-radius:7px}</style></head>
<body><h1>ze-agent Dev4</h1><p>一道题，一个共享工作区，一个攻击专家。</p>
<form id="create"><label>题目 ID<input name="id" required pattern="[A-Za-z0-9][A-Za-z0-9._-]*"></label><label>标题<input name="title" required></label><label>题目描述<textarea name="description" required></textarea></label><button>创建题目</button></form>
<main id="questions"></main><script>
const root=document.querySelector('#questions');
async function api(path,options){const r=await fetch(path,{headers:{'content-type':'application/json'},...options});const body=await r.json();if(!r.ok)throw new Error(body.error||r.statusText);return body}
function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
async function refresh(){const items=await api('/api/questions');root.innerHTML=items.map(q=>'<section class="question"><h2>'+esc(q.title)+'</h2><div class="meta">'+esc(q.id)+' · <span class="status">'+esc(q.state.status)+'</span> · '+esc(q.workspace)+'</div><p>'+esc(q.description)+'</p><button onclick="start(''+esc(q.id)+'')">启动/继续</button><button onclick="stopQ(''+esc(q.id)+'')">停止</button><pre>'+esc(q.state.expertSummary||q.state.error||'')+'</pre></section>').join('')}
async function start(id){await api('/api/questions/'+encodeURIComponent(id)+'/start',{method:'POST',body:'{}'});refresh()}
async function stopQ(id){await api('/api/questions/'+encodeURIComponent(id)+'/stop',{method:'POST',body:'{}'});refresh()}
document.querySelector('#create').addEventListener('submit',async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));await api('/api/questions',{method:'POST',body:JSON.stringify(data)});e.target.reset();refresh()});
new EventSource('/api/events').onmessage=()=>refresh();refresh();
</script></body></html>`;

async function jsonBody(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > 1024 * 1024) throw new Error("request body too large");
		chunks.push(buffer);
	}
	if (chunks.length === 0) return {};
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	response.end(JSON.stringify(value));
}

function view(manager: QuestionManager) {
	return manager.list().map((unit) => ({ ...unit.metadata, state: unit.getState() }));
}

export interface Dev4Server {
	readonly url: string;
	close(): Promise<void>;
}

export async function startDev4Server(options: {
	manager: QuestionManager;
	host?: string;
	port?: number;
}): Promise<Dev4Server> {
	const host = options.host ?? "127.0.0.1";
	const port = options.port ?? 4318;
	if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
		throw new Error("Dev4 control plane currently supports loopback binding only");
	}
	const clients = new Set<ServerResponse>();
	const unsubscribe = options.manager.subscribe((event) => {
		const frame = `data: ${JSON.stringify(event)}\n\n`;
		for (const client of clients) client.write(frame);
	});
	const server = createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", `http://${host}`);
			if (request.method === "GET" && url.pathname === "/") {
				response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				response.end(UI);
				return;
			}
			if (request.method === "GET" && url.pathname === "/health") {
				sendJson(response, 200, { ok: true });
				return;
			}
			if (request.method === "GET" && url.pathname === "/api/questions") {
				sendJson(response, 200, view(options.manager));
				return;
			}
			if (request.method === "POST" && url.pathname === "/api/questions") {
				const body = (await jsonBody(request)) as Record<string, unknown>;
				if (typeof body.id !== "string" || typeof body.title !== "string" || typeof body.description !== "string") {
					throw new Error("id, title, and description are required");
				}
				const unit = await options.manager.create({
					id: body.id,
					title: body.title,
					description: body.description,
				});
				sendJson(response, 201, { ...unit.metadata, state: unit.getState() });
				return;
			}
			if (request.method === "GET" && url.pathname === "/api/events") {
				response.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive",
				});
				response.write(": connected\n\n");
				clients.add(response);
				request.on("close", () => clients.delete(response));
				return;
			}
			const match = /^\/api\/questions\/([^/]+)(?:\/(start|steer|stop|events))?$/.exec(url.pathname);
			if (match !== null) {
				const unit = options.manager.require(decodeURIComponent(match[1]!));
				const action = match[2];
				if (request.method === "GET" && action === undefined) {
					sendJson(response, 200, { ...unit.metadata, state: unit.getState() });
					return;
				}
				if (request.method === "GET" && action === "events") {
					sendJson(response, 200, await unit.events.history());
					return;
				}
				if (request.method === "POST" && action === "start") {
					void unit.start().catch(() => {});
					sendJson(response, 202, { accepted: true });
					return;
				}
				if (request.method === "POST" && action === "steer") {
					const body = (await jsonBody(request)) as Record<string, unknown>;
					if (typeof body.message !== "string") throw new Error("message is required");
					void unit.steer(body.message).catch(() => {});
					sendJson(response, 202, { accepted: true });
					return;
				}
				if (request.method === "POST" && action === "stop") {
					await unit.stop();
					sendJson(response, 200, { stopped: true });
					return;
				}
			}
			sendJson(response, 404, { error: "not found" });
		} catch (error) {
			sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => resolve());
	});
	const address = server.address() as AddressInfo;
	return {
		url: `http://${host}:${address.port}`,
		close: async () => {
			unsubscribe();
			for (const client of clients) client.end();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		},
	};
}

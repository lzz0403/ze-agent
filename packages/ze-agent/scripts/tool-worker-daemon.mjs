#!/usr/bin/env node
/**
 * tool-worker-daemon.mjs — the in-container RPC daemon for the Docker
 * ToolWorker (docker-worker-plan §3.3, RPC variant). Runs as the container's
 * main process inside the attack image:
 *
 *   node /opt/ze-agent/tool-worker-daemon.mjs --port 8787
 *
 * Pure Node stdlib (the image carries node 24). Protocol:
 *   GET  /health  → 200 {"ok":true}
 *   POST /exec    {command, cwd?, env?, timeoutSeconds?}
 *                 → application/x-ndjson stream:
 *                   {"type":"stdout","data":"…"} / {"type":"stderr","data":"…"}
 *                   {"type":"exit","code":N,"timedOut":false}
 *                   {"type":"error","message":"…"}
 *
 * Auth: every request must carry `authorization: Bearer $ZE_WORKER_TOKEN`
 * (the host generates the token and injects it at `docker run`). The port is
 * published to 127.0.0.1 only, by the host side.
 *
 * Cancellation: when the HTTP request closes early (host abort), the child
 * process group is killed. timeoutSeconds kills with SIGKILL after the
 * deadline and marks the exit event timedOut.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";

const args = process.argv.slice(2);
const portFlag = args.indexOf("--port");
const PORT = portFlag === -1 ? 8787 : Number(args[portFlag + 1]);
const TOKEN = process.env.ZE_WORKER_TOKEN;

if (!TOKEN) {
	console.error("ZE_WORKER_TOKEN is required — refusing to start unauthenticated");
	process.exit(1);
}

const MAX_BODY = 1024 * 1024;

// bash resolution: containers have /bin/bash; the host-side test run on
// Windows needs Git Bash (same discovery as the pi NodeExecutionEnv).
import { existsSync } from "node:fs";

function resolveShell() {
	if (process.platform !== "win32") return "/bin/bash";
	const programFiles = process.env.ProgramFiles;
	if (programFiles) {
		const gitBash = `${programFiles}\\Git\\bin\\bash.exe`;
		if (existsSync(gitBash)) return gitBash;
	}
	return "bash"; // last resort: PATH lookup
}
const SHELL = process.env.ZE_WORKER_SHELL ?? resolveShell();

function send(res, event) {
	if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
}

function handleExec(req, res) {
	let body = "";
	req.setEncoding("utf8");
	req.on("data", (chunk) => {
		body += chunk;
		if (body.length > MAX_BODY) req.destroy();
	});
	req.on("end", () => {
		let payload;
		try {
			payload = JSON.parse(body);
		} catch {
			res.writeHead(400, { "content-type": "application/json" });
			res.end('{"error":"invalid JSON body"}');
			return;
		}
		if (typeof payload.command !== "string" || payload.command === "") {
			res.writeHead(400, { "content-type": "application/json" });
			res.end('{"error":"command must be a non-empty string"}');
			return;
		}

		res.writeHead(200, {
			"content-type": "application/x-ndjson; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			"x-accel-buffering": "no",
		});

		const timeoutMs =
			typeof payload.timeoutSeconds === "number" && payload.timeoutSeconds > 0
				? Math.min(payload.timeoutSeconds * 1000, 2_147_000_000)
				: undefined;
		const child = spawn(SHELL, ["-lc", payload.command], {
			cwd:
				typeof payload.cwd === "string"
					? payload.cwd
					: // /workspace is the container mount; on a plain host (tests) fall back.
						existsSync("/workspace")
						? "/workspace"
						: process.cwd(),
			env: { ...process.env, ...(typeof payload.env === "object" && payload.env !== null ? payload.env : {}) },
			detached: true, // own process group — kills take the whole tree
			stdio: ["ignore", "pipe", "pipe"],
		});

		let timedOut = false;
		let settled = false;
		const killTree = () => {
			if (process.platform === "win32") {
				// Host-side (test/dev) path: no Unix process groups, and msys
				// children hold the stdio pipes open — taskkill the whole tree.
				try {
					spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
						stdio: "ignore",
						detached: true,
						windowsHide: true,
					});
				} catch {
					// already dead
				}
				return;
			}
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					// already dead
				}
			}
		};
		const timeout = timeoutMs !== undefined ? setTimeout(() => {
			timedOut = true;
			killTree();
		}, timeoutMs) : undefined;

		// Client aborted (host AbortSignal) → kill the child. NOTE: this must be
		// res "close" — req "close" fires when the request body is fully read,
		// not on disconnect; res "close" fires on connection teardown (and after
		// a normal res.end(), hence the settled guard).
		res.on("close", () => {
			if (!settled) killTree();
		});
		child.on("error", (cause) => {
			if (settled) return;
			settled = true;
			if (timeout) clearTimeout(timeout);
			send(res, { type: "error", message: cause.message });
			res.end();
		});
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => send(res, { type: "stdout", data: chunk }));
		child.stderr.on("data", (chunk) => send(res, { type: "stderr", data: chunk }));
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			if (timeout) clearTimeout(timeout);
			send(res, { type: "exit", code: code ?? 0, timedOut });
			res.end();
		});
	});
}

const server = createServer((req, res) => {
	const auth = req.headers.authorization;
	if (auth !== `Bearer ${TOKEN}`) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end('{"error":"unauthorized"}');
		return;
	}
	if (req.method === "GET" && req.url === "/health") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
		return;
	}
	if (req.method === "POST" && req.url === "/exec") {
		handleExec(req, res);
		return;
	}
	res.writeHead(404, { "content-type": "application/json" });
	res.end('{"error":"not found"}');
});

server.listen(PORT, "0.0.0.0", () => {
	console.log(`tool-worker daemon listening on :${PORT}`);
});

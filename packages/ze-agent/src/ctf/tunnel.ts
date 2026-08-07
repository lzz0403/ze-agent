/**
 * wss target tunneling (F9, §14.28).
 *
 * Some CTF platforms hand out WebSocket traffic-reflection endpoints as the
 * target (`wss://host/api/traffic/<token>?port=80`): every WebSocket
 * connection opened against the URL is a fresh TCP stream into the internal
 * service. Tree agents speak plain HTTP, so the run fronts such targets
 * with a wsrx (WebSocketReflectorX) client child process: it binds a local
 * TCP listener and converts every accepted connection into a fresh
 * WebSocket dial to the remote endpoint. The scope's primary target is
 * rewritten to the local `http://127.0.0.1:<port>` endpoint before the
 * engine starts; the child is run infrastructure and dies with the run.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import type { ConfirmedScope } from "./intake.ts";

/** True when the primary target is a WebSocket endpoint (ws:// or wss://). */
export function isWebSocketTarget(target: string): boolean {
	return /^wss?:\/\//i.test(target.trim());
}

export interface TunnelHandle {
	/** The local plain-HTTP endpoint the forest attacks. */
	readonly localUrl: string;
	/** The original ws(s):// endpoint the tunnel dials. */
	readonly remoteUrl: string;
	readonly port: number;
	/** Stop the wsrx child. Idempotent. */
	close(): void;
}

export interface TunnelOptions {
	/** Abort signal tied to the run's lifecycle; aborting closes the tunnel. */
	readonly signal?: AbortSignal;
	/** The wsrx executable (default "wsrx" from PATH; tests pass a stub). */
	readonly command?: string;
	/** How long to wait for the local listener (default 5000ms). */
	readonly readyTimeoutMs?: number;
	/** Spawn injection point (tests). */
	readonly spawnImpl?: typeof spawn;
}

/** Pick an ephemeral loopback port by binding and releasing :0. */
function allocatePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || (typeof address === "object") === false) {
				server.close();
				reject(new Error("could not allocate a loopback port for the wsrx tunnel"));
				return;
			}
			const { port } = address;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
	});
}

function waitForListener(port: number, child: ChildProcess, timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		let settled = false;
		const done = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearInterval(timer);
			child.removeListener("exit", onExit);
			error === undefined ? resolve() : reject(error);
		};
		const onExit = (code: number | null, signal: string | null) =>
			done(
				new Error(`wsrx exited before its listener came up (code ${code ?? "null"}, signal ${signal ?? "none"})`),
			);
		child.on("exit", onExit);
		const probe = () => {
			const socket = createConnection({ host: "127.0.0.1", port });
			socket.once("connect", () => {
				socket.destroy();
				done();
			});
			socket.once("error", () => {
				socket.destroy();
				if (Date.now() >= deadline)
					done(new Error(`wsrx listener on 127.0.0.1:${port} did not come up within ${timeoutMs}ms`));
			});
		};
		const timer = setInterval(probe, 100);
		timer.unref?.();
		probe();
	});
}

/**
 * Start `wsrx connect <remoteUrl>` bound to an ephemeral loopback port and
 * wait for its listener. Throws with the wsrx stderr tail when the binary
 * is missing or the listener never comes up.
 */
export async function startWsrxTunnel(remoteUrl: string, options: TunnelOptions = {}): Promise<TunnelHandle> {
	const command = options.command ?? "wsrx";
	const spawnImpl = options.spawnImpl ?? spawn;
	const port = await allocatePort();
	const child = spawnImpl(command, ["connect", remoteUrl, "--host", "127.0.0.1", "--port", String(port)], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	// wsrx logs one CREATE/REMOVE line per tunneled connection; drain both
	// pipes continuously or the child blocks on a full buffer, and keep only
	// a stderr tail for diagnostics.
	child.stdout?.resume();
	let stderrTail = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
	});

	let closed = false;
	const handle: TunnelHandle = {
		localUrl: `http://127.0.0.1:${port}`,
		remoteUrl,
		port,
		close() {
			if (closed) return;
			closed = true;
			child.kill("SIGTERM");
		},
	};
	options.signal?.addEventListener("abort", () => handle.close(), { once: true });

	const spawnError = new Promise<never>((_, reject) => {
		child.once("error", (error: NodeJS.ErrnoException) => {
			reject(
				error.code === "ENOENT"
					? new Error(
							"wsrx not found on PATH — a ws(s):// target needs the wsrx tunnel client " +
								"(WebSocketReflectorX). Use the ze-agent-attack image, or install wsrx-cli and retry.",
						)
					: new Error(`failed to start wsrx: ${error.message}`),
			);
		});
	});
	try {
		await Promise.race([waitForListener(port, child, options.readyTimeoutMs ?? 5000), spawnError]);
	} catch (error) {
		handle.close();
		const base = error instanceof Error ? error.message : String(error);
		const detail = stderrTail.trim();
		throw new Error(detail === "" ? base : `${base}\nwsrx stderr: ${detail}`);
	}
	return handle;
}

/**
 * The scope the engine actually enforces for a tunneled target: the primary
 * target becomes the local endpoint, the original ws(s):// URL is preserved
 * as a constraint line so prompts and the writeup keep the real target
 * visible. The remote host is deliberately NOT added to `allowed` — only
 * the wsrx child talks to it.
 */
export function scopeViaTunnel(scope: ConfirmedScope, tunnel: TunnelHandle): ConfirmedScope {
	return {
		category: scope.category,
		description: scope.description,
		target: tunnel.localUrl,
		allowed: scope.allowed,
		constraints: [
			...scope.constraints,
			`the primary target is reached through a local wsrx WebSocket tunnel ` +
				`(${tunnel.localUrl} -> ${tunnel.remoteUrl}); the wsrx process is run ` +
				`infrastructure — never kill, restart, or reconfigure it`,
		],
	};
}

/**
 * tunnel.test.ts — wss target tunneling (F9, §14.28): scheme detection,
 * scope rewriting, and the wsrx child-process lifecycle against stub
 * binaries (no real wsrx needed).
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { isWebSocketTarget, scopeViaTunnel, startWsrxTunnel, type TunnelHandle } from "../../src/ctf/tunnel.ts";

let dir: string;
let stubPath: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ze-f9-tunnel-"));
	// A wsrx stand-in: parses --port and listens on 127.0.0.1, like the real
	// client's plain-TCP relay listener.
	stubPath = join(dir, "stub-wsrx.mjs");
	await writeFile(
		stubPath,
		`import { createServer } from "node:net";
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const server = createServer((socket) => socket.end());
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`,
	);
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

/** Route the spawn through node with the stub script in front of the args. */
function stubSpawn(script: string): typeof spawn {
	return ((_command: string, args: readonly string[], options: object) =>
		spawn(process.execPath, [script, ...args], options)) as typeof spawn;
}

function connectOnce(port: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve();
		});
		socket.once("error", reject);
	});
}

describe("isWebSocketTarget", () => {
	it("accepts ws and wss URLs, case-insensitively", () => {
		expect(isWebSocketTarget("ws://host/path")).toBe(true);
		expect(isWebSocketTarget("wss://ctf.example.cn/api/traffic/tok?port=80")).toBe(true);
		expect(isWebSocketTarget("  WSS://host/path  ")).toBe(true);
	});

	it("rejects plain targets", () => {
		expect(isWebSocketTarget("http://host")).toBe(false);
		expect(isWebSocketTarget("https://host")).toBe(false);
		expect(isWebSocketTarget("target.htb")).toBe(false);
		expect(isWebSocketTarget("10.10.10.5")).toBe(false);
	});
});

describe("scopeViaTunnel", () => {
	const scope: ConfirmedScope = {
		category: "web",
		description: "Reach the reflected web service",
		target: "wss://ctf.example.cn/api/traffic/tok?port=80",
		allowed: ["10.10.10.0/24"],
		constraints: ["no brute force"],
	};
	const tunnel = {
		localUrl: "http://127.0.0.1:4321",
		remoteUrl: scope.target!,
		port: 4321,
		close: () => {},
	};

	it("rewrites the primary target to the loopback endpoint", () => {
		const rewritten = scopeViaTunnel(scope, tunnel);
		expect(rewritten.target).toBe("http://127.0.0.1:4321");
		expect(rewritten.allowed).toEqual(["10.10.10.0/24"]);
	});

	it("keeps the original URL visible as a constraint and never widens the allowlist", () => {
		const rewritten = scopeViaTunnel(scope, tunnel);
		expect(rewritten.constraints).toHaveLength(2);
		expect(rewritten.constraints[1]).toContain("wsrx");
		expect(rewritten.constraints[1]).toContain(scope.target!);
		expect(rewritten.constraints[1]).toContain("never kill");
		expect(rewritten.allowed).not.toContain("ctf.example.cn");
	});
});

describe("startWsrxTunnel", () => {
	let handle: TunnelHandle | undefined;
	afterEach(() => {
		handle?.close();
		handle = undefined;
	});

	it("starts the client, reports the loopback URL, and serves TCP", async () => {
		handle = await startWsrxTunnel("wss://ctf.example.cn/api/traffic/tok?port=80", {
			spawnImpl: stubSpawn(stubPath),
			readyTimeoutMs: 3000,
		});
		expect(handle.localUrl).toBe(`http://127.0.0.1:${handle.port}`);
		expect(handle.remoteUrl).toContain("wss://ctf.example.cn");
		await connectOnce(handle.port); // listener is up
	});

	it("close() stops the child and its listener", async () => {
		handle = await startWsrxTunnel("wss://h/x", { spawnImpl: stubSpawn(stubPath), readyTimeoutMs: 3000 });
		const { port } = handle;
		await connectOnce(port);
		handle.close();
		handle = undefined;
		await new Promise((resolve) => setTimeout(resolve, 300));
		await expect(connectOnce(port)).rejects.toThrow();
	});

	it("the abort signal closes the tunnel", async () => {
		const ctl = new AbortController();
		handle = await startWsrxTunnel("wss://h/x", {
			spawnImpl: stubSpawn(stubPath),
			readyTimeoutMs: 3000,
			signal: ctl.signal,
		});
		const { port } = handle;
		ctl.abort();
		await new Promise((resolve) => setTimeout(resolve, 300));
		await expect(connectOnce(port)).rejects.toThrow();
	});

	it("rejects when the client exits before its listener comes up", async () => {
		const dying = join(dir, "dying-wsrx.mjs");
		await writeFile(dying, `console.error("boom: invalid url"); process.exit(1);\n`);
		await expect(startWsrxTunnel("wss://h/x", { spawnImpl: stubSpawn(dying), readyTimeoutMs: 3000 })).rejects.toThrow(
			/exited before its listener/,
		);
	});

	it("rejects with an install hint when wsrx is missing", async () => {
		await expect(
			startWsrxTunnel("wss://h/x", { command: "wsrx-definitely-not-installed", readyTimeoutMs: 3000 }),
		).rejects.toThrow(/wsrx not found/);
	});
});

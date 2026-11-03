/**
 * tool-worker.test.ts — the ToolWorker contract (src/ctf/tool-worker/).
 *
 * - LocalToolWorker + WorkerExecutionEnv run for real against the host.
 * - DockerWorker runs against a fake in-process NDJSON daemon + a stubbed
 *   docker CLI runner — no docker daemon needed.
 * - The real daemon script (scripts/tool-worker-daemon.mjs) is integration-
 *   tested over loopback HTTP with the host's node, still without docker.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeExecutionEnv } from "../../src/ctf/pi.ts";
import type { DockerCliResult, DockerRunner } from "../../src/ctf/tool-worker/docker-worker.ts";
import { DockerWorker } from "../../src/ctf/tool-worker/docker-worker.ts";
import { WorkerExecutionEnv } from "../../src/ctf/tool-worker/env.ts";
import { LocalToolWorker } from "../../src/ctf/tool-worker/local-worker.ts";
import { ToolWorkerManager } from "../../src/ctf/tool-worker/manager.ts";
import { agentWorkspaceDir, sharedSourceDir, stageProofArtifacts } from "../../src/ctf/tool-worker/workspace.ts";

const DAEMON_SCRIPT = fileURLToPath(new URL("../../scripts/tool-worker-daemon.mjs", import.meta.url));

let worktree: string;
const cleanup: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-worker-"));
});

afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
	// maxRetries: an aborted exec's child may hold the workdir for a moment
	// (Windows EBUSY) before the daemon's taskkill lands.
	await rm(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Contract expectations shared by both implementations. */
function expectOk(result: Awaited<ReturnType<LocalToolWorker["exec"]>>) {
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error("expected ok");
	return result.value;
}

describe("LocalToolWorker", () => {
	it("executes commands and captures stdout/exit code", async () => {
		const worker = new LocalToolWorker({ workdir: worktree });
		const value = expectOk(await worker.exec("echo hello"));
		expect(value.stdout.trim()).toBe("hello");
		expect(value.exitCode).toBe(0);
	});

	it("captures stderr and non-zero exit codes", async () => {
		const worker = new LocalToolWorker({ workdir: worktree });
		const value = expectOk(await worker.exec("echo oops >&2; exit 3"));
		expect(value.stderr.trim()).toBe("oops");
		expect(value.exitCode).toBe(3);
	});

	it("runs in the bound workspace and streams chunks", async () => {
		await writeFile(join(worktree, "cwd-marker.txt"), "x");
		const worker = new LocalToolWorker({ workdir: worktree });
		const streamed: string[] = [];
		const value = expectOk(
			await worker.exec("test -f cwd-marker.txt && echo in-workdir", { onStdout: (chunk) => streamed.push(chunk) }),
		);
		expect(value.stdout.trim()).toBe("in-workdir");
		expect(streamed.join("")).toBe(value.stdout);
	});

	it("times out long-running commands", async () => {
		const worker = new LocalToolWorker({ workdir: worktree });
		const result = await worker.exec("sleep 30", { timeoutSeconds: 1 });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.code).toBe("timeout");
	}, 15_000);

	it("aborts via AbortSignal", async () => {
		const worker = new LocalToolWorker({ workdir: worktree });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		const result = await worker.exec("sleep 30", { abortSignal: controller.signal });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.code).toBe("aborted");
	}, 15_000);

	it("reports a healthy status", async () => {
		const worker = new LocalToolWorker({ workdir: worktree });
		const status = await worker.status();
		expect(status).toMatchObject({ kind: "local", available: true, workdir: worktree });
	});
});

describe("WorkerExecutionEnv", () => {
	it("routes exec through the worker and keeps the filesystem on the host", async () => {
		const host = new NodeExecutionEnv({ cwd: worktree });
		const calls: { command: string; cwd?: string }[] = [];
		const fakeWorker = {
			kind: "local" as const,
			exec: async (command: string, options?: { cwd?: string }) => {
				calls.push({ command, cwd: options?.cwd });
				return { ok: true as const, value: { stdout: "from-worker", stderr: "", exitCode: 0 } };
			},
			status: async () => ({ kind: "local" as const, available: true, detail: "" }),
			dispose: async () => {},
		};
		const env = new WorkerExecutionEnv(host, fakeWorker);
		const execResult = await env.exec("anything");
		expect(execResult.ok && execResult.value.stdout).toBe("from-worker");
		expect(calls).toEqual([{ command: "anything", cwd: worktree }]);
		// FileSystem half stays on the host fs:
		const written = await env.writeFile("probe.txt", "host-fs");
		expect(written.ok).toBe(true);
		const readBack = await env.readTextFile("probe.txt");
		expect(readBack.ok && readBack.value).toBe("host-fs");
	});
});

/** A fake docker CLI: records calls, answers run/port/rm. */
function fakeDocker(behaviour?: { runFails?: boolean }) {
	const calls: string[][] = [];
	const runner: DockerRunner = async (args) => {
		calls.push(args);
		if (args[0] === "info") return { code: 0, stdout: "26.1.0\n", stderr: "" };
		if (args[0] === "image") return { code: 0, stdout: "sha256:abc\n", stderr: "" };
		if (args[0] === "run") {
			if (behaviour?.runFails === true) return { code: 1, stdout: "", stderr: "boom" };
			return { code: 0, stdout: "deadbeefcafe1234\n", stderr: "" };
		}
		if (args[0] === "port") return { code: 0, stdout: `127.0.0.1:${fakeDaemonPort ?? 0}\n`, stderr: "" };
		if (args[0] === "rm") return { code: 0, stdout: "", stderr: "" };
		if (args[0] === "logs") return { code: 0, stdout: "fake-logs", stderr: "" };
		return { code: 0, stdout: "", stderr: "" };
	};
	return { calls, runner };
}

/** The in-process fake daemon; fakeDaemonPort backs `docker port` answers. */
let fakeDaemon: Server | undefined;
let fakeDaemonPort: number | undefined;
let fakeDaemonScript: (command: string, emit: (event: Record<string, unknown>) => void) => Promise<void>;
let fakeDaemonRequests: { command: string; cwd?: string }[];

async function startFakeDaemon(): Promise<void> {
	fakeDaemonRequests = [];
	fakeDaemon = createServer((req, res) => {
		if (req.method === "GET" && req.url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
			return;
		}
		if (req.method === "POST" && req.url === "/exec") {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				const payload = JSON.parse(body) as { command: string; cwd?: string };
				fakeDaemonRequests.push(payload);
				res.writeHead(200, { "content-type": "application/x-ndjson" });
				void fakeDaemonScript(payload.command, (event) => res.write(`${JSON.stringify(event)}\n`)).then(() =>
					res.end(),
				);
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});
	fakeDaemon.listen(0, "127.0.0.1");
	await once(fakeDaemon, "listening");
	fakeDaemonPort = (fakeDaemon.address() as { port: number }).port;
	cleanup.push(
		() =>
			new Promise<void>((resolvePromise) => {
				fakeDaemon?.close(() => resolvePromise());
			}),
	);
}

function echoDaemon() {
	fakeDaemonScript = async (command, emit) => {
		if (command === "fail") {
			emit({ type: "stderr", data: "bad\n" });
			emit({ type: "exit", code: 5 });
		} else if (command === "timeout") {
			emit({ type: "exit", code: 137, timedOut: true });
		} else if (command === "hang") {
			await new Promise(() => {}); // never resolves — abort path
		} else if (command === "daemon-error") {
			emit({ type: "error", message: "spawn blew up" });
		} else {
			emit({ type: "stdout", data: `ran:${command}\n` });
			emit({ type: "exit", code: 0 });
		}
	};
}

describe("DockerWorker", () => {
	beforeEach(async () => {
		await startFakeDaemon();
		echoDaemon();
	});

	it("starts the container lazily and executes over RPC", async () => {
		const docker = fakeDocker();
		const worker = new DockerWorker({ image: "img", workdir: worktree, runner: docker.runner });
		const streamed: string[] = [];
		const value = expectOk(await worker.exec("nmap -V", { onStdout: (chunk) => streamed.push(chunk) }));
		expect(value).toMatchObject({ stdout: "ran:nmap -V\n", exitCode: 0 });
		expect(streamed.join("")).toBe(value.stdout);
		// Container started once, workspace bind-mounted, token passed:
		const run = docker.calls.find((args) => args[0] === "run")!;
		expect(run.join(" ")).toContain("type=bind,src=");
		expect(run.join(" ")).toContain("dst=/workspace");
		expect(run.join(" ")).toMatch(/--env ZE_WORKER_TOKEN=\S+/);
		await worker.exec("id");
		expect(docker.calls.filter((args) => args[0] === "run")).toHaveLength(1);
	});

	it("maps each role cwd into its challenge workspace mount", async () => {
		const roleDir = join(worktree, "t1-a0");
		await mkdir(roleDir, { recursive: true });
		const worker = new DockerWorker({ image: "img", workdir: worktree, runner: fakeDocker().runner });
		await worker.exec("pwd", { cwd: roleDir });
		expect(fakeDaemonRequests.at(-1)).toMatchObject({ command: "pwd", cwd: "/workspace/t1-a0" });
	});

	it("mounts only the agent directory writable and a filtered source snapshot read-only", async () => {
		const privateDir = agentWorkspaceDir(worktree, join(worktree, ".ctf", "run-1"), "t1/a0");
		const otherDir = agentWorkspaceDir(worktree, join(worktree, ".ctf", "run-1"), "t2/a0");
		await mkdir(privateDir, { recursive: true });
		await mkdir(otherDir, { recursive: true });
		await writeFile(join(worktree, "source.txt"), "source");
		await writeFile(join(otherDir, "secret.sh"), "private");
		const sourceDir = await sharedSourceDir(join(worktree, ".ctf", "run-1"), worktree);
		const docker = fakeDocker();
		const worker = new DockerWorker({ image: "img", workdir: privateDir, sourceDir, runner: docker.runner });
		await worker.exec("pwd", { cwd: privateDir });
		const run = docker.calls.find((args) => args[0] === "run")!;
		expect(run).toContain(`type=bind,src=${privateDir.replaceAll("\\", "/")},dst=/workspace`);
		expect(run).toContain(`type=bind,src=${sourceDir.replaceAll("\\", "/")},dst=/source,readonly`);
		expect(fakeDaemonRequests.at(-1)?.cwd).toBe("/workspace");
		expect(await readFile(join(sourceDir, "source.txt"), "utf8")).toBe("source");
		await expect(stat(join(sourceDir, "agent-runs"))).rejects.toMatchObject({ code: "ENOENT" });
		const runDir = join(worktree, ".ctf", "run-1");
		await mkdir(join(runDir, "exploit"), { recursive: true });
		await writeFile(join(runDir, "exploit", "proof.sh"), "proof");
		await writeFile(join(runDir, "forest.json"), "private-blackboard");
		await stageProofArtifacts(runDir, sourceDir);
		expect(await readFile(join(sourceDir, "__proof", "exploit", "proof.sh"), "utf8")).toBe("proof");
		await expect(stat(join(sourceDir, "__proof", "forest.json"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("maps non-zero exits, daemon errors and timeouts", async () => {
		const worker = new DockerWorker({ image: "img", workdir: worktree, runner: fakeDocker().runner });
		expect(expectOk(await worker.exec("fail")).exitCode).toBe(5);

		const daemonError = await worker.exec("daemon-error");
		expect(daemonError.ok).toBe(false);
		if (!daemonError.ok) expect(daemonError.error.code).toBe("spawn_error");

		const timedOut = await worker.exec("timeout");
		expect(timedOut.ok).toBe(false);
		if (!timedOut.ok) expect(timedOut.error.code).toBe("timeout");
	});

	it("aborts an in-flight exec", async () => {
		const worker = new DockerWorker({ image: "img", workdir: worktree, runner: fakeDocker().runner });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		const result = await worker.exec("hang", { abortSignal: controller.signal });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.code).toBe("aborted");
	}, 15_000);

	it("surfaces container start failure as spawn_error and disposes", async () => {
		const docker = fakeDocker({ runFails: true });
		const worker = new DockerWorker({ image: "img", workdir: worktree, runner: docker.runner });
		const result = await worker.exec("id");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("spawn_error");
			expect(result.error.message).toContain("boom");
		}
	});

	it("reports status and removes the container on dispose", async () => {
		const docker = fakeDocker();
		const worker = new DockerWorker({ image: "img", workdir: worktree, runner: docker.runner });
		expect((await worker.status()).detail).toContain("按需启动");
		await worker.exec("id");
		const status = await worker.status();
		expect(status).toMatchObject({ kind: "docker", available: true, containerId: "deadbeefcafe" });
		await worker.dispose();
		expect(docker.calls.some((args) => args[0] === "rm" && args.includes("deadbeefcafe1234"))).toBe(true);
	});
});

describe("ToolWorkerManager", () => {
	it("hands out local workers in local mode without probing docker", async () => {
		const docker = fakeDocker();
		const manager = new ToolWorkerManager({ mode: "local", runner: docker.runner, env: {} });
		cleanup.push(() => manager.dispose());
		const worker = await manager.forWorkdir(worktree);
		expect(worker.kind).toBe("local");
		expect(docker.calls).toHaveLength(0);
		const status = await manager.status();
		expect(status.effective).toBe("local");
	});

	it("degrades to local in auto mode when docker is unavailable", async () => {
		const runner: DockerRunner = async (args): Promise<DockerCliResult> =>
			args[0] === "info" ? { code: 1, stdout: "", stderr: "cannot connect" } : { code: 0, stdout: "", stderr: "" };
		const manager = new ToolWorkerManager({ mode: "auto", runner, env: {} });
		cleanup.push(() => manager.dispose());
		const worker = await manager.forWorkdir(worktree);
		expect(worker.kind).toBe("local");
		const status = await manager.status();
		expect(status.detail).toContain("cannot connect");
	});

	it("uses docker workers when the probe succeeds and caches per workdir", async () => {
		await startFakeDaemon();
		echoDaemon();
		const docker = fakeDocker();
		const manager = new ToolWorkerManager({ mode: "auto", runner: docker.runner, env: {} });
		cleanup.push(() => manager.dispose());
		const first = await manager.forWorkdir(worktree);
		const second = await manager.forWorkdir(worktree);
		expect(first.kind).toBe("docker");
		expect(second).toBe(first);
		const other = await manager.forWorkdir(join(worktree, "other"));
		expect(other).not.toBe(first);
		const status = await manager.status();
		expect(status.effective).toBe("docker");
		expect(status.workers).toHaveLength(2);
	});

	it("honours the ZE_TOOL_WORKER env override over config", async () => {
		const manager = new ToolWorkerManager({ mode: "docker", env: { ZE_TOOL_WORKER: "local" } });
		cleanup.push(() => manager.dispose());
		expect(manager.mode).toBe("local");
	});

	it("reprobe refreshes a stale probe result", async () => {
		let reachable = false;
		const runner: DockerRunner = async (args): Promise<DockerCliResult> => {
			if (args[0] === "info")
				return reachable ? { code: 0, stdout: "26\n", stderr: "" } : { code: 1, stdout: "", stderr: "down" };
			if (args[0] === "image") return { code: 0, stdout: "sha\n", stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const manager = new ToolWorkerManager({ mode: "auto", runner, env: {} });
		cleanup.push(() => manager.dispose());
		expect((await manager.status()).effective).toBe("local");
		reachable = true;
		const status = await manager.reprobe();
		expect(status.effective).toBe("docker");
	});

	it("wakes Docker Desktop in explicit docker mode when the daemon is stopped", async () => {
		let ready = false;
		const calls: string[] = [];
		const runner: DockerRunner = async (args) => {
			calls.push(args[0]);
			if (args[0] === "desktop") {
				ready = true;
				return { code: 0, stdout: "", stderr: "" };
			}
			if (args[0] === "info")
				return ready ? { code: 0, stdout: "29\n", stderr: "" } : { code: 1, stdout: "", stderr: "daemon stopped" };
			return { code: 0, stdout: "sha\n", stderr: "" };
		};
		const manager = new ToolWorkerManager({ mode: "docker", runner, env: {} });
		cleanup.push(() => manager.dispose());
		const status = await manager.status();
		expect(status.effective).toBe("docker");
		expect(calls).toEqual(["info", "desktop", "info", "image"]);
	});

	it("setMode switches at runtime; local disposes docker workers", async () => {
		await startFakeDaemon();
		echoDaemon();
		const docker = fakeDocker();
		const manager = new ToolWorkerManager({ mode: "docker", runner: docker.runner, env: {} });
		cleanup.push(() => manager.dispose());
		expect((await manager.forWorkdir(worktree)).kind).toBe("docker");
		await manager.warm(worktree);
		expect(docker.calls.some((args) => args[0] === "run")).toBe(true);
		const off = await manager.setMode("local");
		expect(off.enabled).toBe(false);
		expect(off.effective).toBe("local");
		expect(docker.calls.some((args) => args[0] === "rm" && args.includes("deadbeefcafe1234"))).toBe(true);
		expect((await manager.forWorkdir(worktree)).kind).toBe("local");
		const on = await manager.setMode("docker");
		expect(on.enabled).toBe(true);
		expect(on.effective).toBe("docker");
	});

	it("warm pre-boots the container; restart tears it down and re-boots", async () => {
		await startFakeDaemon();
		echoDaemon();
		const docker = fakeDocker();
		const manager = new ToolWorkerManager({ mode: "docker", runner: docker.runner, env: {} });
		cleanup.push(() => manager.dispose());
		const status = await manager.warm(worktree);
		expect(status.workers[0]).toMatchObject({ kind: "docker", available: true, containerId: "deadbeefcafe" });
		expect(docker.calls.filter((args) => args[0] === "run")).toHaveLength(1);
		await manager.restart(worktree);
		expect(docker.calls.filter((args) => args[0] === "rm")).toHaveLength(1);
		expect(docker.calls.filter((args) => args[0] === "run")).toHaveLength(2);
	});

	it("disposeFor stops only the docker worker bound to that workdir (F23)", async () => {
		await startFakeDaemon();
		echoDaemon();
		const docker = fakeDocker();
		const manager = new ToolWorkerManager({ mode: "docker", runner: docker.runner, env: {} });
		cleanup.push(() => manager.dispose());
		const other = join(worktree, "other");
		await manager.warm(worktree);
		await manager.warm(other);
		expect(docker.calls.filter((args) => args[0] === "run")).toHaveLength(2);

		await manager.disposeFor(worktree);
		// Only the matching container is removed and evicted from the cache.
		expect(docker.calls.filter((args) => args[0] === "rm")).toHaveLength(1);
		expect((await manager.status()).workers).toHaveLength(1);

		// An unknown workdir is a no-op; the surviving worker is untouched.
		await manager.disposeFor(join(worktree, "nope"));
		expect(docker.calls.filter((args) => args[0] === "rm")).toHaveLength(1);
		expect((await manager.status()).workers).toHaveLength(1);

		// The disposed workdir lazily boots a fresh container on next use.
		await manager.warm(worktree);
		expect(docker.calls.filter((args) => args[0] === "run")).toHaveLength(3);
	});

	it("isolates run containers from chat sessions using the same workspace", async () => {
		await startFakeDaemon();
		echoDaemon();
		const docker = fakeDocker();
		const manager = new ToolWorkerManager({ mode: "docker", runner: docker.runner, env: {} });
		cleanup.push(() => manager.dispose());
		const chat = await manager.forWorkdir(worktree);
		const runA = await manager.forWorkdir(worktree, "run-a");
		const runB = await manager.forWorkdir(worktree, "run-b");
		expect(runA).not.toBe(chat);
		expect(runB).not.toBe(runA);
		await Promise.all([chat.warm?.(), runA.warm?.(), runB.warm?.()]);
		expect((await manager.status()).workers).toHaveLength(3);
		await manager.disposeFor(worktree, "run-a");
		expect((await manager.status()).workers).toHaveLength(2);
		expect(await manager.forWorkdir(worktree)).toBe(chat);
		expect(await manager.forWorkdir(worktree, "run-b")).toBe(runB);
		expect(docker.calls.filter((args) => args[0] === "rm")).toHaveLength(1);
	});
});

/** Real-daemon integration: the actual scripts/tool-worker-daemon.mjs over HTTP. */
describe("tool-worker-daemon (real script, no docker)", () => {
	let daemonPort = 0;
	const TOKEN = "test-token-123";

	beforeEach(async () => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1");
		await once(probe, "listening");
		daemonPort = (probe.address() as { port: number }).port;
		await new Promise<void>((resolvePromise) => probe.close(() => resolvePromise()));
		const child = spawn(process.execPath, [DAEMON_SCRIPT, "--port", String(daemonPort)], {
			env: { ...process.env, ZE_WORKER_TOKEN: TOKEN },
			stdio: ["ignore", "pipe", "pipe"],
		});
		cleanup.push(() => {
			child.kill("SIGKILL");
		});
		// Wait until healthy:
		for (let attempt = 0; attempt < 50; attempt += 1) {
			try {
				const response = await fetch(`http://127.0.0.1:${daemonPort}/health`, {
					headers: { authorization: `Bearer ${TOKEN}` },
				});
				if (response.ok) return;
			} catch {
				// not up yet
			}
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
		}
		throw new Error("daemon did not start");
	});

	async function execRpc(body: Record<string, unknown>, signal?: AbortSignal) {
		const response = await fetch(`http://127.0.0.1:${daemonPort}/exec`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify(body),
			...(signal !== undefined ? { signal } : {}),
		});
		expect(response.ok).toBe(true);
		const text = await response.text();
		return text
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line) as { type: string; data?: string; code?: number; timedOut?: boolean });
	}

	it("executes commands and streams stdout/stderr", async () => {
		const events = await execRpc({ command: "echo out; echo err >&2; pwd", cwd: worktree });
		const stdout = events
			.filter((event) => event.type === "stdout")
			.map((event) => event.data)
			.join("");
		const stderr = events
			.filter((event) => event.type === "stderr")
			.map((event) => event.data)
			.join("");
		const exit = events.find((event) => event.type === "exit");
		expect(stdout).toContain("out");
		expect(stderr).toContain("err");
		expect(exit).toMatchObject({ code: 0, timedOut: false });
	});

	it("rejects requests without the bearer token", async () => {
		const response = await fetch(`http://127.0.0.1:${daemonPort}/health`);
		expect(response.status).toBe(401);
	});

	it("marks timeouts and kills the child", async () => {
		const started = Date.now();
		const events = await execRpc({ command: "sleep 30", timeoutSeconds: 1 });
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(events.find((event) => event.type === "exit")).toMatchObject({ timedOut: true });
	}, 15_000);

	it("kills the child when the client aborts", async () => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 300);
		// cwd is the shared tmpdir, not the per-test worktree: the killed child
		// releases its cwd a beat after the rejection, and the afterEach rm of
		// the worktree must not race it (Windows EBUSY).
		await expect(execRpc({ command: "sleep 30", cwd: tmpdir() }, controller.signal)).rejects.toThrow();
	}, 15_000);
});

/** The settings card's 启动/关闭/重启 endpoint: POST /api/worker/control. */
describe("/api/worker/control", () => {
	let plane: { url: string; close(): Promise<void> } | undefined;
	afterEach(async () => {
		await plane?.close();
		plane = undefined;
	});

	function stubbed(overrides?: { probeOk?: boolean }) {
		const probeOk = overrides?.probeOk ?? true;
		const calls: string[] = [];
		const puts: unknown[] = [];
		const status = {
			mode: "docker",
			enabled: true,
			effective: probeOk ? "docker" : "local",
			detail: probeOk ? "docker 26 · 镜像就绪" : "docker daemon 不可达",
			image: "img",
			workers: [],
		};
		const workers = {
			setMode: async (mode: string) => {
				calls.push(`setMode:${mode}`);
				return { ...status, mode, enabled: mode !== "local" };
			},
			restart: async () => {
				calls.push("restart");
				return status;
			},
			reprobe: async () => {
				calls.push("reprobe");
				return status;
			},
			warm: async (workdir: string) => {
				calls.push(`warm:${workdir}`);
				return status;
			},
		};
		const settings = {
			get: async () => ({ path: "ze-agentdev.json", exists: true, config: { model: "m" }, problems: [] }),
			put: async (doc: unknown) => {
				puts.push(doc);
				return { ok: true as const, path: "ze-agentdev.json" };
			},
		};
		return { calls, puts, workers, settings, status };
	}

	async function start(stub: ReturnType<typeof stubbed>): Promise<string> {
		const { startWebControlPlane } = await import("../../src/ctf/web/server.ts");
		plane = await startWebControlPlane({
			worktree,
			port: 0,
			workers: stub.workers as never,
			settings: stub.settings,
		});
		return plane.url;
	}

	it("start enables docker, persists mode and warms the worktree worker", async () => {
		const stub = stubbed();
		const base = await start(stub);
		const response = await fetch(`${base}/api/worker/control`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "start" }),
		});
		expect(response.status).toBe(200);
		expect(stub.calls).toEqual(["setMode:docker", "reprobe", `warm:${worktree}`]);
		expect(stub.puts).toEqual([{ model: "m", toolWorker: { mode: "docker" } }]);
	});

	it("stop disables docker, disposes workers and persists mode", async () => {
		const stub = stubbed();
		const base = await start(stub);
		const response = await fetch(`${base}/api/worker/control`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "stop" }),
		});
		expect(response.status).toBe(200);
		expect(stub.calls).toEqual(["setMode:local"]);
		expect(stub.puts).toEqual([{ model: "m", toolWorker: { mode: "local" } }]);
	});

	it("restart cycles containers without touching the config", async () => {
		const stub = stubbed();
		const base = await start(stub);
		const response = await fetch(`${base}/api/worker/control`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "restart" }),
		});
		expect(response.status).toBe(200);
		expect(stub.calls).toEqual(["restart", "reprobe", `warm:${worktree}`]);
		expect(stub.puts).toEqual([]);
	});

	it("start fails with 409 when docker is unavailable and writes nothing", async () => {
		const stub = stubbed({ probeOk: false });
		const base = await start(stub);
		const response = await fetch(`${base}/api/worker/control`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "start" }),
		});
		expect(response.status).toBe(409);
		expect(((await response.json()) as { error: string }).error).toContain("不可达");
		expect(stub.puts).toEqual([]);
		expect(stub.calls).not.toContain(`warm:${worktree}`);
	});

	it("rejects unknown actions", async () => {
		const stub = stubbed();
		const base = await start(stub);
		const response = await fetch(`${base}/api/worker/control`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "poke" }),
		});
		expect(response.status).toBe(400);
	});
});

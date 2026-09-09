/**
 * tool-worker/docker-worker.ts — the Docker ToolWorker: bash runs inside a
 * long-lived container of the attack image, driven by the in-container RPC
 * daemon (scripts/tool-worker-daemon.mjs) over loopback HTTP.
 *
 * Lifecycle: the container starts lazily on the first exec (docker run -d,
 * workspace bind-mounted at /workspace, daemon port published to a random
 * 127.0.0.1 port) and stays up for reuse; dispose() removes it. The manager
 * (manager.ts) reaps idle workers.
 *
 * Protocol (both directions plain JSON, streaming via NDJSON):
 *   GET  /health                       → {"ok":true}
 *   POST /exec {command,cwd,env,timeoutSeconds}
 *        → NDJSON events: {"type":"stdout","data":…} {"type":"stderr",…}
 *          {"type":"exit","code":N,"timedOut":bool} {"type":"error",…}
 * Every request carries `authorization: Bearer <token>`; the token is passed
 * to the container as ZE_WORKER_TOKEN at start. Aborting the HTTP request
 * makes the daemon kill the child process.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ExecutionError, err, ok } from "../pi.ts";
import type { ToolWorker, ToolWorkerExecOptions, ToolWorkerExecResult, ToolWorkerStatus } from "./types.ts";

export interface DockerCliResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** Seam for tests: runs the docker CLI and captures output. */
export type DockerRunner = (args: string[], options?: { timeoutMs?: number }) => Promise<DockerCliResult>;

/** The default runner: spawn docker, buffer output (CLI calls are small). */
export const defaultDockerRunner: DockerRunner = (args, options) =>
	new Promise((resolvePromise) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		} catch (cause) {
			resolvePromise({ code: -1, stdout: "", stderr: (cause as Error).message });
			return;
		}
		let stdout = "";
		let stderr = "";
		const timeout =
			options?.timeoutMs !== undefined
				? setTimeout(() => {
						stderr += "\ndocker cli timeout";
						child.kill("SIGKILL");
					}, options.timeoutMs)
				: undefined;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", (cause) => {
			if (timeout !== undefined) clearTimeout(timeout);
			resolvePromise({ code: -1, stdout, stderr: stderr || cause.message });
		});
		child.on("close", (code) => {
			if (timeout !== undefined) clearTimeout(timeout);
			resolvePromise({ code: code ?? -1, stdout, stderr });
		});
	});

export interface DockerWorkerOptions {
	readonly image: string;
	/** Host workspace, bind-mounted rw at /workspace inside the container. */
	readonly workdir: string;
	readonly runner?: DockerRunner;
	readonly fetchFn?: typeof fetch;
	/** Daemon port inside the container. */
	readonly containerPort?: number;
	readonly startupTimeoutMs?: number;
	/**
	 * Optional container memory cap (MB) → docker run --memory. Bounds a
	 * runaway tool (java compile, masscan) so the cgroup OOM-kills the child
	 * instead of the whole VM killing the daemon. Unset = docker default.
	 */
	readonly memoryMb?: number;
}

/**
 * F28 self-heal signature: the exec failed at the transport level because the
 * worker container is gone (OOM-killed, daemon crash, docker restart) — as
 * opposed to a command-level failure (nonzero exit), a timeout, or an abort.
 */
function isContainerDeath(error: ExecutionError): boolean {
	if (error.code !== "spawn_error") return false;
	return /tool-worker (?:request|stream) failed|stream ended without an exit event/.test(error.message);
}

/** Docker daemon reachability + image presence, shared by the manager probe. */
export async function probeDocker(
	image: string,
	runner: DockerRunner = defaultDockerRunner,
): Promise<{ ok: boolean; detail: string }> {
	const info = await runner(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 4000 });
	if (info.code !== 0) {
		return {
			ok: false,
			detail: `docker daemon 不可达：${(info.stderr || info.stdout).trim() || "docker info failed"}`,
		};
	}
	const inspect = await runner(["image", "inspect", image, "--format", "{{.Id}}"], { timeoutMs: 4000 });
	if (inspect.code !== 0) {
		return { ok: false, detail: `镜像 ${image} 不存在（docker build -f Dockerfile.attack）` };
	}
	return { ok: true, detail: `docker ${info.stdout.trim()} · 镜像 ${image} 就绪` };
}

/** Windows host paths need forward slashes in --mount src=. */
function mountSource(path: string): string {
	return path.replaceAll("\\", "/");
}

export class DockerWorker implements ToolWorker {
	readonly kind = "docker" as const;
	private readonly options: DockerWorkerOptions;
	private readonly runner: DockerRunner;
	private readonly fetchFn: typeof fetch;
	private readonly token = randomUUID();
	private containerId?: string;
	private baseUrl?: string;
	private starting?: Promise<void>;
	/** Manager reaper input: bumped on every exec. */
	lastUsed = Date.now();

	constructor(options: DockerWorkerOptions) {
		this.options = options;
		this.runner = options.runner ?? defaultDockerRunner;
		this.fetchFn = options.fetchFn ?? fetch;
	}

	get isStarted(): boolean {
		return this.containerId !== undefined;
	}

	/** Settings-page 启动 button: boot the container now, not on first exec. */
	async warm(): Promise<void> {
		await this.ensureStarted();
	}

	private async ensureStarted(): Promise<void> {
		if (this.containerId !== undefined) return;
		this.starting ??= this.startContainer().catch((cause) => {
			this.starting = undefined;
			throw cause;
		});
		await this.starting;
	}

	private async startContainer(): Promise<void> {
		const port = this.options.containerPort ?? 8787;
		const name = `ze-tool-worker-${process.pid}-${randomUUID().slice(0, 8)}`;
		const memoryMb = this.options.memoryMb;
		const run = await this.runner(
			[
				"run",
				"-d",
				"--init",
				`--name=${name}`,
				"--cap-drop=ALL",
				// Kali's nmap carries file caps
				// cap_net_bind_service,cap_net_admin,cap_net_raw=eip — exec is
				// refused (EPERM) unless ALL of them are in the bounding set.
				"--cap-add=NET_RAW",
				"--cap-add=NET_ADMIN",
				"--cap-add=NET_BIND_SERVICE",
				// NOTE: no --security-opt=no-new-privileges here — it would block
				// file-capability exec, and Kali's nmap carries
				// cap_net_bind_service,cap_net_admin,cap_net_raw=eip (exec fails
				// with EPERM). The toolchain IS the point of this container.
				"--network=bridge",
				// F28: bound tool memory so a runaway child is OOM-killed inside
				// the cgroup instead of the VM OOM-killing the worker daemon.
				...(memoryMb !== undefined && memoryMb > 0 ? [`--memory=${memoryMb}m`] : []),
				"--publish",
				`127.0.0.1::${port}`,
				"--env",
				`ZE_WORKER_TOKEN=${this.token}`,
				"--mount",
				`type=bind,src=${mountSource(this.options.workdir)},dst=/workspace`,
				// Agent shells need the challenge workspace, but orchestration state
				// and encrypted credential metadata under .ctf are supervisor-only.
				"--tmpfs",
				"/workspace/.ctf:rw,nosuid,nodev,noexec,size=16m",
				"--entrypoint",
				"node",
				this.options.image,
				"/opt/ze-agent/tool-worker-daemon.mjs",
				"--port",
				String(port),
			],
			{ timeoutMs: 30_000 },
		);
		if (run.code !== 0) {
			throw new Error(`docker run failed: ${(run.stderr || run.stdout).trim()}`);
		}
		this.containerId = run.stdout.trim();
		const portLookup = await this.runner(["port", this.containerId, `${port}/tcp`], { timeoutMs: 5000 });
		const published = /(\d+)\s*$/.exec(portLookup.stdout.trim());
		if (portLookup.code !== 0 || published === null) {
			await this.dispose();
			throw new Error(`docker port lookup failed: ${portLookup.stderr.trim()}`);
		}
		this.baseUrl = `http://127.0.0.1:${published[1]}`;
		await this.waitHealthy();
	}

	private async waitHealthy(): Promise<void> {
		const deadline = Date.now() + (this.options.startupTimeoutMs ?? 10_000);
		for (;;) {
			try {
				const response = await this.fetchFn(`${this.baseUrl}/health`, {
					headers: { authorization: `Bearer ${this.token}` },
					signal: AbortSignal.timeout(1500),
				});
				if (response.ok) return;
			} catch {
				// daemon not up yet — fall through to the deadline check
			}
			if (Date.now() > deadline) {
				const logs = await this.runner(["logs", "--tail", "20", this.containerId!], { timeoutMs: 5000 });
				await this.dispose();
				throw new Error(`tool-worker daemon did not come up; logs:\n${logs.stdout}${logs.stderr}`);
			}
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
		}
	}

	async exec(command: string, options?: ToolWorkerExecOptions): Promise<ToolWorkerExecResult> {
		if (options?.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
		const first = await this.execOnce(command, options);
		if (first.ok || options?.abortSignal?.aborted) return first;
		if (!isContainerDeath(first.error)) return first;
		if (await this.containerAlive()) return first; // daemon alive — a request-level failure, not ours to heal
		// F28: the container died out from under us (OOM, daemon crash, docker
		// restart). Drop the stale handle and retry once on a fresh container —
		// the workspace is a bind mount, so the retry loses nothing.
		this.containerId = undefined;
		this.baseUrl = undefined;
		this.starting = undefined;
		return this.execOnce(command, options);
	}

	/** docker inspect probe: is the remembered container actually running? */
	private async containerAlive(): Promise<boolean> {
		if (this.containerId === undefined) return false;
		const res = await this.runner(["inspect", "-f", "{{.State.Running}}", this.containerId], { timeoutMs: 5000 });
		return res.code === 0 && res.stdout.trim() === "true";
	}

	private async execOnce(command: string, options?: ToolWorkerExecOptions): Promise<ToolWorkerExecResult> {
		if (options?.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
		try {
			await this.ensureStarted();
		} catch (cause) {
			return err(new ExecutionError("spawn_error", (cause as Error).message, cause as Error));
		}
		this.lastUsed = Date.now();

		const controller = new AbortController();
		const onAbort = () => controller.abort();
		options?.abortSignal?.addEventListener("abort", onAbort, { once: true });
		let response: Response;
		try {
			response = await this.fetchFn(`${this.baseUrl}/exec`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${this.token}`,
				},
				body: JSON.stringify({
					command,
					// Host paths are meaningless inside the container: the workspace
					// the worker was started for lives at /workspace.
					cwd: "/workspace",
					...(options?.env !== undefined ? { env: options.env } : {}),
					...(options?.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
				}),
				signal: controller.signal,
			});
		} catch (cause) {
			if (controller.signal.aborted) return err(new ExecutionError("aborted", "aborted"));
			return err(new ExecutionError("spawn_error", `tool-worker request failed: ${(cause as Error).message}`));
		} finally {
			options?.abortSignal?.removeEventListener("abort", onAbort);
		}
		if (!response.ok || response.body === null) {
			return err(new ExecutionError("spawn_error", `tool-worker daemon answered HTTP ${response.status}`));
		}

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let exitCode = 0;
		let exited = false;
		try {
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					if (line.trim() === "") continue;
					const event = JSON.parse(line) as
						| { type: "stdout"; data: string }
						| { type: "stderr"; data: string }
						| { type: "exit"; code: number; timedOut?: boolean }
						| { type: "error"; message: string };
					if (event.type === "stdout") {
						stdout += event.data;
						options?.onStdout?.(event.data);
					} else if (event.type === "stderr") {
						stderr += event.data;
						options?.onStderr?.(event.data);
					} else if (event.type === "exit") {
						timedOut = event.timedOut === true;
						exitCode = event.code;
						exited = true;
					} else {
						return err(new ExecutionError("spawn_error", `tool-worker daemon error: ${event.message}`));
					}
				}
			}
		} catch (cause) {
			if (controller.signal.aborted || options?.abortSignal?.aborted) {
				return err(new ExecutionError("aborted", "aborted"));
			}
			return err(new ExecutionError("spawn_error", `tool-worker stream failed: ${(cause as Error).message}`));
		}
		if (options?.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
		if (timedOut) return err(new ExecutionError("timeout", `timeout:${options?.timeoutSeconds ?? 0}`));
		if (!exited) return err(new ExecutionError("spawn_error", "tool-worker stream ended without an exit event"));
		return ok({ stdout, stderr, exitCode });
	}

	async status(): Promise<ToolWorkerStatus> {
		const base = { kind: "docker" as const, image: this.options.image, workdir: this.options.workdir };
		if (this.containerId === undefined) {
			return { ...base, available: true, detail: "按需启动：首次执行 bash 时创建工具容器" };
		}
		try {
			const response = await this.fetchFn(`${this.baseUrl}/health`, {
				headers: { authorization: `Bearer ${this.token}` },
				signal: AbortSignal.timeout(1500),
			});
			if (response.ok) {
				return {
					...base,
					available: true,
					containerId: this.containerId.slice(0, 12),
					detail: `容器 ${this.containerId.slice(0, 12)} 运行中`,
				};
			}
		} catch {
			// fall through
		}
		return { ...base, available: false, containerId: this.containerId.slice(0, 12), detail: "daemon 无响应" };
	}

	async dispose(): Promise<void> {
		const id = this.containerId;
		this.containerId = undefined;
		this.baseUrl = undefined;
		this.starting = undefined;
		if (id !== undefined) {
			try {
				await this.runner(["rm", "-f", id], { timeoutMs: 10_000 });
			} catch {
				// best-effort teardown
			}
		}
	}
}

/**
 * tool-worker/manager.ts — picks and owns ToolWorkers for the supervisor.
 *
 * Mode resolution: ZE_TOOL_WORKER env > config toolWorker.mode > "auto".
 * "auto"/"docker" probe the docker daemon + image once (cached); when the
 * probe fails the manager degrades to LocalToolWorker — the agent keeps
 * working, just without the container toolchain (docker-worker-plan §3.2).
 *
 * Workers are cached per (kind, workdir): sessions bound to the same
 * workspace share one container. Docker workers idle past `idleTimeoutMs`
 * are reaped; dispose() tears everything down at supervisor shutdown.
 */

import { type DockerRunner, DockerWorker, probeDocker } from "./docker-worker.ts";
import { LocalToolWorker } from "./local-worker.ts";
import type { ToolWorker, ToolWorkerMode, ToolWorkerStatus } from "./types.ts";

export interface ToolWorkerManagerOptions {
	/** Config toolWorker.mode; env ZE_TOOL_WORKER wins when set. */
	readonly mode?: ToolWorkerMode;
	/** Config toolWorker.image; defaults chain: env ZE_TOOL_WORKER_IMAGE → ZE_CONTAINER_IMAGE → ze-agent-attack:latest. */
	readonly image?: string;
	/** Config toolWorker.memoryMb; env ZE_TOOL_WORKER_MEMORY_MB wins. Unset = no docker --memory cap. */
	readonly memoryMb?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly runner?: DockerRunner;
	readonly fetchFn?: typeof fetch;
	/** Idle docker-worker lifetime; default 30min, 0 disables the reaper. */
	readonly idleTimeoutMs?: number;
	/** Reaper tick; tests shrink it. */
	readonly reaperIntervalMs?: number;
}

export interface ToolWorkerManagerStatus {
	/** The configured mode (what the user asked for). */
	readonly mode: ToolWorkerMode;
	/** Settings-page switch: false only in "local" mode — off means never docker. */
	readonly enabled: boolean;
	/** What forWorkdir currently hands out. */
	readonly effective: "local" | "docker";
	/** Degradation/probe detail for the settings card. */
	readonly detail: string;
	readonly image: string;
	readonly workers: ToolWorkerStatus[];
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export class ToolWorkerManager {
	private readonly options: ToolWorkerManagerOptions;
	private readonly env: NodeJS.ProcessEnv;
	private readonly workers = new Map<string, Promise<ToolWorker>>();
	/** Runtime mode set via the settings switch; falls back to options.mode. */
	private configuredMode?: ToolWorkerMode;
	private probeCache?: { ok: boolean; detail: string };
	private readonly reaper?: ReturnType<typeof setInterval>;

	constructor(options: ToolWorkerManagerOptions = {}) {
		this.options = options;
		this.env = options.env ?? process.env;
		const idle = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
		if (idle > 0) {
			this.reaper = setInterval(() => void this.reapIdle(idle), options.reaperIntervalMs ?? 60_000);
			this.reaper.unref?.();
		}
	}

	get mode(): ToolWorkerMode {
		const fromEnv = this.env.ZE_TOOL_WORKER;
		if (fromEnv === "local" || fromEnv === "docker" || fromEnv === "auto") return fromEnv;
		return this.configuredMode ?? this.options.mode ?? "auto";
	}

	get image(): string {
		return (
			this.options.image ??
			this.env.ZE_TOOL_WORKER_IMAGE?.trim() ??
			this.env.ZE_CONTAINER_IMAGE?.trim() ??
			"ze-agent-attack:latest"
		);
	}

	/** Container memory cap: env ZE_TOOL_WORKER_MEMORY_MB > config; unset = no --memory flag. */
	get memoryMb(): number | undefined {
		const fromEnv = Number(this.env.ZE_TOOL_WORKER_MEMORY_MB);
		if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.floor(fromEnv);
		return this.options.memoryMb;
	}

	private async probe(): Promise<{ ok: boolean; detail: string }> {
		this.probeCache ??= await probeDocker(this.image, this.options.runner);
		return this.probeCache;
	}

	/** Force a fresh probe (the settings page's 重新探测 button). */
	async reprobe(): Promise<ToolWorkerManagerStatus> {
		this.probeCache = undefined;
		await this.probe();
		return this.status();
	}

	/**
	 * The settings switch: change the mode at runtime. Switching to "local"
	 * also tears down every docker worker — off means the containers go away.
	 */
	async setMode(mode: ToolWorkerMode): Promise<ToolWorkerManagerStatus> {
		if (mode !== this.configuredMode && mode !== this.mode) this.probeCache = undefined;
		this.configuredMode = mode;
		if (mode === "local") await this.disposeDockerWorkers();
		return this.status();
	}

	/** Settings-page 启动 button: pre-boot the worker for one workspace. */
	async warm(workdir: string): Promise<ToolWorkerManagerStatus> {
		const worker = await this.forWorkdir(workdir);
		await worker.warm?.();
		return this.status();
	}

	/** Settings-page 重启 button: containers down, fresh probe, optional warm. */
	async restart(workdir?: string): Promise<ToolWorkerManagerStatus> {
		await this.disposeDockerWorkers();
		this.probeCache = undefined;
		const probe = await this.probe();
		if (probe.ok && workdir !== undefined && (await this.effectiveKind()).kind === "docker") {
			await this.warm(workdir);
		}
		return this.status();
	}

	/** Dispose every docker worker (local workers cost nothing and stay cached). */
	private async disposeDockerWorkers(): Promise<void> {
		for (const [key, workerPromise] of [...this.workers]) {
			const worker = await workerPromise;
			if (worker.kind !== "docker") continue;
			this.workers.delete(key);
			await worker.dispose();
		}
	}

	/**
	 * F23: tear down the docker worker bound to one workspace (a finished run's
	 * exec worktree). Local workers cost nothing and stay cached; a later chat
	 * or run on the same workdir lazily boots a fresh container.
	 */
	async disposeFor(workdir: string): Promise<void> {
		const key = `docker:${workdir}`;
		const workerPromise = this.workers.get(key);
		if (workerPromise === undefined) return;
		this.workers.delete(key);
		try {
			await (await workerPromise).dispose();
		} catch {
			// best-effort: the container may already be gone
		}
	}

	private async effectiveKind(): Promise<{ kind: "local" | "docker"; detail?: string }> {
		const mode = this.mode;
		if (mode === "local") return { kind: "local", detail: "配置为内置执行" };
		const probe = await this.probe();
		if (probe.ok) return { kind: "docker" };
		if (mode === "docker") return { kind: "local", detail: `配置为 docker 但不可用，已降级：${probe.detail}` };
		return { kind: "local", detail: probe.detail };
	}

	/** The worker for one workspace; cached so sessions on one workdir share it. */
	async forWorkdir(workdir: string): Promise<ToolWorker> {
		const { kind } = await this.effectiveKind();
		const key = `${kind}:${workdir}`;
		let worker = this.workers.get(key);
		if (worker === undefined) {
			worker = Promise.resolve(
				kind === "docker"
					? new DockerWorker({
							image: this.image,
							workdir,
							...(this.memoryMb !== undefined ? { memoryMb: this.memoryMb } : {}),
							...(this.options.runner !== undefined ? { runner: this.options.runner } : {}),
							...(this.options.fetchFn !== undefined ? { fetchFn: this.options.fetchFn } : {}),
						})
					: new LocalToolWorker({ workdir }),
			);
			this.workers.set(key, worker);
		}
		return worker;
	}

	async status(): Promise<ToolWorkerManagerStatus> {
		const { kind, detail } = await this.effectiveKind();
		const workers: ToolWorkerStatus[] = [];
		for (const worker of this.workers.values()) {
			workers.push(await (await worker).status());
		}
		return {
			mode: this.mode,
			enabled: this.mode !== "local",
			effective: kind,
			detail: detail ?? (kind === "docker" ? "bash 在 docker 工具容器中执行，安全工具链可用" : "bash 在宿主机执行"),
			image: this.image,
			workers,
		};
	}

	/** Reap docker workers idle past the timeout (local workers cost nothing). */
	private async reapIdle(idleTimeoutMs: number): Promise<void> {
		for (const [key, workerPromise] of [...this.workers]) {
			const worker = await workerPromise;
			if (worker instanceof DockerWorker && worker.isStarted && Date.now() - worker.lastUsed > idleTimeoutMs) {
				this.workers.delete(key);
				await worker.dispose();
			}
		}
	}

	async dispose(): Promise<void> {
		if (this.reaper !== undefined) clearInterval(this.reaper);
		const workers = [...this.workers.values()];
		this.workers.clear();
		for (const workerPromise of workers) {
			try {
				await (await workerPromise).dispose();
			} catch {
				// best-effort teardown at shutdown
			}
		}
	}
}

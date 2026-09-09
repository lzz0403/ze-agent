/**
 * tool-worker/types.ts — the ToolWorker contract (docker-worker-plan §3.1).
 *
 * A ToolWorker owns the shell-execution surface behind the harness `bash`
 * tool. Two implementations exist:
 *
 * - LocalToolWorker  (local-worker.ts) — executes on the host, today's
 *   behavior; always available, no prerequisites.
 * - DockerWorker     (docker-worker.ts) — executes inside a long-lived
 *   container of the attack image (ze-agent-attack) that runs an RPC daemon
 *   (scripts/tool-worker-daemon.mjs); the host talks to it over loopback HTTP
 *   with NDJSON streaming. Carries the security toolchain; absent without
 *   docker.
 *
 * read/write/edit never go through the worker — they stay on the host
 * filesystem (the container bind-mounts the same workspace). The
 * WorkerExecutionEnv adapter (env.ts) routes only Shell.exec to the worker.
 */

import type { Result, ExecutionError } from "../pi.ts";

/** Options mirror ShellExecOptions (timeout in seconds, same as Shell.exec). */
export interface ToolWorkerExecOptions {
	/** Host path. The docker worker maps the bound workspace to /workspace. */
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly timeoutSeconds?: number;
	readonly abortSignal?: AbortSignal;
	readonly onStdout?: (chunk: string) => void;
	readonly onStderr?: (chunk: string) => void;
}

export type ToolWorkerExecResult = Result<{ stdout: string; stderr: string; exitCode: number }, ExecutionError>;

/** What the settings page shows about one worker. */
export interface ToolWorkerStatus {
	readonly kind: "local" | "docker";
	/** docker: the daemon answered a health probe. local: always true. */
	readonly available: boolean;
	/** Human-readable detail line (降级原因 / 容器信息). */
	readonly detail: string;
	readonly image?: string;
	readonly containerId?: string;
	/** Workspace directory this worker is bound to (docker: mounted at /workspace). */
	readonly workdir?: string;
}

export interface ToolWorker {
	readonly kind: "local" | "docker";
	exec(command: string, options?: ToolWorkerExecOptions): Promise<ToolWorkerExecResult>;
	status(): Promise<ToolWorkerStatus>;
	/** Pre-start the execution surface (docker: boots the container now instead of on first exec). */
	warm?(): Promise<void>;
	/** Best-effort teardown (docker: removes the container); never throws. */
	dispose(): Promise<void>;
}

/** Resolution source for the worker mode: env > config > "auto". */
export type ToolWorkerMode = "auto" | "local" | "docker";

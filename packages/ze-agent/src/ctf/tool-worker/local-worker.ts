/**
 * tool-worker/local-worker.ts — the in-process ToolWorker: today's behavior,
 * no docker involved. Executes through a NodeExecutionEnv bound to the
 * workspace, so semantics (bash discovery, timeouts, abort, streaming) are
 * exactly the pre-worker ones.
 */

import { NodeExecutionEnv } from "../pi.ts";
import type { ToolWorker, ToolWorkerExecOptions, ToolWorkerExecResult, ToolWorkerStatus } from "./types.ts";

export class LocalToolWorker implements ToolWorker {
	readonly kind = "local" as const;
	private readonly env: NodeExecutionEnv;
	readonly workdir: string;

	constructor(options: { workdir: string; env?: NodeExecutionEnv }) {
		this.workdir = options.workdir;
		this.env = options.env ?? new NodeExecutionEnv({ cwd: options.workdir });
	}

	exec(command: string, options?: ToolWorkerExecOptions): Promise<ToolWorkerExecResult> {
		return this.env.exec(command, {
			...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
			...(options?.env !== undefined ? { env: options.env } : {}),
			...(options?.timeoutSeconds !== undefined ? { timeout: options.timeoutSeconds } : {}),
			...(options?.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
			...(options?.onStdout !== undefined ? { onStdout: options.onStdout } : {}),
			...(options?.onStderr !== undefined ? { onStderr: options.onStderr } : {}),
		});
	}

	async status(): Promise<ToolWorkerStatus> {
		return { kind: "local", available: true, detail: "内置执行（宿主机 bash）", workdir: this.workdir };
	}

	async dispose(): Promise<void> {
		await this.env.cleanup();
	}
}

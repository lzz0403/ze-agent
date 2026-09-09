/**
 * tool-worker/env.ts — WorkerExecutionEnv: an ExecutionEnv that keeps the
 * FileSystem half on the host (delegated to the wrapped NodeExecutionEnv) and
 * routes only Shell.exec through a ToolWorker. Drop-in for
 * `toolContext: { env }` — read/write/edit keep touching the host workdir
 * while bash goes wherever the worker executes (host or container).
 */

import type { ExecutionEnv, ShellExecOptions } from "../pi.ts";
import { NodeExecutionEnv } from "../pi.ts";
import type { ToolWorker, ToolWorkerExecResult } from "./types.ts";

export class WorkerExecutionEnv implements ExecutionEnv {
	private readonly host: NodeExecutionEnv;
	private readonly worker: ToolWorker;

	constructor(host: NodeExecutionEnv, worker: ToolWorker) {
		this.host = host;
		this.worker = worker;
	}

	get cwd(): string {
		return this.host.cwd;
	}

	exec(command: string, options?: ShellExecOptions): Promise<ToolWorkerExecResult> {
		return this.worker.exec(command, {
			...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
			...(options?.env !== undefined ? { env: options.env } : {}),
			...(options?.timeout !== undefined ? { timeoutSeconds: options.timeout } : {}),
			...(options?.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
			...(options?.onStdout !== undefined ? { onStdout: options.onStdout } : {}),
			...(options?.onStderr !== undefined ? { onStderr: options.onStderr } : {}),
		});
	}

	// -- FileSystem: everything delegates to the host env --------------------
	absolutePath(...args: Parameters<NodeExecutionEnv["absolutePath"]>) {
		return this.host.absolutePath(...args);
	}
	joinPath(...args: Parameters<NodeExecutionEnv["joinPath"]>) {
		return this.host.joinPath(...args);
	}
	readTextFile(...args: Parameters<NodeExecutionEnv["readTextFile"]>) {
		return this.host.readTextFile(...args);
	}
	readTextLines(...args: Parameters<NodeExecutionEnv["readTextLines"]>) {
		return this.host.readTextLines(...args);
	}
	readBinaryFile(...args: Parameters<NodeExecutionEnv["readBinaryFile"]>) {
		return this.host.readBinaryFile(...args);
	}
	writeFile(...args: Parameters<NodeExecutionEnv["writeFile"]>) {
		return this.host.writeFile(...args);
	}
	appendFile(...args: Parameters<NodeExecutionEnv["appendFile"]>) {
		return this.host.appendFile(...args);
	}
	fileInfo(...args: Parameters<NodeExecutionEnv["fileInfo"]>) {
		return this.host.fileInfo(...args);
	}
	listDir(...args: Parameters<NodeExecutionEnv["listDir"]>) {
		return this.host.listDir(...args);
	}
	canonicalPath(...args: Parameters<NodeExecutionEnv["canonicalPath"]>) {
		return this.host.canonicalPath(...args);
	}
	exists(...args: Parameters<NodeExecutionEnv["exists"]>) {
		return this.host.exists(...args);
	}
	createDir(...args: Parameters<NodeExecutionEnv["createDir"]>) {
		return this.host.createDir(...args);
	}
	remove(...args: Parameters<NodeExecutionEnv["remove"]>) {
		return this.host.remove(...args);
	}
	createTempDir(...args: Parameters<NodeExecutionEnv["createTempDir"]>) {
		return this.host.createTempDir(...args);
	}
	createTempFile(...args: Parameters<NodeExecutionEnv["createTempFile"]>) {
		return this.host.createTempFile(...args);
	}

	async cleanup(): Promise<void> {
		await this.host.cleanup();
	}
}

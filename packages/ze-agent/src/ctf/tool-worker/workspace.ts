import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const WORKER_CONTAINER_ROOT = "/workspace";

/** One shared execution root per challenge run; different runs never share it. */
export function runWorkspaceDir(runDir: string): string {
	return join(runDir, "work");
}

/** Map a host cwd inside a run workspace to the worker container mount. */
export function workerContainerCwd(workspaceDir: string, requestedCwd?: string): string {
	if (requestedCwd === undefined) return WORKER_CONTAINER_ROOT;
	const child = relative(resolve(workspaceDir), resolve(requestedCwd));
	if (child === "") return WORKER_CONTAINER_ROOT;
	if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return WORKER_CONTAINER_ROOT;
	return `${WORKER_CONTAINER_ROOT}/${child.split(sep).join("/")}`;
}

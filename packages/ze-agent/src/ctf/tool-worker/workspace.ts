import { cp, lstat, mkdir, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export const WORKER_CONTAINER_ROOT = "/workspace";

/** One shared execution root per challenge run; different runs never share it. */
export function runWorkspaceDir(runDir: string): string {
	return join(runDir, "work");
}

/** Private scripts live in a named tree folder in the selected workspace. */
export function agentWorkspaceDir(workspaceDir: string, runDir: string, agentID: string): string {
	const runRoot = join(workspaceDir, "agent-runs", basename(runDir));
	const [root, agent] = agentID.split("/");
	if (agent !== undefined && /^t\d+$/.test(root) && /^a\d+$/.test(agent)) {
		return join(runRoot, `${root}树`, agent);
	}
	if (/^(scout|verify|writeup)$/.test(agentID)) return join(runRoot, `${agentID}树`, agentID);
	throw new Error(`invalid agent workspace id: ${agentID}`);
}

const sourceCopies = new Map<string, Promise<string>>();

/** A read-only source snapshot excludes generated tree workspaces. */
export function sharedSourceDir(runDir: string, workspaceDir: string): Promise<string> {
	const target = join(runDir, "shared-source");
	let copy = sourceCopies.get(target);
	if (copy === undefined) {
		copy = (async () => {
			await mkdir(target, { recursive: true });
			for (const part of await readdir(workspaceDir)) {
				if (/^(?:t\d+|scout|verify|writeup)树$/.test(part)) continue;
				if (["agent-runs", ".ctf", ".git", "node_modules", ".venv", "__pycache__"].includes(part)) continue;
				await cp(join(workspaceDir, part), join(target, part), {
					recursive: true,
					force: true,
					filter: async (source) => {
						const name = basename(source);
						if (["agent-runs", ".ctf", ".git", "node_modules", ".venv", "__pycache__"].includes(name))
							return false;
						return !(await lstat(source)).isSymbolicLink();
					},
				});
			}
			return target;
		})().catch((error: unknown) => {
			sourceCopies.delete(target);
			throw error;
		});
		sourceCopies.set(target, copy);
	}
	return copy;
}

/** Verification receives only published proof artifacts, never blackboards or agent scratch files. */
export async function stageProofArtifacts(runDir: string, sourceDir: string): Promise<void> {
	const proofDir = join(sourceDir, "__proof");
	await mkdir(proofDir, { recursive: true });
	for (const category of ["exploit", "mirror", "source", "local-lab"]) {
		const source = join(runDir, category);
		if (!(await stat(source).catch(() => undefined))?.isDirectory()) continue;
		await cp(source, join(proofDir, category), {
			recursive: true,
			force: true,
			filter: async (path) => !(await lstat(path)).isSymbolicLink(),
		});
	}
}

/** Map a host cwd inside a run workspace to the worker container mount. */
export function workerContainerCwd(workspaceDir: string, requestedCwd?: string): string {
	if (requestedCwd === undefined) return WORKER_CONTAINER_ROOT;
	const child = relative(resolve(workspaceDir), resolve(requestedCwd));
	if (child === "") return WORKER_CONTAINER_ROOT;
	if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return WORKER_CONTAINER_ROOT;
	return `${WORKER_CONTAINER_ROOT}/${child.split(sep).join("/")}`;
}

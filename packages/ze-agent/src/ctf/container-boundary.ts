import type { ConfirmedScope } from "./intake.ts";
import { createBashTool } from "./pi.ts";

export interface ContainerBoundary {
	readonly mode: "off" | "required";
	readonly image: string;
	readonly network: "none" | "bridge";
	readonly capabilities: readonly ("NET_ADMIN" | "NET_RAW")[];
	readonly memoryMb: number;
	readonly cpus: number;
	readonly pids: number;
}

function positiveNumber(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function containerBoundaryForScope(
	scope: ConfirmedScope,
	env: NodeJS.ProcessEnv = process.env,
): ContainerBoundary {
	const configured = env.ZE_CONTAINER_MODE;
	const mode =
		configured === "off"
			? "off"
			: configured === "required"
				? "required"
				: scope.category === "pentest"
					? "required"
					: "off";
	return {
		mode,
		image: env.ZE_CONTAINER_IMAGE?.trim() || "ze-agent-attack:latest",
		network: "bridge",
		capabilities: scope.category === "pentest" && scope.target !== undefined ? ["NET_RAW", "NET_ADMIN"] : [],
		memoryMb: positiveNumber(env.ZE_CONTAINER_MEMORY_MB, 1024),
		cpus: positiveNumber(env.ZE_CONTAINER_CPUS, 2),
		pids: Math.floor(positiveNumber(env.ZE_CONTAINER_PIDS, 256)),
	};
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function buildContainerCommand(
	command: string,
	worktree: string,
	scratchDir: string,
	boundary: ContainerBoundary,
): string {
	const workspaceMount = `type=bind,src=${worktree},dst=/workspace,readonly`;
	const scratchMount = `type=bind,src=${scratchDir},dst=/work`;
	return [
		"docker run --rm --init --read-only",
		"--cap-drop=ALL",
		...boundary.capabilities.map((capability) => `--cap-add=${capability}`),
		"--security-opt=no-new-privileges",
		`--pids-limit=${boundary.pids} --memory=${boundary.memoryMb}m --cpus=${boundary.cpus}`,
		`--network=${boundary.network}`,
		"--tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m",
		`--mount ${shellQuote(workspaceMount)}`,
		// Hide orchestrator-owned manifests/vault ciphertext from the broad
		// read-only workspace mount. The agent's own scratch stays available at /work.
		"--tmpfs /workspace/.ctf:rw,nosuid,nodev,noexec,size=16m",
		`--mount ${shellQuote(scratchMount)}`,
		"--workdir /work",
		"--entrypoint /bin/bash",
		shellQuote(boundary.image),
		`-lc ${shellQuote(command)}`,
	].join(" ");
}

export function createIsolatedBashTool(scope: ConfirmedScope, worktree: string, scratchDir: string) {
	const boundary = containerBoundaryForScope(scope);
	if (boundary.mode === "off") return createBashTool();
	return createBashTool({
		prepare: (execution) => {
			execution.command = buildContainerCommand(execution.command, worktree, scratchDir, boundary);
		},
	});
}

export function executionWorkDir(scope: ConfirmedScope, hostWorkDir: string): string {
	return containerBoundaryForScope(scope).mode === "required" ? "/work" : hostWorkDir;
}

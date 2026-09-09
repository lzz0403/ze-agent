import { describe, expect, it } from "vitest";
import { buildContainerCommand, containerBoundaryForScope } from "../../src/ctf/container-boundary.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";

const scope = (category: ConfirmedScope["category"], target?: string): ConfirmedScope => ({
	category,
	description: "authorized challenge",
	...(target !== undefined ? { target } : {}),
	allowed: [],
	constraints: [],
});

describe("container-level execution boundary", () => {
	it("is fail-closed by default for pentest campaigns", () => {
		expect(containerBoundaryForScope(scope("pentest", "10.0.0.5"), {})).toMatchObject({
			mode: "required",
			image: "ze-agent-attack:latest",
			network: "bridge",
			capabilities: ["NET_RAW", "NET_ADMIN"],
		});
		expect(containerBoundaryForScope(scope("web", "https://target.htb"), {}).mode).toBe("off");
	});

	it("builds a restricted docker command without host networking or privileged mounts", () => {
		const command = buildContainerCommand("printf '%s' proof", "C:/repo", "C:/repo/.ctf/run/work/t1-a0", {
			mode: "required",
			image: "ze-agent-attack:latest",
			network: "bridge",
			capabilities: ["NET_RAW", "NET_ADMIN"],
			memoryMb: 512,
			cpus: 1,
			pids: 128,
		});
		expect(command).toContain("--read-only");
		expect(command).toContain("--cap-drop=ALL");
		expect(command).toContain("--cap-add=NET_RAW");
		expect(command).toContain("--cap-add=NET_ADMIN");
		expect(command).toContain("no-new-privileges");
		expect(command).toContain("--network=bridge");
		expect(command).toContain("--entrypoint /bin/bash 'ze-agent-attack:latest' -lc");
		expect(command).toContain("dst=/workspace,readonly");
		expect(command).toContain("--tmpfs /workspace/.ctf:rw,nosuid,nodev,noexec,size=16m");
		expect(command).toContain("dst=/work");
		expect(command).not.toContain("--network=host");
		expect(command).not.toContain("docker.sock");
	});

	it("keeps bridge network for targetless (description-driven) scopes and honors explicit resource limits", () => {
		expect(
			containerBoundaryForScope(scope("pentest"), {
				ZE_CONTAINER_MEMORY_MB: "2048",
				ZE_CONTAINER_CPUS: "3",
				ZE_CONTAINER_PIDS: "64",
			}),
		).toMatchObject({ network: "bridge", capabilities: [], memoryMb: 2048, cpus: 3, pids: 64 });
	});
});

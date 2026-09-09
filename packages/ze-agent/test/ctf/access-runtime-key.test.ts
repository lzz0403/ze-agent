import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateRunAccessKey, openRunAccessRuntime } from "../../src/ctf/access-runtime/runtime.ts";

const created: string[] = [];

afterEach(async () => {
	await Promise.all(created.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("persistent run access key", () => {
	it("atomically creates one 32-byte key and reloads the same bytes", async () => {
		const root = await mkdtemp(join(tmpdir(), "ze-access-key-"));
		created.push(root);
		const path = join(root, "private", "run-1.key");
		const [first, second] = await Promise.all([loadOrCreateRunAccessKey(path), loadOrCreateRunAccessKey(path)]);
		expect(first).toHaveLength(32);
		expect([...second]).toEqual([...first]);
		expect(await readFile(path)).toHaveLength(32);
	});

	it("releases every managed-session lease owned by a stopped agent", async () => {
		const root = await mkdtemp(join(tmpdir(), "ze-access-lease-"));
		created.push(root);
		const executor = { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const runtime = await openRunAccessRuntime({
			runID: "run-lease",
			runDir: root,
			encryptionKey: new Uint8Array(32).fill(7),
			executors: { shell: executor, ssh: executor },
		});
		const first = await runtime.sessions.registerSession({ kind: "shell", host: "host-a", owner: "t1/a0" });
		const second = await runtime.sessions.registerSession({ kind: "ssh", host: "host-b", owner: "t1/a0" });
		expect(await runtime.sessions.releaseSessionsByOwner("t1/a0")).toBe(2);
		expect(runtime.sessions.getSession(first.handle).owner).toBeUndefined();
		expect(runtime.sessions.getSession(second.handle).owner).toBeUndefined();
		runtime.vault.close();
	});

	it("rejects credential material embedded in persisted session endpoints", async () => {
		const root = await mkdtemp(join(tmpdir(), "ze-access-endpoint-"));
		created.push(root);
		const runtime = await openRunAccessRuntime({
			runID: "run-endpoint",
			runDir: root,
			encryptionKey: new Uint8Array(32).fill(9),
			executors: { ssh: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) } },
		});
		await expect(
			runtime.sessions.registerSession({
				kind: "ssh",
				host: "host-a",
				endpoint: "ssh://alice:plaintext-password@host-a",
			}),
		).rejects.toThrow("must not contain URL userinfo");
		runtime.vault.close();
	});
});

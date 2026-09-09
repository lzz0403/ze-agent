import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRunAccessRuntime } from "../../src/ctf/access-runtime/runtime.ts";
import { SecretVault } from "../../src/ctf/access-runtime/secret-vault.ts";
import { BlackboardStore } from "../../src/ctf/blackboard.ts";
import { Engine } from "../../src/ctf/engine.ts";
import type { ConfirmedScope } from "../../src/ctf/intake.ts";
import { executeRun } from "../../src/ctf/run.ts";
import { DEFAULT_BUDGETS } from "../../src/ctf/tree/types.ts";
import type { WebControlPlane } from "../../src/ctf/web/server.ts";
import { createScriptedModels } from "./fakes.ts";

const SCOPE: ConfirmedScope = {
	category: "web",
	description: "Probe the authorized target",
	target: "https://target.htb",
	allowed: [],
	constraints: [],
};

let worktree: string;

beforeEach(async () => {
	worktree = await mkdtemp(join(tmpdir(), "ze-run-access-runtime-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("executeRun access-runtime lifecycle", () => {
	it("aborts initialization and closes an owned runtime when Engine.open fails", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-engine-open-failure", DEFAULT_BUDGETS);
		const close = vi.spyOn(SecretVault.prototype, "close");
		vi.spyOn(Engine, "open").mockRejectedValueOnce(new Error("engine initialization failed"));
		const live = createScriptedModels({});

		await expect(
			executeRun({
				run: store.run,
				scope: SCOPE,
				budgets: DEFAULT_BUDGETS,
				skills: [],
				nextLine: async () => undefined,
				print: () => undefined,
				live: { models: live.models, model: live.model },
				handleSigint: false,
			}),
		).rejects.toThrow("engine initialization failed");
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("rolls back a failed control-plane registration, aborts, and closes the owned runtime", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-register-failure", DEFAULT_BUDGETS);
		const close = vi.spyOn(SecretVault.prototype, "close");
		let runSignal: AbortSignal | undefined;
		const unregisterRun = vi.fn();
		const registerRun: WebControlPlane["registerRun"] = (active) => {
			runSignal = active.abort.signal;
			throw new Error("control-plane registration failed");
		};
		const controlPlane = {
			registerRun,
			unregisterRun,
			publishConsoleLine: vi.fn(),
			publishEngineEvent: vi.fn(),
		} as unknown as WebControlPlane;
		const live = createScriptedModels({});

		await expect(
			executeRun({
				run: store.run,
				scope: SCOPE,
				budgets: DEFAULT_BUDGETS,
				skills: [],
				nextLine: async () => undefined,
				print: () => undefined,
				live: { models: live.models, model: live.model },
				handleSigint: false,
				controlPlane,
			}),
		).rejects.toThrow("control-plane registration failed");
		expect(runSignal?.aborted).toBe(true);
		expect(unregisterRun).toHaveBeenCalledWith(store.run.runID);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("unregisters, aborts, and closes when console-stage initialization fails", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-console-failure", DEFAULT_BUDGETS);
		const close = vi.spyOn(SecretVault.prototype, "close");
		let runSignal: AbortSignal | undefined;
		const unregisterRun = vi.fn();
		const registerRun: WebControlPlane["registerRun"] = (active) => {
			runSignal = active.abort.signal;
		};
		const controlPlane = {
			registerRun,
			unregisterRun,
			publishConsoleLine: vi.fn(),
			publishEngineEvent: vi.fn(),
		} as unknown as WebControlPlane;
		const live = createScriptedModels({});

		await expect(
			executeRun({
				run: store.run,
				scope: SCOPE,
				budgets: DEFAULT_BUDGETS,
				skills: [],
				nextLine: async () => undefined,
				print: () => {
					throw new Error("console startup failed");
				},
				live: { models: live.models, model: live.model },
				handleSigint: false,
				controlPlane,
			}),
		).rejects.toThrow("console startup failed");
		expect(runSignal?.aborted).toBe(true);
		expect(unregisterRun).toHaveBeenCalledWith(store.run.runID);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("rejects a foreign external runtime without taking ownership of its vault", async () => {
		const store = await BlackboardStore.createRun(worktree, "run-expected", DEFAULT_BUDGETS);
		const external = await openRunAccessRuntime({
			runID: "run-foreign",
			runDir: store.run.runDir,
			encryptionKey: new Uint8Array(32).fill(3),
			executors: {},
		});
		const live = createScriptedModels({});

		await expect(
			executeRun({
				run: store.run,
				scope: SCOPE,
				budgets: DEFAULT_BUDGETS,
				skills: [],
				nextLine: async () => undefined,
				print: () => undefined,
				live: { models: live.models, model: live.model },
				handleSigint: false,
				accessRuntime: external,
			}),
		).rejects.toThrow(`access runtime does not belong to run "${store.run.runID}"`);
		expect(external.vault.listCredentials()).toEqual([]);
		expect(external.sessions.runID).toBe("run-foreign");
		external.vault.close();
	});
});

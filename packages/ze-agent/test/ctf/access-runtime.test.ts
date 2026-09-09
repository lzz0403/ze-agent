import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type AccessToolContext,
	createAccessRuntimeTools,
	sessionFactPayload,
} from "../../src/ctf/access-runtime/access-tools.ts";
import type { ManagedSessionExecutor, SessionExecutionRequest } from "../../src/ctf/access-runtime/managed-sessions.ts";
import { ManagedSessionError } from "../../src/ctf/access-runtime/managed-sessions.ts";
import { openRunAccessRuntime } from "../../src/ctf/access-runtime/runtime.ts";
import { generateSecretVaultKey, SecretVault, SecretVaultError } from "../../src/ctf/access-runtime/secret-vault.ts";
import type { AgentHarnessTool } from "../../src/ctf/pi.ts";

let runDir: string;

beforeEach(async () => {
	runDir = await mkdtemp(join(tmpdir(), "ze-access-runtime-"));
});

afterEach(async () => {
	await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("SecretVault", () => {
	it("persists only encrypted credential material and enforces target/service bindings", async () => {
		const key = generateSecretVaultKey();
		const storagePath = join(runDir, "vault.json");
		const vault = await SecretVault.open({ runID: "run-1", encryptionKey: key, storagePath });
		const rawSecret = "correct horse battery staple";
		const metadata = await vault.registerCredential({
			id: "credential:alice:ssh",
			principal: "alice",
			secretType: "password",
			secret: rawSecret,
			bindings: [{ target: "Host-A", service: "SSH" }],
			status: "valid",
		});

		expect(metadata.ref).toBe("vault://run-1/credential%3Aalice%3Assh");
		expect(JSON.stringify(metadata)).not.toContain(rawSecret);
		expect(JSON.stringify(vault.credentialFactPayload(metadata.ref, "asset:host-a"))).not.toContain(rawSecret);
		const persisted = await readFile(storagePath, "utf8");
		expect(persisted).not.toContain(rawSecret);
		expect(persisted).toContain("ciphertext");

		await expect(
			vault.withCredential(metadata.ref, { target: "host-b", service: "ssh" }, () => "should not run"),
		).rejects.toMatchObject({ code: "target-denied" });
		await expect(
			vault.withCredential(metadata.ref, { target: "host-a", service: "https" }, () => "should not run"),
		).rejects.toMatchObject({ code: "target-denied" });
		await expect(
			vault.withCredential(metadata.ref, { target: "HOST-A", service: "SSH" }, (credential) => credential.secret),
		).resolves.toBe(rawSecret);

		vault.close();
		const reloaded = await SecretVault.open({ runID: "run-1", encryptionKey: key, storagePath });
		await expect(
			reloaded.withCredential(metadata.ref, { target: "host-a", service: "ssh" }, (credential) => credential.secret),
		).resolves.toBe(rawSecret);
		reloaded.close();
	});

	it("authenticates metadata, supports explicit rebinding, and never leaks a secret through errors", async () => {
		const key = generateSecretVaultKey();
		const storagePath = join(runDir, "vault.json");
		const rawSecret = "vault-only-value";
		const vault = await SecretVault.open({ runID: "run-2", encryptionKey: key, storagePath });
		const metadata = await vault.registerCredential({
			principal: "svc",
			secretType: "token",
			secret: rawSecret,
			bindings: [{ target: "api-a" }],
		});
		await vault.bindCredential(metadata.ref, { target: "api-b", service: "https" });
		await expect(
			vault.withCredential(metadata.ref, { target: "api-b", service: "https" }, (credential) => credential.secret),
		).resolves.toBe(rawSecret);
		await vault.setCredentialStatus(metadata.ref, "rotated");
		await expect(
			vault.withCredential(metadata.ref, { target: "api-a" }, () => "should not run"),
		).rejects.toMatchObject({ code: "credential-disabled" });
		await vault.setCredentialStatus(metadata.ref, "valid");
		vault.close();

		const wrongKey = generateSecretVaultKey();
		const wrongVault = await SecretVault.open({ runID: "run-2", encryptionKey: wrongKey, storagePath });
		let message = "";
		try {
			await wrongVault.withCredential(metadata.ref, { target: "api-b", service: "https" }, () => undefined);
		} catch (cause) {
			expect(cause).toBeInstanceOf(SecretVaultError);
			message = (cause as Error).message;
		}
		expect(message).not.toContain(rawSecret);
		expect(message).toBe("credential could not be decrypted");
		wrongVault.close();
	});
});

describe("ManagedSessionRegistry", () => {
	it("rejects session creation when its kind has no executor", async () => {
		const runtime = await openRunAccessRuntime({
			runID: "run-no-executor",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {},
		});

		await expect(runtime.sessions.registerSession({ kind: "ssh", host: "host-a" })).rejects.toMatchObject({
			code: "executor-unavailable",
		});
		expect(runtime.sessions.listSessions()).toHaveLength(0);
		runtime.vault.close();
	});

	it("bounds and line-sanitizes persisted endpoint, principal, and route source metadata", async () => {
		const runtime = await openRunAccessRuntime({
			runID: "run-metadata",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: { ssh: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) } },
		});
		for (const endpoint of [
			"ssh://host-a:22/path?mode=unsafe",
			"ssh://host-a:22/path#fragment",
			"opaque\tendpoint",
			"opaque-session-handle",
			"x".repeat(2_049),
		]) {
			await expect(
				runtime.sessions.registerSession({ kind: "ssh", host: "host-a", endpoint }),
			).rejects.toMatchObject({
				code: "invalid-input",
			});
		}
		for (const principal of ["alice\nroot", "x".repeat(257)]) {
			await expect(
				runtime.sessions.registerSession({ kind: "ssh", host: "host-a", principal }),
			).rejects.toMatchObject({
				code: "invalid-input",
			});
		}

		const session = await runtime.sessions.registerSession({ kind: "ssh", host: "host-a", owner: "agent-a" });
		for (const source of ["host-a\nforged", "x".repeat(1_025)]) {
			await expect(
				runtime.sessions.registerRoute({
					sessionHandle: session.handle,
					owner: "agent-a",
					kind: "host",
					source,
					destination: "host-b",
				}),
			).rejects.toMatchObject({ code: "invalid-input" });
		}
		runtime.vault.close();
	});

	it("persists session/route metadata, enforces leases, and drives injected executors", async () => {
		let now = 1_000;
		const key = generateSecretVaultKey();
		const rawSecret = "ssh-password-never-persisted";
		let serializedExecutorRequest = "";
		let usedSecret = "";
		let healthAlive = false;
		const executor: ManagedSessionExecutor = {
			run: async (request) => {
				serializedExecutorRequest = JSON.stringify(request);
				usedSecret = await request.credential!.use((secret) => secret);
				return { stdout: `connected with ${usedSecret}`, stderr: "", exitCode: 0 };
			},
			health: async (request) => {
				await request.credential!.use((secret) => expect(secret).toBe(rawSecret));
				return { alive: healthAlive };
			},
		};
		const runtime = await openRunAccessRuntime({
			runID: "run-session",
			runDir,
			encryptionKey: key,
			executors: { ssh: executor },
			trustedEndpointAliases: [{ target: "host-a", endpoint: "10.0.0.5:22" }],
			defaultLeaseMs: 100,
			now: () => now,
		});
		const credential = await runtime.vault.registerCredential({
			id: "credential:alice:ssh",
			principal: "alice",
			secretType: "password",
			secret: rawSecret,
			bindings: [{ target: "host-a", service: "ssh" }],
			status: "valid",
		});
		const session = await runtime.sessions.registerSession({
			id: "ssh:host-a:alice",
			kind: "ssh",
			host: "HOST-A",
			endpoint: "10.0.0.5:22",
			principal: "alice",
			accessId: "access:host-a:ssh",
			credentialRef: credential.ref,
			credentialService: "ssh",
			owner: "agent-a",
			leaseMs: 100,
		});
		const route = await runtime.sessions.registerRoute({
			sessionHandle: session.handle,
			owner: "agent-a",
			kind: "network",
			destination: "10.20.0.0/16",
		});

		await expect(runtime.sessions.claimSession(session.handle, "agent-b", 100)).rejects.toMatchObject({
			code: "lease-conflict",
		});
		await expect(
			runtime.sessions.runViaSession(session.handle, {
				owner: "agent-a",
				command: "id",
				target: "10.30.0.1",
			}),
		).rejects.toMatchObject({ code: "target-unreachable" });
		const result = await runtime.sessions.runViaSession(session.handle, {
			owner: "agent-a",
			command: "id",
			target: "10.20.1.5",
		});
		expect(result.stdout).toContain(rawSecret);
		expect(usedSecret).toBe(rawSecret);
		expect(serializedExecutorRequest).not.toContain(rawSecret);
		expect(runtime.sessions.getSession(session.handle)).toMatchObject({ status: "active", liveness: "alive" });

		healthAlive = false;
		await runtime.sessions.checkHealth(session.handle, "agent-a");
		expect(runtime.sessions.getSession(session.handle).status).toBe("degraded");
		expect(runtime.sessions.listRoutes(session.handle)[0]).toMatchObject({ id: route.id, status: "degraded" });
		healthAlive = true;
		await runtime.sessions.checkHealth(session.handle, "agent-a");
		expect(runtime.sessions.listRoutes(session.handle)[0].status).toBe("active");

		now = 1_101;
		await expect(
			runtime.sessions.runViaSession(session.handle, { owner: "agent-a", command: "whoami" }),
		).rejects.toBeInstanceOf(ManagedSessionError);
		await runtime.sessions.claimSession(session.handle, "agent-b", 100);
		await expect(
			runtime.sessions.runViaSession(session.handle, { owner: "agent-a", command: "whoami" }),
		).rejects.toMatchObject({ code: "lease-required" });

		const sessionsPath = join(runDir, "access-runtime", "managed-sessions.json");
		const sessionState = await readFile(sessionsPath, "utf8");
		expect(sessionState).not.toContain(rawSecret);
		expect(sessionState).not.toContain("connected with");
		expect(sessionState).not.toContain("whoami");
		expect(sessionFactPayload(runtime, session)).toMatchObject({
			factType: "session",
			credentialId: "credential:alice:ssh",
		});

		const reopened = await openRunAccessRuntime({
			runID: "run-session",
			runDir,
			encryptionKey: key,
			executors: { ssh: executor },
			trustedEndpointAliases: [{ target: "host-a", endpoint: "ssh://10.0.0.5:22" }],
			defaultLeaseMs: 100,
			now: () => now,
		});
		expect(reopened.sessions.getSession(session.handle)).toMatchObject({ owner: "agent-b", leaseGeneration: 2 });
		expect(reopened.sessions.listRoutes(session.handle)).toHaveLength(1);
	});

	it("redacts executor errors and closes dependent routes with a session", async () => {
		const rawSecret = "do-not-leak-from-error";
		const executor: ManagedSessionExecutor = {
			run: async (request) => {
				const secret = await request.credential!.use((value) => value);
				throw new Error(`transport rejected ${secret}`);
			},
		};
		const runtime = await openRunAccessRuntime({
			runID: "run-errors",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: { ssh: executor },
		});
		const credential = await runtime.vault.registerCredential({
			principal: "root",
			secretType: "password",
			secret: rawSecret,
			bindings: [{ target: "host-a" }],
		});
		const session = await runtime.sessions.registerSession({
			kind: "ssh",
			host: "host-a",
			credentialRef: credential.ref,
			owner: "agent-a",
		});
		await runtime.sessions.registerRoute({
			sessionHandle: session.handle,
			owner: "agent-a",
			kind: "tunnel",
			destination: "127.0.0.1:8080",
		});
		let message = "";
		try {
			await runtime.sessions.runViaSession(session.handle, { owner: "agent-a", command: "probe" });
		} catch (cause) {
			message = (cause as Error).message;
		}
		expect(message).toBe("session executor failed");
		expect(message).not.toContain(rawSecret);
		await runtime.sessions.closeSession(session.handle, "agent-a");
		expect(runtime.sessions.listRoutes(session.handle)[0].status).toBe("closed");
	});

	it("keeps a failed remote teardown visible as degraded and reports an executor error", async () => {
		const runtime = await openRunAccessRuntime({
			runID: "run-close-failure",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {
				ssh: {
					run: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
					close: async () => {
						throw new Error("remote teardown detail");
					},
				},
			},
		});
		const session = await runtime.sessions.registerSession({ kind: "ssh", host: "host-a", owner: "agent-a" });
		await runtime.sessions.registerRoute({
			sessionHandle: session.handle,
			owner: "agent-a",
			kind: "host",
			destination: "host-b",
		});

		await expect(runtime.sessions.closeSession(session.handle, "agent-a")).rejects.toMatchObject({
			code: "executor-failed",
			message: "session executor teardown failed; the session remains open and degraded",
		});
		expect(runtime.sessions.getSession(session.handle)).toMatchObject({
			status: "degraded",
			liveness: "unknown",
			owner: "agent-a",
		});
		expect(runtime.sessions.listRoutes(session.handle)[0].status).toBe("degraded");
		runtime.vault.close();
	});

	it("serializes executor calls per session", async () => {
		let releaseFirst: () => void = () => undefined;
		let startedFirst: () => void = () => undefined;
		const firstStarted = new Promise<void>((resolve) => {
			startedFirst = resolve;
		});
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const calls: string[] = [];
		const runtime = await openRunAccessRuntime({
			runID: "run-serialized",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {
				ssh: {
					run: async (request) => {
						calls.push(`start:${request.command}`);
						if (request.command === "first") {
							startedFirst();
							await firstGate;
						}
						calls.push(`end:${request.command}`);
						return { stdout: request.command, stderr: "", exitCode: 0 };
					},
				},
			},
		});
		const session = await runtime.sessions.registerSession({ kind: "ssh", host: "host-a", owner: "agent-a" });
		const first = runtime.sessions.runViaSession(session.handle, { owner: "agent-a", command: "first" });
		await firstStarted;
		const second = runtime.sessions.runViaSession(session.handle, { owner: "agent-a", command: "second" });
		await Promise.resolve();
		expect(calls).toEqual(["start:first"]);
		releaseFirst();
		await Promise.all([first, second]);
		expect(calls).toEqual(["start:first", "end:first", "start:second", "end:second"]);
		runtime.vault.close();
	});

	it("fences a slow old-owner result after the lease is reclaimed", async () => {
		let now = 1_000;
		let finishRun: () => void = () => undefined;
		let markStarted: () => void = () => undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			finishRun = resolve;
		});
		const runtime = await openRunAccessRuntime({
			runID: "run-fenced",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {
				ssh: {
					run: async () => {
						markStarted();
						await gate;
						return { stdout: "stale output", stderr: "", exitCode: 0, terminal: true };
					},
				},
			},
			defaultLeaseMs: 10,
			now: () => now,
		});
		const session = await runtime.sessions.registerSession({
			kind: "ssh",
			host: "host-a",
			owner: "agent-a",
			leaseMs: 10,
		});
		const oldRun = runtime.sessions.runViaSession(session.handle, { owner: "agent-a", command: "slow" });
		await started;
		now = 1_011;
		const reclaimed = await runtime.sessions.claimSession(session.handle, "agent-b", 100);
		expect(session.leaseGeneration).toBe(1);
		expect(reclaimed.leaseGeneration).toBe(2);
		finishRun();
		await expect(oldRun).rejects.toMatchObject({ code: "stale-lease" });
		expect(runtime.sessions.getSession(session.handle)).toMatchObject({
			owner: "agent-b",
			leaseGeneration: reclaimed.leaseGeneration,
			status: "active",
			liveness: "unknown",
		});
		runtime.vault.close();
	});
});

describe("AgentHarness access tools", () => {
	function named(
		tools: readonly AgentHarnessTool<AccessToolContext>[],
		name: string,
	): AgentHarnessTool<AccessToolContext> {
		const tool = tools.find((entry) => entry.name === name);
		if (tool === undefined) throw new Error(`missing tool ${name}`);
		return tool;
	}

	async function execute(
		tool: AgentHarnessTool<AccessToolContext>,
		params: Record<string, unknown>,
		context: AccessToolContext = { agentID: "agent-a" },
	) {
		return tool.execute("call-1", params, undefined, undefined, context);
	}

	it("exposes only tools backed by configured host capabilities", async () => {
		const emptyRuntime = await openRunAccessRuntime({
			runID: "run-empty-tools",
			runDir: join(runDir, "empty"),
			encryptionKey: generateSecretVaultKey(),
			executors: {},
		});
		expect(createAccessRuntimeTools({ runtime: emptyRuntime })).toEqual([]);
		expect(
			createAccessRuntimeTools({
				runtime: emptyRuntime,
				resolveSecretHandle: async () => "captured",
				credentialUse: async () => ({ ok: true, summary: "used" }),
			}).map((tool) => tool.name),
		).toEqual(["register_credential", "use_credential"]);

		const sessionRuntime = await openRunAccessRuntime({
			runID: "run-session-tools",
			runDir: join(runDir, "session"),
			encryptionKey: generateSecretVaultKey(),
			executors: { ssh: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) } },
		});
		const sessionToolNames = createAccessRuntimeTools({ runtime: sessionRuntime }).map((tool) => tool.name);
		expect(sessionToolNames).toContain("register_session");
		expect(sessionToolNames).toContain("run_via_session");
		expect(sessionToolNames).not.toContain("session_health");
		expect(sessionToolNames).not.toContain("register_credential");
		expect(sessionToolNames).not.toContain("use_credential");
		emptyRuntime.vault.close();
		sessionRuntime.vault.close();
	});

	it("rejects a model-supplied endpoint that does not match the authorized credential target", async () => {
		let executorCalls = 0;
		const runtime = await openRunAccessRuntime({
			runID: "run-confused-deputy",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {
				ssh: {
					run: async () => {
						executorCalls += 1;
						return { stdout: "", stderr: "", exitCode: 0 };
					},
				},
			},
		});
		const credential = await runtime.vault.registerCredential({
			principal: "alice",
			secretType: "password",
			secret: "only-for-host-a",
			bindings: [{ target: "host-a", service: "ssh" }],
		});
		const tools = createAccessRuntimeTools({
			runtime,
			authorizeTarget: (target) => target === "host-a",
		});

		await expect(
			execute(named(tools, "register_session"), {
				kind: "ssh",
				host: "host-a",
				endpoint: "ssh://host-b:22",
				credentialRef: credential.ref,
				credentialService: "ssh",
			}),
		).rejects.toMatchObject({
			code: "invalid-input",
			message: "session endpoint destination must match its authorized host/port or an explicit trusted alias",
		});
		expect(runtime.sessions.listSessions()).toHaveLength(0);
		expect(executorCalls).toBe(0);
		runtime.vault.close();
	});

	it("exposes the required secure tools and never falls back to a generic shell", async () => {
		const rawSecret = "tool-visible-only-inside-capability";
		let runRequest: SessionExecutionRequest | undefined;
		const runtime = await openRunAccessRuntime({
			runID: "run-tools",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {
				ssh: {
					run: async (request) => {
						runRequest = request;
						const secret = await request.credential!.use((value) => value);
						return { stdout: `uid=1000 password=${secret}`, stderr: "", exitCode: 0 };
					},
					health: async () => ({ alive: true }),
				},
			},
		});
		const tools = createAccessRuntimeTools({
			runtime,
			authorizeTarget: (target) => target === "host-a",
			validateCommand: (command) => (command.includes("8.8.8.8") ? "out-of-scope command" : undefined),
			resolveSecretHandle: async (handle, agentID) => {
				expect(handle).toBe("capture:1");
				expect(agentID).toBe("agent-a");
				return rawSecret;
			},
			credentialUse: async (request) => {
				const secret = await request.credential.use((value) => value);
				return { ok: true, summary: `validated ${secret}` };
			},
		});
		expect(tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining([
				"register_credential",
				"register_session",
				"run_via_session",
				"register_route",
				"session_health",
				"use_credential",
			]),
		);

		const credentialResult = await execute(named(tools, "register_credential"), {
			id: "credential:tool:ssh",
			principal: "alice",
			secretType: "password",
			secretHandle: "capture:1",
			bindings: [{ target: "host-a", service: "ssh" }],
			status: "valid",
		});
		const credentialRef = (credentialResult.details as { ref: string }).ref;
		expect(JSON.stringify(credentialResult)).not.toContain(rawSecret);

		const sessionResult = await execute(named(tools, "register_session"), {
			id: "session:tool:ssh",
			kind: "ssh",
			host: "host-a",
			credentialRef,
			credentialService: "ssh",
		});
		const handle = (sessionResult.details as { handle: string }).handle;
		await expect(
			execute(named(tools, "run_via_session"), { handle, command: "nmap 8.8.8.8", target: "host-a" }),
		).rejects.toThrow("out-of-scope command");
		await expect(
			execute(named(tools, "run_via_session"), { handle, command: "id", target: "host-b" }),
		).rejects.toThrow("outside the confirmed scope");
		const runResult = await execute(named(tools, "run_via_session"), { handle, command: "id", target: "host-a" });
		expect(runResult.content).toEqual([
			expect.objectContaining({ text: expect.stringContaining("password=[REDACTED]") }),
		]);
		expect(JSON.stringify(runRequest)).not.toContain(rawSecret);

		const useResult = await execute(named(tools, "use_credential"), {
			ref: credentialRef,
			target: "host-a",
			service: "ssh",
			operation: "validate-ssh",
		});
		expect(useResult.content).toEqual([expect.objectContaining({ text: "validated [REDACTED]" })]);
		expect(JSON.stringify(useResult)).not.toContain(rawSecret);
	});

	it("fails closed when credential output cannot be decrypted for redaction", async () => {
		const rawSecret = "never-return-unredacted";
		const key = generateSecretVaultKey();
		const original = await openRunAccessRuntime({
			runID: "run-redaction-failure",
			runDir,
			encryptionKey: key,
			executors: {},
		});
		const credential = await original.vault.registerCredential({
			principal: "alice",
			secretType: "password",
			secret: rawSecret,
			bindings: [{ target: "host-a" }],
		});
		original.vault.close();

		const runtime = await openRunAccessRuntime({
			runID: "run-redaction-failure",
			runDir,
			encryptionKey: generateSecretVaultKey(),
			executors: {
				ssh: { run: async () => ({ stdout: rawSecret, stderr: "", exitCode: 0 }) },
			},
		});
		const tools = createAccessRuntimeTools({ runtime });
		const sessionResult = await execute(named(tools, "register_session"), {
			kind: "ssh",
			host: "host-a",
			credentialRef: credential.ref,
		});
		const handle = (sessionResult.details as { handle: string }).handle;
		let errorMessage = "";
		try {
			await execute(named(tools, "run_via_session"), { handle, command: "id", target: "host-a" });
		} catch (cause) {
			errorMessage = (cause as Error).message;
		}
		expect(errorMessage).toBe("credential-bearing output could not be safely redacted");
		expect(errorMessage).not.toContain(rawSecret);
		runtime.vault.close();
	});
});

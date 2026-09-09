import type { AgentHarnessTool, TSchema } from "../pi.ts";
import { Type } from "../pi.ts";
import type { ManagedSession, ManagedSessionKind, SessionCredentialLease } from "./managed-sessions.ts";
import type { RunAccessRuntime } from "./runtime.ts";
import type { CredentialMetadata, CredentialUseTarget, SecretVault } from "./secret-vault.ts";

export interface AccessToolContext {
	readonly agentID: string;
}

export interface CredentialUseRequest {
	readonly credential: SessionCredentialLease;
	readonly target: string;
	readonly service?: string;
	/** Executor-defined operation name; this layer never interprets it as a shell command. */
	readonly operation: string;
	readonly agentID: string;
}

export interface CredentialUseResult {
	readonly ok: boolean;
	readonly summary: string;
}

export type CredentialUseExecutor = (request: CredentialUseRequest) => Promise<CredentialUseResult>;

/** Resolve a short-lived opaque capture handle. Raw material never crosses AgentHarness tool parameters. */
export type SecretHandleResolver = (secretHandle: string, agentID: string) => Promise<string>;

export interface AccessToolFactoryOptions {
	readonly runtime: RunAccessRuntime;
	/** Required for register_credential. No raw-secret tool parameter or fallback exists. */
	readonly resolveSecretHandle?: SecretHandleResolver;
	/** Required for use_credential. No local-shell fallback exists. */
	readonly credentialUse?: CredentialUseExecutor;
	/** Confirm every registered/executed target remains inside the run's authorization boundary. */
	readonly authorizeTarget?: (target: string) => boolean;
	/** Re-apply the hard bash policy immediately before a managed executor receives a command. */
	readonly validateCommand?: (command: string, target: string) => string | undefined;
}

type AccessTool<TParameters extends TSchema, TDetails> = AgentHarnessTool<AccessToolContext, TParameters, TDetails>;

const CredentialBindingSchema = Type.Object({
	target: Type.String({ description: "Canonical target/asset ID this credential may access" }),
	service: Type.Optional(Type.String({ description: "Optional canonical service ID on that target" })),
});

const RegisterCredentialSchema = Type.Object({
	id: Type.Optional(Type.String()),
	principal: Type.String(),
	secretType: Type.Union([
		Type.Literal("password"),
		Type.Literal("hash"),
		Type.Literal("token"),
		Type.Literal("key"),
		Type.Literal("certificate"),
		Type.Literal("other"),
	]),
	secretHandle: Type.String({ description: "Opaque handle from the host's transient secret-capture channel" }),
	bindings: Type.Array(CredentialBindingSchema, { minItems: 1 }),
	status: Type.Optional(
		Type.Union([Type.Literal("unknown"), Type.Literal("valid"), Type.Literal("invalid"), Type.Literal("rotated")]),
	),
});

const RegisterSessionSchema = Type.Object({
	id: Type.Optional(Type.String()),
	kind: Type.Union([
		Type.Literal("shell"),
		Type.Literal("ssh"),
		Type.Literal("web"),
		Type.Literal("api"),
		Type.Literal("database"),
		Type.Literal("vpn"),
		Type.Literal("other"),
	]),
	host: Type.String(),
	endpoint: Type.Optional(Type.String()),
	principal: Type.Optional(Type.String()),
	accessId: Type.Optional(Type.String()),
	credentialRef: Type.Optional(Type.String()),
	credentialService: Type.Optional(Type.String()),
	leaseMs: Type.Optional(Type.Number()),
});

const RunViaSessionSchema = Type.Object({
	handle: Type.String(),
	command: Type.String({ description: "Executor-specific command. No generic-shell fallback is used." }),
	target: Type.String({ description: "Explicit in-scope host or registered route reached by this command" }),
	timeoutSeconds: Type.Optional(Type.Number()),
});

const RegisterRouteSchema = Type.Object({
	id: Type.Optional(Type.String()),
	sessionHandle: Type.String(),
	kind: Type.Union([
		Type.Literal("network"),
		Type.Literal("host"),
		Type.Literal("service"),
		Type.Literal("proxy"),
		Type.Literal("tunnel"),
	]),
	source: Type.Optional(Type.String()),
	destination: Type.String(),
});

const SessionHandleSchema = Type.Object({ handle: Type.String() });

const ListSessionsSchema = Type.Object({
	host: Type.Optional(Type.String()),
	includeClosed: Type.Optional(Type.Boolean()),
});

const ListRoutesSchema = Type.Object({ sessionHandle: Type.Optional(Type.String()) });

const ClaimSessionSchema = Type.Object({ handle: Type.String(), leaseMs: Type.Optional(Type.Number()) });

const UseCredentialSchema = Type.Object({
	ref: Type.String(),
	target: Type.String(),
	service: Type.Optional(Type.String()),
	operation: Type.String({ description: "Opaque operation name understood by the injected credential executor" }),
});

function metadataLease(
	vault: SecretVault,
	metadata: CredentialMetadata,
	target: CredentialUseTarget,
): { lease: SessionCredentialLease; revoke: () => void } {
	let active = true;
	return {
		lease: {
			ref: metadata.ref,
			principal: metadata.principal,
			secretType: metadata.secretType,
			use: async <T>(operation: (secret: string) => Promise<T> | T) => {
				if (!active) throw new Error("credential capability has expired");
				return vault.withCredential(metadata.ref, target, (credential) => operation(credential.secret));
			},
		},
		revoke: () => {
			active = false;
		},
	};
}

function requireAuthorized(authorizeTarget: ((target: string) => boolean) | undefined, target: string): void {
	if (authorizeTarget?.(target) === false) throw new Error("access runtime target is outside the confirmed scope");
}

async function redactCredentialText(
	vault: SecretVault,
	ref: string | undefined,
	target: CredentialUseTarget,
	text: string,
): Promise<string> {
	if (ref === undefined) return text;
	try {
		return await vault.withCredential(ref, target, (credential) => text.replaceAll(credential.secret, "[REDACTED]"));
	} catch {
		throw new Error("credential-bearing output could not be safely redacted");
	}
}

function registerCredentialTool(
	runtime: RunAccessRuntime,
	resolveSecretHandle: SecretHandleResolver | undefined,
	authorizeTarget: ((target: string) => boolean) | undefined,
): AccessTool<typeof RegisterCredentialSchema, { ref: string; id: string }> {
	return {
		name: "register_credential",
		label: "Register credential",
		description:
			"Encrypt credential material in this run's vault and return a secretRef. Publish only the returned ref in facts.",
		parameters: RegisterCredentialSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			for (const binding of params.bindings) requireAuthorized(authorizeTarget, binding.target);
			if (resolveSecretHandle === undefined)
				throw new Error("register_credential: no secret-handle resolver is configured");
			let secret: string;
			try {
				secret = await resolveSecretHandle(params.secretHandle, context.agentID);
			} catch {
				throw new Error("register_credential: secret handle could not be resolved");
			}
			const metadata = await runtime.vault.registerCredential({
				...(params.id === undefined ? {} : { id: params.id }),
				principal: params.principal,
				secretType: params.secretType,
				secret,
				bindings: params.bindings,
				...(params.status === undefined ? {} : { status: params.status }),
			});
			return {
				content: [{ type: "text" as const, text: `credential registered: ${metadata.ref}` }],
				details: { ref: metadata.ref, id: metadata.id },
			};
		},
	};
}

function registerSessionTool(
	runtime: RunAccessRuntime,
	authorizeTarget: ((target: string) => boolean) | undefined,
	supportedKinds: readonly ManagedSessionKind[],
): AccessTool<typeof RegisterSessionSchema, { handle: string; status: string }> {
	return {
		name: "register_session",
		label: "Register session",
		description: `Register a reusable access session and lease it to the calling agent. Available kinds: ${supportedKinds.join(", ")}.`,
		parameters: RegisterSessionSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			requireAuthorized(authorizeTarget, params.host);
			const session = await runtime.sessions.registerSession({ ...params, owner: context.agentID });
			return {
				content: [{ type: "text" as const, text: `session registered: ${session.handle} (${session.status})` }],
				details: { handle: session.handle, status: session.status },
			};
		},
	};
}

function runViaSessionTool(
	runtime: RunAccessRuntime,
	authorizeTarget: ((target: string) => boolean) | undefined,
	validateCommand: ((command: string, target: string) => string | undefined) | undefined,
): AccessTool<typeof RunViaSessionSchema, { handle: string; exitCode: number; sessionAlive: boolean }> {
	return {
		name: "run_via_session",
		label: "Run via session",
		description:
			"Execute through a leased managed-session handle. The session-kind executor is injected by the host; this never falls back to generic shell.",
		parameters: RunViaSessionSchema,
		execute: async (_toolCallId, params, signal, _onUpdate, context) => {
			const session = runtime.sessions.getSession(params.handle);
			requireAuthorized(authorizeTarget, session.host);
			requireAuthorized(authorizeTarget, params.target);
			const commandViolation = validateCommand?.(params.command, params.target);
			if (commandViolation !== undefined) throw new Error(commandViolation);
			const result = await runtime.sessions.runViaSession(params.handle, {
				owner: context.agentID,
				command: params.command,
				target: params.target,
				...(params.timeoutSeconds === undefined ? {} : { timeoutSeconds: params.timeoutSeconds }),
				...(signal === undefined ? {} : { abortSignal: signal }),
			});
			const target = {
				target: session.host,
				...(session.credentialService === undefined ? {} : { service: session.credentialService }),
			};
			const stdout = await redactCredentialText(runtime.vault, session.credentialRef, target, result.stdout);
			const stderr = await redactCredentialText(runtime.vault, session.credentialRef, target, result.stderr);
			return {
				content: [
					{
						type: "text" as const,
						text: `${stdout}${stderr === "" ? "" : `\n[stderr]\n${stderr}`}\n[exit ${result.exitCode}]`,
					},
				],
				details: {
					handle: params.handle,
					exitCode: result.exitCode,
					sessionAlive: result.sessionAlive !== false,
				},
			};
		},
	};
}

function registerRouteTool(
	runtime: RunAccessRuntime,
	authorizeTarget: ((target: string) => boolean) | undefined,
): AccessTool<typeof RegisterRouteSchema, { id: string; status: string }> {
	return {
		name: "register_route",
		label: "Register pivot route",
		description: "Register a host/network/service route reachable through a leased managed session.",
		parameters: RegisterRouteSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			requireAuthorized(authorizeTarget, params.destination);
			const route = await runtime.sessions.registerRoute({ ...params, owner: context.agentID });
			return {
				content: [{ type: "text" as const, text: `route registered: ${route.id} -> ${route.destination}` }],
				details: { id: route.id, status: route.status },
			};
		},
	};
}

function sessionHealthTool(
	runtime: RunAccessRuntime,
	healthKinds: readonly ManagedSessionKind[],
): AccessTool<typeof SessionHandleSchema, { handle: string; status: string; liveness: string }> {
	return {
		name: "session_health",
		label: "Check session health",
		description: `Run the injected liveness probe for a leased managed session and update its routes. Available kinds: ${healthKinds.join(", ")}.`,
		parameters: SessionHandleSchema,
		execute: async (_toolCallId, params, signal, _onUpdate, context) => {
			const session = await runtime.sessions.checkHealth(params.handle, context.agentID, signal);
			return {
				content: [
					{ type: "text" as const, text: `session ${session.handle}: ${session.status}/${session.liveness}` },
				],
				details: { handle: session.handle, status: session.status, liveness: session.liveness },
			};
		},
	};
}

function useCredentialTool(
	runtime: RunAccessRuntime,
	executor: CredentialUseExecutor | undefined,
	authorizeTarget: ((target: string) => boolean) | undefined,
): AccessTool<typeof UseCredentialSchema, { ref: string; ok: boolean }> {
	return {
		name: "use_credential",
		label: "Use credential",
		description:
			"Use a vault credential for its bound target through the host-injected credential executor. Raw material is never returned.",
		parameters: UseCredentialSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			requireAuthorized(authorizeTarget, params.target);
			if (executor === undefined) throw new Error("use_credential: no credential executor is configured");
			const target: CredentialUseTarget = {
				target: params.target,
				...(params.service === undefined ? {} : { service: params.service }),
			};
			const metadata = runtime.vault.getCredential(params.ref);
			if (!runtime.vault.credentialAllows(params.ref, target))
				throw new Error("use_credential: credential is not bound to the requested target");
			const capability = metadataLease(runtime.vault, metadata, target);
			let result: CredentialUseResult;
			try {
				result = await executor({
					credential: capability.lease,
					target: params.target,
					...(params.service === undefined ? {} : { service: params.service }),
					operation: params.operation,
					agentID: context.agentID,
				});
			} catch {
				throw new Error("use_credential: credential executor failed");
			} finally {
				capability.revoke();
			}
			const summary = await redactCredentialText(runtime.vault, params.ref, target, result.summary);
			return {
				content: [{ type: "text" as const, text: summary }],
				details: { ref: params.ref, ok: result.ok },
			};
		},
	};
}

function claimSessionTool(runtime: RunAccessRuntime): AccessTool<typeof ClaimSessionSchema, { handle: string }> {
	return {
		name: "claim_session",
		label: "Claim session",
		description: "Acquire or renew an expired managed-session lease for the calling agent.",
		parameters: ClaimSessionSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const session = await runtime.sessions.claimSession(params.handle, context.agentID, params.leaseMs);
			return {
				content: [{ type: "text" as const, text: `session leased: ${session.handle}` }],
				details: { handle: session.handle },
			};
		},
	};
}

function listSessionsTool(runtime: RunAccessRuntime): AccessTool<typeof ListSessionsSchema, { count: number }> {
	return {
		name: "list_sessions",
		label: "List managed sessions",
		description:
			"List reusable per-run session handles and leases before re-exploiting a target. Returned metadata never contains raw credentials.",
		parameters: ListSessionsSchema,
		execute: async (_toolCallId, params) => {
			const host = params.host?.trim().toLowerCase();
			const sessions = runtime.sessions
				.listSessions()
				.filter((session) => (params.includeClosed === true ? true : session.status !== "closed"))
				.filter((session) => (host === undefined || host === "" ? true : session.host === host));
			return {
				content: [
					{
						type: "text" as const,
						text:
							sessions.length === 0
								? "no managed sessions"
								: sessions
										.map(
											(session) =>
												`${session.handle} kind=${session.kind} host=${session.host} status=${session.status}/${session.liveness}` +
												`${session.principal === undefined ? "" : ` principal=${session.principal}`}` +
												`${session.endpoint === undefined ? "" : ` endpoint=${session.endpoint}`}` +
												`${session.owner === undefined ? " unleased" : ` owner=${session.owner} leaseUntil=${session.leaseExpiresAt}`}`,
										)
										.join("\n"),
					},
				],
				details: { count: sessions.length },
			};
		},
	};
}

function listRoutesTool(runtime: RunAccessRuntime): AccessTool<typeof ListRoutesSchema, { count: number }> {
	return {
		name: "list_routes",
		label: "List managed routes",
		description: "List run-scoped pivot routes and the managed session each route depends on.",
		parameters: ListRoutesSchema,
		execute: async (_toolCallId, params) => {
			const routes = runtime.sessions.listRoutes(params.sessionHandle);
			return {
				content: [
					{
						type: "text" as const,
						text:
							routes.length === 0
								? "no managed routes"
								: routes
										.map(
											(route) =>
												`${route.id} ${route.kind} ${route.source} -> ${route.destination} via=${route.sessionHandle} status=${route.status}`,
										)
										.join("\n"),
					},
				],
				details: { count: routes.length },
			};
		},
	};
}

function releaseSessionTool(runtime: RunAccessRuntime): AccessTool<typeof SessionHandleSchema, { handle: string }> {
	return {
		name: "release_session",
		label: "Release session",
		description: "Release the calling agent's managed-session lease without closing the session.",
		parameters: SessionHandleSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const session = await runtime.sessions.releaseSession(params.handle, context.agentID);
			return {
				content: [{ type: "text" as const, text: `session released: ${session.handle}` }],
				details: { handle: session.handle },
			};
		},
	};
}

function closeSessionTool(runtime: RunAccessRuntime): AccessTool<typeof SessionHandleSchema, { handle: string }> {
	return {
		name: "close_session",
		label: "Close session",
		description: "Close the calling agent's managed session and every route that depends on it.",
		parameters: SessionHandleSchema,
		execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
			const session = await runtime.sessions.closeSession(params.handle, context.agentID);
			return {
				content: [{ type: "text" as const, text: `session closed: ${session.handle}` }],
				details: { handle: session.handle },
			};
		},
	};
}

/** Tools are structurally compatible with RunnerToolContext (`agentID` is the only context field they consume). */
export function createAccessRuntimeTools(
	options: AccessToolFactoryOptions,
): readonly AgentHarnessTool<AccessToolContext>[] {
	const capabilities = options.runtime.sessions.capabilities();
	const sessionTools =
		capabilities.sessionKinds.length === 0
			? []
			: [
					registerSessionTool(options.runtime, options.authorizeTarget, capabilities.sessionKinds),
					runViaSessionTool(options.runtime, options.authorizeTarget, options.validateCommand),
					registerRouteTool(options.runtime, options.authorizeTarget),
					...(capabilities.healthKinds.length === 0
						? []
						: [sessionHealthTool(options.runtime, capabilities.healthKinds)]),
					listSessionsTool(options.runtime),
					listRoutesTool(options.runtime),
					claimSessionTool(options.runtime),
					releaseSessionTool(options.runtime),
					closeSessionTool(options.runtime),
				];
	return [
		...(options.resolveSecretHandle === undefined
			? []
			: [registerCredentialTool(options.runtime, options.resolveSecretHandle, options.authorizeTarget)]),
		...sessionTools,
		...(options.credentialUse === undefined
			? []
			: [useCredentialTool(options.runtime, options.credentialUse, options.authorizeTarget)]),
	];
}

export function sessionFactPayload(
	runtime: RunAccessRuntime,
	session: ManagedSession,
): {
	readonly factType: "session";
	readonly subject: string;
	readonly asset: string;
	readonly sessionType: ManagedSession["kind"];
	readonly sessionStatus: "active" | "expired" | "closed";
	readonly endpoint?: string;
	readonly principal?: string;
	readonly credentialId?: string;
} {
	return {
		factType: "session",
		subject: session.id,
		asset: session.host,
		sessionType: session.kind,
		sessionStatus: session.status === "closed" || session.status === "dead" ? "closed" : "active",
		...(session.endpoint === undefined ? {} : { endpoint: session.endpoint }),
		...(session.principal === undefined ? {} : { principal: session.principal }),
		...(session.credentialRef === undefined
			? {}
			: { credentialId: runtime.vault.getCredential(session.credentialRef).id }),
	};
}

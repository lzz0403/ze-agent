import { randomUUID } from "node:crypto";
import { readPrivateJson, writePrivateJson } from "./private-json-store.ts";
import type { CredentialMetadata, CredentialSecretType, CredentialUseTarget, SecretVault } from "./secret-vault.ts";

const REGISTRY_VERSION = 1;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_ENDPOINT_LENGTH = 2_048;
const MAX_PRINCIPAL_LENGTH = 256;
const MAX_ROUTE_SOURCE_LENGTH = 1_024;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MANAGED_SESSION_KINDS = ["shell", "ssh", "web", "api", "database", "vpn", "other"] as const;

export type ManagedSessionKind = "shell" | "ssh" | "web" | "api" | "database" | "vpn" | "other";
export type ManagedSessionStatus = "active" | "degraded" | "dead" | "closed";
export type SessionLiveness = "unknown" | "alive" | "unreachable";
export type ManagedRouteKind = "network" | "host" | "service" | "proxy" | "tunnel";
export type ManagedRouteStatus = "active" | "degraded" | "closed";

export interface ManagedSession {
	readonly id: string;
	readonly handle: string;
	readonly kind: ManagedSessionKind;
	readonly host: string;
	readonly endpoint?: string;
	readonly principal?: string;
	/** Forest access-registry ID that established this session. */
	readonly accessId?: string;
	/** Vault reference only. Raw credential material is never part of registry state. */
	readonly credentialRef?: string;
	readonly credentialService?: string;
	readonly owner?: string;
	readonly leaseExpiresAt?: number;
	/** Monotonic fencing token. Optional in the public shape for source compatibility with older callers. */
	readonly leaseGeneration?: number;
	readonly status: ManagedSessionStatus;
	readonly liveness: SessionLiveness;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly lastSeenAt?: number;
	readonly lastHealthAt?: number;
}

export interface ManagedRoute {
	readonly id: string;
	readonly sessionHandle: string;
	readonly kind: ManagedRouteKind;
	readonly source: string;
	readonly destination: string;
	readonly status: ManagedRouteStatus;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly lastHealthyAt?: number;
}

export interface RegisterSessionInput {
	readonly id?: string;
	readonly kind: ManagedSessionKind;
	readonly host: string;
	readonly endpoint?: string;
	readonly principal?: string;
	readonly accessId?: string;
	readonly credentialRef?: string;
	readonly credentialService?: string;
	readonly owner?: string;
	readonly leaseMs?: number;
}

export interface RegisterRouteInput {
	readonly id?: string;
	readonly sessionHandle: string;
	readonly owner: string;
	readonly kind: ManagedRouteKind;
	readonly source?: string;
	readonly destination: string;
}

/**
 * Capability handed to an injected executor. JSON serialization exposes only
 * non-secret metadata; raw material is available solely inside use().
 */
export interface SessionCredentialLease {
	readonly ref: string;
	readonly principal: string;
	readonly secretType: CredentialSecretType;
	use<T>(operation: (secret: string) => Promise<T> | T): Promise<T>;
}

export interface SessionExecutionRequest {
	readonly session: ManagedSession;
	readonly command: string;
	readonly target?: string;
	readonly timeoutSeconds?: number;
	readonly abortSignal?: AbortSignal;
	readonly credential?: SessionCredentialLease;
}

export interface SessionExecutionResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
	/** Explicit transport liveness. Omission means the session remained alive. */
	readonly sessionAlive?: boolean;
	/** True only when the executor knows this handle cannot recover. */
	readonly terminal?: boolean;
}

export interface SessionHealthRequest {
	readonly session: ManagedSession;
	readonly abortSignal?: AbortSignal;
	readonly credential?: SessionCredentialLease;
}

export interface SessionHealthResult {
	readonly alive: boolean;
	readonly terminal?: boolean;
}

export interface ManagedSessionExecutor {
	run(request: SessionExecutionRequest): Promise<SessionExecutionResult>;
	health?(request: SessionHealthRequest): Promise<SessionHealthResult>;
	close?(session: ManagedSession): Promise<void>;
}

export type ManagedSessionExecutors = Partial<Record<ManagedSessionKind, ManagedSessionExecutor>>;

/** Host-owned mapping from a logical authorized asset to its transport destination. */
export interface TrustedSessionEndpointAlias {
	readonly target: string;
	readonly endpoint: string;
}

export interface ManagedSessionCapabilities {
	readonly sessionKinds: readonly ManagedSessionKind[];
	readonly healthKinds: readonly ManagedSessionKind[];
}

interface StoredRegistry {
	readonly version: typeof REGISTRY_VERSION;
	readonly runID: string;
	readonly sessions: readonly ManagedSession[];
	readonly routes: readonly ManagedRoute[];
}

export type ManagedSessionErrorCode =
	| "invalid-input"
	| "invalid-handle"
	| "not-found"
	| "duplicate"
	| "lease-conflict"
	| "lease-required"
	| "stale-lease"
	| "session-unavailable"
	| "target-unreachable"
	| "executor-unavailable"
	| "executor-failed"
	| "credential-denied"
	| "corrupt-state";

export class ManagedSessionError extends Error {
	readonly code: ManagedSessionErrorCode;

	constructor(code: ManagedSessionErrorCode, message: string) {
		super(message);
		this.name = "ManagedSessionError";
		this.code = code;
	}
}

export interface ManagedSessionRegistryOptions {
	readonly runID: string;
	readonly vault: SecretVault;
	readonly executors: ManagedSessionExecutors;
	/** Explicit host-owned exceptions for logical asset names that resolve to another transport destination. */
	readonly trustedEndpointAliases?: readonly TrustedSessionEndpointAlias[];
	/** Omit for in-memory state. This file contains only handles and non-secret metadata. */
	readonly storagePath?: string;
	readonly defaultLeaseMs?: number;
	readonly now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: string, field: string): string {
	const normalized = value.trim();
	if (normalized === "") throw new ManagedSessionError("invalid-input", `${field} is required`);
	return normalized;
}

function boundedSingleLine(value: string, field: string, maxLength: number): string {
	if (value.length > maxLength)
		throw new ManagedSessionError("invalid-input", `${field} must be at most ${maxLength} characters`);
	if (CONTROL_CHARACTER_PATTERN.test(value))
		throw new ManagedSessionError("invalid-input", `${field} must not contain control characters`);
	return nonEmpty(value, field);
}

function ipv4Number(value: string): number | undefined {
	const parts = value.split(".");
	if (parts.length !== 4) return undefined;
	let result = 0;
	for (const part of parts) {
		const octet = Number(part);
		if (!Number.isInteger(octet) || octet < 0 || octet > 255 || String(octet) !== part) return undefined;
		result = result * 256 + octet;
	}
	return result >>> 0;
}

function endpointHost(value: string): string {
	const normalized = value.trim().toLowerCase().replace(/\.$/, "");
	try {
		return new URL(normalized.includes("://") ? normalized : `tcp://${normalized}`).hostname
			.toLowerCase()
			.replace(/^\[|\]$/g, "");
	} catch {
		return normalized;
	}
}

interface CanonicalSessionDestination {
	readonly host: string;
	readonly port?: number;
}

function defaultPort(protocol: string): number | undefined {
	switch (protocol) {
		case "http:":
		case "ws:":
			return 80;
		case "https:":
		case "wss:":
			return 443;
		case "ssh:":
			return 22;
		case "ftp:":
			return 21;
		default:
			return undefined;
	}
}

function canonicalSessionDestination(value: string, field: string): CanonicalSessionDestination {
	const normalized = boundedSingleLine(value, field, MAX_ENDPOINT_LENGTH);
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(normalized);
	if (normalized.includes("\\") || (!hasScheme && normalized.includes("/")))
		throw new ManagedSessionError("invalid-input", `${field} must use an unambiguous URL or host[:port] destination`);
	let parsed: URL;
	try {
		parsed = new URL(hasScheme ? normalized : `tcp://${normalized}`);
	} catch {
		throw new ManagedSessionError("invalid-input", `${field} must identify a parseable host and optional port`);
	}
	if (parsed.username !== "" || parsed.password !== "")
		throw new ManagedSessionError("invalid-input", `${field} must not contain URL userinfo`);
	const host = parsed.hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (host === "")
		throw new ManagedSessionError("invalid-input", `${field} must identify a parseable host and optional port`);
	const port = parsed.port === "" ? defaultPort(parsed.protocol) : Number(parsed.port);
	if (port !== undefined && (!Number.isSafeInteger(port) || port < 1 || port > 65_535))
		throw new ManagedSessionError("invalid-input", `${field} contains an invalid port`);
	return { host, ...(port === undefined ? {} : { port }) };
}

function sameDestination(left: CanonicalSessionDestination, right: CanonicalSessionDestination): boolean {
	return left.host === right.host && left.port === right.port;
}

function endpointMatchesTarget(target: CanonicalSessionDestination, endpoint: CanonicalSessionDestination): boolean {
	return target.host === endpoint.host && (target.port === undefined || target.port === endpoint.port);
}

function networkContains(destination: string, target: string): boolean {
	const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(destination.trim());
	if (cidr === null) return endpointHost(destination) === endpointHost(target);
	const base = ipv4Number(cidr[1]);
	const candidate = ipv4Number(endpointHost(target));
	const bits = Number(cidr[2]);
	if (base === undefined || candidate === undefined || bits < 0 || bits > 32) return false;
	const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
	return (candidate & mask) === (base & mask);
}

function secretFreeEndpoint(value: string): string {
	const endpoint = boundedSingleLine(value, "session endpoint", MAX_ENDPOINT_LENGTH);
	if (endpoint.includes("?") || endpoint.includes("#"))
		throw new ManagedSessionError("invalid-input", "session endpoint must not contain a query or fragment");
	if (/(?:password|passwd|secret|token|api[_-]?key)\s*[=:]/i.test(endpoint))
		throw new ManagedSessionError("invalid-input", "session endpoint must not contain credential material");
	canonicalSessionDestination(endpoint, "session endpoint");
	return endpoint;
}

function positiveLease(value: number): number {
	if (!Number.isFinite(value) || value <= 0) throw new ManagedSessionError("invalid-input", "lease must be positive");
	return Math.floor(value);
}

function optionalString(value: unknown): string | undefined | false {
	if (value === undefined) return undefined;
	return typeof value === "string" && value.trim() !== "" ? value : false;
}

function parseSession(value: unknown): ManagedSession | undefined {
	if (!isRecord(value)) return undefined;
	if (
		typeof value.id !== "string" ||
		typeof value.handle !== "string" ||
		!MANAGED_SESSION_KINDS.includes(value.kind as ManagedSessionKind) ||
		typeof value.host !== "string" ||
		!["active", "degraded", "dead", "closed"].includes(String(value.status)) ||
		!["unknown", "alive", "unreachable"].includes(String(value.liveness)) ||
		typeof value.createdAt !== "number" ||
		typeof value.updatedAt !== "number"
	)
		return undefined;
	const endpoint = optionalString(value.endpoint);
	const principal = optionalString(value.principal);
	const accessId = optionalString(value.accessId);
	const credentialRef = optionalString(value.credentialRef);
	const credentialService = optionalString(value.credentialService);
	const owner = optionalString(value.owner);
	if (
		endpoint === false ||
		principal === false ||
		accessId === false ||
		credentialRef === false ||
		credentialService === false ||
		owner === false
	)
		return undefined;
	if (value.leaseExpiresAt !== undefined && typeof value.leaseExpiresAt !== "number") return undefined;
	if (
		value.leaseGeneration !== undefined &&
		(typeof value.leaseGeneration !== "number" ||
			!Number.isSafeInteger(value.leaseGeneration) ||
			value.leaseGeneration < 0)
	)
		return undefined;
	if (value.lastSeenAt !== undefined && typeof value.lastSeenAt !== "number") return undefined;
	if (value.lastHealthAt !== undefined && typeof value.lastHealthAt !== "number") return undefined;
	if ((owner === undefined) !== (value.leaseExpiresAt === undefined)) return undefined;
	let normalizedEndpoint: string | undefined;
	let normalizedPrincipal: string | undefined;
	try {
		normalizedEndpoint = endpoint === undefined ? undefined : secretFreeEndpoint(endpoint);
		normalizedPrincipal =
			principal === undefined ? undefined : boundedSingleLine(principal, "session principal", MAX_PRINCIPAL_LENGTH);
	} catch {
		return undefined;
	}
	const leaseGeneration = value.leaseGeneration ?? (owner === undefined ? 0 : 1);
	if (owner !== undefined && leaseGeneration === 0) return undefined;
	return {
		id: value.id,
		handle: value.handle,
		kind: value.kind as ManagedSessionKind,
		host: value.host,
		...(normalizedEndpoint === undefined ? {} : { endpoint: normalizedEndpoint }),
		...(normalizedPrincipal === undefined ? {} : { principal: normalizedPrincipal }),
		...(accessId === undefined ? {} : { accessId }),
		...(credentialRef === undefined ? {} : { credentialRef }),
		...(credentialService === undefined ? {} : { credentialService }),
		...(owner === undefined ? {} : { owner, leaseExpiresAt: value.leaseExpiresAt as number }),
		leaseGeneration,
		status: value.status as ManagedSessionStatus,
		liveness: value.liveness as SessionLiveness,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		...(value.lastSeenAt === undefined ? {} : { lastSeenAt: value.lastSeenAt }),
		...(value.lastHealthAt === undefined ? {} : { lastHealthAt: value.lastHealthAt }),
	};
}

function parseRoute(value: unknown): ManagedRoute | undefined {
	if (!isRecord(value)) return undefined;
	if (
		typeof value.id !== "string" ||
		typeof value.sessionHandle !== "string" ||
		!["network", "host", "service", "proxy", "tunnel"].includes(String(value.kind)) ||
		typeof value.source !== "string" ||
		typeof value.destination !== "string" ||
		!["active", "degraded", "closed"].includes(String(value.status)) ||
		typeof value.createdAt !== "number" ||
		typeof value.updatedAt !== "number"
	)
		return undefined;
	if (value.lastHealthyAt !== undefined && typeof value.lastHealthyAt !== "number") return undefined;
	let source: string;
	try {
		source = boundedSingleLine(value.source, "route source", MAX_ROUTE_SOURCE_LENGTH).toLowerCase();
	} catch {
		return undefined;
	}
	return {
		id: value.id,
		sessionHandle: value.sessionHandle,
		kind: value.kind as ManagedRouteKind,
		source,
		destination: value.destination,
		status: value.status as ManagedRouteStatus,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		...(value.lastHealthyAt === undefined ? {} : { lastHealthyAt: value.lastHealthyAt }),
	};
}

function parseStoredRegistry(value: unknown, runID: string): StoredRegistry {
	if (
		!isRecord(value) ||
		value.version !== REGISTRY_VERSION ||
		value.runID !== runID ||
		!Array.isArray(value.sessions) ||
		!Array.isArray(value.routes)
	)
		throw new ManagedSessionError("corrupt-state", "managed-session state is invalid or belongs to another run");
	const sessions = value.sessions.map(parseSession);
	const routes = value.routes.map(parseRoute);
	if (sessions.some((session) => session === undefined) || routes.some((route) => route === undefined))
		throw new ManagedSessionError("corrupt-state", "managed-session state contains an invalid entry");
	return {
		version: REGISTRY_VERSION,
		runID,
		sessions: sessions as ManagedSession[],
		routes: routes as ManagedRoute[],
	};
}

function validExecutionResult(value: SessionExecutionResult): boolean {
	return (
		typeof value.stdout === "string" &&
		typeof value.stderr === "string" &&
		Number.isInteger(value.exitCode) &&
		(value.sessionAlive === undefined || typeof value.sessionAlive === "boolean") &&
		(value.terminal === undefined || typeof value.terminal === "boolean")
	);
}

export class ManagedSessionRegistry {
	readonly runID: string;
	private readonly vault: SecretVault;
	private readonly executors: ManagedSessionExecutors;
	private readonly storagePath?: string;
	private readonly defaultLeaseMs: number;
	private readonly now: () => number;
	private readonly trustedEndpointAliases = new Map<string, readonly CanonicalSessionDestination[]>();
	private sessions = new Map<string, ManagedSession>();
	private routes = new Map<string, ManagedRoute>();
	private pendingMutation: Promise<void> = Promise.resolve();
	private readonly pendingSessionOperations = new Map<string, Promise<void>>();

	private constructor(options: ManagedSessionRegistryOptions) {
		this.runID = nonEmpty(options.runID, "runID");
		if (options.vault.runID !== this.runID)
			throw new ManagedSessionError("invalid-input", "vault and session registry must belong to the same run");
		this.vault = options.vault;
		this.executors = { ...options.executors };
		this.storagePath = options.storagePath;
		this.defaultLeaseMs = positiveLease(options.defaultLeaseMs ?? DEFAULT_LEASE_MS);
		this.now = options.now ?? Date.now;
		for (const alias of options.trustedEndpointAliases ?? []) {
			const target = nonEmpty(alias.target, "trusted endpoint alias target").toLowerCase();
			const endpoint = canonicalSessionDestination(secretFreeEndpoint(alias.endpoint), "trusted endpoint alias");
			const existing = this.trustedEndpointAliases.get(target) ?? [];
			if (!existing.some((candidate) => sameDestination(candidate, endpoint)))
				this.trustedEndpointAliases.set(target, [...existing, endpoint]);
		}
	}

	static async open(options: ManagedSessionRegistryOptions): Promise<ManagedSessionRegistry> {
		const registry = new ManagedSessionRegistry(options);
		if (options.storagePath === undefined) return registry;
		const raw = await readPrivateJson(options.storagePath);
		if (raw === undefined) return registry;
		const state = parseStoredRegistry(raw, registry.runID);
		for (const session of state.sessions) {
			registry.assertHandle(session.handle, session.id);
			registry.assertEndpointBinding(session.host, session.endpoint);
			if (registry.sessions.has(session.id))
				throw new ManagedSessionError("corrupt-state", "managed-session state contains duplicate session IDs");
			if (session.credentialRef !== undefined) {
				try {
					registry.vault.getCredential(session.credentialRef);
				} catch {
					throw new ManagedSessionError("corrupt-state", "managed session references an unavailable credential");
				}
			}
			registry.sessions.set(session.id, session);
		}
		for (const route of state.routes) {
			if (registry.routes.has(route.id) || registry.sessionByHandle(route.sessionHandle) === undefined)
				throw new ManagedSessionError("corrupt-state", "managed-session state contains an invalid route");
			registry.routes.set(route.id, route);
		}
		return registry;
	}

	private handleFor(id: string): string {
		return `session://${encodeURIComponent(this.runID)}/${encodeURIComponent(id)}`;
	}

	private assertHandle(handle: string, expectedID?: string): string {
		const prefix = `session://${encodeURIComponent(this.runID)}/`;
		if (!handle.startsWith(prefix))
			throw new ManagedSessionError("invalid-handle", "session handle belongs to another run");
		let id: string;
		try {
			id = decodeURIComponent(handle.slice(prefix.length));
		} catch {
			throw new ManagedSessionError("invalid-handle", "session handle is malformed");
		}
		if (id === "" || (expectedID !== undefined && id !== expectedID) || handle !== this.handleFor(id))
			throw new ManagedSessionError("invalid-handle", "session handle is malformed");
		return id;
	}

	private sessionByHandle(handle: string): ManagedSession | undefined {
		return this.sessions.get(this.assertHandle(handle));
	}

	private assertEndpointBinding(host: string, endpoint: string | undefined): void {
		if (endpoint === undefined) return;
		const destination = canonicalSessionDestination(endpoint, "session endpoint");
		let matchesHost = false;
		try {
			matchesHost = endpointMatchesTarget(canonicalSessionDestination(host, "session host"), destination);
		} catch {
			// Logical asset IDs may be opaque, but only a host-provided alias may bind them to a transport endpoint.
		}
		const trustedAlias = (this.trustedEndpointAliases.get(host.trim().toLowerCase()) ?? []).some((candidate) =>
			sameDestination(candidate, destination),
		);
		if (!matchesHost && !trustedAlias)
			throw new ManagedSessionError(
				"invalid-input",
				"session endpoint destination must match its authorized host/port or an explicit trusted alias",
			);
	}

	capabilities(): ManagedSessionCapabilities {
		const sessionKinds = MANAGED_SESSION_KINDS.filter((kind) => this.executors[kind] !== undefined);
		return {
			sessionKinds,
			healthKinds: sessionKinds.filter((kind) => this.executors[kind]?.health !== undefined),
		};
	}

	private requireSession(handle: string): ManagedSession {
		const session = this.sessionByHandle(handle);
		if (session === undefined) throw new ManagedSessionError("not-found", "session handle was not found");
		return session;
	}

	private requireLease(handle: string, owner: string): ManagedSession {
		const session = this.requireSession(handle);
		const requestedOwner = nonEmpty(owner, "session owner");
		if (
			session.owner !== requestedOwner ||
			session.leaseExpiresAt === undefined ||
			session.leaseExpiresAt <= this.now()
		)
			throw new ManagedSessionError("lease-required", "an active session lease is required");
		if (session.status === "dead" || session.status === "closed")
			throw new ManagedSessionError("session-unavailable", "session is no longer usable");
		return session;
	}

	private requireLeaseGeneration(handle: string, owner: string, leaseGeneration: number): ManagedSession {
		const session = this.requireSession(handle);
		const requestedOwner = nonEmpty(owner, "session owner");
		if (
			session.owner !== requestedOwner ||
			session.leaseExpiresAt === undefined ||
			session.leaseExpiresAt <= this.now() ||
			session.leaseGeneration !== leaseGeneration
		)
			throw new ManagedSessionError("stale-lease", "session ownership changed while the operation was running");
		if (session.status === "dead" || session.status === "closed")
			throw new ManagedSessionError("session-unavailable", "session is no longer usable");
		return session;
	}

	private serializeSession<T>(handle: string, operation: () => Promise<T>): Promise<T> {
		this.assertHandle(handle);
		const previous = this.pendingSessionOperations.get(handle) ?? Promise.resolve();
		const result = previous.then(operation, operation);
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		this.pendingSessionOperations.set(handle, settled);
		void settled.then(() => {
			if (this.pendingSessionOperations.get(handle) === settled) this.pendingSessionOperations.delete(handle);
		});
		return result;
	}

	private mutate<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pendingMutation.then(operation, operation);
		this.pendingMutation = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async persist(sessions: Map<string, ManagedSession>, routes: Map<string, ManagedRoute>): Promise<void> {
		if (this.storagePath === undefined) return;
		const state: StoredRegistry = {
			version: REGISTRY_VERSION,
			runID: this.runID,
			sessions: [...sessions.values()].sort((left, right) => left.id.localeCompare(right.id)),
			routes: [...routes.values()].sort((left, right) => left.id.localeCompare(right.id)),
		};
		await writePrivateJson(this.storagePath, state);
	}

	private async replaceSession(session: ManagedSession, routeStatus?: ManagedRouteStatus): Promise<ManagedSession> {
		const sessions = new Map(this.sessions);
		sessions.set(session.id, session);
		const routes = new Map(this.routes);
		if (routeStatus !== undefined) {
			for (const route of routes.values()) {
				if (route.sessionHandle !== session.handle || route.status === "closed") continue;
				routes.set(route.id, { ...route, status: routeStatus, updatedAt: session.updatedAt });
			}
		}
		await this.persist(sessions, routes);
		this.sessions = sessions;
		this.routes = routes;
		return session;
	}

	async registerSession(input: RegisterSessionInput): Promise<ManagedSession> {
		const id = nonEmpty(input.id ?? `managed-${randomUUID()}`, "session ID");
		const host = nonEmpty(input.host, "session host").toLowerCase();
		const owner = input.owner === undefined ? undefined : nonEmpty(input.owner, "session owner");
		const endpoint = input.endpoint === undefined ? undefined : secretFreeEndpoint(input.endpoint);
		this.assertEndpointBinding(host, endpoint);
		const principal =
			input.principal === undefined
				? undefined
				: boundedSingleLine(input.principal, "session principal", MAX_PRINCIPAL_LENGTH);
		if (this.executors[input.kind] === undefined)
			throw new ManagedSessionError(
				"executor-unavailable",
				`no executor is registered for session kind "${input.kind}"`,
			);
		if (input.credentialRef !== undefined) {
			let allowed = false;
			try {
				allowed = this.vault.credentialAllows(input.credentialRef, {
					target: host,
					...(input.credentialService === undefined ? {} : { service: input.credentialService }),
				});
			} catch {
				// The registry exposes one fail-closed error, not vault internals.
			}
			if (!allowed)
				throw new ManagedSessionError("credential-denied", "credential cannot be used for this session target");
		}
		return this.mutate(async () => {
			if (this.sessions.has(id)) throw new ManagedSessionError("duplicate", "session ID already exists");
			const at = this.now();
			const session: ManagedSession = {
				id,
				handle: this.handleFor(id),
				kind: input.kind,
				host,
				...(endpoint === undefined ? {} : { endpoint }),
				...(principal === undefined ? {} : { principal }),
				...(input.accessId === undefined ? {} : { accessId: nonEmpty(input.accessId, "access ID") }),
				...(input.credentialRef === undefined ? {} : { credentialRef: input.credentialRef }),
				...(input.credentialService === undefined
					? {}
					: { credentialService: nonEmpty(input.credentialService, "credential service").toLowerCase() }),
				...(owner === undefined
					? {}
					: { owner, leaseExpiresAt: at + positiveLease(input.leaseMs ?? this.defaultLeaseMs) }),
				leaseGeneration: owner === undefined ? 0 : 1,
				status: "active",
				liveness: "unknown",
				createdAt: at,
				updatedAt: at,
			};
			const sessions = new Map(this.sessions);
			sessions.set(id, session);
			await this.persist(sessions, this.routes);
			this.sessions = sessions;
			return session;
		});
	}

	getSession(handle: string): ManagedSession {
		return this.requireSession(handle);
	}

	listSessions(): readonly ManagedSession[] {
		return [...this.sessions.values()].sort(
			(left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
		);
	}

	listRoutes(sessionHandle?: string): readonly ManagedRoute[] {
		if (sessionHandle !== undefined) this.requireSession(sessionHandle);
		return [...this.routes.values()]
			.filter((route) => sessionHandle === undefined || route.sessionHandle === sessionHandle)
			.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
	}

	async claimSession(handle: string, owner: string, leaseMs = this.defaultLeaseMs): Promise<ManagedSession> {
		const requestedOwner = nonEmpty(owner, "session owner");
		const duration = positiveLease(leaseMs);
		return this.mutate(async () => {
			const current = this.requireSession(handle);
			if (current.status === "dead" || current.status === "closed")
				throw new ManagedSessionError("session-unavailable", "session is no longer usable");
			const at = this.now();
			if (current.owner !== undefined && current.owner !== requestedOwner && (current.leaseExpiresAt ?? 0) > at)
				throw new ManagedSessionError("lease-conflict", "session is leased by another owner");
			const continuesCurrentLease =
				current.owner === requestedOwner && current.leaseExpiresAt !== undefined && current.leaseExpiresAt > at;
			const currentGeneration = current.leaseGeneration ?? 0;
			return this.replaceSession({
				...current,
				owner: requestedOwner,
				leaseExpiresAt: at + duration,
				leaseGeneration: continuesCurrentLease ? currentGeneration : currentGeneration + 1,
				updatedAt: at,
			});
		});
	}

	async renewSession(handle: string, owner: string, leaseMs = this.defaultLeaseMs): Promise<ManagedSession> {
		const duration = positiveLease(leaseMs);
		return this.mutate(async () => {
			const current = this.requireLease(handle, owner);
			const at = this.now();
			return this.replaceSession({ ...current, leaseExpiresAt: at + duration, updatedAt: at });
		});
	}

	async releaseSession(handle: string, owner: string): Promise<ManagedSession> {
		return this.mutate(async () => {
			const current = this.requireSession(handle);
			if (current.owner !== nonEmpty(owner, "session owner"))
				throw new ManagedSessionError("lease-required", "only the current owner can release the session");
			const { owner: _owner, leaseExpiresAt: _leaseExpiresAt, ...released } = current;
			return this.replaceSession({ ...released, updatedAt: this.now() });
		});
	}

	async expireLeases(): Promise<number> {
		return this.mutate(async () => {
			const at = this.now();
			const sessions = new Map(this.sessions);
			let expired = 0;
			for (const current of sessions.values()) {
				if (current.owner === undefined || (current.leaseExpiresAt ?? 0) > at) continue;
				const { owner: _owner, leaseExpiresAt: _leaseExpiresAt, ...released } = current;
				sessions.set(current.id, { ...released, updatedAt: at });
				expired += 1;
			}
			if (expired === 0) return 0;
			await this.persist(sessions, this.routes);
			this.sessions = sessions;
			return expired;
		});
	}

	/** Release every live lease held by one stopped agent without closing reusable sessions. */
	async releaseSessionsByOwner(owner: string): Promise<number> {
		const requestedOwner = nonEmpty(owner, "session owner");
		return this.mutate(async () => {
			const at = this.now();
			const sessions = new Map(this.sessions);
			let releasedCount = 0;
			for (const current of sessions.values()) {
				if (current.owner !== requestedOwner) continue;
				const { owner: _owner, leaseExpiresAt: _leaseExpiresAt, ...released } = current;
				sessions.set(current.id, { ...released, updatedAt: at });
				releasedCount += 1;
			}
			if (releasedCount === 0) return 0;
			await this.persist(sessions, this.routes);
			this.sessions = sessions;
			return releasedCount;
		});
	}

	async registerRoute(input: RegisterRouteInput): Promise<ManagedRoute> {
		const destination = nonEmpty(input.destination, "route destination").toLowerCase();
		return this.mutate(async () => {
			const session = this.requireLease(input.sessionHandle, input.owner);
			const id = nonEmpty(input.id ?? `route-${randomUUID()}`, "route ID");
			if (this.routes.has(id)) throw new ManagedSessionError("duplicate", "route ID already exists");
			const at = this.now();
			const route: ManagedRoute = {
				id,
				sessionHandle: session.handle,
				kind: input.kind,
				source: boundedSingleLine(
					input.source ?? session.host,
					"route source",
					MAX_ROUTE_SOURCE_LENGTH,
				).toLowerCase(),
				destination,
				status: session.status === "active" ? "active" : "degraded",
				createdAt: at,
				updatedAt: at,
				...(session.liveness === "alive" ? { lastHealthyAt: at } : {}),
			};
			const routes = new Map(this.routes);
			routes.set(id, route);
			await this.persist(this.sessions, routes);
			this.routes = routes;
			return route;
		});
	}

	async markRouteHealth(routeID: string, owner: string, alive: boolean): Promise<ManagedRoute> {
		return this.mutate(async () => {
			const current = this.routes.get(nonEmpty(routeID, "route ID"));
			if (current === undefined) throw new ManagedSessionError("not-found", "route was not found");
			this.requireLease(current.sessionHandle, owner);
			if (current.status === "closed") throw new ManagedSessionError("session-unavailable", "route is closed");
			const at = this.now();
			const route: ManagedRoute = {
				...current,
				status: alive ? "active" : "degraded",
				updatedAt: at,
				...(alive ? { lastHealthyAt: at } : {}),
			};
			const routes = new Map(this.routes);
			routes.set(route.id, route);
			await this.persist(this.sessions, routes);
			this.routes = routes;
			return route;
		});
	}

	async closeRoute(routeID: string, owner: string): Promise<ManagedRoute> {
		return this.mutate(async () => {
			const current = this.routes.get(nonEmpty(routeID, "route ID"));
			if (current === undefined) throw new ManagedSessionError("not-found", "route was not found");
			this.requireLease(current.sessionHandle, owner);
			const route = { ...current, status: "closed" as const, updatedAt: this.now() };
			const routes = new Map(this.routes);
			routes.set(route.id, route);
			await this.persist(this.sessions, routes);
			this.routes = routes;
			return route;
		});
	}

	private credentialTarget(session: ManagedSession): CredentialUseTarget {
		return {
			target: session.host,
			...(session.credentialService === undefined ? {} : { service: session.credentialService }),
		};
	}

	private credentialLease(session: ManagedSession): { lease?: SessionCredentialLease; revoke: () => void } {
		if (session.credentialRef === undefined) return { revoke: () => undefined };
		const metadata: CredentialMetadata = this.vault.getCredential(session.credentialRef);
		let active = true;
		const lease: SessionCredentialLease = {
			ref: metadata.ref,
			principal: metadata.principal,
			secretType: metadata.secretType,
			use: async <T>(operation: (secret: string) => Promise<T> | T) => {
				if (!active) throw new ManagedSessionError("credential-denied", "credential capability has expired");
				return this.vault.withCredential(metadata.ref, this.credentialTarget(session), (credential) =>
					operation(credential.secret),
				);
			},
		};
		return {
			lease,
			revoke: () => {
				active = false;
			},
		};
	}

	private executorFor(session: ManagedSession): ManagedSessionExecutor {
		const executor = this.executors[session.kind];
		if (executor === undefined)
			throw new ManagedSessionError("executor-unavailable", "no executor is registered for this session kind");
		return executor;
	}

	private async recordLiveness(
		handle: string,
		owner: string,
		leaseGeneration: number,
		alive: boolean,
		terminal: boolean,
		fromHealthProbe: boolean,
	): Promise<ManagedSession> {
		return this.mutate(async () => {
			const current = this.requireLeaseGeneration(handle, owner, leaseGeneration);
			const at = this.now();
			const status: ManagedSessionStatus = alive ? "active" : terminal ? "dead" : "degraded";
			return this.replaceSession(
				{
					...current,
					status,
					liveness: alive ? "alive" : "unreachable",
					updatedAt: at,
					...(alive ? { lastSeenAt: at } : {}),
					...(fromHealthProbe ? { lastHealthAt: at } : {}),
				},
				alive ? "active" : terminal ? "closed" : "degraded",
			);
		});
	}

	private async recordTeardownFailure(
		handle: string,
		owner: string,
		leaseGeneration: number,
	): Promise<ManagedSession> {
		return this.mutate(async () => {
			const current = this.requireLeaseGeneration(handle, owner, leaseGeneration);
			return this.replaceSession(
				{ ...current, status: "degraded", liveness: "unknown", updatedAt: this.now() },
				"degraded",
			);
		});
	}

	async runViaSession(
		handle: string,
		input: {
			readonly owner: string;
			readonly command: string;
			readonly target?: string;
			readonly timeoutSeconds?: number;
			readonly abortSignal?: AbortSignal;
		},
	): Promise<SessionExecutionResult> {
		return this.serializeSession(handle, async () => {
			const session = this.requireLease(handle, input.owner);
			const leaseGeneration = session.leaseGeneration ?? 0;
			const command = nonEmpty(input.command, "session command");
			if (input.target !== undefined) {
				const target = nonEmpty(input.target, "session execution target").toLowerCase();
				const onSessionHost = endpointHost(target) === endpointHost(session.host);
				const onActiveRoute = [...this.routes.values()].some(
					(route) =>
						route.sessionHandle === session.handle &&
						route.status === "active" &&
						(route.kind === "network"
							? networkContains(route.destination, target)
							: route.destination.trim().toLowerCase() === target),
				);
				if (!onSessionHost && !onActiveRoute) {
					throw new ManagedSessionError(
						"target-unreachable",
						"session execution target is not the session host or an active registered route",
					);
				}
			}
			const executor = this.executorFor(session);
			const capability = this.credentialLease(session);
			let result: SessionExecutionResult | undefined;
			try {
				const candidate = await executor.run({
					session,
					command,
					...(input.target === undefined ? {} : { target: input.target }),
					...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
					...(input.abortSignal === undefined ? {} : { abortSignal: input.abortSignal }),
					...(capability.lease === undefined ? {} : { credential: capability.lease }),
				});
				if (!validExecutionResult(candidate)) throw new Error("invalid executor result");
				result = candidate;
			} catch {
				// Executor details may contain credential material and are intentionally discarded.
			} finally {
				capability.revoke();
			}
			if (result === undefined) {
				await this.recordLiveness(handle, input.owner, leaseGeneration, false, false, false);
				throw new ManagedSessionError("executor-failed", "session executor failed");
			}
			await this.recordLiveness(
				handle,
				input.owner,
				leaseGeneration,
				result.sessionAlive !== false,
				result.terminal === true,
				false,
			);
			return result;
		});
	}

	async checkHealth(handle: string, owner: string, abortSignal?: AbortSignal): Promise<ManagedSession> {
		return this.serializeSession(handle, async () => {
			const session = this.requireLease(handle, owner);
			const leaseGeneration = session.leaseGeneration ?? 0;
			const health = this.executorFor(session).health;
			if (health === undefined)
				throw new ManagedSessionError("executor-unavailable", "session executor does not provide a health probe");
			const capability = this.credentialLease(session);
			let result: SessionHealthResult | undefined;
			try {
				const candidate = await health({
					session,
					...(abortSignal === undefined ? {} : { abortSignal }),
					...(capability.lease === undefined ? {} : { credential: capability.lease }),
				});
				if (
					typeof candidate.alive !== "boolean" ||
					(candidate.terminal !== undefined && typeof candidate.terminal !== "boolean")
				)
					throw new Error("invalid health result");
				result = candidate;
			} catch {
				// Executor details may contain credential material and are intentionally discarded.
			} finally {
				capability.revoke();
			}
			if (result === undefined) {
				await this.recordLiveness(handle, owner, leaseGeneration, false, false, true);
				throw new ManagedSessionError("executor-failed", "session health probe failed");
			}
			return this.recordLiveness(handle, owner, leaseGeneration, result.alive, result.terminal === true, true);
		});
	}

	async closeSession(handle: string, owner: string): Promise<ManagedSession> {
		return this.serializeSession(handle, async () => {
			const session = this.requireLease(handle, owner);
			const leaseGeneration = session.leaseGeneration ?? 0;
			const executor = this.executorFor(session);
			try {
				await executor.close?.(session);
			} catch {
				await this.recordTeardownFailure(handle, owner, leaseGeneration);
				throw new ManagedSessionError(
					"executor-failed",
					"session executor teardown failed; the session remains open and degraded",
				);
			}
			return this.mutate(async () => {
				const current = this.requireLeaseGeneration(handle, owner, leaseGeneration);
				const { owner: _owner, leaseExpiresAt: _leaseExpiresAt, ...unleased } = current;
				return this.replaceSession(
					{ ...unleased, status: "closed", liveness: "unreachable", updatedAt: this.now() },
					"closed",
				);
			});
		});
	}
}

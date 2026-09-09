import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { SharedFactPayload } from "../tree/types.ts";
import { readPrivateJson, writePrivateJson } from "./private-json-store.ts";

const VAULT_VERSION = 1;
const CIPHER = "aes-256-gcm";
const KEY_BYTES = 32;

export type CredentialSecretType = NonNullable<SharedFactPayload["secretType"]>;
export type CredentialStatus = NonNullable<SharedFactPayload["credentialStatus"]>;

export interface CredentialTargetBinding {
	/** Canonical asset/host ID supplied by the target ledger. Matching is fail-closed and case-insensitive. */
	readonly target: string;
	/** Optional canonical service ID. Omission permits any service on the bound target. */
	readonly service?: string;
}

export interface CredentialMetadata {
	readonly id: string;
	readonly ref: string;
	readonly principal: string;
	readonly secretType: CredentialSecretType;
	readonly status: CredentialStatus;
	readonly bindings: readonly CredentialTargetBinding[];
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface RegisterCredentialInput {
	readonly id?: string;
	readonly principal: string;
	readonly secretType: CredentialSecretType;
	readonly secret: string;
	/** At least one target is mandatory: credentials are never globally usable by default. */
	readonly bindings: readonly CredentialTargetBinding[];
	readonly status?: CredentialStatus;
}

export interface CredentialUseTarget {
	readonly target: string;
	readonly service?: string;
}

export interface ResolvedCredential {
	readonly ref: string;
	readonly principal: string;
	readonly secretType: CredentialSecretType;
	/** Only exists for the duration of withCredential's callback and is never persisted by the vault. */
	readonly secret: string;
}

interface EncryptedSecret {
	readonly cipher: typeof CIPHER;
	readonly iv: string;
	readonly authTag: string;
	readonly ciphertext: string;
}

interface StoredCredential {
	readonly metadata: CredentialMetadata;
	readonly encrypted: EncryptedSecret;
}

interface StoredVault {
	readonly version: typeof VAULT_VERSION;
	readonly runID: string;
	readonly credentials: readonly StoredCredential[];
}

export type SecretVaultErrorCode =
	| "invalid-input"
	| "invalid-ref"
	| "not-found"
	| "duplicate"
	| "target-denied"
	| "credential-disabled"
	| "decrypt-failed"
	| "vault-closed"
	| "corrupt-state";

export class SecretVaultError extends Error {
	readonly code: SecretVaultErrorCode;

	constructor(code: SecretVaultErrorCode, message: string) {
		super(message);
		this.name = "SecretVaultError";
		this.code = code;
	}
}

export interface SecretVaultOptions {
	readonly runID: string;
	/** Exactly 32 bytes. Keep this outside run artifacts; the vault never persists it. */
	readonly encryptionKey: Uint8Array;
	/** Omit for an in-memory vault. The persisted representation contains ciphertext and non-secret metadata only. */
	readonly storagePath?: string;
	readonly now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: string, field: string): string {
	const normalized = value.trim();
	if (normalized === "") throw new SecretVaultError("invalid-input", `${field} is required`);
	return normalized;
}

function normalizeBinding(binding: CredentialTargetBinding): CredentialTargetBinding {
	const target = nonEmpty(binding.target, "credential target").toLowerCase();
	const service = binding.service?.trim().toLowerCase();
	return { target, ...(service === undefined || service === "" ? {} : { service }) };
}

function bindingKey(binding: CredentialTargetBinding): string {
	return `${binding.target}\0${binding.service ?? "*"}`;
}

function normalizeBindings(bindings: readonly CredentialTargetBinding[]): readonly CredentialTargetBinding[] {
	if (bindings.length === 0) throw new SecretVaultError("invalid-input", "at least one credential target is required");
	const unique = new Map<string, CredentialTargetBinding>();
	for (const binding of bindings) {
		const normalized = normalizeBinding(binding);
		unique.set(bindingKey(normalized), normalized);
	}
	return [...unique.values()].sort((left, right) => bindingKey(left).localeCompare(bindingKey(right)));
}

function metadataAad(runID: string, metadata: CredentialMetadata): Buffer {
	return Buffer.from(
		JSON.stringify({
			version: VAULT_VERSION,
			runID,
			id: metadata.id,
			ref: metadata.ref,
			principal: metadata.principal,
			secretType: metadata.secretType,
			status: metadata.status,
			bindings: metadata.bindings,
			createdAt: metadata.createdAt,
			updatedAt: metadata.updatedAt,
		}),
		"utf8",
	);
}

function parseBinding(value: unknown): CredentialTargetBinding | undefined {
	if (!isRecord(value) || typeof value.target !== "string") return undefined;
	if (value.service !== undefined && typeof value.service !== "string") return undefined;
	return normalizeBinding({
		target: value.target,
		...(value.service === undefined ? {} : { service: value.service }),
	});
}

function parseMetadata(value: unknown): CredentialMetadata | undefined {
	if (!isRecord(value)) return undefined;
	if (
		typeof value.id !== "string" ||
		typeof value.ref !== "string" ||
		typeof value.principal !== "string" ||
		!["password", "hash", "token", "key", "certificate", "other"].includes(String(value.secretType)) ||
		!["unknown", "valid", "invalid", "rotated"].includes(String(value.status)) ||
		!Array.isArray(value.bindings) ||
		typeof value.createdAt !== "number" ||
		typeof value.updatedAt !== "number"
	)
		return undefined;
	const bindings = value.bindings.map(parseBinding);
	if (bindings.length === 0 || bindings.some((binding) => binding === undefined)) return undefined;
	return {
		id: value.id,
		ref: value.ref,
		principal: value.principal,
		secretType: value.secretType as CredentialSecretType,
		status: value.status as CredentialStatus,
		bindings: bindings as CredentialTargetBinding[],
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
	};
}

function parseEncrypted(value: unknown): EncryptedSecret | undefined {
	if (!isRecord(value)) return undefined;
	if (
		value.cipher !== CIPHER ||
		typeof value.iv !== "string" ||
		typeof value.authTag !== "string" ||
		typeof value.ciphertext !== "string"
	)
		return undefined;
	return { cipher: CIPHER, iv: value.iv, authTag: value.authTag, ciphertext: value.ciphertext };
}

function parseStoredVault(value: unknown, runID: string): StoredVault {
	if (
		!isRecord(value) ||
		value.version !== VAULT_VERSION ||
		value.runID !== runID ||
		!Array.isArray(value.credentials)
	)
		throw new SecretVaultError("corrupt-state", "secret vault state is invalid or belongs to another run");
	const credentials: StoredCredential[] = [];
	for (const item of value.credentials) {
		if (!isRecord(item)) throw new SecretVaultError("corrupt-state", "secret vault credential entry is invalid");
		const metadata = parseMetadata(item.metadata);
		const encrypted = parseEncrypted(item.encrypted);
		if (metadata === undefined || encrypted === undefined)
			throw new SecretVaultError("corrupt-state", "secret vault credential entry is invalid");
		credentials.push({ metadata, encrypted });
	}
	return { version: VAULT_VERSION, runID, credentials };
}

export function generateSecretVaultKey(): Uint8Array {
	return randomBytes(KEY_BYTES);
}

export class SecretVault {
	readonly runID: string;
	private readonly storagePath?: string;
	private readonly now: () => number;
	private readonly key: Buffer;
	private entries = new Map<string, StoredCredential>();
	private pendingMutation: Promise<void> = Promise.resolve();
	private closed = false;

	private constructor(options: SecretVaultOptions) {
		this.runID = nonEmpty(options.runID, "runID");
		if (options.encryptionKey.byteLength !== KEY_BYTES)
			throw new SecretVaultError("invalid-input", `encryptionKey must be exactly ${KEY_BYTES} bytes`);
		this.key = Buffer.from(options.encryptionKey);
		this.storagePath = options.storagePath;
		this.now = options.now ?? Date.now;
	}

	static async open(options: SecretVaultOptions): Promise<SecretVault> {
		const vault = new SecretVault(options);
		if (options.storagePath === undefined) return vault;
		const raw = await readPrivateJson(options.storagePath);
		if (raw === undefined) return vault;
		const stored = parseStoredVault(raw, vault.runID);
		for (const entry of stored.credentials) {
			vault.assertRef(entry.metadata.ref, entry.metadata.id);
			if (vault.entries.has(entry.metadata.id))
				throw new SecretVaultError("corrupt-state", "secret vault contains duplicate credential IDs");
			vault.entries.set(entry.metadata.id, entry);
		}
		return vault;
	}

	private ensureOpen(): void {
		if (this.closed) throw new SecretVaultError("vault-closed", "secret vault is closed");
	}

	private refFor(id: string): string {
		return `vault://${encodeURIComponent(this.runID)}/${encodeURIComponent(id)}`;
	}

	private assertRef(ref: string, expectedID?: string): string {
		const prefix = `vault://${encodeURIComponent(this.runID)}/`;
		if (!ref.startsWith(prefix))
			throw new SecretVaultError("invalid-ref", "credential reference belongs to another run");
		let id: string;
		try {
			id = decodeURIComponent(ref.slice(prefix.length));
		} catch {
			throw new SecretVaultError("invalid-ref", "credential reference is malformed");
		}
		if (id === "" || (expectedID !== undefined && id !== expectedID) || ref !== this.refFor(id))
			throw new SecretVaultError("invalid-ref", "credential reference is malformed");
		return id;
	}

	private encrypt(secret: string, metadata: CredentialMetadata): EncryptedSecret {
		const iv = randomBytes(12);
		const plaintext = Buffer.from(secret, "utf8");
		try {
			const cipher = createCipheriv(CIPHER, this.key, iv);
			cipher.setAAD(metadataAad(this.runID, metadata));
			const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
			return {
				cipher: CIPHER,
				iv: iv.toString("base64"),
				authTag: cipher.getAuthTag().toString("base64"),
				ciphertext: ciphertext.toString("base64"),
			};
		} finally {
			plaintext.fill(0);
		}
	}

	private decrypt(entry: StoredCredential): string {
		try {
			const decipher = createDecipheriv(CIPHER, this.key, Buffer.from(entry.encrypted.iv, "base64"));
			decipher.setAAD(metadataAad(this.runID, entry.metadata));
			decipher.setAuthTag(Buffer.from(entry.encrypted.authTag, "base64"));
			return Buffer.concat([
				decipher.update(Buffer.from(entry.encrypted.ciphertext, "base64")),
				decipher.final(),
			]).toString("utf8");
		} catch {
			throw new SecretVaultError("decrypt-failed", "credential could not be decrypted");
		}
	}

	private async persist(entries: Map<string, StoredCredential>): Promise<void> {
		if (this.storagePath === undefined) return;
		const state: StoredVault = {
			version: VAULT_VERSION,
			runID: this.runID,
			credentials: [...entries.values()].sort((left, right) => left.metadata.id.localeCompare(right.metadata.id)),
		};
		await writePrivateJson(this.storagePath, state);
	}

	private mutate<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pendingMutation.then(operation, operation);
		this.pendingMutation = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	async registerCredential(input: RegisterCredentialInput): Promise<CredentialMetadata> {
		this.ensureOpen();
		const principal = nonEmpty(input.principal, "principal");
		if (input.secret === "") throw new SecretVaultError("invalid-input", "credential secret is required");
		const bindings = normalizeBindings(input.bindings);
		const id = nonEmpty(input.id ?? `credential-${randomUUID()}`, "credential ID");
		return this.mutate(async () => {
			this.ensureOpen();
			if (this.entries.has(id)) throw new SecretVaultError("duplicate", "credential ID already exists");
			const at = this.now();
			const metadata: CredentialMetadata = {
				id,
				ref: this.refFor(id),
				principal,
				secretType: input.secretType,
				status: input.status ?? "unknown",
				bindings,
				createdAt: at,
				updatedAt: at,
			};
			const next = new Map(this.entries);
			next.set(id, { metadata, encrypted: this.encrypt(input.secret, metadata) });
			await this.persist(next);
			this.entries = next;
			return metadata;
		});
	}

	getCredential(ref: string): CredentialMetadata {
		this.ensureOpen();
		const id = this.assertRef(ref);
		const entry = this.entries.get(id);
		if (entry === undefined) throw new SecretVaultError("not-found", "credential reference was not found");
		return entry.metadata;
	}

	listCredentials(): readonly CredentialMetadata[] {
		this.ensureOpen();
		return [...this.entries.values()]
			.map((entry) => entry.metadata)
			.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
	}

	credentialAllows(ref: string, use: CredentialUseTarget): boolean {
		const metadata = this.getCredential(ref);
		if (metadata.status === "invalid" || metadata.status === "rotated") return false;
		const target = nonEmpty(use.target, "credential use target").toLowerCase();
		const service = use.service?.trim().toLowerCase();
		return metadata.bindings.some(
			(binding) => binding.target === target && (binding.service === undefined || binding.service === service),
		);
	}

	async withCredential<T>(
		ref: string,
		use: CredentialUseTarget,
		operation: (credential: ResolvedCredential) => Promise<T> | T,
	): Promise<T> {
		this.ensureOpen();
		const metadata = this.getCredential(ref);
		if (metadata.status === "invalid" || metadata.status === "rotated")
			throw new SecretVaultError("credential-disabled", "credential is not usable");
		if (!this.credentialAllows(ref, use))
			throw new SecretVaultError("target-denied", "credential is not bound to the requested target");
		const entry = this.entries.get(metadata.id)!;
		const secret = this.decrypt(entry);
		return operation({ ref, principal: metadata.principal, secretType: metadata.secretType, secret });
	}

	async bindCredential(ref: string, binding: CredentialTargetBinding): Promise<CredentialMetadata> {
		this.ensureOpen();
		const id = this.assertRef(ref);
		const normalized = normalizeBinding(binding);
		return this.mutate(async () => {
			this.ensureOpen();
			const current = this.entries.get(id);
			if (current === undefined) throw new SecretVaultError("not-found", "credential reference was not found");
			if (current.metadata.bindings.some((item) => bindingKey(item) === bindingKey(normalized)))
				return current.metadata;
			const secret = this.decrypt(current);
			const metadata: CredentialMetadata = {
				...current.metadata,
				bindings: normalizeBindings([...current.metadata.bindings, normalized]),
				updatedAt: this.now(),
			};
			const next = new Map(this.entries);
			next.set(id, { metadata, encrypted: this.encrypt(secret, metadata) });
			await this.persist(next);
			this.entries = next;
			return metadata;
		});
	}

	async setCredentialStatus(ref: string, status: CredentialStatus): Promise<CredentialMetadata> {
		this.ensureOpen();
		const id = this.assertRef(ref);
		return this.mutate(async () => {
			this.ensureOpen();
			const current = this.entries.get(id);
			if (current === undefined) throw new SecretVaultError("not-found", "credential reference was not found");
			if (current.metadata.status === status) return current.metadata;
			const secret = this.decrypt(current);
			const metadata = { ...current.metadata, status, updatedAt: this.now() };
			const next = new Map(this.entries);
			next.set(id, { metadata, encrypted: this.encrypt(secret, metadata) });
			await this.persist(next);
			this.entries = next;
			return metadata;
		});
	}

	credentialFactPayload(ref: string, asset?: string): SharedFactPayload {
		const credential = this.getCredential(ref);
		return {
			factType: "credential",
			subject: credential.id,
			...(asset === undefined ? {} : { asset }),
			principal: credential.principal,
			secretType: credential.secretType,
			secretRef: credential.ref,
			credentialStatus: credential.status,
		};
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.entries.clear();
		this.key.fill(0);
	}
}

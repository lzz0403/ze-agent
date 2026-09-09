import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type ManagedSessionExecutors,
	ManagedSessionRegistry,
	type TrustedSessionEndpointAlias,
} from "./managed-sessions.ts";
import { generateSecretVaultKey, SecretVault } from "./secret-vault.ts";

const RUNTIME_KEY_BYTES = 32;

/** Load or atomically create the per-run vault key outside the run's browsable artifacts. */
export async function loadOrCreateRunAccessKey(path: string): Promise<Uint8Array> {
	const readKey = async (): Promise<Uint8Array> => {
		const key = await readFile(path);
		if (key.byteLength !== RUNTIME_KEY_BYTES) throw new Error(`invalid access-runtime key at ${path}`);
		return new Uint8Array(key);
	};
	try {
		return await readKey();
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
	}
	await mkdir(dirname(path), { recursive: true });
	const key = generateSecretVaultKey();
	try {
		await writeFile(path, key, { flag: "wx", mode: 0o600 });
		return key;
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
		return readKey();
	}
}

export interface RunAccessRuntime {
	readonly vault: SecretVault;
	readonly sessions: ManagedSessionRegistry;
}

export interface RunAccessRuntimeOptions {
	readonly runID: string;
	readonly runDir: string;
	/** Exactly 32 bytes and intentionally kept outside run artifacts. Reuse it to reload the encrypted vault. */
	readonly encryptionKey: Uint8Array;
	readonly executors: ManagedSessionExecutors;
	/** Host-owned logical-target to transport-endpoint mappings. Never accept these from an agent tool call. */
	readonly trustedEndpointAliases?: readonly TrustedSessionEndpointAlias[];
	readonly defaultLeaseMs?: number;
	readonly now?: () => number;
}

/**
 * Open the per-run access layer. Both stores use atomic JSON writes under
 * `<runDir>/access-runtime`; the vault file contains ciphertext only.
 */
export async function openRunAccessRuntime(options: RunAccessRuntimeOptions): Promise<RunAccessRuntime> {
	const root = join(options.runDir, "access-runtime");
	const vault = await SecretVault.open({
		runID: options.runID,
		encryptionKey: options.encryptionKey,
		storagePath: join(root, "secret-vault.json"),
		...(options.now === undefined ? {} : { now: options.now }),
	});
	try {
		const sessions = await ManagedSessionRegistry.open({
			runID: options.runID,
			vault,
			executors: options.executors,
			...(options.trustedEndpointAliases === undefined
				? {}
				: { trustedEndpointAliases: options.trustedEndpointAliases }),
			storagePath: join(root, "managed-sessions.json"),
			...(options.defaultLeaseMs === undefined ? {} : { defaultLeaseMs: options.defaultLeaseMs }),
			...(options.now === undefined ? {} : { now: options.now }),
		});
		return { vault, sessions };
	} catch (cause) {
		vault.close();
		throw cause;
	}
}

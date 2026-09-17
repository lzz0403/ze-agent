import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EMBEDDED_VERSION } from "./version-embedded.ts";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));

interface PackageMetadata {
	readonly version?: string;
	readonly piConfig?: {
		readonly name?: string;
		readonly configDir?: string;
		readonly configFile?: string;
		readonly displayVersion?: string;
	};
}

let metadata: PackageMetadata = {};
try {
	metadata = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as PackageMetadata;
} catch {
	metadata = {};
}

export const APP_NAME = metadata.piConfig?.name ?? "ze-agent";
export const APP_TITLE = "澤agent";
export const CONFIG_DIR_NAME = metadata.piConfig?.configDir ?? ".ze-agent";
export const CONFIG_FILE_NAME = metadata.piConfig?.configFile ?? "ze-agentdev.json";
export const VERSION = metadata.piConfig?.displayVersion ?? metadata.version ?? EMBEDDED_VERSION;
export const ENV_AGENT_DIR = "ZE_AGENT_DIR";

export function getAgentDir(): string {
	return process.env[ENV_AGENT_DIR] ?? join(homedir(), CONFIG_DIR_NAME);
}

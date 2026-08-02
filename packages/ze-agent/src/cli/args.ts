import { APP_NAME } from "../config.ts";

export interface Args {
	readonly target?: string;
	readonly scopeFile?: string;
	readonly budget?: readonly string[];
	readonly config?: string;
	readonly model?: string;
	readonly help: boolean;
	readonly version: boolean;
	readonly diagnostics: readonly { readonly type: "error"; readonly message: string }[];
}

export function parseArgs(argv: readonly string[]): Args {
	let target: string | undefined;
	let scopeFile: string | undefined;
	let config: string | undefined;
	let model: string | undefined;
	let help = false;
	let version = false;
	const budget: string[] = [];
	const diagnostics: { type: "error"; message: string }[] = [];

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") {
			help = true;
			continue;
		}
		if (arg === "--version" || arg === "-v") {
			version = true;
			continue;
		}
		if (
			arg === "--target" ||
			arg === "--scope-file" ||
			arg === "--budget" ||
			arg === "--config" ||
			arg === "--model"
		) {
			const value = argv[++index];
			if (value === undefined || value.startsWith("-")) {
				diagnostics.push({ type: "error", message: `${arg} requires a value` });
				index--;
				continue;
			}
			if (arg === "--target") target = value;
			else if (arg === "--scope-file") scopeFile = value;
			else if (arg === "--budget") budget.push(value);
			else if (arg === "--config") config = value;
			else model = value;
			continue;
		}
		diagnostics.push({ type: "error", message: `unknown option: ${arg}` });
	}

	return {
		help,
		version,
		diagnostics,
		...(target !== undefined ? { target } : {}),
		...(scopeFile !== undefined ? { scopeFile } : {}),
		...(budget.length > 0 ? { budget } : {}),
		...(config !== undefined ? { config } : {}),
		...(model !== undefined ? { model } : {}),
	};
}

export function printHelp(): void {
	console.log(`${APP_NAME} — CTF recursive Tree-GoT agent

Usage:
  ${APP_NAME} [--target <url|host>] [options]

Options:
  --target <url|host>       Authorized CTF target
  --scope-file <path>       JSON scope and constraints file
  --budget <key=value>      Override an engine budget; repeatable
  --config <path>           Path to ze-agent.json
  --model <provider/model>  Default model for all roles
  --help, -h                Show this help
  --version, -v             Show version`);
}

import { APP_NAME, CONFIG_FILE_NAME } from "../config.ts";
import { CHALLENGE_CATEGORIES, type ChallengeCategory, isChallengeCategory } from "../ctf/challenge.ts";

export interface Args {
	readonly category?: ChallengeCategory;
	readonly description?: string;
	readonly target?: string;
	readonly scopeFile?: string;
	readonly flagTemplate?: string;
	readonly flagCount?: number;
	readonly budget?: readonly string[];
	readonly config?: string;
	readonly model?: string;
	readonly serve: boolean;
	readonly web: boolean;
	readonly webIntake: boolean;
	readonly webHost?: string;
	readonly webToken?: string;
	readonly help: boolean;
	readonly version: boolean;
	readonly diagnostics: readonly { readonly type: "error"; readonly message: string }[];
}

export function parseArgs(argv: readonly string[]): Args {
	let category: ChallengeCategory | undefined;
	let description: string | undefined;
	let target: string | undefined;
	let scopeFile: string | undefined;
	let flagTemplate: string | undefined;
	let flagCount: number | undefined;
	let config: string | undefined;
	let model: string | undefined;
	let help = false;
	let version = false;
	let serve = false;
	let web = false;
	let webIntake = false;
	let webHost: string | undefined;
	let webToken: string | undefined;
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
		if (arg === "--serve") {
			serve = true;
			continue;
		}
		if (arg === "--web") {
			web = true;
			continue;
		}
		if (arg === "--web-intake") {
			webIntake = true;
			continue;
		}
		if (
			arg === "--category" ||
			arg === "--description" ||
			arg === "--target" ||
			arg === "--scope-file" ||
			arg === "--flag-template" ||
			arg === "--flag-count" ||
			arg === "--budget" ||
			arg === "--config" ||
			arg === "--model" ||
			arg === "--web-host" ||
			arg === "--web-token"
		) {
			const value = argv[++index];
			if (value === undefined || value.startsWith("-")) {
				diagnostics.push({ type: "error", message: `${arg} requires a value` });
				index--;
				continue;
			}
			if (arg === "--category") {
				const normalized = value.toLowerCase();
				if (isChallengeCategory(normalized)) category = normalized;
				else
					diagnostics.push({
						type: "error",
						message: `--category must be one of: ${CHALLENGE_CATEGORIES.join(", ")}`,
					});
			} else if (arg === "--description") description = value;
			else if (arg === "--target") target = value;
			else if (arg === "--scope-file") scopeFile = value;
			else if (arg === "--flag-template") {
				try {
					new RegExp(value);
					flagTemplate = value;
				} catch (error) {
					diagnostics.push({
						type: "error",
						message: `--flag-template does not compile as a regex: ${(error as Error).message}`,
					});
				}
			} else if (arg === "--flag-count") {
				const parsed = Number(value);
				if (!Number.isInteger(parsed) || parsed < 0 || parsed > 32) {
					diagnostics.push({
						type: "error",
						message: "--flag-count must be an integer between 0 and 32 (0 = auto: open-ended slots)",
					});
				} else {
					flagCount = parsed;
				}
			} else if (arg === "--budget") budget.push(value);
			else if (arg === "--config") config = value;
			else if (arg === "--model") model = value;
			else if (arg === "--web-host") webHost = value;
			else webToken = value;
			continue;
		}
		diagnostics.push({ type: "error", message: `unknown option: ${arg}` });
	}

	// Implications: browser intake and an explicit bind host both need the
	// control plane running; --web is the master switch. The resident
	// supervisor (--serve, §13.9) implies --web too.
	return {
		help,
		version,
		serve,
		web: web || webIntake || webHost !== undefined || serve,
		webIntake,
		diagnostics,
		...(category !== undefined ? { category } : {}),
		...(description !== undefined ? { description } : {}),
		...(target !== undefined ? { target } : {}),
		...(scopeFile !== undefined ? { scopeFile } : {}),
		...(flagTemplate !== undefined ? { flagTemplate } : {}),
		...(flagCount !== undefined ? { flagCount } : {}),
		...(budget.length > 0 ? { budget } : {}),
		...(config !== undefined ? { config } : {}),
		...(model !== undefined ? { model } : {}),
		...(webHost !== undefined ? { webHost } : {}),
		...(webToken !== undefined ? { webToken } : {}),
	};
}

export function printHelp(): void {
	console.log(`${APP_NAME} — CTF recursive Tree-GoT agent

Usage:
  ${APP_NAME} [--category <direction>] [--description <text>] [--target <url|host>] [options]
  ${APP_NAME} --serve [--web-host <host>] [--web-token <token>]

Options:
  --category <direction>    Challenge direction: web, pwn, re, crypto, misc, pentest
  --description <text>      Required challenge description
  --target <url|host>       Optional authorized remote target
  --scope-file <path>       JSON scope and constraints file
  --flag-template <regex>   Optional flag format; non-matching candidates are auto-rejected
  --flag-count <n>          Number of operator-confirmed flag slots (1-32, default 1)
  --budget <key=value>      Override an engine budget; repeatable
  --config <path>           Path to ${CONFIG_FILE_NAME}
  --model <provider/model>  Default model for all roles
  --serve                   Resident supervisor: web UI + N in-process runs (§13.9)
  --web                     Start the web control plane (default 127.0.0.1:4317)
  --web-intake              Answer intake questions in the browser (implies --web)
  --web-host <host>         Bind a non-localhost host (implies --web; requires --web-token)
  --web-token <token>       Bearer token for the control plane
  --help, -h                Show this help
  --version, -v             Show version`);
}

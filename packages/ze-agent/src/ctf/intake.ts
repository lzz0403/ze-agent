/**
 * intake.ts — CTF intake state machine (architecture doc §13.1, §19.6).
 *
 * The ze-agent binary boots straight into this intake: it is the engine, not
 * a pi feature, extension, or command. F0 ships only the stub below (banner +
 * parsed engine flags) so the fork skeleton has a working boot path; the real
 * collect → confirm → run state machine lands in F2.
 */

import chalk from "chalk";
import type { Args } from "../cli/args.ts";
import { VERSION } from "../config.ts";

export const ZE_BANNER = [
	"┌──────────────────────────────────────────────┐",
	"│  澤agent — CTF recursive Tree-GoT engine     │",
	`│  ze-agent v${VERSION} · fork of pi coding-agent`.padEnd(47) + "│",
	"└──────────────────────────────────────────────┘",
].join("\n");

export function printZeBanner(): void {
	console.log(chalk.bold(ZE_BANNER));
}

/**
 * True when the invocation belongs to the CTF engine: any engine flag
 * (--target/--scope-file/--budget/--config), or the bare default invocation
 * (no inherited coding-agent command/mode/message), which used to boot the
 * coding REPL and now boots the intake (§13.1).
 */
export function isCtfInvocation(parsed: Args): boolean {
	if (
		parsed.target !== undefined ||
		parsed.scopeFile !== undefined ||
		parsed.budget !== undefined ||
		parsed.config !== undefined
	) {
		return true;
	}
	return (
		!parsed.help &&
		!parsed.version &&
		!parsed.print &&
		parsed.listModels === undefined &&
		parsed.mode === undefined &&
		parsed.export === undefined &&
		!parsed.continue &&
		!parsed.resume &&
		parsed.session === undefined &&
		parsed.sessionId === undefined &&
		parsed.fork === undefined &&
		parsed.messages.length === 0 &&
		parsed.fileArgs.length === 0
	);
}

/** F0 stub: print the banner and the parsed engine flags, then return. */
export async function runCtfIntake(parsed: Args): Promise<void> {
	printZeBanner();
	console.log(chalk.dim("intake (stub) — the collect → confirm → run state machine lands in F2.\n"));
	if (parsed.target !== undefined) console.log(`  --target       ${parsed.target}`);
	if (parsed.scopeFile !== undefined) console.log(`  --scope-file   ${parsed.scopeFile}`);
	if (parsed.config !== undefined) console.log(`  --config       ${parsed.config}`);
	for (const budget of parsed.budget ?? []) console.log(`  --budget       ${budget}`);
}

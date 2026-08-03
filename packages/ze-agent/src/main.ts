import { parseArgs, printHelp } from "./cli/args.ts";
import { VERSION } from "./config.ts";
import { runCtfIntake } from "./ctf/intake.ts";
import { runSupervisor } from "./ctf/serve.ts";

export async function main(argv: readonly string[]): Promise<void> {
	const parsed = parseArgs(argv);
	if (parsed.diagnostics.length > 0) {
		for (const diagnostic of parsed.diagnostics) console.error(`Error: ${diagnostic.message}`);
		process.exitCode = 1;
		return;
	}
	if (parsed.help) {
		printHelp();
		return;
	}
	if (parsed.version) {
		console.log(VERSION);
		return;
	}
	if (parsed.serve) {
		await runSupervisor(parsed);
		return;
	}
	await runCtfIntake(parsed);
}

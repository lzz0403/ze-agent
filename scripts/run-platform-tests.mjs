import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import process from "node:process";

const suite = process.argv[2];
const workspace = process.cwd();
const repoRoot = resolve(workspace, "../..");

function run(args) {
	const result = spawnSync(process.execPath, args, { cwd: workspace, stdio: "inherit" });
	process.exit(result.status ?? 1);
}

if (process.platform === "win32" && (suite === "server" || suite === "tui")) {
	console.log(`SKIP ${suite}: POSIX socket/signal integration is unsupported on Windows.`);
	process.exit(0);
}

if (suite === "tui") {
	run(["--test", "--test-reporter=dot", "--test-reporter-destination=stdout", "test/*.test.ts"]);
}

const vitest = join(repoRoot, "node_modules", "vitest", "dist", "cli.js");
const args = [vitest, "--run"];
if (process.platform === "win32" && suite === "agent") {
	for (const file of [
		"test/harness/nodejs-env.test.ts",
		"test/harness/prompt-templates.test.ts",
		"test/harness/skills.test.ts",
		"test/harness/sqlite-node.test.ts",
	]) {
		args.push("--exclude", file);
	}
}
run(args);

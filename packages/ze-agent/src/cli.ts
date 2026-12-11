#!/usr/bin/env node
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ContestCoordinator, ManifestContestPlatform } from "./contest.ts";
import { QuestionManager } from "./question-manager.ts";
import { createDeepSeekRuntimeFromEnv } from "./runtime.ts";
import { startDev4Server } from "./server.ts";

interface CliOptions {
	readonly values: Readonly<Record<string, string>>;
	readonly positional: readonly string[];
}

function parseOptions(args: readonly string[]): CliOptions {
	const values: Record<string, string> = {};
	const positional: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const value = args[index]!;
		if (!value.startsWith("--")) {
			positional.push(value);
			continue;
		}
		const name = value.slice(2);
		const next = args[index + 1];
		if (next === undefined || next.startsWith("--")) throw new Error(`missing value for --${name}`);
		values[name] = next;
		index++;
	}
	return { values, positional };
}

function required(options: CliOptions, name: string): string {
	const value = options.values[name];
	if (value === undefined || value.trim() === "") throw new Error(`--${name} is required`);
	return value;
}

function help(): void {
	console.log(`ze-agent Dev4

Usage:
  ze-agent serve [--workspace DIR] [--host HOST] [--port PORT]
  ze-agent solve --id ID --title TITLE --description TEXT [--target URL] [--workspace DIR]
  ze-agent contest --manifest FILE [--workspace DIR] [--concurrency N]
  ze-agent probe

Environment:
  DEEPSEEK_API_KEY       required
  DEEPSEEK_BASE_URL      default https://api.deepseek.com
  DEEPSEEK_MODEL         default deepseek-flash`);
}

async function main(args: readonly string[]): Promise<void> {
	const command = args[0];
	if (command === undefined || command === "help" || command === "--help") {
		help();
		return;
	}
	const options = parseOptions(args.slice(1));
	const runtime = createDeepSeekRuntimeFromEnv();
	if (command === "probe") {
		const root = await mkdtemp(join(tmpdir(), "ze-agent-dev4-probe-"));
		try {
			await mkdir(join(root, ".agent", "sessions"), { recursive: true });
			const result = await runtime.run({
				question: {
					id: "probe",
					title: "Runtime probe",
					description: "Runtime connectivity test",
					workspace: root,
					createdAt: new Date().toISOString(),
				},
				agentId: "expert",
				role: "expert",
				task: "Reply with exactly: dev4-ok",
				systemPrompt: "You are a connectivity probe. Follow the user instruction exactly.",
				tools: [],
			});
			console.log(result.text);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
		return;
	}

	const workspaceRoot = resolve(options.values.workspace ?? join(process.cwd(), "workspace", "questions"));
	const manager = new QuestionManager({ workspaceRoot, runtime });
	await manager.load();
	if (command === "solve") {
		const unit = await manager.create({
			id: required(options, "id"),
			title: required(options, "title"),
			description: required(options, "description"),
			...(options.values.target === undefined ? {} : { target: options.values.target }),
		});
		await unit.start();
		console.log(JSON.stringify(unit.getState(), null, 2));
		return;
	}
	if (command === "contest") {
		const platform = await ManifestContestPlatform.fromFile(resolve(required(options, "manifest")));
		const rawConcurrency = Number(options.values.concurrency ?? "3");
		const coordinator = new ContestCoordinator({ manager, platform, maxConcurrentQuestions: rawConcurrency });
		console.log(JSON.stringify(await coordinator.run(), null, 2));
		return;
	}
	if (command === "serve") {
		const rawPort = Number(options.values.port ?? "4318");
		if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65_535) throw new Error("invalid --port");
		const server = await startDev4Server({
			manager,
			host: options.values.host ?? "127.0.0.1",
			port: rawPort,
		});
		console.log(`ze-agent Dev4 listening at ${server.url}`);
		await new Promise<void>((resolveStop) => {
			process.once("SIGINT", resolveStop);
			process.once("SIGTERM", resolveStop);
		});
		await server.close();
		return;
	}
	throw new Error(`unknown command: ${command}`);
}

main(process.argv.slice(2)).catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});

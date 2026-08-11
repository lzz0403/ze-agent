/**
 * serve.ts — the F7 resident supervisor boot path (§13.9): `ze-agent --serve`.
 *
 * One process hosts the web UI plus N in-process engines. All runs share the
 * single Models registry built here at boot (from ze-agent.json + the ZE_*
 * environment, §14.18); the F6 single-run posture (`--target`, `--web`) is
 * untouched. Ctrl+C aborts every run (the manager's abort-all) and closes
 * the control plane.
 */

import chalk from "chalk";
import type { Args } from "../cli/args.ts";
import { ConfigError, ensureUserConfig, type ResolvedConfig, resolveBudgets } from "./config.ts";
import { printZeBanner } from "./intake.ts";
import { createLiveModelsFromEnv, type LiveApiConfig, type RoleModelNames } from "./run.ts";
import { discoverSkills } from "./skills.ts";
import { startWebControlPlane } from "./web/server.ts";
import { createSettingsStore, createSkillsApi } from "./web/settings.ts";
import { RunManager } from "./web/supervisor.ts";

export async function runSupervisor(parsed: Args): Promise<void> {
	printZeBanner();
	const ensured = await ensureUserConfig({ configPath: parsed.config });
	if (ensured.created) {
		console.log(chalk.dim(`created default config: ${ensured.path} — edit it directly or in the web settings page`));
	}
	const worktree = process.cwd();

	let resolved: ResolvedConfig;
	try {
		resolved = await resolveBudgets({ cliBudgets: parsed.budget, configPath: parsed.config });
	} catch (error) {
		console.error(error instanceof ConfigError ? error.message : String(error));
		process.exitCode = 1;
		return;
	}

	const liveApi: LiveApiConfig = {
		...(resolved.baseUrl !== undefined ? { baseUrl: resolved.baseUrl } : {}),
		...(resolved.api !== undefined ? { api: resolved.api } : {}),
		...(resolved.token !== undefined ? { token: resolved.token } : {}),
		...(resolved.credentials !== undefined ? { credentials: resolved.credentials } : {}),
	};
	const roleModels: RoleModelNames = {
		...(parsed.model !== undefined || resolved.model !== undefined
			? { default: parsed.model ?? resolved.model! }
			: {}),
		...(resolved.mainModel !== undefined ? { main: resolved.mainModel } : {}),
		...(resolved.treeModel !== undefined ? { tree: resolved.treeModel } : {}),
		...(resolved.verifyModel !== undefined ? { verify: resolved.verifyModel } : {}),
	};
	const live = createLiveModelsFromEnv(roleModels, liveApi);
	if (live === undefined) {
		console.error(
			chalk.yellow(
				"warning: no live model configured — launches will be refused until the model/API settings " +
					"(model, baseUrl, token or credentials) are provided via the settings view or ZE_* env",
			),
		);
	}

	const skills = await discoverSkills();
	for (const diagnostic of skills.diagnostics) {
		console.error(chalk.yellow(`skill warning (${diagnostic.path}): ${diagnostic.message}`));
	}

	const maxConcurrentRuns = resolved.maxConcurrentRuns ?? 2;
	const manager = new RunManager({
		worktree,
		budgets: resolved.budgets,
		maxConcurrentRuns,
		skills: skills.skills,
		...(live !== undefined ? { live } : {}),
		liveApi,
		roleModels,
		...(resolved.filePath !== undefined ? { configPath: resolved.filePath } : {}),
		...(parsed.budget !== undefined ? { cliBudgets: parsed.budget } : {}),
	});
	const controlPlane = await startWebControlPlane({
		worktree,
		host: parsed.webHost,
		port: resolved.webPort,
		allowRemote: parsed.webHost !== undefined,
		token: parsed.webToken,
		supervisor: manager,
		settings: createSettingsStore({
			cwd: worktree,
			...(resolved.filePath !== undefined ? { configPath: resolved.filePath } : {}),
		}),
		skills: createSkillsApi(),
	});
	manager.attachControlPlane(controlPlane);

	console.log(
		chalk.cyan(`supervisor: ${controlPlane.url} — settings, launch wizard, and run consoles in the browser`),
	);
	console.log(
		chalk.dim(
			`worktree: ${worktree} · run cap: ${maxConcurrentRuns} · skills: ${skills.skills.length} · Ctrl+C aborts all runs`,
		),
	);

	await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
	console.log(chalk.dim("\nshutting down — aborting all runs…"));
	await manager.shutdown();
	await controlPlane.close();
}

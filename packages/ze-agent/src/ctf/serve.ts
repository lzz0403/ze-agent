/**
 * serve.ts — the F7 resident supervisor boot path (§13.9): `ze-agent --serve`.
 *
 * One process hosts the web UI plus N in-process engines. All runs share the
 * single Models registry built here at boot (from ze-agentdev.json + the ZE_*
 * environment, §14.18); the F6 single-run posture (`--target`, `--web`) is
 * untouched. Ctrl+C aborts every run (the manager's abort-all) and closes
 * the control plane.
 */

import { join } from "node:path";
import chalk from "chalk";
import type { Args } from "../cli/args.ts";
import { ConfigError, ensureUserConfig, type ResolvedConfig, resolveBudgets } from "./config.ts";
import { printZeBanner } from "./intake.ts";
import { PlatformCoordinator } from "./platform/coordinator.ts";
import { createLiveModelsFromEnv, type LiveApiConfig, type RoleModelNames } from "./run.ts";
import { discoverSkills } from "./skills.ts";
import { ToolWorkerManager } from "./tool-worker/manager.ts";
import { ChatService } from "./web/chat.ts";
import { LiveHub } from "./web/live.ts";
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
		...(resolved.baseUrlMode !== undefined ? { baseUrlMode: resolved.baseUrlMode } : {}),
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
				resolved.platform?.provider === "slab-match" || resolved.platformModel === undefined
					? "warning: no live model configured — launches will be refused until the model/API settings " +
							"(model, baseUrl, token or credentials) are provided via the settings view or ZE_* env"
					: "warning: no global live model configured — ordinary wizard launches are disabled; " +
							"the platform coordinator remains available through its separately configured model gateway",
			),
		);
	}

	const skills = await discoverSkills();
	for (const diagnostic of skills.diagnostics) {
		console.error(chalk.yellow(`skill warning (${diagnostic.path}): ${diagnostic.message}`));
	}

	// The 实况 live hub: taps every run harness (main + tree agents) and serves
	// the token-level SSE stream; shared by the manager (attach) and the
	// control plane (GET /api/runs/:id/live). F22: frames persist to
	// <worktree>/.ctf/<runID>/live.jsonl so history survives restarts.
	const liveHub = new LiveHub({ runDirFor: (runID) => join(worktree, ".ctf", runID) });

	const maxConcurrentRuns =
		resolved.mode === "platform"
			? (resolved.platform?.maxConcurrentExercises ?? resolved.maxConcurrentRuns ?? 3)
			: (resolved.maxConcurrentRuns ?? 2);
	// The tool-worker layer (docker-worker-plan): bash execution goes through a
	// local or docker worker; mode/image come from toolWorker.* in ze-agentdev.json.
	// Runs (tree agents, scout, terminal) and free chat all route through it.
	const toolWorkers = new ToolWorkerManager({
		...(resolved.file?.toolWorker?.mode !== undefined ? { mode: resolved.file.toolWorker.mode } : {}),
		...(resolved.file?.toolWorker?.image !== undefined ? { image: resolved.file.toolWorker.image } : {}),
	});
	const manager = new RunManager({
		worktree,
		budgets: resolved.budgets,
		maxConcurrentRuns,
		skills: skills.skills,
		refreshSkills: async () => (await discoverSkills()).skills,
		...(live !== undefined ? { live } : {}),
		liveApi,
		roleModels,
		...(resolved.webSearch !== undefined ? { webSearch: resolved.webSearch } : {}),
		workers: toolWorkers,
		liveHub,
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
		chat: new ChatService({
			worktree,
			resolveLive: () => manager.resolveLiveModels(),
			resolveWebSearch: async () => (await resolveBudgets({ configPath: resolved.filePath })).webSearch,
			workers: toolWorkers,
		}),
		workers: toolWorkers,
		live: liveHub,
	});
	manager.attachControlPlane(controlPlane);
	let platform: PlatformCoordinator | undefined;
	if (resolved.mode === "platform" && resolved.platform !== undefined) {
		platform = new PlatformCoordinator({
			worktree,
			settings: resolved.platform,
			...(resolved.platform.provider !== "slab-match" && resolved.platformModel !== undefined
				? { model: resolved.platformModel }
				: {}),
			...(resolved.platform.provider === "slab-match" && resolved.platform.useGateway === true
				? { gateway: { baseUrl: resolved.platform.gatewayUrl ?? "", liveApi, roleModels } }
				: {}),
			manager,
			controlPlane,
		});
		await platform.load();
		controlPlane.registerPlatform(platform);
	}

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
	if (platform !== undefined) await platform.stop();
	await manager.shutdown();
	await toolWorkers.dispose();
	await controlPlane.close();
}

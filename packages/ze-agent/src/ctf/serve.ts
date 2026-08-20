/**
 * serve.ts — the F7 resident supervisor boot path (§13.9): `ze-agent --serve`.
 *
 * One process hosts the web UI plus N in-process engines. All runs share the
 * single Models registry built here at boot (from ze-agent.json + the ZE_*
 * environment, §14.18); the F6 single-run posture (`--target`, `--web`) is
 * untouched. Ctrl+C aborts every run (the manager's abort-all) and closes
 * the control plane.
 */

import { join } from "node:path";
import chalk from "chalk";
import type { Args } from "../cli/args.ts";
import { ConfigError, ensureUserConfig, type ResolvedConfig, resolveBudgets } from "./config.ts";
import { printZeBanner } from "./intake.ts";
import { PlatformCampaign } from "./platform/campaign.ts";
import { PlatformClient } from "./platform/client.ts";
import { ComparingPlatformClient } from "./platform/comparison-client.ts";
import { createPlatformSkillGenerator } from "./platform/generator.ts";
import { GenericPlatformClient } from "./platform/generic-client.ts";
import { parsePlatformSkill } from "./platform/skill.ts";
import type { PlatformApiClient } from "./platform/types.ts";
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
				resolved.platformModel === undefined
					? "warning: no live model configured — launches will be refused until the model/API settings " +
							"(model, baseUrl, token or credentials) are provided via the settings view or ZE_* env"
					: "warning: no global live model configured — ordinary wizard launches are disabled; " +
							"the mixed platform campaign remains available through its separately configured model gateway",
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
			? (resolved.platform?.maxConcurrentExercises ?? resolved.maxConcurrentRuns ?? 2)
			: (resolved.maxConcurrentRuns ?? 2);
	// The tool-worker layer (docker-worker-plan): bash execution goes through a
	// local or docker worker; mode/image come from toolWorker.* in ze-agent.json.
	// Runs (tree agents, scout, terminal) and free chat all route through it.
	const toolWorkers = new ToolWorkerManager({
		...(resolved.file?.toolWorker?.mode !== undefined ? { mode: resolved.file.toolWorker.mode } : {}),
		...(resolved.file?.toolWorker?.image !== undefined ? { image: resolved.file.toolWorker.image } : {}),
		...(resolved.file?.toolWorker?.memoryMb !== undefined ? { memoryMb: resolved.file.toolWorker.memoryMb } : {}),
	});
	const manager = new RunManager({
		worktree,
		budgets: resolved.budgets,
		maxConcurrentRuns,
		skills: skills.skills,
		...(live !== undefined ? { live } : {}),
		liveApi,
		roleModels,
		workers: toolWorkers,
		liveHub,
		...(resolved.filePath !== undefined ? { configPath: resolved.filePath } : {}),
		...(parsed.budget !== undefined ? { cliBudgets: parsed.budget } : {}),
	});
	const platformLive =
		resolved.mode === "platform" && resolved.platformModel !== undefined
			? createLiveModelsFromEnv(
					{ default: resolved.platformModel.model },
					{
						baseUrl: resolved.platformModel.baseUrl,
						baseUrlMode: resolved.platformModel.baseUrlMode,
						api: resolved.platformModel.api,
						...(resolved.platformModel.token !== undefined ? { token: resolved.platformModel.token } : {}),
						...(resolved.platformModel.credentials !== undefined
							? { credentials: resolved.platformModel.credentials }
							: {}),
					},
				)
			: undefined;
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
			workers: toolWorkers,
		}),
		workers: toolWorkers,
		live: liveHub,
		...(platformLive !== undefined
			? { platformSkillGenerator: createPlatformSkillGenerator(platformLive.models, platformLive.mainModel) }
			: {}),
	});
	manager.attachControlPlane(controlPlane);
	let platform: PlatformCampaign | undefined;
	if (resolved.mode === "platform" && resolved.platform !== undefined && resolved.platformModel !== undefined) {
		const adapter = resolved.platform.adapter ?? "dasctf";
		let client: PlatformApiClient | undefined;
		let comparisonProblems: readonly string[] | undefined;
		if (adapter === "skill" || adapter === "compare") {
			const skill = skills.skills.find((entry) => entry.name === resolved.platform?.skill);
			if (skill === undefined) throw new Error(`configured platform skill not found: ${resolved.platform.skill}`);
			const definition = parsePlatformSkill(skill);
			const generic = new GenericPlatformClient(
				definition,
				resolved.platform.serverHost,
				resolved.platform.accessKey,
			);
			if (adapter === "skill") client = generic;
			else {
				const legacy = new PlatformClient({
					serverHost: resolved.platform.serverHost,
					accessKey: resolved.platform.accessKey,
					pollIntervalSec: resolved.platform.pollIntervalSec ?? 30,
					autoStartEnvironments: resolved.platform.autoStartEnvironments ?? true,
				});
				const comparing = new ComparingPlatformClient(legacy, generic);
				client = comparing;
				comparisonProblems = comparing.problems;
			}
		}
		platform = new PlatformCampaign({
			worktree,
			settings: resolved.platform,
			model: resolved.platformModel,
			manager,
			controlPlane,
			...(client !== undefined ? { client } : {}),
			...(comparisonProblems !== undefined ? { comparisonProblems } : {}),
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

/**
 * settings.ts — the F7 settings and skills surfaces (§13.9).
 *
 * `GET/PUT /api/settings` reads and rewrites `ze-agent.json` through
 * `parseZeAgentConfig` — invalid documents are rejected with the full problem
 * list, writes are atomic (temp + rename) with a `.bak` of the previous
 * generation kept alongside. Discovery mirrors `resolveBudgets`: an explicit
 * `--config` path wins, then `<cwd>/ze-agent.json`, then
 * `~/.ze-agent/ze-agent.json`; a PUT with no existing file creates the
 * user-level config (the resident product's home).
 *
 * `GET /api/skills[/:name]` exposes the user's skill library (§13.7): the
 * index (name/description/path + diagnostics) and individual bodies.
 */

import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { ConfigError, getUserConfigPath, parseZeAgentConfig, type ZeAgentConfig } from "../config.ts";
import type { Skill } from "../pi.ts";
import { parsePlatformSkill } from "../platform/skill.ts";
import { discoverSkills, getUserSkillsDir } from "../skills.ts";
import type { SettingsApi, SkillsApi } from "./api.ts";

export interface SettingsStoreOptions {
	/** Discovery directory for `<cwd>/ze-agent.json` (the supervisor worktree). */
	readonly cwd: string;
	/** Explicit --config path; wins over discovery when set. */
	readonly configPath?: string;
	/** User-level fallback (tests); defaults to ~/.ze-agent/ze-agent.json. */
	readonly userConfigPath?: string;
}

interface SettingsView {
	readonly path: string;
	readonly exists: boolean;
	readonly config: ZeAgentConfig | Record<string, never>;
	readonly problems: readonly string[];
}

async function readTextIfExists(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

export function createSettingsStore(options: SettingsStoreOptions): SettingsApi {
	const userPath = options.userConfigPath ?? getUserConfigPath();

	async function discover(): Promise<{ path: string; text?: string }> {
		if (options.configPath !== undefined) {
			return { path: options.configPath, text: await readTextIfExists(options.configPath) };
		}
		const cwdPath = join(options.cwd, "ze-agent.json");
		const cwdText = await readTextIfExists(cwdPath);
		if (cwdText !== undefined) return { path: cwdPath, text: cwdText };
		const userText = await readTextIfExists(userPath);
		if (userText !== undefined) return { path: userPath, text: userText };
		// Nothing on disk yet: the user-level file is the write target.
		return { path: userPath };
	}

	return {
		async get(): Promise<SettingsView> {
			const { path, text } = await discover();
			if (text === undefined) return { path, exists: false, config: {}, problems: [] };
			try {
				return { path, exists: true, config: parseZeAgentConfig(text, path), problems: [] };
			} catch (error) {
				const problems = error instanceof ConfigError ? error.problems : [(error as Error).message];
				return { path, exists: true, config: {}, problems };
			}
		},

		async put(document: unknown) {
			const { path, text } = await discover();
			const body = `${JSON.stringify(document, null, 2)}\n`;
			try {
				parseZeAgentConfig(body, path);
			} catch (error) {
				const problems = error instanceof ConfigError ? error.problems : [(error as Error).message];
				return { ok: false as const, problems };
			}
			await mkdir(dirname(path), { recursive: true });
			if (text !== undefined) await copyFile(path, `${path}.bak`);
			const temp = `${path}.tmp-${process.pid}`;
			await writeFile(temp, body, "utf8");
			await rename(temp, path);
			return { ok: true as const, path };
		},
	};
}

export function createSkillsApi(skillsDir: string = getUserSkillsDir()): SkillsApi {
	return {
		async list() {
			const result = await discoverSkills(skillsDir);
			return {
				skills: result.skills.map((skill) => ({
					name: skill.name,
					description: skill.description,
					filePath: skill.filePath,
					source: skill.filePath.replace(/\\/g, "/").startsWith(`${skillsDir.replace(/\\/g, "/")}/`)
						? "user"
						: "bundled",
				})),
				diagnostics: result.diagnostics,
			};
		},
		async body(name: string) {
			const result = await discoverSkills(skillsDir);
			const skill = result.skills.find((entry) => entry.name === name);
			if (skill === undefined) return undefined;
			return { name: skill.name, description: skill.description, content: skill.content };
		},
		async remove(name: string) {
			if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return { ok: false, error: "invalid skill name" };
			// Only the user tier is removable; bundled skills are re-materialized
			// on every discovery, so deleting them would be a no-op lie. Switch a
			// bundled skill off via skills.disabled in ze-agent.json instead.
			const result = await discoverSkills(skillsDir);
			const skill = result.skills.find((entry) => entry.name === name);
			if (skill === undefined) return { ok: false, error: `skill not found: ${name}` };
			const userPrefix = `${skillsDir.replace(/\\/g, "/")}/`;
			if (!skill.filePath.replace(/\\/g, "/").startsWith(userPrefix)) {
				return { ok: false, error: `"${name}" is a bundled skill — disable it instead of deleting` };
			}
			// A user skill shadowing a bundled one: deleting reveals the bundled
			// tier again — that is the documented override semantics (§13.7).
			await rm(join(skillsDir, name), { recursive: true, force: true });
			return { ok: true };
		},
		async install(content: string) {
			if (Buffer.byteLength(content, "utf8") > 256 * 1024) return { ok: false, error: "skill file exceeds 256 KiB" };
			const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
			if (match === null) return { ok: false, error: "missing YAML frontmatter" };
			const metadata = parse(match[1]) as unknown;
			if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))
				return { ok: false, error: "invalid frontmatter" };
			const name = (metadata as Record<string, unknown>).name;
			if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name))
				return { ok: false, error: "invalid skill name" };
			try {
				const description = (metadata as Record<string, unknown>).description;
				if (typeof description !== "string" || description.trim() === "")
					return { ok: false, error: "missing skill description" };
				parsePlatformSkill({ name, description, content } as Skill);
				const targetDir = join(skillsDir, name);
				await mkdir(targetDir, { recursive: true });
				const target = join(targetDir, "SKILL.md");
				try {
					await copyFile(target, `${target}.bak`);
				} catch {
					/* first install */
				}
				const temp = `${target}.tmp-${process.pid}`;
				await writeFile(temp, content, "utf8");
				await rename(temp, target);
				return { ok: true, name };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

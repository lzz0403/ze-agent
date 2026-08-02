/**
 * skills.ts — discovery of the user's tradecraft library (§13.7).
 *
 * Skills are the user's own tradecraft: ze-agent ships only the loading
 * mechanism and the format guide (packages/ze-agent/skills/README.md), never
 * pre-written content. The primary library lives at `~/.ze-agent/skills/` —
 * one directory per skill containing a `SKILL.md` (frontmatter `name` must
 * match the directory, `description` required).
 *
 * Discovery uses pi's `loadSourcedSkills` (via pi.ts, P0.3) so upstream
 * format drift surfaces in one place. Only `name` + `description` ever enter
 * prompts (progressive disclosure); bodies are pulled on demand via the
 * `load_skill` tool (F3, §13.6).
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../config.ts";
import { loadSourcedSkills, NodeExecutionEnv, type Skill, type SkillDiagnostic } from "./pi.ts";

/**
 * Windows workaround, applied OUTSIDE packages/agent (§13.1 rule 1): pi's
 * loadSkills computes ignore-matcher paths and entry names by string
 * operations assuming "/" separators, and NodeExecutionEnv returns
 * backslash paths (with `name` unset to the basename) on Windows — so
 * nothing matches on this platform. Node's fs accepts forward slashes
 * everywhere, so this env normalizes inputs to "/" and fixes up the
 * returned `path`/`name` fields before loadSkills sees them.
 */
class SlashNormalizingEnv extends NodeExecutionEnv {
	override async fileInfo(path: string, _abortSignal?: AbortSignal) {
		const result = await super.fileInfo(slashes(path));
		if (result.ok) return { ...result, value: fixInfo(result.value) };
		return result;
	}

	override async listDir(path: string, _abortSignal?: AbortSignal) {
		const result = await super.listDir(slashes(path));
		if (result.ok) return { ...result, value: result.value.map(fixInfo) };
		return result;
	}

	override async canonicalPath(path: string, _abortSignal?: AbortSignal) {
		const result = await super.canonicalPath(slashes(path));
		if (result.ok) return { ...result, value: slashes(result.value) };
		return result;
	}
}

function slashes(path: string): string {
	return path.replace(/\\/g, "/");
}

function fixInfo<T extends { name: string; path: string }>(info: T): T {
	const path = slashes(info.path);
	const name = path.slice(path.lastIndexOf("/") + 1);
	return { ...info, path, name };
}

/** The user-authored skill library: ~/.ze-agent/skills/ (§13.7). */
export function getUserSkillsDir(): string {
	return join(homedir(), CONFIG_DIR_NAME, "skills");
}

export type SkillSource = "user";

export interface DiscoveredSkills {
	readonly skills: readonly Skill[];
	readonly diagnostics: readonly (SkillDiagnostic & { source: SkillSource })[];
}

/**
 * Discover every skill under `skillsDir` (default: ~/.ze-agent/skills/).
 * A missing directory is not an error — the library is optional.
 */
export async function discoverUserSkills(skillsDir: string = getUserSkillsDir()): Promise<DiscoveredSkills> {
	const env = new SlashNormalizingEnv({ cwd: process.cwd() });
	const result = await loadSourcedSkills(env, [{ path: skillsDir, source: "user" as const }]);
	return {
		skills: result.skills.map(({ skill }) => skill),
		diagnostics: result.diagnostics,
	};
}

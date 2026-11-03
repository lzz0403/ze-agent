/**
 * skills.ts — discovery of the two-layer tradecraft library (§13.7).
 *
 * The library has two tiers: a bundled base embedded into the build artifacts
 * (packages/ze-agent/skills-bundled/, compiled into skills-embedded.ts by
 * scripts/build-skills.mjs so `bun compile` binaries stay self-contained) and
 * the user's own increment at `~/.ze-agent/skills/` — one directory per skill
 * containing a `SKILL.md` (frontmatter `name` must match the directory,
 * `description` required). A same-named user skill overrides the bundled one.
 *
 * The bundled tier is materialized to a cache directory (~/.ze-agent/
 * skills-bundled/, full overwrite on every discovery) because `load_skill`
 * and relative skill attachments need real on-disk paths.
 *
 * Discovery uses pi's `loadSourcedSkills` (via pi.ts, P0.3) so upstream
 * format drift surfaces in one place. Only `name` + `description` ever enter
 * prompts (progressive disclosure); bodies are pulled on demand via the
 * `load_skill` tool (F3, §13.6).
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { CONFIG_DIR_NAME } from "../config.ts";
import { loadSourcedSkills, NodeExecutionEnv, type Skill, type SkillDiagnostic } from "./pi.ts";
import { EMBEDDED_SKILLS } from "./skills-embedded.ts";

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

/**
 * Cache the bundled base skills are materialized to: ~/.ze-agent/
 * skills-bundled/. A cache, not user data — fully overwritten on every
 * discovery, never edited by hand.
 */
export function getBundledSkillsDir(): string {
	return join(dirname(getUserSkillsDir()), "skills-bundled");
}

/**
 * Materialize the embedded base skills onto disk so `load_skill` and
 * relative skill attachments can read real paths. Full overwrite: stale
 * files from older versions cannot linger.
 */
export async function syncBundledSkills(targetDir: string = getBundledSkillsDir()): Promise<void> {
	await mkdir(targetDir, { recursive: true });
	const expected = Object.keys(EMBEDDED_SKILLS);
	const expectedSet = new Set(expected);
	const prune = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const key = relative(targetDir, path).replace(/\\/g, "/");
			if (entry.isDirectory() && expected.some((name) => name.startsWith(`${key}/`))) {
				await prune(path);
			} else if (!entry.isFile() || !expectedSet.has(key)) {
				await rm(path, { recursive: true, force: true });
			}
		}
	};
	await prune(targetDir);
	for (const [key, content] of Object.entries(EMBEDDED_SKILLS)) {
		const path = join(targetDir, key);
		await mkdir(dirname(path), { recursive: true });
		const current = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (current === content) continue;
		const temp = `${path}.tmp-${process.pid}`;
		await writeFile(temp, content, "utf8");
		await rename(temp, path);
	}
}

export type SkillSource = "user" | "bundled";

export interface DiscoveredSkills {
	readonly skills: readonly Skill[];
	readonly diagnostics: readonly (SkillDiagnostic & { source: SkillSource })[];
}

const discoveryLocks = new Map<string, Promise<void>>();

/**
 * Discover the merged library: the bundled base (materialized to
 * `bundledDir` first) plus every user skill under `skillsDir` (default:
 * ~/.ze-agent/skills/). Missing directories are not errors. pi's
 * loadSourcedSkills does not dedupe across sources, so the same-named skill
 * is resolved here: bundled loads first, user second — the user wins.
 */
export async function discoverSkills(
	skillsDir: string = getUserSkillsDir(),
	bundledDir: string = getBundledSkillsDir(),
): Promise<DiscoveredSkills> {
	// UI reads and run launches can overlap. Keep cache replacement and loading
	// together so one discovery cannot remove files another is still reading.
	const key = slashes(resolve(bundledDir)).toLowerCase();
	const previous = discoveryLocks.get(key) ?? Promise.resolve();
	let release = () => {};
	const gate = new Promise<void>((done) => {
		release = done;
	});
	const tail = previous.then(() => gate);
	discoveryLocks.set(key, tail);
	await previous;
	try {
		await syncBundledSkills(bundledDir);
		const env = new SlashNormalizingEnv({ cwd: process.cwd() });
		const result = await loadSourcedSkills(env, [
			{ path: bundledDir, source: "bundled" as const },
			{ path: skillsDir, source: "user" as const },
		]);
		const byName = new Map<string, Skill>();
		for (const { skill } of result.skills) byName.set(skill.name, skill);
		return {
			skills: [...byName.values()],
			diagnostics: result.diagnostics,
		};
	} finally {
		release();
		if (discoveryLocks.get(key) === tail) discoveryLocks.delete(key);
	}
}

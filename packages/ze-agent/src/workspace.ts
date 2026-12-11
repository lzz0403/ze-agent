import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { QuestionDefinition, QuestionMetadata, QuestionState } from "./types.ts";

const QUESTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateQuestionId(id: string): void {
	if (!QUESTION_ID.test(id) || id === "." || id === "..") {
		throw new Error(`invalid question id: ${id}`);
	}
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	await rename(temporary, path);
}

async function readJson<T>(path: string): Promise<T> {
	return JSON.parse(await readFile(path, "utf8")) as T;
}

export class QuestionWorkspace {
	readonly root: string;
	readonly controlDir: string;
	readonly metadataPath: string;
	readonly statePath: string;
	readonly eventsPath: string;

	constructor(root: string) {
		this.root = resolve(root);
		this.controlDir = join(this.root, ".agent");
		this.metadataPath = join(this.controlDir, "question.json");
		this.statePath = join(this.controlDir, "state.json");
		this.eventsPath = join(this.controlDir, "events.jsonl");
	}

	static forQuestion(workspaceRoot: string, id: string): QuestionWorkspace {
		validateQuestionId(id);
		return new QuestionWorkspace(join(resolve(workspaceRoot), id));
	}

	async initialize(definition: QuestionDefinition): Promise<{ metadata: QuestionMetadata; state: QuestionState }> {
		validateQuestionId(definition.id);
		for (const directory of [
			this.root,
			this.controlDir,
			join(this.controlDir, "sessions"),
			join(this.root, "attachments"),
			join(this.root, "scripts"),
			join(this.root, "evidence"),
			join(this.root, "artifacts"),
		]) {
			await mkdir(directory, { recursive: true });
		}

		try {
			const metadata = await this.readMetadata();
			if (metadata.id !== definition.id) throw new Error(`workspace belongs to question ${metadata.id}`);
			return { metadata, state: await this.readState() };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}

		const now = new Date().toISOString();
		const metadata: QuestionMetadata = { ...definition, workspace: this.root, createdAt: now };
		const state: QuestionState = {
			id: definition.id,
			status: "created",
			revision: 0,
			createdAt: now,
			updatedAt: now,
			subagents: {},
			flags: [],
		};
		await writeJsonAtomic(this.metadataPath, metadata);
		await writeJsonAtomic(this.statePath, state);
		return { metadata, state };
	}

	readMetadata(): Promise<QuestionMetadata> {
		return readJson(this.metadataPath);
	}

	readState(): Promise<QuestionState> {
		return readJson(this.statePath);
	}

	writeState(state: QuestionState): Promise<void> {
		return writeJsonAtomic(this.statePath, state);
	}

	static async discover(workspaceRoot: string): Promise<QuestionWorkspace[]> {
		const root = resolve(workspaceRoot);
		try {
			const entries = await readdir(root, { withFileTypes: true });
			const workspaces: QuestionWorkspace[] = [];
			for (const entry of entries) {
				if (!entry.isDirectory() || !QUESTION_ID.test(entry.name)) continue;
				const candidate = QuestionWorkspace.forQuestion(root, entry.name);
				try {
					if ((await stat(candidate.metadataPath)).isFile()) workspaces.push(candidate);
				} catch {
					// A non-question directory under the root is ignored.
				}
			}
			return workspaces;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}
}

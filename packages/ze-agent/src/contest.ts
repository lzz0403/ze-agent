import { readFile } from "node:fs/promises";
import type { QuestionManager } from "./question-manager.ts";
import type { ContestPlatform, ContestQuestion } from "./types.ts";

export interface ContestRunResult {
	readonly questions: number;
	readonly completed: number;
	readonly failed: number;
	readonly submittedFlags: number;
}

export class ContestCoordinator {
	private readonly manager: QuestionManager;
	private readonly platform: ContestPlatform;
	private readonly maxConcurrentQuestions: number;

	constructor(options: { manager: QuestionManager; platform: ContestPlatform; maxConcurrentQuestions?: number }) {
		this.manager = options.manager;
		this.platform = options.platform;
		this.maxConcurrentQuestions = options.maxConcurrentQuestions ?? 3;
		if (!Number.isInteger(this.maxConcurrentQuestions) || this.maxConcurrentQuestions < 1) {
			throw new Error("maxConcurrentQuestions must be a positive integer");
		}
	}

	async synchronize() {
		const units = [];
		for (const question of await this.platform.listQuestions()) {
			units.push(
				await this.manager.create({
					id: question.id,
					title: question.title,
					description: question.description,
					...(question.category === undefined ? {} : { category: question.category }),
					...(question.target === undefined ? {} : { target: question.target }),
					metadata: { ...question.metadata, remoteId: question.remoteId },
				}),
			);
		}
		return units;
	}

	async run(): Promise<ContestRunResult> {
		const synchronized = await this.synchronize();
		const queue = synchronized.filter(
			(unit) => unit.getState().status !== "completed" && unit.getState().status !== "running",
		);
		let cursor = 0;
		const workers = Array.from({ length: Math.min(this.maxConcurrentQuestions, queue.length) }, async () => {
			while (cursor < queue.length) {
				const unit = queue[cursor++];
				if (unit === undefined) return;
				try {
					await unit.start();
				} catch {
					// QuestionUnit persisted the failure; other questions continue.
				}
			}
		});
		await Promise.all(workers);

		let submittedFlags = 0;
		for (const unit of synchronized) {
			const remoteId = unit.metadata.metadata?.remoteId;
			if (typeof remoteId !== "string") continue;
			for (const flag of unit.getState().flags) {
				if (flag.status !== "verified") continue;
				const result = await this.platform.submitFlag(remoteId, flag.value);
				await unit.markFlagSubmitted(flag.value, result.accepted, result.message);
				if (result.accepted) submittedFlags++;
			}
		}

		const states = synchronized.map((unit) => unit.getState());
		return {
			questions: states.length,
			completed: states.filter((state) => state.status === "completed").length,
			failed: states.filter((state) => state.status === "failed").length,
			submittedFlags,
		};
	}
}

interface ContestManifest {
	readonly questions: readonly ContestQuestion[];
}

export class ManifestContestPlatform implements ContestPlatform {
	private readonly questions: readonly ContestQuestion[];
	private readonly submissions: { remoteId: string; flag: string }[] = [];

	constructor(questions: readonly ContestQuestion[]) {
		this.questions = questions;
	}

	static async fromFile(path: string): Promise<ManifestContestPlatform> {
		const manifest = JSON.parse(await readFile(path, "utf8")) as ContestManifest;
		if (!Array.isArray(manifest.questions)) throw new Error("contest manifest requires a questions array");
		return new ManifestContestPlatform(manifest.questions);
	}

	async listQuestions(): Promise<readonly ContestQuestion[]> {
		return this.questions;
	}

	async submitFlag(remoteId: string, flag: string): Promise<{ accepted: boolean; message?: string }> {
		this.submissions.push({ remoteId, flag });
		return { accepted: true, message: "recorded by manifest platform" };
	}

	getSubmissions(): readonly { remoteId: string; flag: string }[] {
		return this.submissions;
	}
}

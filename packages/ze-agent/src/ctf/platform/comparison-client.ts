import type {
	PlatformApiClient,
	PlatformExerciseDetail,
	PlatformExerciseSummary,
	PlatformMatchInfo,
	PlatformNotice,
	PlatformNoticeDetail,
	PlatformOverview,
} from "./types.ts";

function stable(value: unknown): string {
	return JSON.stringify(value);
}

/** Display-only adapter extras are absent from generic skill clients — exclude them from shadow diffs. */
function comparable(detail: PlatformExerciseDetail): unknown {
	const { score: _score, difficulty: _difficulty, ...rest } = detail;
	return rest;
}

function unsupported(name: string): never {
	throw new Error(`primary platform client does not support ${name}`);
}

export class ComparingPlatformClient implements PlatformApiClient {
	readonly problems: string[] = [];
	private readonly primary: PlatformApiClient;
	private readonly shadow: PlatformApiClient;

	constructor(primary: PlatformApiClient, shadow: PlatformApiClient) {
		this.primary = primary;
		this.shadow = shadow;
	}

	private compare(label: string, primary: unknown, shadow: unknown): void {
		if (stable(primary) !== stable(shadow))
			this.problems.push(`${label} differs: legacy=${JSON.stringify(primary)} generic=${JSON.stringify(shadow)}`);
	}

	async listExercises(): Promise<PlatformExerciseSummary[]> {
		const primary = await this.primary.listExercises();
		try {
			this.compare("exercise list", primary, await this.shadow.listExercises());
		} catch (error) {
			this.problems.push(`exercise list shadow failed: ${String(error)}`);
		}
		return primary;
	}

	async exercise(exerciseId: number): Promise<PlatformExerciseDetail> {
		const primary = await this.primary.exercise(exerciseId);
		try {
			this.compare(
				`exercise ${exerciseId}`,
				comparable(primary),
				comparable(await this.shadow.exercise(exerciseId)),
			);
		} catch (error) {
			this.problems.push(`exercise ${exerciseId} shadow failed: ${String(error)}`);
		}
		return primary;
	}

	async buildEnvironment(exerciseId: number): Promise<void> {
		await this.primary.buildEnvironment(exerciseId);
	}

	async recoverEnvironment(exerciseId: number): Promise<void> {
		if (this.primary.recoverEnvironment === undefined) unsupported("recoverEnvironment");
		await this.primary.recoverEnvironment(exerciseId);
	}

	async matchInfo(): Promise<PlatformMatchInfo> {
		if (this.primary.matchInfo === undefined) unsupported("matchInfo");
		return this.primary.matchInfo();
	}

	async overview(): Promise<PlatformOverview> {
		if (this.primary.overview === undefined) unsupported("overview");
		return this.primary.overview();
	}

	async noticeDetail(id: number): Promise<PlatformNoticeDetail> {
		if (this.primary.noticeDetail === undefined) unsupported("noticeDetail");
		return this.primary.noticeDetail(id);
	}

	async notices(): Promise<PlatformNotice[]> {
		const primary = await this.primary.notices();
		try {
			this.compare("notices", primary, await this.shadow.notices());
		} catch (error) {
			this.problems.push(`notices shadow failed: ${String(error)}`);
		}
		return primary;
	}

	async submitFlag(exerciseId: number, candidate: string) {
		return this.primary.submitFlag(exerciseId, candidate);
	}
}

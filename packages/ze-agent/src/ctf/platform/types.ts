import type { ChallengeCategory } from "../challenge.ts";

export interface PlatformApiConfig {
	readonly baseUrl: string;
	readonly benchmarkToken: string;
}

export type PlatformContainerStatus = "pending" | "available" | "stop_pending" | "stopped";

export interface PlatformExerciseSummary {
	readonly id: string;
	readonly name: string;
	readonly categoryName: string;
	readonly category: ChallengeCategory;
	readonly description: string;
	readonly difficulty: string;
	readonly level: number;
	readonly totalScore: number;
	readonly flagCount: number;
	readonly correctFlagCount: number;
	readonly isOpen: boolean;
	readonly hasSolved: boolean;
	readonly containerStatus: PlatformContainerStatus;
	readonly containerAddresses: readonly string[];
}

export interface PlatformStartResult {
	readonly exerciseId: string;
	readonly containerAddresses: readonly string[];
}

export interface PlatformSubmitResult {
	readonly accepted: boolean;
	readonly awarded: number;
	readonly cumulativeScore: number;
	readonly correctFlagCount: number;
	readonly totalFlagCount: number;
	readonly matchedFlagIndex?: number;
	readonly duplicate?: boolean;
	readonly message?: string;
}

export type PlatformExerciseStatus =
	| "discovered"
	| "preparing"
	| "running"
	| "paused"
	| "closed"
	| "solved"
	| "exhausted"
	| "error";
export type PlatformSolverStage = "focused" | "forest";
export interface PlatformRunAttempt {
	readonly runID: string;
	readonly stage: PlatformSolverStage;
	readonly startedAt: number;
	readonly finishedAt?: number;
	readonly end?: string;
}
export interface PlatformSubmission {
	readonly recordId: string;
	readonly candidateHash: string;
	readonly submittedAt: number;
	readonly accepted: boolean;
	readonly awarded?: number;
	readonly matchedFlagIndex?: number;
	readonly message?: string;
}
export interface PlatformExerciseState {
	readonly exerciseId: string;
	readonly category: ChallengeCategory;
	readonly categoryName: string;
	readonly name: string;
	readonly description: string;
	readonly difficulty: string;
	readonly level: number;
	readonly totalScore: number;
	readonly flagCount: number;
	readonly correctFlagCount: number;
	readonly containerStatus: PlatformContainerStatus;
	readonly containerAddresses: readonly string[];
	readonly status: PlatformExerciseStatus;
	readonly runID?: string;
	readonly submissions: readonly PlatformSubmission[];
	readonly acceptedFlagHashes: readonly string[];
	readonly lastError?: string;
	readonly solverStage: PlatformSolverStage;
	readonly runHistory: readonly PlatformRunAttempt[];
	readonly detailHash?: string;
	readonly hint?: string;
	readonly hintRequestedAt?: number;
}
export type PlatformCoordinatorEventType =
	| "exercise-discovered"
	| "challenge-update"
	| "hint"
	| "run-started"
	| "fallback"
	| "solved"
	| "error";
export interface PlatformCoordinatorEvent {
	readonly id: string;
	readonly type: PlatformCoordinatorEventType;
	readonly at: number;
	readonly message: string;
	readonly exerciseId?: string;
	readonly runID?: string;
}
export interface PlatformCoordinatorState {
	readonly version: 3;
	readonly baseUrl: string;
	readonly modelRoute: "default" | "gateway";
	readonly running: boolean;
	readonly startedAt?: number;
	readonly lastSyncedAt?: number;
	readonly exercises: Readonly<Record<string, PlatformExerciseState>>;
	readonly events: readonly PlatformCoordinatorEvent[];
}

export interface PlatformApiClient {
	listExercises(): Promise<PlatformExerciseSummary[]>;
	startExercise(exerciseId: string): Promise<PlatformStartResult>;
	requestHint(exerciseId: string): Promise<string | undefined>;
	submitFlag(exerciseId: string, candidate: string): Promise<PlatformSubmitResult>;
	closeExercise(exerciseId: string): Promise<void>;
}

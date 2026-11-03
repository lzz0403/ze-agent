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
	readonly attachmentUrls?: readonly string[];
	readonly runnableWithoutContainer?: boolean;
}

export interface PlatformStartResult {
	readonly exerciseId: string;
	readonly containerAddresses: readonly string[];
}

export interface PlatformCloseResult {
	readonly exerciseId: string;
	readonly closed: boolean;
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
	| "waiting"
	| "running"
	| "paused"
	| "closed"
	| "solved"
	| "exhausted"
	| "error";
export type PlatformSolverStage = "focused" | "hero" | "forest" | "solo-hero";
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
	readonly submittedFlagHash?: string;
	readonly submittedFormat?: "content" | "wrapped" | "as-is";
	readonly submittedAt: number;
	readonly accepted: boolean;
	readonly source?: "agent" | "manual";
	readonly awarded?: number;
	readonly matchedFlagIndex?: number;
	readonly message?: string;
}
export interface PlatformPendingSubmission {
	readonly candidateFlag: string;
	readonly submittedFlag?: string;
	readonly submittedFormat?: "content" | "wrapped" | "as-is";
	readonly recordId: string;
	readonly failedAt: number;
	readonly error: string;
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
	readonly attachmentUrls?: readonly string[];
	readonly runnableWithoutContainer?: boolean;
	readonly status: PlatformExerciseStatus;
	readonly runID?: string;
	readonly submissions: readonly PlatformSubmission[];
	readonly pendingSubmission?: PlatformPendingSubmission;
	readonly acceptedFlagHashes: readonly string[];
	readonly lastError?: string;
	readonly solverStage: PlatformSolverStage;
	readonly runHistory: readonly PlatformRunAttempt[];
	readonly detailHash?: string;
	readonly hint?: string;
	readonly hintRequestedAt?: number;
	readonly retryAt?: number;
	readonly retryCount?: number;
	readonly retryKind?: "capacity" | "transient";
	readonly awaitingWriteupSince?: number;
	readonly containerCloseRequestedAt?: number;
	readonly directive?: string;
	readonly pausedByCoordinator?: boolean;
}
export type PlatformCoordinatorEventType =
	| "exercise-discovered"
	| "challenge-update"
	| "waiting"
	| "container"
	| "operator"
	| "coordinator"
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
	readonly version: 4;
	readonly baseUrl: string;
	readonly provider: "tsec" | "slab-match";
	/** Optional operator-selected source directory; omitted uses each run's isolated workspace. */
	readonly workdir?: string;
	readonly modelRoute: "default" | "gateway";
	readonly maxConcurrentExercises: number;
	readonly running: boolean;
	readonly startedAt?: number;
	readonly lastSyncedAt?: number;
	readonly globalDirective?: string;
	readonly exercises: Readonly<Record<string, PlatformExerciseState>>;
	readonly events: readonly PlatformCoordinatorEvent[];
}

export interface PlatformApiClient {
	listExercises(): Promise<PlatformExerciseSummary[]>;
	startExercise(exerciseId: string): Promise<PlatformStartResult>;
	requestHint(exerciseId: string): Promise<string | undefined>;
	submitFlag(exerciseId: string, candidate: string): Promise<PlatformSubmitResult>;
	closeExercise(exerciseId: string): Promise<PlatformCloseResult>;
}

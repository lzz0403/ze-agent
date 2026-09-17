import type { ChallengeCategory } from "../challenge.ts";

export interface PlatformApiConfig {
	readonly serverHost: string;
	readonly accessKey: string;
}

export interface PlatformAttachment {
	readonly name: string;
	readonly url: string;
	readonly extension?: string;
}
export interface PlatformEndpointUser {
	readonly username: string;
	readonly password: string;
}
export interface PlatformPortMapping {
	readonly type?: string;
	readonly port: string;
	readonly proxy: string;
}
export interface PlatformEndpoint {
	readonly exposeIps: readonly string[];
	readonly ports: readonly string[];
	readonly users: readonly PlatformEndpointUser[];
	readonly portMappings: readonly PlatformPortMapping[];
	readonly proxyIps: readonly string[];
	readonly isProxy: boolean;
	readonly expireTime?: number;
}
export interface PlatformExerciseSummary {
	readonly id: number;
	readonly name: string;
	readonly categoryName: string;
	readonly category: ChallengeCategory;
	readonly isOpen: boolean;
	readonly hasSolved: boolean;
}
export interface PlatformExerciseDetail {
	readonly id: number;
	readonly name: string;
	readonly description: string;
	readonly hasSolved: boolean;
	readonly attachments: readonly PlatformAttachment[];
	readonly endpoints: readonly PlatformEndpoint[];
	readonly isNeedInit: boolean;
	readonly isNeedCheck: boolean;
	/** Display-only fields surfaced by the fixed platform API. */
	readonly score?: string;
	readonly difficulty?: string;
}
export interface PlatformNotice {
	readonly id: number;
	readonly title: string;
	readonly content: string;
	readonly createdTime?: number;
}
export interface PlatformNoticeDetail extends PlatformNotice {
	readonly files: readonly PlatformAttachment[];
	readonly url?: string;
}
/** 竞赛注意事项和竞赛规则 (GET /match/notice/match-info). */
export interface PlatformMatchInfo {
	readonly note: string;
	readonly rule: string;
}
/** 得分与排名 (GET /answer-panel/overview). */
export interface PlatformOverview {
	readonly stagePoint: number;
	readonly stageRank: number;
}
export type PlatformExerciseStatus =
	| "discovered"
	| "preparing"
	| "running"
	| "paused"
	| "closed"
	| "awaiting-review"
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
export interface PlatformFlagReview {
	readonly source: "pending" | "terminal";
	readonly recordId: string;
	readonly candidateHash: string;
	readonly requestedAt: number;
}
export interface PlatformSubmission {
	readonly recordId: string;
	readonly candidateHash: string;
	readonly submittedAt: number;
	readonly accepted: boolean;
	readonly message?: string;
}
export interface PlatformExerciseState {
	readonly exerciseId: number;
	readonly category: ChallengeCategory;
	readonly categoryName: string;
	readonly name: string;
	readonly status: PlatformExerciseStatus;
	readonly runID?: string;
	readonly submissions: readonly PlatformSubmission[];
	readonly acceptedFlagHash?: string;
	readonly lastError?: string;
	readonly remainingAttempts?: number;
	readonly review?: PlatformFlagReview;
	readonly solverStage: PlatformSolverStage;
	readonly runHistory: readonly PlatformRunAttempt[];
	readonly descriptionHash?: string;
	readonly lastHintAt?: number;
}
export type PlatformCoordinatorEventType =
	| "exercise-discovered"
	| "notice"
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
	readonly exerciseId?: number;
	readonly runID?: string;
}
export interface PlatformCoordinatorState {
	readonly version: 2;
	readonly serverHost: string;
	readonly running: boolean;
	readonly startedAt?: number;
	readonly lastSyncedAt?: number;
	readonly notices: readonly PlatformNotice[];
	readonly exercises: Readonly<Record<string, PlatformExerciseState>>;
	readonly events: readonly PlatformCoordinatorEvent[];
	readonly matchInfo?: PlatformMatchInfo;
}

export interface PlatformApiClient {
	listExercises(): Promise<PlatformExerciseSummary[]>;
	exercise(exerciseId: number): Promise<PlatformExerciseDetail>;
	buildEnvironment(exerciseId: number): Promise<void>;
	notices(): Promise<PlatformNotice[]>;
	submitFlag(
		exerciseId: number,
		candidate: string,
	): Promise<{ accepted: boolean; message?: string; remainingAttempts?: number }>;
	matchInfo(): Promise<PlatformMatchInfo>;
	overview(): Promise<PlatformOverview>;
	noticeDetail(id: number): Promise<PlatformNoticeDetail>;
	recoverEnvironment(exerciseId: number): Promise<void>;
}

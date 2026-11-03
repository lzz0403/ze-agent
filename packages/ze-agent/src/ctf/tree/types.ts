/**
 * types.ts — the §10 data model plus §4.2 record model and §9 budgets.
 *
 * Pure types and constants only: no pi imports, no runtime dependencies.
 * Everything here is serializable — the orchestrator state (Forest) and every
 * tree blackboard can be persisted to JSON and restored losslessly.
 */

// ---------------------------------------------------------------------------
// Blackboard record model (§4.2)
// ---------------------------------------------------------------------------

/** Agent IDs, root first, self last. The full chain from the tree's root. */
export type Lineage = readonly string[];

export type RecordKind =
	| "observation" // concrete thing an agent saw (local | remote | artifact | tool)
	| "claim" // belief: statement, status, evidence refs, assumptions
	| "idea" // proposed next step: title, prompt, fingerprint, status
	| "exhaustion" // agent -> parent: blockedAt, progress, missing, tried
	| "flag" // candidate flag with remote proof fields
	| "tool-evidence" // orchestrator-captured tool input/output digest
	| "fact" // structured, evidence-backed fact promoted to the global registry
	| "note"; // free-form, low-priority

export interface BlackboardRecord {
	readonly id: string;
	readonly tree: string; // root agent ID
	readonly lineage: Lineage;
	readonly author: string; // agent ID ("main" for main-agent records)
	readonly kind: RecordKind;
	readonly ts: number;
	readonly refs: readonly string[];
	readonly payload: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Kind-specific payloads (§4.2)
// ---------------------------------------------------------------------------

export type IdeaStatus = "alive" | "dead";

export interface IdeaDeath {
	readonly reason: string;
	readonly evidence: readonly string[]; // record IDs: child deaths + exhaustion reports
	readonly at: number;
}

export interface IdeaRevival {
	readonly reason: string;
	readonly by: "user"; // revival only ever comes from an explicit user action (§5.6)
	readonly at: number;
}

/** payload of an "idea" record. */
export interface IdeaPayload {
	readonly title: string;
	readonly prompt: string;
	/** HERO-GoT: observable prediction attached to this step. */
	readonly expectedObservation?: string;
	readonly fingerprint: string; // normalizeIdeaKey(title + prompt), per-tree dedup
	readonly parentStep: string; // the step this idea extends; must be the author's own step (§2.3)
	readonly status: IdeaStatus;
	readonly death?: IdeaDeath;
	readonly revival?: IdeaRevival;
}

/** payload of an "exhaustion" record. All four fields are mandatory (§5.1). */
export interface ExhaustionPayload {
	readonly blockedAt: string; // where the agent is stuck
	readonly progress: string; // how far it got
	readonly missing: string; // what plausibly remains that could unblock the chain
	readonly tried: readonly { readonly idea: string; readonly result: string }[];
}

/** payload of a "claim" record. */
export interface ClaimPayload {
	readonly statement: string;
	readonly status: "proposed" | "supported" | "verified" | "refuted";
	readonly evidence?: readonly string[];
	readonly assumptions?: readonly string[];
}

/** payload of an "observation" record. */
export interface ObservationPayload {
	readonly summary: string;
	readonly source: "local" | "remote" | "artifact" | "tool";
	readonly target?: string;
}

/** payload of a "flag" record — local or remote proof (§6). */
export interface FlagPayload {
	readonly status: "candidate";
	readonly source: "local" | "remote";
	readonly target?: string;
	readonly command: string; // the executed command
	readonly candidateFlag: string;
	readonly observation?: string; // nested flag evidence; must agree with candidateFlag
	/** F13 multi-slot mode: the flag1..flagN slot this candidate claims. */
	readonly slot?: string;
	/** F14 soft context (never gate-checked): where/how the flag was earned. */
	readonly port?: string;
	readonly service?: string;
	readonly vuln?: string;
}

export interface ToolEvidencePayload {
	readonly tool: string;
	readonly input: string;
	readonly outputPreview: string;
	readonly outputSha256: string;
	readonly isError: boolean;
	readonly fullOutputPath?: string;
	readonly runID?: string;
	readonly exerciseId?: string;
}

export interface FlagVerification {
	readonly recordId: string;
	readonly tree: string;
	readonly status: "passed" | "failed";
	readonly reason?: string;
	readonly at: number;
}

export type SharedFactType =
	| "asset"
	| "service"
	| "finding"
	| "access"
	| "route"
	| "credential"
	| "session"
	| "foothold";

export interface SharedFactPayload {
	readonly factType: SharedFactType;
	readonly subject: string;
	readonly asset?: string;
	readonly address?: string;
	readonly assetType?: "host" | "domain" | "url" | "network" | "application";
	readonly port?: number;
	readonly protocol?: "tcp" | "udp" | "http" | "https" | "other";
	readonly service?: string;
	readonly version?: string;
	readonly title?: string;
	readonly category?: string;
	readonly status?: "observed" | "suspected" | "confirmed" | "exploited";
	readonly severity?: "info" | "low" | "medium" | "high" | "critical";
	readonly level?: "user" | "admin" | "root" | "system";
	readonly method?: string;
	readonly from?: string;
	readonly to?: string;
	readonly relation?: "reachable" | "resolves-to" | "hosts" | "proxies-to" | "trusts";
	readonly principal?: string;
	readonly secretType?: "password" | "hash" | "token" | "key" | "certificate" | "other";
	/** Artifact/vault reference only; raw secrets are forbidden in shared facts. */
	readonly secretRef?: string;
	readonly credentialStatus?: "unknown" | "valid" | "invalid" | "rotated";
	readonly sessionType?: "shell" | "ssh" | "web" | "api" | "database" | "vpn" | "other";
	readonly endpoint?: string;
	readonly credentialId?: string;
	readonly sessionStatus?: "active" | "expired" | "closed";
	/** A session/artifact handle, never a raw command or secret. */
	readonly sessionId?: string;
	readonly executionRef?: string;
	readonly persistence?: "ephemeral" | "reusable" | "persistent";
	readonly footholdStatus?: "established" | "verified" | "lost" | "closed";
}

export interface SharedFactSource {
	readonly tree: string;
	readonly recordId: string;
	readonly lineage: Lineage;
	readonly ts: number;
	readonly refs?: readonly string[];
}

export interface SharedFact {
	readonly key: string;
	readonly tree: string;
	readonly recordId: string;
	readonly lineage: Lineage;
	readonly ts: number;
	readonly refs?: readonly string[];
	readonly payload: SharedFactPayload;
	/** Independent tree attestations for this content-deduplicated fact. */
	readonly sources?: readonly SharedFactSource[];
}

export interface AssetGraphNode {
	readonly id: string;
	readonly kind: "asset" | "service" | "finding" | "access" | "credential" | "session" | "foothold";
	readonly label: string;
	readonly factKeys: readonly string[];
	readonly data: Record<string, string | number>;
}

export interface AssetGraphEdge {
	readonly id: string;
	readonly from: string;
	readonly to: string;
	readonly relation: string;
	readonly factKey: string;
}

export interface AssetGraph {
	readonly nodes: readonly AssetGraphNode[];
	readonly edges: readonly AssetGraphEdge[];
	readonly inventory: readonly AssetInventoryEntry[];
}

export interface AssetInventoryService {
	readonly id: string;
	readonly port?: number;
	readonly protocol?: NonNullable<SharedFactPayload["protocol"]>;
	readonly service: string;
	readonly version?: string;
}

export interface AssetInventoryFoothold {
	readonly id: string;
	readonly method: string;
	readonly level?: NonNullable<SharedFactPayload["level"]>;
	readonly persistence: NonNullable<SharedFactPayload["persistence"]>;
	readonly status: NonNullable<SharedFactPayload["footholdStatus"]>;
	readonly endpoint?: string;
	readonly sessionId?: string;
	readonly executionRef?: string;
}

export interface AssetInventoryEntry {
	readonly id: string;
	readonly address: string;
	readonly assetType?: NonNullable<SharedFactPayload["assetType"]>;
	readonly services: readonly AssetInventoryService[];
	readonly footholds: readonly AssetInventoryFoothold[];
	readonly reachableFrom: readonly string[];
	readonly reaches: readonly string[];
}

// ---------------------------------------------------------------------------
// Orchestrator state (§10)
// ---------------------------------------------------------------------------

export type AgentState = "active" | "waiting" | "dead" | "failed";

export interface TreeAgent {
	readonly id: string;
	readonly tree: string;
	readonly lineage: Lineage;
	readonly parent?: string;
	readonly ideaRecord: string; // blackboard record this agent was spawned for
	readonly sessionFile?: string; // path to the agent's JSONL harness session
	readonly children: readonly string[];
	readonly refills: number;
	readonly respawns: number;
	readonly consecutiveFailures: number;
	readonly state: AgentState;
	readonly lastTurnAt: number;
}

export interface Tree {
	readonly root: string;
	readonly seedIdea: string; // seed idea record ID
	readonly agents: Record<string, TreeAgent>;
	readonly records: Record<string, BlackboardRecord>;
	readonly dead: boolean;
	/**
	 * Set by the patrol when it files a dead tree away (§3.1, §16/F4): the
	 * blackboard flips read-only — no wakes, no new children, no further
	 * patrol attention beyond the digest's archived list. Only a user
	 * revival of the seed idea un-archives (§5.6). Undefined means active.
	 */
	readonly archived?: boolean;
}

/**
 * A main-agent seed proposal (§3.1): a concrete first probe with a rationale,
 * an expected observation, and a priority (higher = more promising). The top
 * `maxTrees` unique proposals win; the rest are kept on the run record as
 * `Forest.leftoverSeeds` for later planting decisions.
 */
export interface SeedProposal {
	readonly title: string;
	readonly prompt: string;
	readonly rationale: string;
	readonly expectedObservation: string;
	readonly priority: number;
}

/** Evidence-linked, run-level hypothesis. Assessments remain agent reports, not verified ground truth. */
export interface HeroHypothesis {
	readonly id: string;
	readonly title: string;
	readonly rationale: string;
	readonly expectedObservation: string;
	readonly priority: number;
	readonly tree: string;
	readonly status: "untested" | "supported" | "refuted" | "inconclusive";
	readonly actualObservation?: string;
	readonly evidenceRefs?: readonly string[];
	readonly assessedBy?: string;
	readonly updatedAt: number;
}

export interface HeroState {
	readonly hypotheses: readonly HeroHypothesis[];
	/** Increments on evidence-linked hypothesis updates and newly shared failures. */
	readonly revision: number;
}

/**
 * §14.9/F12: a flag candidate that passed the deterministic gate and now
 * waits on the operator. Nothing halts until `confirmFlag` lands.
 */
export interface PendingFlag {
	readonly recordId: string; // the blackboard flag record carrying the candidate
	readonly tree: string; // root agent ID of the tree carrying the record
	readonly candidateFlag: string;
	readonly command: string; // the claimed proof command, for the operator's re-check
	readonly runID?: string;
	readonly exerciseId?: string;
	/** F13 multi-slot mode: the flag1..flagN slot the candidate declares (if any). */
	readonly slot?: string;
	/** F14 soft context for the operator and the digest's claimed-surface list. */
	readonly target?: string;
	readonly port?: string;
	readonly service?: string;
	readonly vuln?: string;
	readonly at: number;
}

/** §14.9/F12: an operator-rejected candidate; the same string never pends again. */
export interface RejectedFlag {
	readonly recordId: string;
	readonly candidateFlag: string;
	readonly reason: string;
	readonly at: number;
}

/**
 * F13/F14 multi-slot mode: one operator-CONFIRMED slot. Slots live in a
 * PER-TREE namespace (F14 方案 A): uniqueness is (tree, slot) — every tree
 * fills its own flag1..flagN, one confirmation fills one slot in the
 * candidate's tree and the run keeps going; only every tree complete (and
 * the operator queue drained) halts the run.
 */
export interface FlagSlot {
	readonly slot: string; // flag1..flagN within the tree's namespace
	readonly flag: string;
	readonly tree: string; // root agent ID of the tree that submitted the flag
	readonly recordId: string; // the blackboard flag record that was confirmed
	readonly runID?: string;
	readonly exerciseId?: string;
	/** F14 soft context carried over from the candidate (for the digest/UI). */
	readonly target?: string;
	readonly port?: string;
	readonly service?: string;
	readonly vuln?: string;
	readonly at: number;
}

export interface OperatorDirection {
	readonly id: string;
	readonly text: string;
	readonly tree?: string;
	readonly agent?: string;
	readonly mainOnly?: boolean;
	readonly at: number;
	/** Set after the main agent has used this direction for one reseeding pass. */
	readonly seededAt?: number;
}

export type HardWallKind = "target-unreachable" | "uniform-error" | "global-waf";

export interface HardWallState {
	readonly signature: string;
	readonly kind: HardWallKind;
	readonly asset: string;
	readonly trees: readonly string[];
	readonly detectedAt: number;
	readonly status: "active" | "continued" | "steered" | "aborted";
	readonly direction?: string;
}

export interface CredentialEntity {
	readonly id: string;
	readonly tree: string;
	readonly recordId: string;
	readonly principal: string;
	readonly asset?: string;
	readonly secretType: NonNullable<SharedFactPayload["secretType"]>;
	readonly secretRef: string;
	readonly status: NonNullable<SharedFactPayload["credentialStatus"]>;
	readonly refs: readonly string[];
	readonly ts: number;
}

export interface SessionEntity {
	readonly id: string;
	readonly tree: string;
	readonly recordId: string;
	readonly asset: string;
	readonly sessionType: NonNullable<SharedFactPayload["sessionType"]>;
	readonly endpoint?: string;
	readonly principal?: string;
	readonly credentialId?: string;
	readonly status: NonNullable<SharedFactPayload["sessionStatus"]>;
	readonly refs: readonly string[];
	readonly ts: number;
}

/** Latest evidence-backed state for one reusable entry point into a target. */
export interface FootholdEntity {
	readonly id: string;
	readonly tree: string;
	readonly recordId: string;
	readonly asset: string;
	readonly method: string;
	readonly level?: NonNullable<SharedFactPayload["level"]>;
	readonly persistence: NonNullable<SharedFactPayload["persistence"]>;
	readonly status: NonNullable<SharedFactPayload["footholdStatus"]>;
	readonly endpoint?: string;
	readonly sessionId?: string;
	readonly credentialId?: string;
	readonly executionRef?: string;
	readonly refs: readonly string[];
	readonly ts: number;
}

export type CampaignPhase =
	| "seeding"
	| "running"
	| "paused-operator"
	| "paused-hard-wall"
	| "awaiting-operator"
	| "terminal"
	| "finished"
	| "aborted";

export interface CampaignState {
	readonly phase: CampaignPhase;
	readonly changedAt: number;
	readonly reason?: string;
}

export interface PlatformCompletion {
	readonly exerciseId: string;
	readonly acceptedAt: number;
	readonly correctFlagCount: number;
	readonly totalFlagCount: number;
	readonly recordId?: string;
	readonly matchedFlagIndex?: number;
}

export interface Forest {
	readonly runID: string;
	readonly trees: Record<string, Tree>;
	readonly budgets: Budgets;
	/** The solo-to-HERO run stage; absent for legacy orchestration modes. */
	readonly solverStage?: "solo" | "hero";
	readonly primarySolverRoot?: string;
	readonly flag?: string;
	/**
	 * F25: the run's flag-slot mode as launched (absent/1 = single slot, N>1 =
	 * fixed per-tree slots, 0 = auto open-ended). Persisted so the flag queue
	 * of an ENDED run still renders its real slot mode.
	 */
	readonly flagCount?: number;
	/** Epoch ms when the run was created (F12 run timing; absent on older runs). */
	readonly startedAt?: number;
	/** Epoch ms when runForest ended (flag/finished/aborted); written once, never overwritten. */
	readonly finishedAt?: number;
	/** Seeds that lost the §3.1 priority truncation, kept for later planting. */
	readonly leftoverSeeds?: readonly SeedProposal[];
	readonly hero?: HeroState;
	/** §14.9/F12: gate-passed candidates awaiting operator confirmation. */
	readonly pendingFlags?: readonly PendingFlag[];
	/** §14.9/F12: operator-rejected candidates (rejection sticks to the string). */
	readonly rejectedFlags?: readonly RejectedFlag[];
	/** F13/F14 multi-slot mode: operator-confirmed flag slots (per-tree flag1..flagN). */
	readonly flagSlots?: readonly FlagSlot[];
	/** Evidence-backed cross-tree facts; free-form reasoning never enters this registry. */
	readonly sharedFacts?: readonly SharedFact[];
	/** Explicit operator steering; unlike model reasoning this is intentionally broadcast. */
	readonly directions?: readonly OperatorDirection[];
	/** Deterministic environmental blockers and their operator resolutions. */
	readonly hardWalls?: readonly HardWallState[];
	/** Deterministic proof-gate results, separate from candidates and operator decisions. */
	readonly flagVerifications?: readonly FlagVerification[];
	readonly credentials?: readonly CredentialEntity[];
	readonly sessions?: readonly SessionEntity[];
	/** Reusable, evidence-backed target entry points, latest state per subject. */
	readonly footholds?: readonly FootholdEntity[];
	/** Authoritative platform completion, recorded only after its target container has stopped. */
	readonly platformCompletion?: PlatformCompletion;
	readonly campaign?: CampaignState;
}

// ---------------------------------------------------------------------------
// Budgets (§9)
// ---------------------------------------------------------------------------

export interface Budgets {
	readonly maxTrees: number; // seed trees (plus later plantings count too)
	readonly maxDepth: number; // max lineage length in a tree
	readonly maxNodesPerTree: number; // agents per tree
	readonly maxTotalNodes: number; // agents across the forest
	readonly maxIdeasPerTurn: number; // decomposition fan-out per agent turn
	readonly maxRefillsPerIdea: number; // refill questions per idea before forced death
	readonly maxConcurrentAgents: number; // agent turns running at once across the forest
	readonly agentTurnTimeoutSec: number; // per-turn timeout; a timeout is execution failure
	readonly maxAgentRespawns: number; // harness respawns for infrastructure failures
	readonly maxConsecutiveAgentFailures: number; // failed turns before the wake circuit opens
	readonly patrolIntervalSec: number; // main agent patrol cadence
	readonly mainReconTimeoutSec: number; // F11 DEPRECATED: kept for config compatibility; Scout is capability-bounded (tool calls + per-command cap), no wall-clock cutoff
	readonly mainReconMaxToolCalls: number; // F11 maximum Scout tool executions
	readonly mainReconCommandTimeoutSec: number; // F11 maximum one Scout bash execution
	readonly mainRouteTimeoutSec: number; // F11 DEPRECATED: kept for config compatibility; the Router turn is submit-only and ends when it submits
}

export const DEFAULT_BUDGETS: Budgets = {
	maxTrees: 6,
	maxDepth: 5,
	maxNodesPerTree: 16,
	maxTotalNodes: 48,
	maxIdeasPerTurn: 3,
	maxRefillsPerIdea: 2,
	maxConcurrentAgents: 6,
	agentTurnTimeoutSec: 600,
	maxAgentRespawns: 2,
	maxConsecutiveAgentFailures: 3,
	patrolIntervalSec: 120,
	mainReconTimeoutSec: 180,
	mainReconMaxToolCalls: 12,
	mainReconCommandTimeoutSec: 90,
	mainRouteTimeoutSec: 60,
};

// ---------------------------------------------------------------------------
// Projection (§4.3)
// ---------------------------------------------------------------------------

export interface ProjectionCaps {
	readonly observations: number; // tree-wide observations, newest first (§4.3: ≤16)
	readonly claims: number; // verified/supported claims (§4.3: ≤12)
	readonly deadIdeas: number; // dead idea records with death reasons (§4.3: ≤12)
	readonly sharedFacts: number;
	readonly synthesisEvidence: number;
	readonly directions: number;
	readonly toolEvidence: number;
	readonly globalRecords: number;
}

export const DEFAULT_PROJECTION_CAPS: ProjectionCaps = {
	observations: 16,
	claims: 12,
	deadIdeas: 12,
	sharedFacts: 24,
	synthesisEvidence: 32,
	directions: 4,
	toolEvidence: 16,
	globalRecords: 32,
};

/**
 * An agent's prompt context (§4.3). Contains exactly the agent's own lineage
 * chain (uncapped), capped tree-wide evidence and dead records, and — for
 * refill turns — the children's exhaustion reports. Never another tree's
 * records, never the main agent's global reasoning.
 */
export interface Projection {
	/** idea records of every agent on the chain, root first, self last — uncapped. */
	readonly lineage: readonly BlackboardRecord[];
	readonly observations: readonly BlackboardRecord[];
	readonly claims: readonly BlackboardRecord[];
	readonly deadIdeas: readonly BlackboardRecord[];
	/** exhaustion records authored by the agent's children (refill raw material, §4.3.4). */
	readonly childExhaustions: readonly BlackboardRecord[];
	/** Cross-tree collaboration surface: structured facts only. */
	readonly sharedFacts?: readonly SharedFact[];
	/** Evidence in this agent's descendant subtree, used only by synthesis/refill turns. */
	readonly synthesisEvidence?: readonly BlackboardRecord[];
	/** Global or tree-targeted operator steering, newest first. */
	readonly directions?: readonly OperatorDirection[];
	/** Orchestrator-captured tool executions, newest first. */
	readonly toolEvidence?: readonly BlackboardRecord[];
	/**
	 * Newest evidence and conclusions written by other trees in this run.
	 * Records stay immutable; every agent contributes by submitting its own
	 * records through the engine, giving the run one logical blackboard.
	 */
	readonly globalRecords?: readonly BlackboardRecord[];
	/** HERO-GoT run-level hypothesis states and cross-tree reported failures. */
	readonly heroHypotheses?: readonly HeroHypothesis[];
	readonly globalFailures?: readonly BlackboardRecord[];
}
